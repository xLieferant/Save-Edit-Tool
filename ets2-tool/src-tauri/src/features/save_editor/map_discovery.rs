//! Map discovery for the Profile card. Catalogue format: E2MI v1
//! (https://github.com/ySergi/ETS2SE-CLI, MapItemsCache).
use super::document::Document;
use std::collections::HashSet;
use std::fmt::Write;

const LIMIT: usize = 2_000_000;
const INVALID: &str = "map_discovery.invalid";
const MISMATCH: &str = "map_discovery.mismatch";

fn dependencies(info: &str) -> Result<HashSet<String>, String> {
    let doc = Document::parse(info)?;
    let unit = doc.unique("save_container")?;
    let count = doc
        .field(unit, "dependencies")?
        .parse::<usize>()
        .map_err(|_| INVALID)?;
    let mut deps = HashSet::new();
    let mut index = 0;
    for line in info[unit.body.clone()]
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with("dependencies["))
    {
        let (_, value) = line.split_once(':').ok_or(INVALID)?;
        if !line.starts_with(&format!("dependencies[{index}]:")) {
            return Err(INVALID.into());
        }
        index += 1;
        let raw = value.trim().trim_matches('"');
        let mut parts = raw.split('|');
        match parts.next() {
            Some("dlc" | "rdlc") => {
                deps.insert(parts.next().ok_or(INVALID)?.to_lowercase());
            }
            _ => {
                deps.insert(raw.to_string());
            }
        }
    }
    if count != index {
        return Err(INVALID.into());
    }
    Ok(deps)
}

pub(super) fn catalogue(bytes: &[u8], info: &str) -> Result<Vec<u64>, String> {
    if !bytes.starts_with(b"E2MI\x01\x00") || bytes.len() < 10 {
        return Err(INVALID.into());
    }
    let n = u32::from_le_bytes(bytes[6..10].try_into().unwrap()) as usize;
    if n == 0 || n > LIMIT || bytes.len() != 10 + n * 11 {
        return Err(INVALID.into());
    }
    let deps = dependencies(info)?;
    // ETS2 only. Each guard lists the required save dependency IDs.
    let guards = [
        "",
        "east",
        "north",
        "fr",
        "it",
        "it fr",
        "balt",
        "balt east",
        "balt north",
        "balkane",
        "balkane east",
        "iberia",
        "iberia fr",
        "russia",
        "russia balt",
        "krone",
        "balkanw",
        "balkanw east",
        "balkanw balt",
        "feldbinder",
        "greece",
        "greece east",
        "greece balkanw",
        "nordic",
        "nordic balt",
        "nordic north",
    ];
    let enabled: Vec<_> = guards
        .iter()
        .map(|g| {
            g.split_whitespace().all(|d| {
                deps.contains(&format!("eut2_{d}"))
                    || (d == "feldbinder" && deps.contains("eut2_feld"))
            })
        })
        .collect();
    let mut ids = Vec::new();
    let mut roads = false;
    for row in bytes[10..].chunks_exact(11) {
        let uid = u64::from_le_bytes(row[..8].try_into().unwrap());
        if uid == 0 || !matches!(row[8], 3 | 4 | 42) || row[10] > 1 {
            return Err(INVALID.into());
        }
        if *enabled.get(row[9] as usize).ok_or(MISMATCH)? {
            roads |= row[8] == 3 && row[10] == 0;
            ids.push(uid);
        }
    }
    if !roads {
        return Err(MISMATCH.into());
    }
    Ok(ids)
}

fn items(game: &str) -> Result<(Vec<u64>, std::ops::Range<usize>, usize), String> {
    let doc = Document::parse(game)?;
    let economy = doc.unique("economy")?;
    let span = doc.field_span(economy, "discovered_items")?;
    let count = game[span.clone()].parse::<usize>().map_err(|_| INVALID)?;
    if count > LIMIT {
        return Err(INVALID.into());
    }
    let mut pos = span.end + game[span.end..economy.body.end].find('\n').ok_or(INVALID)? + 1;
    let mut ids = Vec::new();
    for line in game[pos..economy.body.end]
        .split_inclusive('\n')
        .take(count)
    {
        let (key, value) = line.trim().split_once(':').ok_or(INVALID)?;
        if key
            .strip_prefix("discovered_items[")
            .and_then(|s| s.strip_suffix(']'))
            .and_then(|s| s.parse::<usize>().ok())
            != Some(ids.len())
        {
            return Err(INVALID.into());
        }
        ids.push(value.trim().parse::<u64>().map_err(|_| INVALID)?);
        pos += line.len();
    }
    if ids.len() != count
        || game[economy.body.clone()]
            .lines()
            .filter(|l| l.trim_start().starts_with("discovered_items["))
            .count()
            != count
    {
        return Err(INVALID.into());
    }
    Ok((ids, span, pos))
}

