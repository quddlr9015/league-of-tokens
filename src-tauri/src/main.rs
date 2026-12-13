// League of Tokens for macOS, Windows and Linux: the panel (panel/) in a window that opens from the menu bar (macOS)
// or the system tray (Windows, Linux), with the worker (worker.rs) reading the AI tools' logs behind it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod api;
mod limits;
mod resources;
mod store;
mod texts;
mod worker;

use serde_json::{json, Value};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Rect, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use worker::Worker;

/// The window's first size; dragging its edges changes it, and the size it had when it last hid is kept.
const WINDOW_WIDTH: f64 = 400.0;
const WINDOW_HEIGHT: f64 = 800.0;
/// The first height before the Usage tab showed subscription limits; a window still at it takes the new one.
const OLD_WINDOW_HEIGHT: f64 = 640.0;
const MIN_WIDTH: f64 = 360.0;
const MAX_WIDTH: f64 = 720.0;
const MIN_HEIGHT: f64 = 480.0;
const WINDOW_SIZE_KEY: &str = "window-size";
/// Set once the app turned open at login on by itself (from 1.7.3, for new and existing installs alike), so turning it
/// off in the tray menu lasts.
const LOGIN_ITEM_SET_KEY: &str = "open-at-login-set";
const UPDATE_CHECK: Duration = Duration::from_secs(6 * 60 * 60);
/// Opening the window checks for an update too, at most this often.
const OPEN_CHECK: Duration = Duration::from_secs(15 * 60);
/// A click on the tray icon that hid the window by taking its focus should not open it again.
const REOPEN_GUARD: Duration = Duration::from_millis(300);

/// What the tray, the window and the updater share.
#[derive(Default)]
struct Shell {
    /// The menu bar text; Linux trays show no tooltip, so it heads the tray menu there.
    tray_text: Mutex<Option<String>>,
    hidden_at: Mutex<Option<Instant>>,
    update: Mutex<Updates>,
    /// Set while the folder picker is open, so the window it takes focus from stays open.
    picking: Mutex<bool>,
}

#[derive(Default)]
struct Updates {
    /// A downloaded update, ready to install.
    ready: Option<(Update, Vec<u8>)>,
    /// Whether the server asks this version to update now, and to install it by itself while the window is closed.
    required: bool,
    forced: bool,
    last_check: Option<Instant>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn worker(app: &AppHandle) -> Arc<Worker> {
    app.state::<Arc<Worker>>().inner().clone()
}

#[tauri::command]
async fn plugin_request(app: AppHandle, name: String, input: Option<Value>) -> Result<Value, String> {
    let worker = worker(&app);
    tauri::async_runtime::spawn_blocking(move || worker.handle(&name, input.unwrap_or(Value::Null))).await.map_err(|failure| failure.to_string())?
}

#[tauri::command]
fn storage_get(app: AppHandle, key: String) -> Value {
    worker(&app).storage.get(&key)
}

#[tauri::command]
fn storage_set(app: AppHandle, key: String, value: Value) {
    // The panel's preferences (skin, theme, language) are shared by the popup and the settings window, so a change in
    // one reaches the other.
    if key == PREFS_KEY {
        let _ = app.emit("plugin-event", json!({ "name": "prefs.changed", "payload": value }));
    }
    worker(&app).storage.set(&key, value)
}

const PREFS_KEY: &str = "panel-prefs";
const SETTINGS_WIDTH: f64 = 880.0;
const SETTINGS_HEIGHT: f64 = 640.0;

/// Shows the settings window, making it the first time: a normal window with a sidebar of sections, apart from the popup.
#[tauri::command]
fn open_settings(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.unminimize();
        let _ = window.show();
        return window.set_focus().map_err(|failure| failure.to_string());
    }
    // The popup goes away first, as it would on losing focus to the new window.
    hide_popup(&app);
    let window = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App("index.html?window=settings".into()))
        .title("Token Monster")
        .inner_size(SETTINGS_WIDTH, SETTINGS_HEIGHT)
        .min_inner_size(720.0, 520.0)
        .center()
        .build()
        .map_err(|failure| failure.to_string())?;
    window.set_focus().map_err(|failure| failure.to_string())
}

