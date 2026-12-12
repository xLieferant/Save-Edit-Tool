use crate::models::clone_profiles_info::CloneOptions;
use crate::shared::{decrypt::decrypt_if_needed, hex_float};
use regex::Regex;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;
use zip::CompressionMethod;
use zip::{ZipWriter, write::FileOptions};

/// Hauptlogik
pub fn clone_profile(
    source: &Path,
    new_name: &str,
    options: CloneOptions,
) -> Result<PathBuf, String> {
    validate_name(new_name)?;
    if !source.exists() {
        return Err("Quellprofil existiert nicht".to_string());
    }

    let parent = source
        .parent()
        .ok_or("Kein Parent-Verzeichnis".to_string())?;
    let new_hex = hex_float::text_to_hex(new_name);
    let target_dir = parent.join(&new_hex);

    if target_dir.exists() {
        return Err("Zielprofil existiert bereits".to_string());
    }

    // 1. ZIP-Backup
    if options.backup {
        create_zip_backup(source, parent)?;
    }

    // 2. Profilname aus profile.sii lesen und neuen Inhalt vorbereiten
    let source_profile_sii = source.join("profile.sii");
    if !source_profile_sii.exists() {
        return Err("profile.sii nicht gefunden".to_string());
    }

    let decrypted = decrypt_if_needed(&source_profile_sii).map_err(|e| e.to_string())?;
    let updated_profile_sii = change_profile_name_in_sii(&decrypted, new_name)?;

    // 3. Profil kopieren und profile.sii aktualisieren
    if let Err(e) = copy_dir_recursive(source, &target_dir) {
        let _ = fs::remove_dir_all(&target_dir);
        return Err(e);
    }

    let target_profile_sii = target_dir.join("profile.sii");
    if !target_profile_sii.exists() {
        let _ = fs::remove_dir_all(&target_dir);
        return Err("profile.sii nicht gefunden".to_string());
    }

    if let Err(e) = fs::write(&target_profile_sii, updated_profile_sii) {
        let _ = fs::remove_dir_all(&target_dir);
        return Err(e.to_string());
    }

    Ok(target_dir)
}

fn create_zip_backup(source: &Path, parent: &Path) -> Result<(), String> {
    let backup_root = parent.join("Save Edit Tool Profile Backups");
    fs::create_dir_all(&backup_root).map_err(|e| e.to_string())?;

    let profile_name = source.file_name().unwrap().to_string_lossy();
    let timestamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S");
    let zip_path = backup_root.join(format!(
        "{}_{}_{}.zip",
        profile_name,
        timestamp,
        uuid::Uuid::new_v4()
    ));

    let file = File::options()
        .write(true)
        .create_new(true)
        .open(zip_path)
        .map_err(|e| e.to_string())?;
    let mut zip = ZipWriter::new(file);
    let options: FileOptions<()> =
        FileOptions::default().compression_method(CompressionMethod::Deflated);

    for entry in WalkDir::new(source) {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let name = path
            .strip_prefix(source)
            .map_err(|e| e.to_string())?
            .to_string_lossy();

        if path.is_file() {
            zip.start_file(name, options).map_err(|e| e.to_string())?;
            let data = fs::read(path).map_err(|e| e.to_string())?;
            zip.write_all(&data).map_err(|e| e.to_string())?;
        }
    }

    zip.finish().map_err(|e| e.to_string())?;
    Ok(())
}

/// Rekursives Kopieren
fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    for entry in WalkDir::new(src) {
        let entry = entry.map_err(|e| e.to_string())?;
        let rel = entry.path().strip_prefix(src).map_err(|e| e.to_string())?;
        let dest = dst.join(rel);

        if entry.file_type().is_dir() {
            fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
        } else {
            fs::copy(entry.path(), &dest).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub(crate) fn validate_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '"' | '\\'))
    {
        return Err("Ungültiger Profilname".into());
    }
    Ok(())
}

pub(crate) fn change_profile_name_in_sii(content: &str, new_name: &str) -> Result<String, String> {
    validate_name(new_name)?;
    let re = Regex::new(r#"(?m)^[ \t]*profile_name[ \t]*:[ \t]*("(?:\\.|[^"\\\r\n])*"|[^\s"]+)"#)
        .map_err(|e| e.to_string())?;
    let mut matches = re.captures_iter(content);
    let value = matches
        .next()
        .and_then(|c| c.get(1))
        .ok_or("Profilname konnte nicht gelesen werden")?;
    if matches.next().is_some() {
        return Err("Mehrere Profilnamen gefunden".into());
    }
    let mut output = content.to_owned();
    output.replace_range(value.range(), &format!("\"{new_name}\""));
    Ok(output)
}

#[cfg(test)]
mod profile_tests {
    use super::*;
    #[test]
    fn preserve_layout_and_reject_invalid_names() {
        for ending in ["", "\n", "\r\n"] {
            let input = format!("  profile_name : \"Old Name\"  # test{ending}");
            assert_eq!(
                change_profile_name_in_sii(&input, "Köln").unwrap(),
                input.replace("Old Name", "Köln")
            );
        }
        for name in [" ", "a\"b", "a\\b", "a\nb"] {
            assert!(validate_name(name).is_err());
        }
    }
    #[test]
    fn separate_backups() {
        let parent = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let source = parent.join("41");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("profile.sii"), "test").unwrap();
        for _ in 0..2 {
            create_zip_backup(&source, &parent).unwrap();
        }
        let files = fs::read_dir(parent.join("Save Edit Tool Profile Backups"))
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(files.len(), 2);
        for file in files {
            let mut zip = zip::ZipArchive::new(File::open(file.unwrap().path()).unwrap()).unwrap();
            assert_eq!(zip.by_name("profile.sii").unwrap().size(), 4);
        }
        fs::remove_dir_all(parent).unwrap();
    }
}
