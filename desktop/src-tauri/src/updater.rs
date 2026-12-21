//! Mise à jour automatique au lancement.
//! Le site publie /desktop/version.json ; si une version plus récente existe,
//! on télécharge le nouvel exe, on vérifie son empreinte, on remplace l'ancien et on relance.

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf, process::Command};

#[derive(Deserialize)]
struct Latest {
    version: String,
    exe: String,
    sha256: String,
}

fn parse(v: &str) -> Vec<u64> {
    v.trim_start_matches('v').split('.').map(|p| p.parse().unwrap_or(0)).collect()
}

fn newer(remote: &str, local: &str) -> bool {
    parse(remote) > parse(local)
}

/// Supprime l'ancien exe laissé par une mise à jour précédente.
pub fn cleanup() {
    if let Ok(exe) = env::current_exe() {
        let _ = fs::remove_file(exe.with_extension("exe.old"));
        let _ = fs::remove_file(exe.with_extension("exe.new"));
    }
}

/// Renvoie true si une mise à jour a été installée et que la nouvelle version a été lancée.
pub fn check_and_update(site: &str) -> Result<bool, Box<dyn std::error::Error>> {
    let text = ureq::get(&format!("{site}/desktop/version.json"))
        .call()?
        .body_mut()
        .read_to_string()?;
    let latest: Latest = serde_json::from_str(&text)?;
    if !newer(&latest.version, env!("CARGO_PKG_VERSION")) {
        return Ok(false);
    }

    let url = if latest.exe.starts_with("http") { latest.exe.clone() } else { format!("{site}{}", latest.exe) };
    let bytes = ureq::get(&url)
        .call()?
        .body_mut()
        .with_config()
        .limit(100 * 1024 * 1024)
        .read_to_vec()?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    if !hash.eq_ignore_ascii_case(latest.sha256.trim()) {
        return Err("empreinte de la mise à jour invalide".into());
    }

    let exe: PathBuf = env::current_exe()?;
    let new_path = exe.with_extension("exe.new");
    let old_path = exe.with_extension("exe.old");
    fs::write(&new_path, &bytes)?;
    let _ = fs::remove_file(&old_path);
    // Windows permet de renommer un exe en cours d'exécution
    fs::rename(&exe, &old_path)?;
    if let Err(e) = fs::rename(&new_path, &exe) {
        let _ = fs::rename(&old_path, &exe);
        return Err(e.into());
    }
    Command::new(&exe).arg("--after-update").spawn()?;
    Ok(true)
}
