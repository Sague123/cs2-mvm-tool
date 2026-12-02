// Предметы в демке и правила замены скинов.

use csgoproto::maps::{PAINTKITS, WEAPINDICIES};
use parser::second_pass::skin_sites::SkinSite;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

pub const ATTR_PAINT_KIT: u32 = 6;
pub const ATTR_SEED: u32 = 7;
pub const ATTR_WEAR: u32 = 8;
pub const ATTR_STATTRAK: u32 = 80;

const STEAMID64_BASE: u64 = 76561197960265728;

/// Предмет (конкретный экземпляр оружия со скином).
#[derive(Debug, Clone, Serialize)]
pub struct Item {
    pub owner_steamid: Option<String>,
    pub owner_name: Option<String>,
    pub weapon_id: Option<u32>,
    pub weapon: Option<String>,
    pub paint_kit: Option<u32>,
    pub paint_kit_name: Option<String>,
    pub seed: Option<f32>,
    pub wear: Option<f32>,
    pub stattrak: Option<u32>,
    pub item_id: Option<String>,
    /// Сколько мест в демке хранят значения этого предмета.
    pub sites: usize,
}

pub fn owner_of(site: &SkinSite) -> Option<u64> {
    // Владелец скина = владелец предмета (account id), запасной вариант — original owner.
    match site.account_id {
        Some(a) if a != 0 => Some(STEAMID64_BASE + a as u64),
        _ => site.original_owner_xuid.filter(|x| *x != 0),
    }
}

pub fn weapon_name(id: u32) -> Option<String> {
    WEAPINDICIES.get(&id).map(|s| s.to_string())
}

pub fn paint_kit_name(id: u32) -> Option<String> {
    PAINTKITS.get(&id).map(|s| s.to_string())
}

/// Собрать предметы из позиций. Ключ — (владелец, оружие, item id).
pub fn collect_items(sites: &[SkinSite], names: &HashMap<u64, String>) -> Vec<Item> {
    let mut map: BTreeMap<(Option<u64>, Option<u32>, Option<u64>), Item> = BTreeMap::new();
    for s in sites {
        let owner = owner_of(s);
        let key = (owner, s.item_def_index, s.item_id);
        let item = map.entry(key).or_insert_with(|| Item {
            owner_steamid: owner.map(|o| o.to_string()),
            owner_name: owner.and_then(|o| names.get(&o).cloned()),
            weapon_id: s.item_def_index,
            weapon: s.item_def_index.and_then(weapon_name),
            paint_kit: None,
            paint_kit_name: None,
            seed: None,
            wear: None,
            stattrak: None,
            item_id: s.item_id.map(|i| i.to_string()),
            sites: 0,
        });
        item.sites += 1;
        let f = f32::from_bits(s.raw);
        match s.attr_def_index {
            Some(ATTR_PAINT_KIT) => {
                item.paint_kit = Some(f as u32);
                item.paint_kit_name = paint_kit_name(f as u32);
            }
            Some(ATTR_SEED) => item.seed = Some(f),
            Some(ATTR_WEAR) => item.wear = Some(f),
            Some(ATTR_STATTRAK) => item.stattrak = Some(s.raw),
            _ => {}
        }
    }
    let mut items: Vec<Item> = map.into_values().filter(|i| i.paint_kit.is_some()).collect();
    items.sort_by(|a, b| (&a.owner_name, &a.weapon).cmp(&(&b.owner_name, &b.weapon)));
    items
}

// ---------------------------------------------------------------------------
// Правила
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum NumOrName {
    Num(u32),
    Name(String),
}

