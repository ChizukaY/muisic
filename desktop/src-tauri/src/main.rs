// Pas de fenêtre de console sous Windows en version finale
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod discord;
mod updater;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const SITE: &str = "https://muisic-kohl.vercel.app";

// Arguments passés à WebView2 pour limiter la mémoire :
// pas de processus GPU, un seul processus de rendu, pas de services en arrière-plan inutiles.
// Et pour la télécommande du téléphone : la musique peut démarrer sans clic préalable sur le PC,
// et la page reste réactive quand la fenêtre est cachée.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,AutofillServerCommunication,MediaRouter,OptimizationHints,SpareRendererForSitePerProcess \
--disable-gpu --disable-gpu-compositing --renderer-process-limit=1 --disable-background-networking \
--disable-component-update --disable-extensions --disable-sync --no-default-browser-check \
--autoplay-policy=no-user-gesture-required --disable-background-timer-throttling --disable-renderer-backgrounding \
--js-flags=--max-old-space-size=96";

/// Demande à WebView2 de libérer le plus de mémoire possible quand la fenêtre est cachée.
#[cfg(windows)]
fn set_low_memory(window: &WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;
    let _ = window.with_webview(move |webview| unsafe {
        if let Ok(core) = webview.controller().CoreWebView2() {
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let level = if low {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                };
                let _ = core19.SetMemoryUsageTargetLevel(level);
            }
        }
    });
}

#[cfg(not(windows))]
fn set_low_memory(_window: &WebviewWindow, _low: bool) {}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        set_low_memory(&w, false);
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn hide_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
        set_low_memory(&w, true);
    }
}

fn toggle_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            hide_main(app);
        } else {
            show_main(app);
        }
    }
}

/// Appelée par la page à chaque changement de lecture ; sans son, efface le statut
#[tauri::command]
fn discord_presence(presence: tauri::State<discord::Presence>, track: Option<discord::Track>) {
    presence.set(track);
}

fn main() {
    // Après une mise à jour, laisse l'ancienne version se fermer avant de démarrer
    if std::env::args().any(|a| a == "--after-update") {
        std::thread::sleep(std::time::Duration::from_millis(1500));
    }
    updater::cleanup();

    tauri::Builder::default()
        // Relancer Mewzic ramène simplement la fenêtre déjà ouverte
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .manage(discord::Presence::start())
        .invoke_handler(tauri::generate_handler![discord_presence])
        .setup(|app| {
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(SITE.parse().unwrap()))
                .title("Mewzic")
                .inner_size(480.0, 860.0)
                .min_inner_size(360.0, 560.0)
                .decorations(false)
                .shadow(true)
                .background_color(tauri::window::Color(10, 22, 36, 255))
                .additional_browser_args(BROWSER_ARGS)
                .initialization_script(include_str!("titlebar.js"))
                .build()?;

            // Fermer = continuer en arrière-plan (la musique continue)
            let handle = app.handle().clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    hide_main(&handle);
                }
            });

            // Icône près de l'horloge
            let show = MenuItem::with_id(app, "show", "Afficher Mewzic", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quitter", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            TrayIconBuilder::with_id("muisic")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Mewzic")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main(tray.app_handle());
                    }
                })
                .build(app)?;

            // Vérifie les mises à jour en arrière-plan, sans bloquer l'ouverture
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Ok(true) = updater::check_and_update(SITE) {
                    handle.exit(0);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("impossible de lancer Mewzic");
}
