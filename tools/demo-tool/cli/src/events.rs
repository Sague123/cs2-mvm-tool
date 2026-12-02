// Полный таймлайн демки: раунды, киллы, бомба — без запуска игры.
//
// Формат событий совпадает с тем, что присылает hlae/bridge.js
// ({ name, tick, data: { attacker_info, victim_info, ... } }), поэтому интерфейс
// обрабатывает их одинаково.

use parser::first_pass::parser_settings::ParserInputs;
use parser::parse_demo::{Parser, ParsingMode};
use parser::second_pass::game_events::GameEvent;
use parser::second_pass::parser_settings::create_huffman_lookup_table;
use parser::second_pass::variants::Variant;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

const EVENTS: &[&str] = &[
    "player_death",
    "round_start",
    "round_freeze_end",
    "round_end",
    "round_officially_ended",
    "bomb_planted",
    "bomb_defused",
    "bomb_exploded",
    "begin_new_match",
];

#[derive(Serialize)]
pub struct Timeline {
    pub map: Option<String>,
    pub tickrate: f64,
    pub last_tick: i32,
    pub players: Vec<PlayerOut>,
    pub events: Vec<Value>,
}

#[derive(Serialize)]
pub struct PlayerOut {
    pub steamid: String,
    pub name: String,
    pub team: Option<u32>,
}

fn variant_to_json(v: &Variant) -> Value {
    match v {
        Variant::Bool(b) => json!(b),
        Variant::U32(x) => json!(x),
        Variant::I32(x) => json!(x),
        Variant::F32(x) => json!(x),
        Variant::U64(x) => json!(x.to_string()),
        Variant::String(s) => json!(s),
        other => json!(format!("{other:?}")),
    }
}

fn fields_of(e: &GameEvent) -> Map<String, Value> {
    let mut m = Map::new();
    for f in &e.fields {
        if let Some(d) = &f.data {
            m.insert(f.name.clone(), variant_to_json(d));
        }
    }
    m
}

fn as_u32(v: Option<&Value>) -> Option<u32> {
    v.and_then(|x| x.as_u64()).map(|x| x as u32)
}

/// Сведения об игроке события: name/steamid/team_num с префиксом (attacker_, user_, assister_).
fn player_info(m: &Map<String, Value>, prefix: &str) -> Value {
    let name = m.get(&format!("{prefix}_name")).and_then(|v| v.as_str()).map(|s| s.to_string());
    let steamid = m.get(&format!("{prefix}_steamid")).and_then(|v| v.as_str()).map(|s| s.to_string());
    if name.is_none() && steamid.is_none() {
        return Value::Null;
    }
    json!({
        "name": name,
        "steamId": steamid,
        "team": as_u32(m.get(&format!("{prefix}_team_num"))),
    })
}

fn convert(e: &GameEvent) -> Value {
    let m = fields_of(e);
    let mut data = Map::new();
    if e.name == "player_death" {
        for k in ["weapon", "headshot", "penetrated", "noscope", "thrusmoke", "attackerblind", "attackerinair", "assistedflash", "distance"] {
            if let Some(v) = m.get(k) {
                data.insert(k.to_string(), v.clone());
            }
        }
        data.insert("attacker_info".into(), player_info(&m, "attacker"));
        data.insert("victim_info".into(), player_info(&m, "user"));
        data.insert("assister_info".into(), player_info(&m, "assister"));
    } else {
        for (k, v) in m {
            if k != "tick" {
                data.insert(k, v);
            }
        }
    }
    json!({ "name": e.name, "tick": e.tick, "data": data })
}

pub fn timeline(demo: &[u8]) -> Result<Timeline, String> {
    let huf = create_huffman_lookup_table();
    let settings = ParserInputs {
        wanted_player_props: vec!["CCSPlayerPawn.m_iTeamNum".to_string()],
        wanted_events: EVENTS.iter().map(|s| s.to_string()).collect(),
        real_name_to_og_name: [("CCSPlayerPawn.m_iTeamNum".to_string(), "team_num".to_string())].into_iter().collect(),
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
        huffman_lookup_table: &huf,
        order_by_steamid: false,
        wanted_prop_states: Default::default(),
        fallback_bytes: None,
    };
    let mut parser = Parser::new(settings, ParsingMode::Normal);
    let out = parser.parse_demo(demo).map_err(|e| format!("{e:?}"))?;

    let mut events: Vec<&GameEvent> = out.game_events.iter().filter(|e| EVENTS.contains(&e.name.as_str())).collect();
    events.sort_by_key(|e| e.tick);
    let last_tick = events.last().map(|e| e.tick).unwrap_or(0);

    // Игроки: по киллам и из сводки конца матча / ростера.
    let mut players: BTreeMap<String, PlayerOut> = BTreeMap::new();
    for p in out.player_md.iter().chain(out.roster.iter()) {
        if let (Some(s), Some(n)) = (p.steamid, &p.name) {
            if s != 0 {
                players.entry(s.to_string()).or_insert(PlayerOut { steamid: s.to_string(), name: n.clone(), team: p.team_number.map(|t| t as u32) });
            }
        }
    }
    let converted: Vec<Value> = events.iter().map(|e| convert(e)).collect();
    for ev in &converted {
        for k in ["attacker_info", "victim_info"] {
            let info = &ev["data"][k];
            if let (Some(s), Some(n)) = (info["steamId"].as_str(), info["name"].as_str()) {
                if s != "0" {
                    players.entry(s.to_string()).or_insert(PlayerOut { steamid: s.to_string(), name: n.to_string(), team: None });
                }
            }
        }
    }

    let map = out.header.as_ref().and_then(|h| h.get("map_name").cloned());
    Ok(Timeline { map, tickrate: 64.0, last_tick, players: players.into_values().collect(), events: converted })
}
