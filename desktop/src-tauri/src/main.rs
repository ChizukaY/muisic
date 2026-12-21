// Pas de fenêtre de console sous Windows en version finale
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("impossible de lancer Muisic");
}