pub(super) fn donor(game: &str, info: &str, target_info: &str) -> Result<Vec<u64>, String> {
    let doc = Document::parse(info)?;
    let ratio = doc.field(doc.unique("save_container")?, "info_explored_ratio")?;
    if !(ratio.eq_ignore_ascii_case("&3f800000") || ratio.parse::<f32>() == Ok(1.0))
        || dependencies(info)? != dependencies(target_info)?
    {
        return Err(MISMATCH.into());
    }
    let ids = items(game)?.0;
    if ids.is_empty() {
        return Err(INVALID.into());
    }
    Ok(ids)
}

pub(super) fn merge(
    game: &str,
    info: &str,
    source: &[u64],
) -> Result<(String, String, usize, usize), String> {
    let (ids, span, pos) = items(game)?;
    let before = ids.len();
    let mut seen: HashSet<_> = ids.into_iter().collect();
    let mut extra = String::new();
    let mut total = before;
    let eol = if game[..pos].ends_with("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    for &id in source {
        if seen.insert(id) {
            if total >= LIMIT {
                return Err(INVALID.into());
            }
            write!(extra, " discovered_items[{total}]: {id}{eol}").unwrap();
            total += 1;
        }
    }
    if total == before {
        return Err("map_discovery.unchanged".into());
    }
    let mut updated = game.to_owned();
    updated.insert_str(pos, &extra);
    updated.replace_range(span, &total.to_string());
    let doc = Document::parse(info)?;
    let unit = doc.unique("save_container")?;
    let updated_info = doc.patch(unit, "info_explored_ratio", "&3f800000")?;
    if items(&updated)?.0.len() != total {
        return Err(INVALID.into());
    }
    Ok((updated, updated_info, before, total))
}

#[cfg(test)]
mod tests {
    use super::*;
    const GAME: &str = "SiiNunit\n{\neconomy : _e {\n discovered_items: 1\n discovered_items[0]: 77\n money: 50\n}\n}\n";
    const INFO: &str = "SiiNunit\n{\nsave_container : _i {\n dependencies: 1\n dependencies[0]: \"dlc|eut2_east|East\"\n info_explored_ratio: 1\n}\n}\n";
    #[test]
    fn preserves_ids_and_layout() {
        let (out, meta, b, t) =
            merge(&GAME.replace('\n', "\r\n"), INFO, &[77, u64::MAX, 123, 123]).unwrap();
        assert_eq!((b, t), (1, 3));
        assert!(out.contains("discovered_items[2]: 123\r\n money: 50"));
        assert!(meta.contains("&3f800000"));
        assert_eq!(items(&out).unwrap().0, vec![77, u64::MAX, 123]);
        assert!(merge(&out, INFO, &[123]).is_err());
    }
    #[test]
    fn empty_save() {
        let g = GAME.replace("1\n discovered_items[0]: 77", "0");
        assert_eq!(items(&merge(&g, INFO, &[9]).unwrap().0).unwrap().0, vec![9]);
    }
    #[test]
    fn rejects_inconsistent_arrays() {
        for g in [
            GAME.replace("[0]", "[1]"),
            GAME.replace("items: 1", "items: 0"),
            GAME.replace("77", "bad"),
        ] {
            assert!(merge(&g, INFO, &[99]).is_err());
        }
    }
    #[test]
    fn donor_requires_full_ratio_and_same_dependencies() {
        assert_eq!(donor(GAME, INFO, INFO).unwrap(), vec![77]);
        assert!(donor(GAME, &INFO.replace("ratio: 1", "ratio: 0.9"), INFO).is_err());
        assert!(donor(GAME, INFO, &INFO.replace("east", "north")).is_err());
    }
    #[test]
    fn catalogue_filters_and_checks_bounds() {
        let mut data = b"E2MI\x01\x00\x03\x00\x00\x00".to_vec();
        for (uid, kind, guard) in [(7u64, 3, 0), (8, 4, 1), (9, 42, 2)] {
            data.extend(uid.to_le_bytes());
            data.extend([kind, guard, 0]);
        }
        assert_eq!(catalogue(&data, INFO).unwrap(), vec![7, 8]);
        data[19] = 99;
        assert!(catalogue(&data, INFO).is_err());
        data.pop();
        assert!(catalogue(&data, INFO).is_err());
    }
}
