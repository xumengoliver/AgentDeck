//! Window lifecycle for the floating widget, full dashboard, and tray quota popover.
//!
//! AgentDeck normally starts as a small always-on-top widget docked to the right
//! edge. The widget can be hidden independently while the menu bar icon and
//! quota monitor remain available.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
#[cfg(target_os = "macos")]
use tauri::ActivationPolicy;
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, Rect, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

pub const WIDGET_LABEL: &str = "widget";
pub const DASHBOARD_LABEL: &str = "main";
pub const QUOTA_LABEL: &str = "quota";

static WIDGET_ENABLED: AtomicBool = AtomicBool::new(true);
static LAST_QUOTA_HIDE: Mutex<Option<Instant>> = Mutex::new(None);
/// When the visible popover last took keyboard focus. `None` means it has not
/// held focus since it was shown, or that it is hidden.
static QUOTA_FOCUS: Mutex<Option<Instant>> = Mutex::new(None);
/// Whether the visible popover has already had its focus restored once.
static QUOTA_REFOCUSED: AtomicBool = AtomicBool::new(false);

/// A blur this soon after the popover took focus is ignored: macOS can blur a
/// menu-bar popover while the tray click that opened it is still settling.
const QUOTA_FOCUS_GRACE: Duration = Duration::from_millis(300);

pub fn setup(app: &mut tauri::App, widget_enabled: bool) -> tauri::Result<()> {
    let app_handle = app.handle().clone();

    if let Some(main) = app.get_webview_window(DASHBOARD_LABEL) {
        let handle = app_handle.clone();
        let dashboard = main.clone();
        main.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = dashboard.hide();
                if WIDGET_ENABLED.load(Ordering::Relaxed) {
                    show_widget(&handle);
                    let _ = handle.emit_to(WIDGET_LABEL, "deck://collapse", true);
                }
            }
        });
    }

    // AgentDeck lives in the menu bar. Keep it out of the Dock, Cmd+Tab and
    // recent-app lists even when the floating widget or console is open.
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(ActivationPolicy::Accessory);

    build_tray(app)?;

    if app.get_webview_window(WIDGET_LABEL).is_none() {
        match build_widget(app, widget_enabled) {
            Ok(widget) => {
                if widget_enabled {
                    let _ = dock_right(&widget);
                }
                let handle = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    hover_monitor(handle).await;
                });
                let handle = app_handle.clone();
                widget.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        if WIDGET_ENABLED.load(Ordering::Relaxed) {
                            show_widget(&handle);
                        }
                    }
                });
            }
            Err(error) => {
                tracing::error!("failed to create floating widget: {error}");
                if let Some(main) = app.get_webview_window(DASHBOARD_LABEL) {
                    let _ = main.show();
                    let _ = main.set_focus();
                }
            }
        }
    }

    apply_widget_visible(&app_handle, widget_enabled)?;
    Ok(())
}

fn build_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let quota_item = MenuItem::with_id(app, "quota", "显示限额监控", true, None::<&str>)?;
    let dashboard_item = MenuItem::with_id(app, "dashboard", "打开控制台", true, None::<&str>)?;
    // The same switch as "开机自动启动" on the settings page.
    let launch_at_login = crate::state::load_settings(&crate::util::app_home()).launch_at_login;
    let launch_item = CheckMenuItem::with_id(
        app,
        "launch-at-login",
        "开机自动启动",
        true,
        launch_at_login,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 AgentDeck", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &quota_item,
            &dashboard_item,
            &launch_item,
            &separator,
            &quit_item,
        ],
    )?;
    let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    let launch_item_for_menu = launch_item.clone();
    let tray = TrayIconBuilder::with_id("agentdeck-tray")
        .icon(icon)
        .tooltip("AgentDeck · 限额")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "quota" => show_quota_popover(app, None),
            "dashboard" => open_dashboard(app),
            "launch-at-login" => toggle_launch_at_login(app, &launch_item_for_menu),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                toggle_quota_popover(tray.app_handle(), Some(rect));
            }
        })
        .build(app)?;

    // TrayIcon is reference-counted: dropping the last handle removes the menu
    // bar item. Keep it managed for the whole app lifetime.
    app.manage(tray);
    Ok(())
}