#[tauri::command]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Ok(());
    }
    app.opener().open_url(url, None::<&str>).map_err(|failure| failure.to_string())
}

/// The downloaded update the panel shows, with a restart button, or null.
#[tauri::command]
fn app_update(app: AppHandle) -> Value {
    let shell = app.state::<Shell>();
    let updates = locked(&shell.update);
    match &updates.ready {
        Some((update, _)) => json!({ "version": update.version, "required": updates.required }),
        None => Value::Null,
    }
}

#[tauri::command]
fn app_restart(app: AppHandle) {
    install_update(&app, true);
}

/// One subscription's menu bar item: its text (None: the logo alone), how much of the limit is used, whether it is past
/// the warning (its logo turns red), and whether it shows at all.
pub struct TrayLimit {
    pub service: String,
    pub title: Option<String>,
    pub used: f64,
    pub hot: bool,
    pub shown: bool,
}

/// How the subscriptions' items look: logos in colour or one colour, "small", "medium" or "large", and with a usage bar;
/// and whether the app's own monster shows beside them (app_icon).
pub struct TrayLook {
    pub color: bool,
    pub size: String,
    pub bar: bool,
    pub app_icon: bool,
}

/// The services' logos, at twice their size in points for high-DPI screens: 12, 14 and 18 points.
fn tray_logo(service: &str, color: bool, size: &str) -> &'static [u8] {
    macro_rules! logos {
        ($($service:literal),*) => {
            match (service, color, size) {
                $(
                    ($service, true, "small") => include_bytes!(concat!("../../app/tray/", $service, "-color-24.png")),
                    ($service, true, "large") => include_bytes!(concat!("../../app/tray/", $service, "-color-36.png")),
                    ($service, true, _) => include_bytes!(concat!("../../app/tray/", $service, "-color-28.png")),
                    ($service, false, "small") => include_bytes!(concat!("../../app/tray/", $service, "-mono-24.png")),
                    ($service, false, "large") => include_bytes!(concat!("../../app/tray/", $service, "-mono-36.png")),
                    ($service, false, _) => include_bytes!(concat!("../../app/tray/", $service, "-mono-28.png")),
                )*
                _ => &[],
            }
        };
    }
    logos!("claude", "codex", "antigravity")
}

const WARN_RED: [u8; 3] = [0xFF, 0x45, 0x3A];
/// Tauri hands the tray a picture at one pixel per point, and the menu bar fits it to 22 points high: a picture 44 pixels
/// high is drawn at half size, so a logo of 2n pixels drawn in its middle shows n points high and stays sharp.
const TRAY_PIXELS: u32 = 44;
/// A usage bar beside a logo: its width, height and the gap before it, in pixels at twice the points.
const BAR_WIDTH: u32 = 44;
const BAR_HEIGHT: u32 = 8;
const BAR_GAP: u32 = 6;

