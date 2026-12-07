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
const TRAY_ID: &str = "agentdeck-tray";

static WIDGET_ENABLED: AtomicBool = AtomicBool::new(true);
static LAST_QUOTA_HIDE: Mutex<Option<Instant>> = Mutex::new(None);
/// The tray icon rect the open popover was anchored to, so a height change can
/// keep the bottom edge above the taskbar.
static QUOTA_ANCHOR: Mutex<Option<Rect>> = Mutex::new(None);
/// When the visible popover last took keyboard focus. `None` means it has not
/// held focus since it was shown, or that it is hidden.
static QUOTA_FOCUS: Mutex<Option<Instant>> = Mutex::new(None);
/// Whether the visible popover has already had its focus restored once.
static QUOTA_REFOCUSED: AtomicBool = AtomicBool::new(false);

/// A blur this soon after the popover took focus is ignored: macOS can blur a
/// menu-bar popover while the tray click that opened it is still settling.
const QUOTA_FOCUS_GRACE: Duration = Duration::from_millis(300);

/// Paints the native Windows title bar in the console's dark palette. The
/// immersive dark-mode flag is what Windows 10 understands; the explicit
/// caption/text/border colors need Windows 11 and are ignored elsewhere.
#[cfg(windows)]
fn apply_dark_titlebar(window: &WebviewWindow) {
    use core::ffi::c_void;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
        DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWINDOWATTRIBUTE,
    };

    fn color_ref(red: u8, green: u8, blue: u8) -> u32 {
        u32::from(red) | (u32::from(green) << 8) | (u32::from(blue) << 16)
    }

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let set = |attribute: DWMWINDOWATTRIBUTE, value: u32| unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            attribute,
            std::ptr::from_ref(&value).cast::<c_void>(),
            std::mem::size_of::<u32>() as u32,
        );
    };
    // Caption #06080c, text #e9eef7 and border #1d2634, matching styles.css.
    set(DWMWA_USE_IMMERSIVE_DARK_MODE, 1);
    set(DWMWA_CAPTION_COLOR, color_ref(0x06, 0x08, 0x0c));
    set(DWMWA_TEXT_COLOR, color_ref(0xe9, 0xee, 0xf7));
    set(DWMWA_BORDER_COLOR, color_ref(0x1d, 0x26, 0x34));
}

pub fn setup(app: &mut tauri::App, widget_enabled: bool) -> tauri::Result<()> {
    let app_handle = app.handle().clone();

    if let Some(main) = app.get_webview_window(DASHBOARD_LABEL) {
        let handle = app_handle.clone();
        let dashboard = main.clone();
        main.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = dashboard.hide();
                // Closing the console returns to the tray-only mode.
                let _ = dashboard.set_skip_taskbar(true);
                if WIDGET_ENABLED.load(Ordering::Relaxed) {
                    show_widget(&handle);
                    let _ = handle.emit_to(WIDGET_LABEL, "deck://collapse", true);
                }
            }
        });
        // The console is the only decorated window: blend its title bar into
        // the dark UI instead of leaving the system's light one.
        #[cfg(windows)]
        apply_dark_titlebar(&main);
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
                    // No widget to fall back to, so the console is the main UI.
                    let _ = main.set_skip_taskbar(false);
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
    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("AgentDeck · 限额")
        .menu(&menu)
        .show_menu_on_left_click(false);

    // macOS menu bar icons are template images: the system tints them white on a
    // dark menu bar and black on a light one. A coloured app tile would show up
    // as a dark square there, so macOS gets a monochrome glyph (the D ring and
    // the control point) and every other platform keeps the coloured icon.
    #[cfg(target_os = "macos")]
    {
        tray_builder = tray_builder.icon_templated(Image::from_bytes(include_bytes!(
            "../icons/tray-macos.png"
        ))?);
    }
    #[cfg(not(target_os = "macos"))]
    {
        tray_builder = tray_builder.icon(Image::from_bytes(include_bytes!("../icons/32x32.png"))?);
    }

    let launch_item_for_menu = launch_item.clone();
    let tray = tray_builder
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "quota" => {
                let anchor = quota_anchor(app);
                show_quota_popover(app, anchor);
            }
            "dashboard" => open_dashboard(app),
            "launch-at-login" => toggle_launch_at_login(app, &launch_item_for_menu),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            tracing::debug!("tray icon event: {event:?}");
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
        WindowEvent::Resized(_) => {
            // The panel sizes itself to its cards after it is shown; keep the
            // bottom edge above the taskbar instead of leaving a gap or
            // letting the taller panel cover the tray.
            if handle.is_visible().unwrap_or(false) {
                let anchor = QUOTA_ANCHOR.lock().ok().and_then(|current| *current);
                let _ = position_quota_popover(&handle, anchor);
            }
        }
        _ => {}
    });
    Ok(window)
}