/// The tray menu's "开机自动启动" switch: the setting the settings page shows,
/// applied immediately. The check mark only follows a successful update.
fn toggle_launch_at_login(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
    let Some(state) = app.try_state::<crate::state::SharedState>() else {
        return;
    };
    let state = state.inner().clone();
    let item = item.clone();
    tauri::async_runtime::spawn(async move {
        match crate::commands::toggle_launch_at_login(state).await {
            Ok(enabled) => {
                let _ = item.set_checked(enabled);
            }
            Err(error) => tracing::error!("{error}"),
        }
    });
}

fn build_widget(app: &mut tauri::App, visible: bool) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, WIDGET_LABEL, WebviewUrl::App("index.html".into()))
        .title("AgentDeck")
        .inner_size(18.0, 150.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false)
        .visible(visible)
        .focused(false)
        .focusable(false)
        .accept_first_mouse(true)
        .initialization_script("window.__AGENTDECK_WINDOW_KIND__ = 'widget';")
        .build()
}

/// A compact menu-bar panel: one window, hidden until the tray icon is clicked.
fn ensure_quota_popover(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window(QUOTA_LABEL) {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(app, QUOTA_LABEL, WebviewUrl::App("index.html".into()))
        .title("AgentDeck · 限额")
        .inner_size(330.0, 420.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(false)
        .focused(false)
        .accept_first_mouse(true)
        .initialization_script("window.__AGENTDECK_WINDOW_KIND__ = 'quota';")
        .build()?;
    let handle = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = handle.hide();
            mark_quota_hidden();
        }
        WindowEvent::Focused(true) => mark_quota_focused(),
        WindowEvent::Focused(false) => {
            // Clicking anywhere else takes the focus away and dismisses the popover.
            if handle.is_visible().unwrap_or(false) && blur_dismisses_quota() {
                let _ = handle.hide();
                mark_quota_hidden();
            }
        }
        _ => {}
    });
    Ok(window)
}

pub fn toggle_quota_popover(app: &AppHandle, anchor: Option<Rect>) {
    if let Some(window) = app.get_webview_window(QUOTA_LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
            mark_quota_hidden();
            return;
        }
        // Clicking the tray icon blurs the popover. Do not immediately reopen
        // it when that blur and the tray click happen in the same interaction.
        if recently_hidden() {
            return;
        }
    }
    show_quota_popover(app, anchor);
}

pub fn show_quota_popover(app: &AppHandle, anchor: Option<Rect>) {
    let Ok(window) = ensure_quota_popover(app) else {
        return;
    };
    forget_quota_focus();
    QUOTA_REFOCUSED.store(false, Ordering::Relaxed);
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = position_quota_popover(&window, anchor);
    let _ = window.show();
    let _ = window.set_focus();
    settle_quota_later(app);
}

/// macOS can take the focus away from a popover while the tray click that opened
/// it is still settling. Once that has had time to happen, look at the popover
/// again and finish the opening.
fn settle_quota_later(app: &AppHandle) {
    let scheduled = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(QUOTA_FOCUS_GRACE + Duration::from_millis(80)).await;
        let inside = scheduled.clone();
        let _ = scheduled.run_on_main_thread(move || settle_quota(&inside));
    });
}

fn settle_quota(app: &AppHandle) {
    let Some(window) = app.get_webview_window(QUOTA_LABEL) else {
        return;
    };
    if !window.is_visible().unwrap_or(false) || window.is_focused().unwrap_or(true) {
        return;
    }
    let own_window_focused = [DASHBOARD_LABEL, WIDGET_LABEL]
        .iter()
        .filter_map(|label| app.get_webview_window(*label))
        .any(|other| other.is_focused().unwrap_or(false));
    let refocused = QUOTA_REFOCUSED.load(Ordering::Relaxed);
    match quota_settle(own_window_focused, refocused) {
        QuotaSettle::Hide => {
            let _ = window.hide();
            mark_quota_hidden();
        }
        QuotaSettle::Refocus => {
            QUOTA_REFOCUSED.store(true, Ordering::Relaxed);
            let _ = window.set_focus();
        }
        QuotaSettle::Leave => {}
    }
}

#[derive(Debug, PartialEq, Eq)]
enum QuotaSettle {
    /// Another AgentDeck window took the focus, which is a click elsewhere.
    Hide,
    /// macOS took the focus while the popover was opening: take it back once, so
    /// that the next click elsewhere can dismiss the popover.
    Refocus,
    Leave,
}

fn quota_settle(own_window_focused: bool, refocused: bool) -> QuotaSettle {
    if own_window_focused {
        QuotaSettle::Hide
    } else if refocused {
        QuotaSettle::Leave
    } else {
        QuotaSettle::Refocus
    }
}