/// A subscription's menu bar picture and whether macOS should tint it to the menu bar (a template). A one-colour logo is
/// a black template; red past the warning, as a template cannot be red. With a bar, the bar is drawn beside the logo:
/// a grey track and a fill as long as the limit is used, in the template's black, or blue (red past the warning) in colour.
fn tray_picture(item: &TrayLimit, look: &TrayLook) -> Option<(tauri::image::Image<'static>, bool)> {
    let logo = tauri::image::Image::from_bytes(tray_logo(&item.service, look.color, &look.size)).ok()?;
    let (width, height) = (logo.width(), logo.height());
    let mut pixels = logo.rgba().to_vec();
    // OpenAI's logo is black in colour too, so it is always a template unless red.
    let black_logo = !look.color || item.service == "codex";
    if item.hot {
        for pixel in pixels.chunks_exact_mut(4) {
            pixel[..3].copy_from_slice(&WARN_RED);
        }
    }
    let template = black_logo && !item.hot && !(look.bar && look.color);
    let canvas_width = width + if look.bar { BAR_GAP + BAR_WIDTH } else { 0 };
    let logo_top = (TRAY_PIXELS - height.min(TRAY_PIXELS)) / 2;
    let mut canvas = vec![0u8; (canvas_width * TRAY_PIXELS * 4) as usize];
    for row in 0..height.min(TRAY_PIXELS) {
        let from = (row * width * 4) as usize;
        let to = ((row + logo_top) * canvas_width * 4) as usize;
        canvas[to..to + (width * 4) as usize].copy_from_slice(&pixels[from..from + (width * 4) as usize]);
    }
    if !look.bar {
        return Some((tauri::image::Image::new_owned(canvas, canvas_width, TRAY_PIXELS), template));
    }
    let filled = ((item.used.clamp(0.0, 100.0) / 100.0) * BAR_WIDTH as f64).round() as u32;
    let fill_color: [u8; 4] = match (template, item.hot) {
        (true, _) => [0, 0, 0, 255],
        (false, true) => [WARN_RED[0], WARN_RED[1], WARN_RED[2], 255],
        (false, false) => [0x5B, 0x8D, 0xEF, 255],
    };
    let top = (TRAY_PIXELS - BAR_HEIGHT) / 2;
    for row in top..top + BAR_HEIGHT {
        for column in 0..BAR_WIDTH {
            // Rounded ends: the corner pixels stay clear.
            let edge = column.min(BAR_WIDTH - 1 - column);
            let corner = (row == top || row == top + BAR_HEIGHT - 1) && edge == 0;
            if corner {
                continue;
            }
            let at = ((row * canvas_width + width + BAR_GAP + column) * 4) as usize;
            let color = if column < filled { fill_color } else { [128, 128, 128, 110] };
            canvas[at..at + 4].copy_from_slice(&color);
        }
    }
    Some((tauri::image::Image::new_owned(canvas, canvas_width, TRAY_PIXELS), template))
}

/// Shows or hides a menu bar item without taking it out. Folding it to zero width instead leaves a gap, as the menu bar
/// still spaces the empty item. Showing an item, even one already shown, places it anew: where macOS remembered it,
/// else leftmost (set_tray_status shows only the leftmost of the app's items again). So visibility is only set when it
/// changes.
#[cfg(target_os = "macos")]
fn fold_tray_item(tray: &tauri::tray::TrayIcon, shown: bool) {
    let _ = tray.with_inner_tray_icon(move |inner| {
        if let Some(item) = inner.ns_status_item() {
            if item.isVisible() != shown {
                item.setVisible(shown);
            }
        }
    });
}
#[cfg(not(target_os = "macos"))]
fn fold_tray_item(tray: &tauri::tray::TrayIcon, shown: bool) {
    let _ = tray.set_visible(shown);
}

