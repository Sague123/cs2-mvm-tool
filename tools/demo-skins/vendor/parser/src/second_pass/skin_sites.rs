// cs2-mvm-tool: запись позиций полей скина в битовом потоке entity_data.
//
// Это добавление к demoparser. Во время полного (не "needed") разбора демки
// записывает, где именно в каждом сообщении svc_PacketEntities лежат 32-битные
// значения атрибутов предметов (CEconItemAttribute.m_iRawValue32), чтобы их можно
// было переписать на месте, не меняя размер данных.

use crate::second_pass::variants::Variant;
use ahash::AHashMap;

/// Где лежит значение и что это за атрибут.
#[derive(Debug, Clone)]
pub struct SkinSite {
    /// Смещение начала кадра (frame) в файле демки.
    pub frame_start: usize,
    /// Номер сообщения svc_PacketEntities внутри кадра (обычно 0).
    pub pe_index: u32,
    /// Кадр — CDemoFullPacket (снимок для перемотки).
    pub is_fullpacket: bool,
    /// Позиция первого бита значения внутри entity_data.
    pub bit_pos: u64,
    /// Текущие 32 бита значения.
    pub raw: u32,
    pub tick: i32,
    pub entity_id: i32,
    pub class_name: String,
    /// Полное имя поля (для отладки).
    pub field_name: String,
    /// Номер элемента в списке атрибутов.
    pub slot: i32,
    // Заполняется в конце обновления сущности:
    pub attr_def_index: Option<u32>,
    pub item_def_index: Option<u32>,
    pub account_id: Option<u32>,
    pub original_owner_xuid: Option<u64>,
    pub item_id: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct ItemInfo {
    pub item_def_index: Option<u32>,
    pub account_id: Option<u32>,
    pub xuid_low: Option<u32>,
    pub xuid_high: Option<u32>,
    pub item_id_low: Option<u32>,
    pub item_id_high: Option<u32>,
    /// slot -> attribute definition index
    pub attr_defs: AHashMap<(String, i32), u32>,
}

#[derive(Debug, Default)]
pub struct SkinRecorder {
    pub sites: Vec<SkinSite>,
    pub cur_frame_start: usize,
    pub cur_pe_index: u32,
    pub cur_is_fullpacket: bool,
    pub items: AHashMap<i32, ItemInfo>,
    /// entity_id контроллера -> (steamid, name)
    pub controllers: AHashMap<i32, (Option<u64>, Option<String>)>,
    /// steamid -> последнее известное имя
    pub names: AHashMap<u64, String>,
    pending_from: usize,
    /// Печатать все поля атрибутов (отладка).
    pub debug: bool,
}

fn suffix(full_name: &str) -> &str {
    full_name.rsplit('.').next().unwrap_or(full_name)
}

/// Имя списка атрибутов (часть полного имени перед CEconItemAttribute), чтобы не путать
/// m_AttributeList и m_NetworkedDynamicAttributes.
fn list_key(full_name: &str) -> String {
    match full_name.find("CEconItemAttribute") {
        Some(i) => full_name[..i].to_string(),
        None => String::new(),
    }
}

fn is_item_holder(class_name: &str) -> bool {
    class_name != "CCSPlayerPawn" && class_name != "CCSPlayerController"
}

fn as_u32(v: &Variant) -> Option<u32> {
    match v {
        Variant::U32(x) => Some(*x),
        Variant::I32(x) => Some(*x as u32),
        Variant::U64(x) => Some(*x as u32),
        Variant::F32(x) => Some(x.to_bits()),
        _ => None,
    }
}

impl SkinRecorder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset_entity(&mut self, entity_id: i32) {
        self.items.remove(&entity_id);
        self.controllers.remove(&entity_id);
    }