pub fn close_quota_popover(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(QUOTA_LABEL) {
        let _ = window.hide();
        mark_quota_hidden();
    }
}

fn mark_quota_hidden() {
    if let Ok(mut last) = LAST_QUOTA_HIDE.lock() {
        *last = Some(Instant::now());
    }
    forget_quota_focus();
}

fn mark_quota_focused() {
    if let Ok(mut focus) = QUOTA_FOCUS.lock() {
        *focus = Some(Instant::now());
    }
}

fn forget_quota_focus() {
    if let Ok(mut focus) = QUOTA_FOCUS.lock() {
        *focus = None;
    }
}

/// True when losing focus means the user clicked elsewhere. A popover that never
/// held focus, or lost it right after gaining it, stays open: macOS can blur a
/// menu-bar popover while the click that opened it is still settling.
fn blur_dismisses_quota() -> bool {
    let Ok(mut focus) = QUOTA_FOCUS.lock() else {
        return false;
    };
    if !blur_dismisses(*focus, Instant::now()) {
        return false;
    }
    *focus = None;
    true
}

fn blur_dismisses(focused_at: Option<Instant>, now: Instant) -> bool {
    focused_at.is_some_and(|at| now.saturating_duration_since(at) >= QUOTA_FOCUS_GRACE)
}

fn recently_hidden() -> bool {
    LAST_QUOTA_HIDE
        .lock()
        .ok()
        .and_then(|last| *last)
        .map(|last| last.elapsed() < Duration::from_millis(260))
        .unwrap_or(false)
}

fn position_quota_popover(window: &WebviewWindow, anchor: Option<Rect>) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
        return Ok(());
    };
    let size = window.outer_size()?;
    let scale = window.scale_factor()?;
    let margin = (8.0 * scale) as i32;
    let monitor_x = monitor.position().x;
    let monitor_y = monitor.position().y;
    let monitor_w = monitor.size().width as i32;
    let monitor_h = monitor.size().height as i32;
    let max_x = monitor_x + monitor_w - size.width as i32 - margin;
    let max_y = monitor_y + monitor_h - size.height as i32 - margin;
    let (mut x, mut y) = if let Some(rect) = anchor {
        let position = rect.position.to_physical::<f64>(scale);
        let anchor_size = rect.size.to_physical::<f64>(scale);
        (
            position.x as i32 + anchor_size.width as i32 - size.width as i32,
            position.y as i32 + anchor_size.height as i32 + margin,
        )
    } else {
        (max_x, monitor_y + (40.0 * scale) as i32)
    };
    x = x.clamp(monitor_x + margin, max_x.max(monitor_x + margin));
    y = y.clamp(monitor_y + margin, max_y.max(monitor_y + margin));
    window.set_position(PhysicalPosition::new(x, y))
}

/// Keep the collapsed widget pinned to the right edge, vertically centered.
fn dock_right(widget: &WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = widget.primary_monitor()?.or(widget.current_monitor()?) else {
        return Ok(());
    };
    let size = widget.outer_size()?;
    let monitor_position = monitor.position();
    let monitor_size = monitor.size();
    let margin = 6i32;
    let x = monitor_position.x + monitor_size.width as i32 - size.width as i32 - margin;
    let y = monitor_position.y + (monitor_size.height as i32 - size.height as i32) / 2;
    widget.set_position(PhysicalPosition::new(x, y))?;
    let _ = widget.set_always_on_top(true);
    let _ = widget.set_visible_on_all_workspaces(true);
    Ok(())
}

pub fn show_widget(app: &AppHandle) {
    if !WIDGET_ENABLED.load(Ordering::Relaxed) {
        return;
    }
    if let Some(widget) = app.get_webview_window(WIDGET_LABEL) {
        let _ = widget.show();
    }
}

pub fn open_dashboard(app: &AppHandle) {
    if let Some(main) = app.get_webview_window(DASHBOARD_LABEL) {
        let _ = main.show();
        let _ = main.unminimize();
        let _ = main.set_focus();
        if let Some(widget) = app.get_webview_window(WIDGET_LABEL) {
            let _ = widget.hide();
        }
    }
}

pub fn open_widget(app: &AppHandle) {
    if !WIDGET_ENABLED.load(Ordering::Relaxed) {
        return;
    }
    if let Some(main) = app.get_webview_window(DASHBOARD_LABEL) {
        let _ = main.hide();
    }
    show_widget(app);
    let _ = app.emit_to(WIDGET_LABEL, "deck://collapse", true);
}