/// The worker's status becomes the menu bar text (macOS), the tray tooltip, and the first tray menu line (Linux).
/// On macOS the subscriptions show in places made left of the app's item at start (create_tray), their pictures redrawn
/// for each status (tray_picture). The shown subscriptions take the rightmost places, in order, and the places left of
/// them are hidden (fold_tray_item): a place shown again is then the leftmost of the app's items, which is where macOS
/// puts an item it has no remembered place for. The app's item is never hidden: without its monster it shows the last
/// subscription.
pub fn set_tray_status(app: &AppHandle, text: &str, limits: &[TrayLimit], look: &TrayLook, tooltip: &str) {
    let Some(tray) = app.tray_by_id("main") else { return };
    if cfg!(target_os = "macos") {
        let mut shown: Vec<&TrayLimit> = limits.iter().filter(|item| item.shown).collect();
        // The app's own monster follows the logos' look: in colour, or a one-colour template macOS tints. It can be left
        // out while subscriptions show (each of them opens the window too); the app's item then shows the last one.
        let last = if look.app_icon { None } else { shown.pop() };
        let picture = match last {
            Some(item) => tray_picture(item, look),
            None => {
                let monster = if look.color { &include_bytes!("../../app/tray@2x.png")[..] } else { &include_bytes!("../../app/tray-mono@2x.png")[..] };
                tauri::image::Image::from_bytes(monster).ok().map(|picture| (picture, !look.color))
            }
        };
        if let Some((picture, template)) = picture {
            let _ = if template { tray.set_icon_templated(Some(picture)) } else { tray.set_icon(Some(picture)) };
        }
        let words: Vec<&str> = last.and_then(|item| item.title.as_deref()).into_iter().chain(Some(text)).filter(|word| !word.is_empty()).collect();
        let _ = tray.set_title((!words.is_empty()).then(|| format!(" {}", words.join(" "))));
        let first_shown = limits::SERVICES.len() - shown.len();
        for place in (0..limits::SERVICES.len()).rev() {
            let Some(tray_item) = app.tray_by_id(&format!("limit-{place}")) else { continue };
            let Some(item) = place.checked_sub(first_shown).and_then(|index| shown.get(index)) else {
                fold_tray_item(&tray_item, false);
                continue;
            };
            if let Some((picture, template)) = tray_picture(item, look) {
                let _ = if template { tray_item.set_icon_templated(Some(picture)) } else { tray_item.set_icon(Some(picture)) };
            }
            let _ = tray_item.set_title(item.title.as_ref().map(|title| format!(" {title}")));
            fold_tray_item(&tray_item, true);
            let _ = tray_item.set_tooltip(Some(tooltip));
        }
    }
    let _ = tray.set_tooltip(Some(tooltip));
    if cfg!(target_os = "linux") {
        let shown = limits.iter().filter(|item| item.shown).filter_map(|item| Some(format!("{} {}", limits::name(&item.service), item.title.as_ref()?)));
        let line: Vec<String> = shown.chain((!text.is_empty()).then(|| text.to_string())).collect();
        *locked(&app.state::<Shell>().tray_text) = Some(line.join(" · "));
        refresh_tray_menu(app);
    }
}

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let shell = app.state::<Shell>();
    let menu = Menu::new(app)?;
    if let Some(text) = locked(&shell.tray_text).clone() {
        menu.append(&MenuItem::with_id(app, "status", text, false, None::<&str>)?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    if let Some((update, _)) = &locked(&shell.update).ready {
        menu.append(&MenuItem::with_id(app, "update", format!("Restart to update to {}", update.version), true, None::<&str>)?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&MenuItem::with_id(app, "open", "Open Token Monster", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "refresh", "Refresh usage", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "reset-size", "Reset window size", true, None::<&str>)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&CheckMenuItem::with_id(app, "login", "Open at login", true, opens_at_login(app), None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?)?;
    Ok(menu)
}

fn refresh_tray_menu(app: &AppHandle) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("main"), tray_menu(app)) {
        let _ = tray.set_menu(Some(menu));
    }
}

/// Open at login: a Run entry for this Windows user, the app's login item on macOS (the one the Electron versions
/// registered too, so the setting carries over), and an autostart file on Linux.
fn login_item(app: &AppHandle) -> Option<auto_launch::AutoLaunch> {
    let program = std::env::current_exe().ok()?;
    // An AppImage runs from a temporary mount, so autostart starts the AppImage file itself.
    #[cfg(target_os = "linux")]
    let program = app.env().appimage.map(std::path::PathBuf::from).unwrap_or(program);
    #[cfg(not(target_os = "linux"))]
    let _ = app;
    auto_launch::AutoLaunchBuilder::new()
        .set_app_name("League of Tokens")
        .set_app_path(&program.to_string_lossy())
        .set_macos_launch_mode(auto_launch::MacOSLaunchMode::SMAppService)
        .set_windows_enable_mode(auto_launch::WindowsEnableMode::CurrentUser)
        .build()
        .ok()
}

fn opens_at_login(app: &AppHandle) -> bool {
    login_item(app).and_then(|item| item.is_enabled().ok()).unwrap_or(false)
}

fn on_menu(app: &AppHandle, id: &str) {
    match id {
        "open" => toggle_popup(app, None),
        "settings" => {
            let _ = open_settings(app.clone());
        }
        "refresh" => refresh_in_background(app),
        "reset-size" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_size(LogicalSize::new(WINDOW_WIDTH, WINDOW_HEIGHT));
            }
        }
        "login" => {
            if let Some(item) = login_item(app) {
                let _ = if opens_at_login(app) { item.disable() } else { item.enable() };
            }
        }
        "update" => install_update(app, true),
        // A downloaded update installs when the app quits.
        "quit" => {
            install_update(app, false);
            app.exit(0);
        }
        _ => {}
    }
}

fn refresh_in_background(app: &AppHandle) {
    let worker = worker(app);
    thread::spawn(move || {
        worker.sync();
    });
}

fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    // The app's monster in colour, at twice the menu bar's size for high-DPI screens; on macOS set_tray_status switches
    // it to the one-colour template when the logos are one colour.
    let icon = tauri::image::Image::from_bytes(include_bytes!("../../app/tray@2x.png"))?;
    // macOS remembers where each menu bar item was by its name; the app's items take new names, so places remembered
    // in the wrong order (1.9.2 hid and showed them by subscription) are not used again.
    TrayIconBuilder::with_id("main")
        .autosave_name("token-monster-slot-main")
        .icon(icon)
        .tooltip("Token Monster")
        .menu(&tray_menu(app)?)
        // Most Linux trays (AppIndicator) send no clicks and open the menu instead; elsewhere a click opens the window.
        .show_menu_on_left_click(cfg!(target_os = "linux"))
        .on_menu_event(|app, event| on_menu(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. } = event {
                toggle_popup(tray.app_handle(), Some(rect));
            }
        })
        .build(app)?;
    // On macOS the subscriptions' limits have places of their own left of the app's item, made together now so they sit
    // side by side, and hidden while they have nothing to show (set_tray_status). macOS puts a new item leftmost, so the
    // last place is made first and the first place ends up leftmost.
    if cfg!(target_os = "macos") {
        for (place, service) in limits::SERVICES.iter().enumerate().rev() {
            // Its picture comes with the first status (set_tray_status).
            TrayIconBuilder::with_id(format!("limit-{place}"))
                .autosave_name(format!("token-monster-slot-{place}"))
                .icon(tauri::image::Image::from_bytes(tray_logo(service, false, "medium"))?)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. } = event {
                        toggle_popup(tray.app_handle(), Some(rect));
                    }
                })
                .build(app)?;
        }
    }
    Ok(())
}

fn create_popup(app: &AppHandle) -> tauri::Result<()> {
    let saved = worker(app).storage.get(WINDOW_SIZE_KEY);
    let (width, height) = match (saved[0].as_f64(), saved[1].as_f64()) {
        (Some(width), Some(height)) if height != OLD_WINDOW_HEIGHT => (width.clamp(MIN_WIDTH, MAX_WIDTH), height.max(MIN_HEIGHT)),
        (Some(width), Some(_)) => (width.clamp(MIN_WIDTH, MAX_WIDTH), WINDOW_HEIGHT),
        _ => (WINDOW_WIDTH, WINDOW_HEIGHT),
    };
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Token Monster")
        .inner_size(width, height)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .max_inner_size(MAX_WIDTH, 10_000.0)
        .visible(false)
        .decorations(false)
        .resizable(true)
        .maximizable(false)
        .minimizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .build()?;
    // A popover: it goes away when you click elsewhere.
    let app_handle = app.clone();
    window.on_window_event(move |event| {
        let picking = *locked(&app_handle.state::<Shell>().picking);
        if let (WindowEvent::Focused(false), false) = (event, picking) {
            hide_popup(&app_handle);
        }
    });
    Ok(())
}

/// Asks for a folder, attached to the window so it stays in front of it; None when the person cancels.
pub fn pick_folder(app: &AppHandle) -> Option<std::path::PathBuf> {
    use tauri_plugin_dialog::DialogExt;
    // The settings window, when it is open, is where folders are added.
    let window = app.get_webview_window("settings").filter(|window| window.is_visible().unwrap_or(false)).or_else(|| app.get_webview_window("main"))?;
    let shell = app.state::<Shell>();
    *locked(&shell.picking) = true;
    let picked = app.dialog().file().set_parent(&window).blocking_pick_folder();
    *locked(&shell.picking) = false;
    let _ = window.set_focus();
    picked.and_then(|folder| folder.into_path().ok())
}

fn hide_popup(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    if let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) {
        let size = size.to_logical::<f64>(scale);
        worker(app).storage.set(WINDOW_SIZE_KEY, json!([size.width, size.height]));
    }
    let _ = window.hide();
    *locked(&app.state::<Shell>().hidden_at) = Some(Instant::now());
    install_if_forced(app);
}

