// Перезапись значений в файле демки.
//
// Каждое значение атрибута — ровно 32 бита в битовом потоке entity_data, поэтому
// новые значения пишутся на место старых: размеры сообщений не меняются.
// Меняется только размер кадров, которые были сжаты snappy (после пересжатия),
// поэтому смещения в заголовке файла пересчитываются.

use parser::first_pass::read_bits::Bitreader;
use std::collections::HashMap;

const HEADER_LEN: usize = 16;
const DEM_FULL_PACKET: u32 = 13;
const DEM_PACKET: u32 = 7;
const DEM_SIGNON_PACKET: u32 = 8;
const DEM_IS_COMPRESSED: u32 = 64;
const SVC_PACKET_ENTITIES: u32 = 55;

/// Одна правка: заменить 32 бита в entity_data.
#[derive(Debug, Clone)]
pub struct BitPatch {
    pub pe_index: u32,
    pub bit_pos: u64,
    pub old_raw: u32,
    pub new_raw: u32,
}

#[derive(Debug, Default)]
pub struct PatchStats {
    pub frames_changed: usize,
    pub values_changed: usize,
    pub values_skipped: usize,
}

fn read_varint(bytes: &[u8], ptr: &mut usize) -> Result<u64, String> {
    let mut result: u64 = 0;
    let mut shift = 0;
    loop {
        let b = *bytes.get(*ptr).ok_or("неожиданный конец данных (varint)")?;
        *ptr += 1;
        result |= ((b & 0x7f) as u64) << shift;
        if b & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift > 63 {
            return Err("слишком длинный varint".into());
        }
    }
}

fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

/// Найти диапазон байтов поля `field` (wire type 2) в protobuf-сообщении.
fn find_len_field(msg: &[u8], field: u64) -> Result<Option<(usize, usize)>, String> {
    let mut p = 0;
    while p < msg.len() {
        let key = read_varint(msg, &mut p)?;
        let (num, wt) = (key >> 3, key & 7);
        match wt {
            0 => {
                read_varint(msg, &mut p)?;
            }
            1 => p += 8,
            5 => p += 4,
            2 => {
                let len = read_varint(msg, &mut p)? as usize;
                if p + len > msg.len() {
                    return Err("неверная длина поля protobuf".into());
                }
                if num == field {
                    return Ok(Some((p, p + len)));
                }
                p += len;
            }
            _ => return Err(format!("неподдерживаемый wire type {wt}")),
        }
    }
    Ok(None)
}

fn get_bits32(data: &[u8], bit: usize) -> u32 {
    let mut v: u32 = 0;
    for i in 0..32 {
        let b = bit + i;
        let bitval = (data[b >> 3] >> (b & 7)) & 1;
        v |= (bitval as u32) << i;
    }
    v
}

fn set_bits32(data: &mut [u8], bit: usize, value: u32) {
    for i in 0..32 {
        let b = bit + i;
        let mask = 1u8 << (b & 7);
        if (value >> i) & 1 == 1 {
            data[b >> 3] |= mask;
        } else {
            data[b >> 3] &= !mask;
        }
    }
}

/// Найти начало entity_data (в битах относительно `data`) для каждого
/// сообщения svc_PacketEntities в потоке сообщений пакета.
fn packet_entities_offsets(data: &[u8]) -> Result<Vec<usize>, String> {
    let mut br = Bitreader::new(data);
    let mut res = vec![];
    while br.bits_remaining().unwrap_or(0) > 8 {
        let msg_type = br.read_u_bit_var().map_err(|e| format!("{e:?}"))?;
        let size = br.read_varint().map_err(|e| format!("{e:?}"))? as usize;
        let start = br.bit_pos();
        if start + size * 8 > data.len() * 8 {
            return Err("сообщение выходит за пределы пакета".into());
        }
        if msg_type == SVC_PACKET_ENTITIES {
            // Байты сообщения могут быть не выровнены — копируем.
            let mut msg = Vec::with_capacity(size);
            for i in 0..size {
                let mut byte = 0u8;
                for j in 0..8 {
                    let b = start + i * 8 + j;
                    byte |= ((data[b >> 3] >> (b & 7)) & 1) << j;
                }
                msg.push(byte);
            }
            let (ed_start, _) = find_len_field(&msg, 7)?.ok_or("в PacketEntities нет entity_data")?;
            res.push(start + ed_start * 8);
        }
        br.skip((size * 8) as u32);
    }
    Ok(res)
}