/// The current tray icon rectangle, used to anchor both the left-click popover
/// and the one opened from the tray menu.
fn quota_anchor(app: &AppHandle) -> Option<Rect> {
    app.tray_by_id(TRAY_ID)
        .and_then(|tray| tray.rect().ok().flatten())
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
    // A menu item has no click rect, so fall back to the tray icon's rect:
    // both entry points must put the panel in the same place.
    let anchor = anchor.or_else(|| quota_anchor(app));
    tracing::debug!("quota popover anchor: {anchor:?}");
    if let Ok(mut current) = QUOTA_ANCHOR.lock() {
        *current = anchor;
    }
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

/// Physical bounds used for popover placement; `width`/`height` are pixel sizes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Bounds {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

impl Bounds {
    fn right(self) -> i32 {
        self.x + self.width
    }

    fn bottom(self) -> i32 {
        self.y + self.height
    }
}

/// Places the popover inside the monitor's work area, next to the tray icon.
///
/// An icon that sits in a taskbar/menu bar is outside the work area, so the
/// panel goes above a bottom bar and below a top bar. Without an icon rect it
/// falls back to the platform's usual corner: bottom-right on Windows/Linux,
/// top-right on macOS.
fn place_quota_popover(
    work: Bounds,
    size: (i32, i32),
    anchor: Option<Bounds>,
    margin: i32,
    macos: bool,
) -> (i32, i32) {
    let (width, height) = size;
    let min_x = work.x + margin;
    let max_x = (work.right() - width - margin).max(min_x);
    let min_y = work.y + margin;
    let max_y = (work.bottom() - height - margin).max(min_y);

    let Some(anchor) = anchor else {
        return if macos {
            (max_x, min_y)
        } else {
            (max_x, max_y)
        };
    };

    let above = anchor.y + anchor.height / 2 > work.y + work.height / 2;
    let align_right = anchor.x + anchor.width / 2 > work.x + work.width / 2;
    let x = if align_right {
        anchor.right() - width
    } else {
        anchor.x
    };
    let y = if above {
        anchor.y - height - margin
    } else {
        anchor.bottom() + margin
    };
    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

fn position_quota_popover(window: &WebviewWindow, anchor: Option<Rect>) -> tauri::Result<()> {
    let size = window.outer_size()?;
    let window_scale = window.scale_factor()?;
    let anchor = anchor.map(|rect| {
        let position = rect.position.to_physical::<f64>(window_scale);
        let size = rect.size.to_physical::<f64>(window_scale);
        Bounds {
            x: position.x.round() as i32,
            y: position.y.round() as i32,
            width: size.width.round() as i32,
            height: size.height.round() as i32,
        }
    });
    // The hidden popover's own monitor is stale, so prefer the monitor that
    // contains the tray icon the user just clicked.
    let monitor = anchor
        .and_then(|bounds| {
            window
                .monitor_from_point(
                    f64::from(bounds.x) + f64::from(bounds.width) / 2.0,
                    f64::from(bounds.y) + f64::from(bounds.height) / 2.0,
                )
                .ok()
                .flatten()
        })
        .or(window.current_monitor()?)
        .or(window.primary_monitor()?);
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let work = monitor.work_area();
    let work_bounds = Bounds {
        x: work.position.x,
        y: work.position.y,
        width: work.size.width as i32,
        height: work.size.height as i32,
    };
    let margin = (8.0 * monitor.scale_factor()).round() as i32;
    let (x, y) = place_quota_popover(
        work_bounds,
        (size.width as i32, size.height as i32),
        anchor,
        margin,
        cfg!(target_os = "macos"),
    );
    tracing::debug!(
        "quota popover at {x},{y} size {}x{} work {work_bounds:?}",
        size.width,
        size.height
    );
    window.set_position(PhysicalPosition::new(x, y))
}

/// Keep the collapsed widget pinned to the right edge of the work area,
/// vertically centered.
fn dock_right(widget: &WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = widget.current_monitor()?.or(widget.primary_monitor()?) else {
        return Ok(());
    };
    let size = widget.outer_size()?;
    let work = monitor.work_area();
    let x = work.position.x + work.size.width as i32 - size.width as i32;
    let y = work.position.y + (work.size.height as i32 - size.height as i32) / 2;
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
        // Re-apply in case the window was recreated or Windows reset the frame.
        #[cfg(windows)]
        apply_dark_titlebar(&main);
        // The tray-only surfaces deliberately stay out of the taskbar; the
        // console is the one window that gets a taskbar button.
        let _ = main.set_skip_taskbar(false);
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
        // Back to the tray-only mode: no taskbar button.
        let _ = main.set_skip_taskbar(true);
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
    let mut last_inside: Option<bool> = None;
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
        if last_inside != Some(inside) {
            tracing::debug!(
                "widget hover inside={inside} at {:?} size {:?} cursor {:?}",
                position,
                size,
                cursor
            );
            last_inside = Some(inside);
        }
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
    use super::{
        blur_dismisses, is_expanded_size, place_quota_popover, quota_settle, Bounds, Image,
        QuotaSettle, QUOTA_FOCUS_GRACE,
    };
    use std::time::{Duration, Instant};

    const WORK: Bounds = Bounds {
        x: 0,
        y: 0,
        width: 2560,
        height: 1380,
    };
    const TRAY_ICON: Bounds = Bounds {
        x: 2490,
        y: 1388,
        width: 26,
        height: 26,
    };

    /// macOS draws the menu bar icon as a template image: it ignores colour and
    /// tints the alpha channel (white on a dark menu bar, black on a light one),
    /// so the asset has to be a white glyph on transparency.
    ///
    /// Tauri caps menu bar icons at 22 pt and keeps the bitmap's pixels, so the
    /// asset is a 44 px canvas (22 pt at 2x, no upscaling) with the glyph inset
    /// to 28 px / 14 pt: at 22 pt the glyph filled the whole menu bar and read as
    /// a tall thin ring next to the system icons.
    #[test]
    fn ships_a_white_template_tray_icon_for_macos() {
        let icon = Image::from_bytes(include_bytes!("../icons/tray-macos.png"))
            .expect("macOS tray icon must decode as a PNG");
        assert_eq!((icon.width(), icon.height()), (44, 44));

        let mut bounds: Option<(u32, u32, u32, u32)> = None;
        for (index, pixel) in icon.rgba().chunks_exact(4).enumerate() {
            if pixel[3] < 24 {
                continue;
            }
            assert_eq!(
                &pixel[..3],
                [255, 255, 255],
                "pixel {index} is not white; macOS would drop the colour"
            );
            let x = index as u32 % icon.width();
            let y = index as u32 / icon.width();
            bounds = Some(match bounds {
                None => (x, y, x, y),
                Some((left, top, right, bottom)) => {
                    (left.min(x), top.min(y), right.max(x), bottom.max(y))
                }
            });
        }

        let (left, top, right, bottom) = bounds.expect("tray icon must not be blank");
        let (width, height) = (right - left + 1, bottom - top + 1);
        assert!(
            (27..=29).contains(&height),
            "glyph should be 28 px (14 pt) inside the 44 px canvas, got {width}x{height}"
        );
        assert!(
            width < height,
            "the glyph is taller than wide, got {width}x{height}"
        );
    }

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

    #[test]
    fn puts_the_popover_above_a_bottom_taskbar_icon() {
        let (x, y) = place_quota_popover(WORK, (413, 525), Some(TRAY_ICON), 10, false);
        assert_eq!(x + 413, TRAY_ICON.right());
        // The icon is inside the taskbar, so the panel is clamped to the work
        // area with the same margin instead of ending below it.
        assert_eq!(y, WORK.bottom() - 525 - 10);
        assert!(y + 525 <= WORK.bottom() - 10);
    }

    #[test]
    fn puts_the_popover_below_a_top_menu_bar_icon() {
        let work = Bounds {
            x: 0,
            y: 25,
            width: 2560,
            height: 1355,
        };
        let icon = Bounds {
            x: 2490,
            y: 0,
            width: 26,
            height: 24,
        };
        let (x, y) = place_quota_popover(work, (413, 525), Some(icon), 10, true);
        assert_eq!(x + 413, icon.right());
        // The work area starts below the menu bar, so the panel is pushed down
        // to the first position that keeps the margin.
        assert_eq!(y, work.y + 10);
    }

    #[test]
    fn clamps_the_popover_inside_the_work_area() {
        let work = Bounds {
            x: 0,
            y: 0,
            width: 400,
            height: 300,
        };
        let icon = Bounds {
            x: 5,
            y: 280,
            width: 24,
            height: 24,
        };
        let (x, y) = place_quota_popover(work, (413, 525), Some(icon), 8, false);
        assert_eq!((x, y), (8, 8));
    }

    #[test]
    fn keeps_the_bottom_edge_glued_to_the_tray_when_the_height_changes() {
        for height in [175, 300, 525] {
            let (_, y) = place_quota_popover(WORK, (413, height), Some(TRAY_ICON), 10, false);
            assert_eq!(y + height, WORK.bottom() - 10);
        }
    }

    #[test]
    fn falls_back_to_the_platform_corner_without_an_anchor() {
        assert_eq!(
            place_quota_popover(WORK, (413, 525), None, 10, false),
            (WORK.width - 413 - 10, WORK.height - 525 - 10)
        );
        assert_eq!(
            place_quota_popover(WORK, (413, 525), None, 10, true),
            (WORK.width - 413 - 10, 10)
        );
    }
}
