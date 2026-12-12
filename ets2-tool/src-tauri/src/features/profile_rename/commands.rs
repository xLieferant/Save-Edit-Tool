use crate::dev_log;
use crate::features::profile_clone::logic::{change_profile_name_in_sii, validate_name};
use crate::shared::current_profile::require_current_profile;
use crate::shared::decrypt::decrypt_if_needed;
use crate::shared::hex_float::text_to_hex;
use crate::state::AppProfileState;
use std::fs;
use std::io::Write;
use std::path::Path;
use tauri::command;

#[command]
pub fn profile_rename(
    new_name: String,
    profile_state: tauri::State<'_, AppProfileState>,
) -> Result<String, String> {
    // 1. Get current profile path
    let profile_path_str = require_current_profile(profile_state.clone())?;
    let profile_path = Path::new(&profile_path_str);

    if !profile_path.exists() {
        return Err("Profilpfad existiert nicht".into());
    }

    dev_log!("Starte Profil-Umbenennung für: {}", profile_path.display());

    // 2. Find profile.sii
    let profile_sii = profile_path.join("profile.sii");
    if !profile_sii.exists() {
        return Err("profile.sii nicht gefunden".into());
    }

    validate_name(&new_name)?;
    let parent = profile_path.parent().ok_or("Kein Elternordner gefunden")?;
    let target = parent.join(text_to_hex(&new_name));
    check_target(profile_path, &target)?;
    let content = decrypt_if_needed(&profile_sii)?;
    let updated = change_profile_name_in_sii(&content, &new_name)?;
    let mut current = profile_state
        .current_profile
        .lock()
        .map_err(|_| "Profilstatus gesperrt")?;
    if current.as_deref() != Some(profile_path_str.as_str()) {
        return Err("Profil wurde inzwischen gewechselt".into());
    }
    commit_profile(profile_path, &target, updated.as_bytes())?;
    let path = target.to_string_lossy().to_string();
    *current = Some(path.clone());
    Ok(path)
}

fn check_target(source: &Path, target: &Path) -> Result<(), String> {
    if source != target && target.try_exists().map_err(|e| e.to_string())? {
        return Err("Ein Profilordner mit diesem Namen existiert bereits.".into());
    }
    Ok(())
}

fn commit_profile(source: &Path, target: &Path, data: &[u8]) -> Result<(), String> {
    check_target(source, target)?;
    let temp = format!(".profile-{}.tmp", uuid::Uuid::new_v4());
    let staged = source.join(&temp);
    let mut file = fs::File::options()
        .write(true)
        .create_new(true)
        .open(&staged)
        .map_err(|e| e.to_string())?;
    let result = file.write_all(data).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = result {
        let _ = fs::remove_file(&staged);
        return Err(e.to_string());
    }
    let moved = source != target;
    if moved {
        if let Err(e) = fs::rename(source, target) {
            let _ = fs::remove_file(&staged);
            return Err(format!("Fehler beim Umbenennen des Ordners: {e}"));
        }
    }
    let staged = target.join(temp);
    if let Err(e) = fs::rename(&staged, target.join("profile.sii")) {
        let _ = fs::remove_file(staged);
        if moved {
            if let Err(rollback) = fs::rename(target, source) {
                return Err(format!(
                    "Speichern fehlgeschlagen: {e}. Rückgabe fehlgeschlagen: {rollback}. Original unter {}",
                    target.display()
                ));
            }
        }
        return Err(format!("Fehler beim Speichern von profile.sii: {e}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_moves_preserve_original_bytes() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let src = root.join("41");
        let dst = root.join("42");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir(&dst).unwrap();
        fs::write(src.join("profile.sii"), [255, 0, 1]).unwrap();
        for target in [&dst, &root.join("missing/43")] {
            assert!(commit_profile(&src, target, b"new").is_err());
            assert_eq!(fs::read(src.join("profile.sii")).unwrap(), [255, 0, 1]);
            assert_eq!(fs::read_dir(&src).unwrap().count(), 1);
        }
        fs::remove_dir(&dst).unwrap();
        commit_profile(&src, &dst, b"new").unwrap();
        assert_eq!(fs::read(dst.join("profile.sii")).unwrap(), b"new");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_replacement_restores_directory() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let src = root.join("41");
        let dst = root.join("42");
        fs::create_dir_all(src.join("profile.sii")).unwrap();
        assert!(commit_profile(&src, &dst, b"new").is_err());
        assert!(src.join("profile.sii").is_dir());
        assert!(!dst.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