/// Opens the window under the menu bar icon (macOS) or above the tray icon (Windows), kept on screen.
/// Linux trays do not say where their icon is, so there it opens at the top right of the screen with the pointer.
fn toggle_popup(app: &AppHandle, icon: Option<Rect>) {
    let Some(window) = app.get_webview_window("main") else { return };
    if window.is_visible().unwrap_or(false) {
        hide_popup(app);
        return;
    }
    if locked(&app.state::<Shell>().hidden_at).is_some_and(|hidden| hidden.elapsed() < REOPEN_GUARD) {
        return;
    }
    place_popup(&window, icon);
    let _ = window.show();
    let _ = window.set_focus();
    refresh_in_background(app);
    let checked = locked(&app.state::<Shell>().update).last_check;
    if !cfg!(debug_assertions) && checked.is_none_or(|at| at.elapsed() > OPEN_CHECK) {
        let app = app.clone();
        thread::spawn(move || check_for_update(&app));
    }
}

/// The tray icon's place: from the click, else asked of the tray (opening the app again from Finder or the Start menu).
fn tray_rect(window: &WebviewWindow, clicked: Option<Rect>) -> Option<Rect> {
    clicked.or_else(|| window.app_handle().tray_by_id("main").and_then(|tray| tray.rect().ok().flatten()))
}

