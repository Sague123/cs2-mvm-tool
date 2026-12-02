// Сканирование демки: где лежат значения атрибутов предметов.

use parser::first_pass::parser_settings::FirstPassParser;
use parser::first_pass::parser_settings::ParserInputs;
use parser::parse_demo::frame_bytes;
use parser::second_pass::parser_settings::{create_huffman_lookup_table, SecondPassParser};
use parser::second_pass::skin_sites::{SkinRecorder, SkinSite};
use std::collections::HashMap;

pub struct ScanResult {
    pub sites: Vec<SkinSite>,
    /// steamid -> имя игрока
    pub names: HashMap<u64, String>,
}

fn inputs(huf: &Vec<(u8, u8)>) -> ParserInputs<'_> {
    ParserInputs {
        wanted_player_props: vec![],
        wanted_events: vec![],
        real_name_to_og_name: Default::default(),
        wanted_other_props: vec![],
        parse_ents: true,
        wanted_players: vec![],
        wanted_ticks: vec![],
        parse_projectiles: false,
        parse_grenades: false,
        parse_weapons: false,
        vector_props_as_lists: false,
        only_header: false,
        list_props: false,
        only_convars: false,
        huffman_lookup_table: huf,
        order_by_steamid: false,
        wanted_prop_states: Default::default(),
        fallback_bytes: None,
    }
}

pub fn scan(demo: &[u8], debug: bool) -> Result<ScanResult, String> {
    let huf = create_huffman_lookup_table();
    let settings = inputs(&huf);
    let bytes = frame_bytes(demo);
    let mut first = FirstPassParser::new(&settings);
    let first_out = first.parse_demo(bytes, false).map_err(|e| format!("первый проход: {e:?}"))?;

    let mut second = SecondPassParser::new(first_out.clone(), 16, true, None).map_err(|e| format!("второй проход: {e:?}"))?;
    // Полный разбор всех полей: нужны точные позиции каждого значения.
    second.needed_mode = false;
    let mut rec = SkinRecorder::new();
    rec.debug = debug;
    second.skin_recorder = Some(rec);
    second.start(bytes).map_err(|e| format!("разбор: {e:?}"))?;

    let rec = second.skin_recorder.take().unwrap_or_default();
    Ok(ScanResult {
        sites: rec.sites,
        names: rec.names.into_iter().collect(),
    })
}
