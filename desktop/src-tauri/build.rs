fn main() {
    // Déclarer la commande permet de l'autoriser pour le site dans capabilities/remote.json
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["discord_presence"])),
    )
    .expect("échec de tauri-build");
}
