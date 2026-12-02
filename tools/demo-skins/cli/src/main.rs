// demo-skins — замена скинов оружия в демках CS2.
//
//   demo-skins list  <demo.dem> [--json]
//   demo-skins patch <demo.dem> <rules.json> [-o out.dem]
//   demo-skins debug <demo.dem>

mod compare;
mod items;
mod patch;
mod scan;

use items::{collect_items, new_raw_for, resolve_paint_kit, RulesFile};
use patch::{write_patched, BitPatch};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::exit;

fn usage() -> ! {
    eprintln!(
        "demo-skins — замена скинов оружия в демках CS2\n\n\
         Команды:\n\
         \x20 list  <demo.dem> [--json]                 скины в демке (владелец, оружие, paint kit, seed, wear)\n\
         \x20 patch <demo.dem> <rules.json> [-o out.dem] записать новую демку с заменёнными скинами\n\
         \x20 kits  <часть названия>                    найти номер paint kit (например: kits fade)\n\
         \x20 compare <a.dem> <b.dem>                    проверить, что демки отличаются только скинами\n\
         \x20 debug <demo.dem>                          отладочный вывод полей атрибутов\n"
    );
    exit(2)
}

fn fail(msg: impl std::fmt::Display) -> ! {
    eprintln!("ошибка: {msg}");
    exit(1)
}

fn read_demo(path: &str) -> Vec<u8> {
    fs::read(path).unwrap_or_else(|e| fail(format!("не удалось прочитать {path}: {e}")))
}

fn fmt_opt<T: std::fmt::Display>(v: &Option<T>) -> String {
    v.as_ref().map(|x| x.to_string()).unwrap_or_else(|| "—".into())
}

fn cmd_list(path: &str, json: bool) {
    let demo = read_demo(path);
    let res = scan::scan(&demo, false).unwrap_or_else(|e| fail(e));
    let items = collect_items(&res.sites, &res.names);
    if json {
        println!("{}", serde_json::to_string_pretty(&items).unwrap());
        return;
    }
    println!("{:<20} {:<18} {:>6}  {:<28} {:>9} {:>8} {:>6}", "Игрок", "Оружие", "Скин", "Название", "Seed", "Wear", "ST");
    for it in &items {
        println!(
            "{:<20} {:<18} {:>6}  {:<28} {:>9} {:>8} {:>6}",
            it.owner_name.clone().or(it.owner_steamid.clone()).unwrap_or_else(|| "?".into()),
            it.weapon.clone().unwrap_or_else(|| fmt_opt(&it.weapon_id)),
            fmt_opt(&it.paint_kit),
            it.paint_kit_name.clone().unwrap_or_default(),
            it.seed.map(|s| format!("{s:.0}")).unwrap_or_else(|| "—".into()),
            it.wear.map(|w| format!("{w:.4}")).unwrap_or_else(|| "—".into()),
            fmt_opt(&it.stattrak),
        );
    }
    eprintln!("\nпредметов со скинами: {}", items.len());
}

fn cmd_patch(path: &str, rules_path: &str, out: Option<String>) {
    let rules_text = fs::read_to_string(rules_path).unwrap_or_else(|e| fail(format!("не удалось прочитать {rules_path}: {e}")));
    let rules_file: RulesFile = serde_json::from_str(&rules_text).unwrap_or_else(|e| fail(format!("ошибка в {rules_path}: {e}")));
    let rules: Vec<_> = rules_file
        .rules
        .into_iter()
        .map(|r| {
            let pk = r.paint_kit.as_ref().map(|v| resolve_paint_kit(v).unwrap_or_else(|e| fail(e)));
            (r, pk)
        })
        .collect();

    let demo = read_demo(path);
    eprintln!("сканирование...");
    let res = scan::scan(&demo, false).unwrap_or_else(|e| fail(e));

    let mut patches: HashMap<usize, Vec<BitPatch>> = HashMap::new();
    let mut matched = 0usize;
    for s in &res.sites {
        if let Some(new_raw) = new_raw_for(s, &rules, &res.names) {
            matched += 1;
            patches.entry(s.frame_start).or_default().push(BitPatch {
                pe_index: s.pe_index,
                bit_pos: s.bit_pos,
                old_raw: s.raw,
                new_raw,
            });
        }
    }
    if matched == 0 {
        fail("ни одно правило не подошло ни к одному предмету (проверьте ники и названия оружия командой list)");
    }

    let (bytes, stats) = write_patched(&demo, &patches).unwrap_or_else(|e| fail(e));
    let out_path = out.map(PathBuf::from).unwrap_or_else(|| {
        let p = Path::new(path);
        let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("demo");
        p.with_file_name(format!("{stem}_skins.dem"))
    });
    if out_path == Path::new(path) {
        fail("нельзя перезаписывать исходную демку, укажите другой -o");
    }
    fs::write(&out_path, &bytes).unwrap_or_else(|e| fail(format!("не удалось записать {}: {e}", out_path.display())));
    eprintln!(
        "готово: {}\n  изменено значений: {} (кадров: {}), пропущено: {}",
        out_path.display(),
        stats.values_changed,
        stats.frames_changed,
        stats.values_skipped
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        usage();
    }
    match args[1].as_str() {
        "list" => cmd_list(&args[2], args.iter().any(|a| a == "--json")),
        "patch" => {
            if args.len() < 4 {
                usage();
            }
            let out = args.iter().position(|a| a == "-o").and_then(|i| args.get(i + 1).cloned());
            cmd_patch(&args[2], &args[3], out);
        }
        "compare" => {
            if args.len() < 4 {
                usage();
            }
            let a = read_demo(&args[2]);
            let b = read_demo(&args[3]);
            match compare::compare(&a, &b) {
                Ok(true) => println!("OK: демки отличаются только значениями скинов"),
                Ok(false) => {
                    println!("ВНИМАНИЕ: найдены лишние отличия");
                    exit(1)
                }
                Err(e) => fail(e),
            }
        }
        "kits" => {
            let q = args[2..].join(" ").to_lowercase();
            let mut found: Vec<(u32, &str)> = csgoproto::maps::PAINTKITS
                .entries()
                .filter(|(_, n)| n.to_lowercase().contains(&q))
                .map(|(k, n)| (*k, *n))
                .collect();
            found.sort();
            for (k, n) in &found {
                println!("{k:>6}  {n}");
            }
            eprintln!("найдено: {}", found.len());
        }
        "debug" => {
            let demo = read_demo(&args[2]);
            let res = scan::scan(&demo, true).unwrap_or_else(|e| fail(e));
            eprintln!("позиций: {}", res.sites.len());
        }
        _ => usage(),
    }
}