/// Применить правки к содержимому кадра (несжатому). Возвращает число изменённых значений.
fn patch_frame_payload(payload: &mut [u8], cmd: u32, patches: &[BitPatch], stats: &mut PatchStats) -> Result<usize, String> {
    // Где лежит CDemoPacket.data
    let (d0, d1) = match cmd {
        DEM_PACKET | DEM_SIGNON_PACKET => find_len_field(payload, 3)?.ok_or("в пакете нет data")?,
        DEM_FULL_PACKET => {
            let (p0, p1) = find_len_field(payload, 2)?.ok_or("в full packet нет packet")?;
            let (q0, q1) = find_len_field(&payload[p0..p1], 3)?.ok_or("в full packet нет data")?;
            (p0 + q0, p0 + q1)
        }
        other => return Err(format!("неожиданный тип кадра {other}")),
    };
    let data = &mut payload[d0..d1];
    let pe_offsets = packet_entities_offsets(data)?;
    let mut changed = 0;
    for p in patches {
        let base = *pe_offsets.get(p.pe_index as usize).ok_or("нет нужного PacketEntities в кадре")?;
        let bit = base + p.bit_pos as usize;
        if bit + 32 > data.len() * 8 {
            return Err("позиция за пределами данных".into());
        }
        let current = get_bits32(data, bit);
        if current != p.old_raw {
            // Защита: на этом месте не то значение, что при сканировании — не трогаем.
            stats.values_skipped += 1;
            continue;
        }
        if current != p.new_raw {
            set_bits32(data, bit, p.new_raw);
            changed += 1;
        }
    }
    Ok(changed)
}

/// Переписать демку. `patches`: смещение начала кадра -> правки.
pub fn write_patched(demo: &[u8], patches: &HashMap<usize, Vec<BitPatch>>) -> Result<(Vec<u8>, PatchStats), String> {
    if demo.len() < HEADER_LEN || &demo[..8] != b"PBDEMS2\0" {
        return Err("это не демка CS2 (нет сигнатуры PBDEMS2)".into());
    }
    let mut stats = PatchStats::default();
    let mut out = Vec::with_capacity(demo.len() + 1024);
    out.extend_from_slice(&demo[..HEADER_LEN]);
    // старое смещение начала кадра -> новое
    let mut offset_map: HashMap<usize, usize> = HashMap::new();

    let mut ptr = HEADER_LEN;
    while ptr < demo.len() {
        let frame_start = ptr;
        let mut p = ptr;
        let parsed = (|| -> Result<(u64, u64, u64), String> {
            Ok((read_varint(demo, &mut p)?, read_varint(demo, &mut p)?, read_varint(demo, &mut p)?))
        })();
        let (cmd_raw, tick, size) = match parsed {
            Ok(v) => v,
            Err(_) => break, // хвост файла, который не является кадром
        };
        let size = size as usize;
        if p + size > demo.len() {
            break;
        }
        offset_map.insert(frame_start, out.len());
        let payload = &demo[p..p + size];

        match patches.get(&frame_start) {
            None => out.extend_from_slice(&demo[frame_start..p + size]),
            Some(frame_patches) => {
                let compressed = (cmd_raw as u32) & DEM_IS_COMPRESSED != 0;
                let cmd = (cmd_raw as u32) & !DEM_IS_COMPRESSED;
                let mut body = if compressed {
                    snap::raw::Decoder::new().decompress_vec(payload).map_err(|e| format!("snappy: {e}"))?
                } else {
                    payload.to_vec()
                };
                let changed = patch_frame_payload(&mut body, cmd, frame_patches, &mut stats)
                    .map_err(|e| format!("кадр @{frame_start} (тик {tick}): {e}"))?;
                if changed == 0 {
                    out.extend_from_slice(&demo[frame_start..p + size]);
                } else {
                    stats.frames_changed += 1;
                    stats.values_changed += changed;
                    let new_payload = if compressed {
                        snap::raw::Encoder::new().compress_vec(&body).map_err(|e| format!("snappy: {e}"))?
                    } else {
                        body
                    };
                    write_varint(&mut out, cmd_raw);
                    write_varint(&mut out, tick);
                    write_varint(&mut out, new_payload.len() as u64);
                    out.extend_from_slice(&new_payload);
                }
            }
        }
        ptr = p + size;
    }
    // Остаток файла (если есть) — как есть.
    let tail_old = ptr;
    let tail_new = out.len();
    out.extend_from_slice(&demo[ptr..]);

    // Смещения в заголовке указывают на кадры — пересчитываем.
    for at in [8usize, 12] {
        let old = u32::from_le_bytes(demo[at..at + 4].try_into().unwrap()) as usize;
        let new = if let Some(n) = offset_map.get(&old) {
            *n
        } else if old >= tail_old {
            tail_new + (old - tail_old)
        } else {
            old // неизвестное значение — оставляем
        };
        out[at..at + 4].copy_from_slice(&(new as u32).to_le_bytes());
    }
    Ok((out, stats))
}