/// macOS lays screens out in points, and the tray gives the icon's place in pixels of the icon's screen; with screens of
/// different scales, pixels of one do not line up with another's, so the window is placed in points. The icon's screen
/// is the one where the icon, read at that screen's scale, falls inside the screen and in its menu bar.
#[cfg(target_os = "macos")]
fn place_popup(window: &WebviewWindow, clicked: Option<Rect>) -> Option<()> {
    use tauri::{LogicalPosition, Position, Size};
    const MENU_BAR_POINTS: f64 = 60.0;
    const MARGIN: f64 = 4.0;
    let pixels = |position: &Position| match position {
        Position::Physical(at) => (at.x as f64, at.y as f64),
        Position::Logical(at) => (at.x, at.y),
    };
    let monitors = window.available_monitors().ok()?;
    let icon = tray_rect(window, clicked).and_then(|rect| {
        let (x, y) = pixels(&rect.position);
        let (width, height) = match rect.size {
            Size::Physical(size) => (size.width as f64, size.height as f64),
            Size::Logical(size) => (size.width, size.height),
        };
        monitors.iter().find_map(|monitor| {
            let scale = monitor.scale_factor();
            let (left, top) = (monitor.position().x as f64 / scale, monitor.position().y as f64 / scale);
            let (right, bottom) = (left + monitor.size().width as f64 / scale, top + monitor.size().height as f64 / scale);
            // The icon's middle, as its edge can sit a point above the screen.
            let (middle_x, middle_y) = ((x + width / 2.0) / scale, (y + height / 2.0) / scale);
            let inside = middle_x >= left && middle_x < right && middle_y >= top && middle_y < bottom && middle_y - top < MENU_BAR_POINTS;
            let (icon_x, icon_y) = (x / scale, y / scale);
            inside.then(|| (monitor.clone(), icon_x, icon_y, width / scale, height / scale))
        })
    });
    let monitor = match &icon {
        Some((monitor, ..)) => monitor.clone(),
        None => window.primary_monitor().ok().flatten()?,
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (left, top) = (area.position.x as f64 / scale, area.position.y as f64 / scale);
    let (area_width, area_height) = (area.size.width as f64 / scale, area.size.height as f64 / scale);
    // A window made taller than this screen is shortened to fit it.
    let size = window.outer_size().ok()?.to_logical::<f64>(window.scale_factor().ok()?);
    let width = size.width;
    let height = size.height.min(area_height - 2.0 * MARGIN);
    let _ = window.set_size(LogicalSize::new(width, height));
    // Under the icon, or at the top right of the main screen when there is no icon to go by.
    let (x, y) = match icon {
        Some((_, icon_x, icon_y, icon_width, icon_height)) => (icon_x + icon_width / 2.0 - width / 2.0, icon_y + icon_height + MARGIN),
        None => (left + area_width, top),
    };
    let x = x.max(left + MARGIN).min(left + area_width - width - MARGIN);
    let y = y.max(top + MARGIN).min(top + area_height - height - MARGIN);
    window.set_position(LogicalPosition::new(x, y)).ok()
}

/// Windows places everything in one space of pixels across screens. Linux trays do not say where their icon is, so
/// there the window opens at the top right of the screen with the pointer.
#[cfg(not(target_os = "macos"))]
fn place_popup(window: &WebviewWindow, clicked: Option<Rect>) -> Option<()> {
    use tauri::{PhysicalPosition, PhysicalSize};
    let scale = window.scale_factor().ok()?;
    let icon = tray_rect(window, clicked).map(|rect| (rect.position.to_physical::<f64>(scale), rect.size.to_physical::<f64>(scale)));
    let point = match icon {
        Some((position, _)) => position,
        None => window.cursor_position().ok()?,
    };
    let monitor = window.monitor_from_point(point.x, point.y).ok().flatten().or_else(|| window.primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let (left, top) = (area.position.x as f64, area.position.y as f64);
    let (area_width, area_height) = (area.size.width as f64, area.size.height as f64);
    let margin = 4.0 * scale;
    // A window made taller than this screen is shortened to fit it.
    let size = window.outer_size().ok()?;
    let width = size.width as f64;
    let height = (size.height as f64).min(area_height - 2.0 * margin);
    let _ = window.set_size(PhysicalSize::new(width, height));
    let (mut x, mut y) = (left + area_width, top);
    if let Some((position, icon_size)) = icon {
        x = position.x + icon_size.width / 2.0 - width / 2.0;
        y = position.y - height - margin;
    }
    x = x.max(left + margin).min(left + area_width - width - margin);
    y = y.max(top + margin).min(top + area_height - height - margin);
    window.set_position(PhysicalPosition::new(x, y)).ok()
}

/// -1, 0 or 1 as version a ("x.y.z") is older than, the same as or newer than b.
fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parts = |version: &str| version.split('.').map(|part| part.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    parts(a).cmp(&parts(b))
}

/// Asks the server whether this version should update now; a failed ask changes nothing.
fn load_update_rule(app: &AppHandle) {
    let Ok(rule) = api::request("GET", "/v1/updates", None, None) else { return };
    let version = app.package_info().version.to_string();
    let required = rule["app"]["minimum"].as_str().is_some_and(|minimum| compare_versions(&version, minimum).is_lt());
    let shell = app.state::<Shell>();
    let mut updates = locked(&shell.update);
    updates.required = required;
    updates.forced = required && rule["app"]["force"] == true;
}

/// Looks for a newer release on GitHub and downloads it in the background. It installs when the app quits, from
/// Restart now in the panel or the tray menu, or by itself when the server forces it.
fn check_for_update(app: &AppHandle) {
    let shell = app.state::<Shell>();
    locked(&shell.update).last_check = Some(Instant::now());
    load_update_rule(app);
    let _ = app.emit("plugin-event", json!({ "name": "app.update", "payload": app_update(app.clone()) }));
    let Ok(updater) = app.updater() else { return };
    // A failed check (offline, or a release still being uploaded) is tried again at the next one.
    let Ok(Some(update)) = tauri::async_runtime::block_on(updater.check()) else { return };
    if locked(&shell.update).ready.as_ref().is_some_and(|(ready, _)| ready.version == update.version) {
        return;
    }
    let Ok(bytes) = tauri::async_runtime::block_on(update.download(|_, _| {}, || {})) else { return };
    let version = update.version.clone();
    locked(&shell.update).ready = Some((update, bytes));
    refresh_tray_menu(app);
    let _ = app.emit("plugin-event", json!({ "name": "app.update", "payload": app_update(app.clone()) }));
    let _ = app
        .notification()
        .builder()
        .title(format!("Token Monster {version} is ready"))
        .body("It installs when you quit. To install it now, choose Restart now in the window or Restart to update in the tray menu.")
        .show();
    install_if_forced(app);
}

/// Installs the downloaded update, if there is one, and starts the new version when restart is set.
fn install_update(app: &AppHandle, restart: bool) {
    let ready = locked(&app.state::<Shell>().update).ready.take();
    let Some((update, bytes)) = ready else { return };
    if let Err(failure) = update.install(bytes) {
        eprintln!("update: {failure}");
        return;
    }
    if restart {
        app.restart();
    }
}

/// A forced update installs once it is downloaded and the window is closed, so it never interrupts someone using it.
fn install_if_forced(app: &AppHandle) {
    let visible = app.get_webview_window("main").is_some_and(|window| window.is_visible().unwrap_or(false));
    let forced = {
        let shell = app.state::<Shell>();
        let updates = locked(&shell.update);
        updates.forced && updates.ready.is_some()
    };
    if forced && !visible {
        install_update(app, true);
    }
}

/// Open at login of an Electron version (1.6.1 and before) on Windows, which this app's installer replaced with a note
/// (src-tauri/windows/hooks.nsh): a person who had it on keeps it on, under this app's entry.
#[cfg(windows)]
fn carry_over_login_item(app: &AppHandle) {
    let note = store::data_dir().join("open-at-login");
    if note.exists() && login_item(app).is_some_and(|item| item.enable().is_ok()) {
        let _ = std::fs::remove_file(note);
    }
}

/// The Electron versions update the app with Squirrel, which renames the app to its new program's name when that
/// differs from the app's. 1.7.0's Mac program was named league-of-tokens at first, so an update from an Electron version
/// left league-of-tokens.app; the app takes its own name back, unless something else already has it.
/// macOS keeps the path the program was started from, which the rename leaves pointing nowhere: starting the scan
/// (scan_in_child) and installing an update would then fail with "No such file or directory". So the program starts
/// itself again from the renamed app, before anything else runs.
#[cfg(target_os = "macos")]
fn restore_app_name() {
    use std::os::unix::process::CommandExt;
    let Ok(program) = std::env::current_exe() else { return };
    let (Some(bundle), Some(name)) = (program.ancestors().nth(3), program.file_name()) else { return };
    let renamed = bundle.file_name().is_some_and(|name| name == "league-of-tokens.app");
    let proper = bundle.with_file_name("League of Tokens.app");
    if renamed && !proper.exists() && std::fs::rename(bundle, &proper).is_ok() {
        // Returns only when the program could not be started; this one then goes on as it is.
        let _ = std::process::Command::new(proper.join("Contents/MacOS").join(name)).args(std::env::args_os().skip(1)).exec();
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some(worker::SCAN_ARGUMENT) {
        std::process::exit(worker::scan_and_print());
    }
    #[cfg(target_os = "macos")]
    restore_app_name();
    tauri::Builder::default()
        // Opening the app again (Finder, Start menu) shows the window.
        .plugin(tauri_plugin_single_instance::init(|app, _arguments, _folder| {
            let hidden = app.get_webview_window("main").is_some_and(|window| !window.is_visible().unwrap_or(true));
            if hidden {
                toggle_popup(app, None);
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![plugin_request, storage_get, storage_set, open_external, app_update, app_restart, open_settings])
        .setup(|app| {
            // The app lives in the menu bar, without a Dock icon.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let handle = app.handle().clone();
            // A first start has no settings file yet.
            let new_install = !store::data_dir().join("storage.json").exists();
            let storage = store::Store::new(store::data_dir().join("storage.json"));
            let worker = Worker::new(handle.clone(), storage, store::Secrets::new());
            worker.settle_logo_style(new_install);
            worker.settle_monster_defaults();
            app.manage(worker.clone());
            #[cfg(windows)]
            carry_over_login_item(&handle);
            // The app opens at login unless the person turns that off in the tray menu.
            if worker.storage.get(LOGIN_ITEM_SET_KEY).is_null() && !cfg!(debug_assertions) && login_item(&handle).is_some_and(|item| item.enable().is_ok()) {
                worker.storage.set(LOGIN_ITEM_SET_KEY, true.into());
            }
            create_tray(&handle)?;
            create_popup(&handle)?;
            worker.start();
            if !cfg!(debug_assertions) {
                thread::spawn(move || loop {
                    check_for_update(&handle);
                    thread::sleep(UPDATE_CHECK);
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("League of Tokens could not start")
        .run(|app, event| {
            // Only macOS reopens a running app.
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            match event {
                // The app lives in the menu bar; closing its window does not quit it.
                RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
                // Opening the app again from Finder or Spotlight while it runs starts no second copy on macOS; the running
                // one is asked to reopen, and shows the window.
                #[cfg(target_os = "macos")]
                RunEvent::Reopen { .. } => {
                    if app.get_webview_window("main").is_some_and(|window| !window.is_visible().unwrap_or(true)) {
                        toggle_popup(app, None);
                    }
                }
                _ => {}
            }
        });
}
