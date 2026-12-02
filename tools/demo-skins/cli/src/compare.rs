// Проверка: две демки должны отличаться только значениями скинов.

use crate::scan;
use parser::first_pass::parser_settings::ParserInputs;
use parser::parse_demo::{Parser, ParsingMode};
use parser::second_pass::parser_settings::create_huffman_lookup_table;
use std::collections::BTreeMap;

const PROPS: &[&str] = &[
    "X", "Y", "Z", "health", "armor_value", "team_num", "is_alive", "balance",
    "active_weapon_name", "pitch", "yaw", "flash_duration", "kills_total", "deaths_total",
    "score", "mvps", "tick", "steamid", "name",
];

fn parse_full(demo: &[u8]) -> Result<(BTreeMap<String, String>, usize, String), String> {
    // Свойства по тикам и события разбираются отдельно: при запросе событий demoparser
    // не собирает таблицу по тикам.
    let (cols, _, _) = parse_once(demo, false)?;
    let (_, n_events, events) = parse_once(demo, true)?;
    Ok((cols, n_events, events))
}

fn parse_once(demo: &[u8], events: bool) -> Result<(BTreeMap<String, String>, usize, String), String> {
    let huf = create_huffman_lookup_table();
    // Как в python-обёртке demoparser: дружественные имена -> настоящие имена полей.
    let mut real_name_to_og_name = ahash::AHashMap::default();
    let props: Vec<String> = PROPS
        .iter()
        .map(|s| {
            let real = parser::maps::FRIENDLY_NAMES_MAPPING.get(s).map(|r| r.to_string()).unwrap_or_else(|| s.to_string());
            real_name_to_og_name.insert(real.clone(), s.to_string());
            real
        })
        .collect();
    let settings = ParserInputs {
        wanted_player_props: props.clone(),
        wanted_events: if events { vec!["all".to_string()] } else { vec![] },
        real_name_to_og_name,
        wanted_other_props: props.clone(),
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
        huffman_lookup_table: &huf,
        order_by_steamid: false,
        wanted_prop_states: Default::default(),
        fallback_bytes: None,
    };
    let mut parser = Parser::new(settings, ParsingMode::ForceSingleThreaded);
    let out = parser.parse_demo(demo).map_err(|e| format!("{e:?}"))?;
    if std::env::var("DEMO_SKINS_DEBUG").is_ok() {
        eprintln!("df={} df_per_player={} events={}", out.df.len(), out.df_per_player.len(), out.game_events.len());
    }
    let mut cols = BTreeMap::new();
    let names: std::collections::HashMap<u32, String> =
        out.prop_controller.prop_infos.iter().map(|p| (p.id, p.prop_friendly_name.clone())).collect();
    for (id, col) in out.df.iter() {
        let name = names.get(id).cloned().unwrap_or_else(|| id.to_string());
        cols.insert(name, strip_hash_index(&format!("{col:?}")));
    }
    let mut events: Vec<String> = out.game_events.iter().map(|e| format!("{}@{}", e.name, e.tick)).collect();
    events.sort();
    Ok((cols, out.game_events.len(), events.join(",")))
}

/// В строковых колонках есть словарь `index: {...}`, порядок которого случаен (хеш-таблица).
/// Для сравнения он не нужен — значения уже есть в списке.
fn strip_hash_index(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("index: {") {
        out.push_str(&rest[..i]);
        let after = &rest[i..];
        let mut depth = 0;
        let mut end = after.len();
        for (j, c) in after.char_indices() {
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = j + 1;
                        break;
                    }
                }
                _ => {}
            }
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

pub fn compare(a: &[u8], b: &[u8]) -> Result<bool, String> {
    let mut ok = true;

    // 1) Позиции значений атрибутов совпадают, отличаются только сами значения.
    let sa = scan::scan(a, false)?;
    let sb = scan::scan(b, false)?;
    if sa.sites.len() != sb.sites.len() {
        println!("✗ число значений атрибутов: {} против {}", sa.sites.len(), sb.sites.len());
        ok = false;
    } else {
        let mut diff = 0;
        let mut misplaced = 0;
        for (x, y) in sa.sites.iter().zip(sb.sites.iter()) {
            if (x.tick, x.entity_id, &x.field_name, x.slot, x.pe_index, x.bit_pos, x.attr_def_index)
                != (y.tick, y.entity_id, &y.field_name, y.slot, y.pe_index, y.bit_pos, y.attr_def_index)
            {
                misplaced += 1;
            } else if x.raw != y.raw {
                diff += 1;
            }
        }
        println!("✓ значений атрибутов: {}, изменено: {diff}, не на своих местах: {misplaced}", sa.sites.len());
        if misplaced > 0 {
            ok = false;
        }
    }

    // 2) Полный разбор: свойства игроков по тикам и события совпадают.
    let (ca, na, ea) = parse_full(a)?;
    let (cb, nb, eb) = parse_full(b)?;
    let mut col_diffs = 0;
    for (k, v) in &ca {
        if cb.get(k) != Some(v) {
            col_diffs += 1;
            if std::env::var("DEMO_SKINS_DEBUG").is_ok() {
                let w = cb.get(k).cloned().unwrap_or_default();
                let i = v.bytes().zip(w.bytes()).position(|(x, y)| x != y).unwrap_or(0);
                let lo = i.saturating_sub(150);
                eprintln!("колонка {k}: len {} vs {}\n  A: {}\n  B: {}", v.len(), w.len(), &v[lo..(i + 150).min(v.len())], &w[lo..(i + 150).min(w.len())]);
            }
        }
    }
    if ca.len() != cb.len() {
        col_diffs += 1;
    }
    println!(
        "{} свойства игроков по тикам: колонок {}, отличий {col_diffs}",
        if col_diffs == 0 { "✓" } else { "✗" },
        ca.len()
    );
    println!(
        "{} события: {na} и {nb}, {}",
        if ea == eb { "✓" } else { "✗" },
        if ea == eb { "совпадают" } else { "отличаются" }
    );
    if col_diffs > 0 || ea != eb {
        ok = false;
    }
    Ok(ok)
}