    /// Вызывается для каждого декодированного поля.
    #[allow(clippy::too_many_arguments)]
    pub fn observe(
        &mut self,
        full_name: &str,
        path: &[i32],
        value: &Variant,
        entity_id: i32,
        class_name: &str,
        is_baseline: bool,
        bit_pos_before: usize,
        bit_pos_after: usize,
        tick: i32,
    ) {
        let name = suffix(full_name);
        // Номер элемента списка атрибутов: предпоследний элемент пути.
        let slot = if path.len() >= 2 { path[path.len() - 2] } else { -1 };

        if self.debug && full_name.contains("CEconItemAttribute") && !is_baseline {
            eprintln!("[skin-debug] tick={tick} ent={entity_id} cls={class_name} {full_name} path={path:?} value={value:?} bits={bit_pos_before}..{bit_pos_after}");
        }

        match name {
            // Значение атрибута хранится дважды: текущее и начальное. Патчим оба.
            "m_iRawValue32" | "m_flInitialValue" if full_name.contains("CEconItemAttribute") => {
                if is_baseline {
                    return;
                }
                if bit_pos_after - bit_pos_before != 32 {
                    // Не 32-битное кодирование — переписывать на месте нельзя.
                    if self.debug {
                        eprintln!("[skin-debug] пропуск: {} бит", bit_pos_after - bit_pos_before);
                    }
                    return;
                }
                let raw = match value {
                    Variant::F32(f) => f.to_bits(),
                    other => match as_u32(other) {
                        Some(x) => x,
                        None => return,
                    },
                };
                self.sites.push(SkinSite {
                    frame_start: self.cur_frame_start,
                    pe_index: self.cur_pe_index,
                    is_fullpacket: self.cur_is_fullpacket,
                    bit_pos: bit_pos_before as u64,
                    raw,
                    tick,
                    entity_id,
                    class_name: class_name.to_string(),
                    field_name: full_name.to_string(),
                    slot,
                    attr_def_index: None,
                    item_def_index: None,
                    account_id: None,
                    original_owner_xuid: None,
                    item_id: None,
                });
            }
            "m_iAttributeDefinitionIndex" if full_name.contains("CEconItemAttribute") => {
                if let Some(v) = as_u32(value) {
                    self.items.entry(entity_id).or_default().attr_defs.insert((list_key(full_name), slot), v);
                }
            }
            // У оружия поля предмета лежат прямо в классе (CAK47.m_iItemDefinitionIndex);
            // у игрока (пешка / контроллер) это перчатки и инвентарь — их не трогаем.
            "m_iItemDefinitionIndex" if is_item_holder(class_name) => {
                self.items.entry(entity_id).or_default().item_def_index = as_u32(value);
            }
            "m_iAccountID" if is_item_holder(class_name) => {
                self.items.entry(entity_id).or_default().account_id = as_u32(value);
            }
            "m_iItemIDLow" if is_item_holder(class_name) => {
                self.items.entry(entity_id).or_default().item_id_low = as_u32(value);
            }
            "m_iItemIDHigh" if is_item_holder(class_name) => {
                self.items.entry(entity_id).or_default().item_id_high = as_u32(value);
            }
            "m_OriginalOwnerXuidLow" => {
                self.items.entry(entity_id).or_default().xuid_low = as_u32(value);
            }
            "m_OriginalOwnerXuidHigh" => {
                self.items.entry(entity_id).or_default().xuid_high = as_u32(value);
            }
            "m_steamID" if class_name == "CCSPlayerController" => {
                if let Variant::U64(s) = value {
                    let e = self.controllers.entry(entity_id).or_default();
                    e.0 = Some(*s);
                    if let Some(n) = &e.1 {
                        self.names.insert(*s, n.clone());
                    }
                }
            }
            "m_iszPlayerName" if class_name == "CCSPlayerController" => {
                if let Variant::String(n) = value {
                    let e = self.controllers.entry(entity_id).or_default();
                    e.1 = Some(n.clone());
                    if let Some(s) = e.0 {
                        self.names.insert(s, n.clone());
                    }
                }
            }
            _ => {}
        }
    }

    /// Вызывается после декодирования одного обновления сущности: дописывает к новым
    /// позициям сведения о предмете (тип оружия, владелец, номер атрибута).
    pub fn end_update(&mut self, entity_id: i32) {
        let info = self.items.get(&entity_id).cloned().unwrap_or_default();
        for site in self.sites[self.pending_from..].iter_mut() {
            if site.entity_id != entity_id {
                continue;
            }
            site.attr_def_index = info.attr_defs.get(&(list_key(&site.field_name), site.slot)).copied();
            site.item_def_index = info.item_def_index;
            site.account_id = info.account_id;
            site.original_owner_xuid = match (info.xuid_low, info.xuid_high) {
                (Some(l), Some(h)) => Some(((h as u64) << 32) | l as u64),
                _ => None,
            };
            site.item_id = match (info.item_id_low, info.item_id_high) {
                (Some(l), Some(h)) => Some(((h as u64) << 32) | l as u64),
                _ => None,
            };
        }
        self.pending_from = self.sites.len();
    }
}