#[derive(Debug, Clone, Deserialize)]
pub struct Rule {
    /// Ник или SteamID64 владельца; "*" или пусто — все.
    #[serde(default)]
    pub player: Option<String>,
    /// Оружие: номер или название ("ak47", "AK-47", "awp", "knife"); "*" — любое.
    #[serde(default)]
    pub weapon: Option<NumOrName>,
    #[serde(default)]
    pub paint_kit: Option<NumOrName>,
    #[serde(default)]
    pub seed: Option<f32>,
    #[serde(default)]
    pub wear: Option<f32>,
    #[serde(default)]
    pub stattrak: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RulesFile {
    pub rules: Vec<Rule>,
}

pub fn normalize(s: &str) -> String {
    s.to_lowercase()
        .trim_start_matches("weapon_")
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn alias(q: &str) -> Option<u32> {
    Some(match q {
        "deagle" => 1,
        "dualies" | "elite" | "berettas" => 2,
        "fiveseven" => 3,
        "glock" => 4,
        "galil" | "galilar" => 13,
        "m4a4" | "m4a1" => 16,
        "mac10" => 17,
        "p90" => 19,
        "ump" | "ump45" => 24,
        "mp7" => 33,
        "mp9" => 34,
        "tec9" => 30,
        "p2000" | "hkp2000" => 32,
        "sg553" | "sg556" => 39,
        "ssg" | "ssg08" | "scout" => 40,
        "m4a1s" | "m4a1silencer" => 60,
        "usp" | "usps" | "uspsilencer" => 61,
        "cz" | "cz75" | "cz75a" => 63,
        "r8" | "revolver" => 64,
        _ => return None,
    })
}

fn is_knife(name: &str) -> bool {
    let n = name.to_lowercase();
    n.contains("knife") || n.contains("bayonet") || n.contains("karambit") || n.contains("daggers") || n.contains("kukri")
}

fn weapon_matches(rule: &Option<NumOrName>, weapon_id: Option<u32>) -> bool {
    let Some(rule) = rule else { return true };
    let Some(id) = weapon_id else { return false };
    match rule {
        NumOrName::Num(n) => *n == id,
        NumOrName::Name(s) => {
            let q = normalize(s);
            if q.is_empty() || s == "*" {
                return true;
            }
            if let Some(a) = alias(&q) {
                return a == id;
            }
            let name = weapon_name(id).unwrap_or_default();
            if q == "knife" {
                return is_knife(&name);
            }
            normalize(&name) == q
        }
    }
}

fn player_matches(rule: &Option<String>, owner: Option<u64>, names: &HashMap<u64, String>) -> bool {
    let Some(p) = rule else { return true };
    let p = p.trim();
    if p.is_empty() || p == "*" {
        return true;
    }
    let Some(owner) = owner else { return false };
    if p == owner.to_string() {
        return true;
    }
    names.get(&owner).map(|n| n.to_lowercase() == p.to_lowercase()).unwrap_or(false)
}

/// Найти paint kit по номеру или названию.
pub fn resolve_paint_kit(v: &NumOrName) -> Result<u32, String> {
    match v {
        NumOrName::Num(n) => Ok(*n),
        NumOrName::Name(s) => {
            if let Ok(n) = s.trim().parse::<u32>() {
                return Ok(n);
            }
            let q = s.to_lowercase();
            let found: Vec<(u32, &str)> = PAINTKITS.entries().filter(|(_, n)| n.to_lowercase() == q).map(|(k, n)| (*k, *n)).collect();
            match found.len() {
                1 => Ok(found[0].0),
                0 => Err(format!("скин «{s}» не найден, укажите номер paint kit")),
                _ => Err(format!(
                    "скин «{s}» неоднозначен, укажите номер: {}",
                    found.iter().map(|(k, _)| k.to_string()).collect::<Vec<_>>().join(", ")
                )),
            }
        }
    }
}

/// Итоговые 32 бита для позиции по правилам (последнее подходящее правило побеждает).
pub fn new_raw_for(site: &SkinSite, rules: &[(Rule, Option<u32>)], names: &HashMap<u64, String>) -> Option<u32> {
    let owner = owner_of(site);
    let mut result = None;
    for (rule, paint_kit) in rules {
        if !player_matches(&rule.player, owner, names) || !weapon_matches(&rule.weapon, site.item_def_index) {
            continue;
        }
        let v = match site.attr_def_index {
            Some(ATTR_PAINT_KIT) => paint_kit.map(|pk| (pk as f32).to_bits()),
            Some(ATTR_SEED) => rule.seed.map(|s| s.to_bits()),
            Some(ATTR_WEAR) => rule.wear.map(|w| w.clamp(0.0, 1.0).to_bits()),
            Some(ATTR_STATTRAK) => rule.stattrak,
            _ => None,
        };
        if v.is_some() {
            result = v;
        }
    }
    result
}