/// Show or hide the floating Agent widget independently of the menu bar
/// monitor. AgentDeck itself always remains an accessory app (no Dock icon).
pub fn apply_widget_visible(app: &AppHandle, enabled: bool) -> tauri::Result<()> {
    WIDGET_ENABLED.store(enabled, Ordering::Relaxed);
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(ActivationPolicy::Accessory);
    if enabled {
        show_widget(app);
    } else if let Some(widget) = app.get_webview_window(WIDGET_LABEL) {
        let _ = widget.hide();
    }
    Ok(())
}

/// macOS does not deliver pointer-enter events to an inactive always-on-top
/// window. Poll the global cursor so "hover to expand" works even when the
/// widget has never been clicked/focused.
async fn hover_monitor(app: AppHandle) {
    let mut inside_since: Option<std::time::Instant> = None;
    let mut outside_since: Option<std::time::Instant> = None;
    let mut last_action = std::time::Instant::now();
    let mut hover_expanded = false;
    loop {
        tokio::time::sleep(Duration::from_millis(120)).await;
        if !WIDGET_ENABLED.load(Ordering::Relaxed) {
            continue;
        }
        let Some(widget) = app.get_webview_window(WIDGET_LABEL) else {
            continue;
        };
        if !widget.is_visible().unwrap_or(false) {
            inside_since = None;
            outside_since = None;
            continue;
        }
        let Ok(position) = widget.outer_position() else {
            continue;
        };
        let Ok(size) = widget.outer_size() else {
            continue;
        };
        let Ok(cursor) = widget.cursor_position() else {
            continue;
        };
        let margin = 5.0;
        let inside = cursor.x >= position.x as f64 - margin
            && cursor.x <= position.x as f64 + size.width as f64 + margin
            && cursor.y >= position.y as f64 - margin
            && cursor.y <= position.y as f64 + size.height as f64 + margin;
        let expanded = is_expanded_size(size.width, size.height);
        if inside {
            outside_since = None;
            if !expanded {
                let since = *inside_since.get_or_insert_with(std::time::Instant::now);
                if since.elapsed() >= Duration::from_millis(90)
                    && last_action.elapsed() >= Duration::from_millis(320)
                {
                    let _ = app.emit_to(WIDGET_LABEL, "deck://expand", true);
                    hover_expanded = true;
                    last_action = std::time::Instant::now();
                }
            } else {
                inside_since = None;
            }
        } else {
            inside_since = None;
            if expanded {
                let since = *outside_since.get_or_insert_with(std::time::Instant::now);
                if hover_expanded
                    && since.elapsed() >= Duration::from_millis(900)
                    && last_action.elapsed() >= Duration::from_millis(320)
                {
                    let _ = app.emit_to(WIDGET_LABEL, "deck://collapse", true);
                    hover_expanded = false;
                    last_action = std::time::Instant::now();
                }
            } else {
                outside_since = None;
            }
        }
    }
}

/// Both expanded orientations are wider AND taller than a collapsed rail; the
/// horizontal top bar is wide but only ~24px tall, so width alone is not enough.
fn is_expanded_size(width: u32, height: u32) -> bool {
    width > 100 && height > 100
}

#[cfg(test)]
mod tests {
    use super::{blur_dismisses, is_expanded_size, quota_settle, QuotaSettle, QUOTA_FOCUS_GRACE};
    use std::time::{Duration, Instant};

    #[test]
    fn distinguishes_collapsed_and_expanded_widget_sizes() {
        assert!(!is_expanded_size(18, 150));
        assert!(!is_expanded_size(240, 24));
        assert!(is_expanded_size(260, 360));
    }

    #[test]
    fn keeps_the_popover_open_until_a_later_blur() {
        let now = Instant::now();
        let just_focused = now - Duration::from_millis(50);
        let settled = now - QUOTA_FOCUS_GRACE;

        assert!(!blur_dismisses(None, now));
        assert!(!blur_dismisses(Some(just_focused), now));
        assert!(blur_dismisses(Some(settled), now));
    }

    #[test]
    fn finishes_an_interrupted_opening() {
        // Another AgentDeck window took the focus: same as a click elsewhere.
        assert_eq!(quota_settle(true, false), QuotaSettle::Hide);
        // The focus was lost to the system while opening: take it back, once only.
        assert_eq!(quota_settle(false, false), QuotaSettle::Refocus);
        assert_eq!(quota_settle(false, true), QuotaSettle::Leave);
    }
}
