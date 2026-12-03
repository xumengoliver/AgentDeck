//! Window lifecycle for the floating widget + full dashboard.
//!
//! AgentDeck starts as a small always-on-top widget docked to the right edge.
//! The dashboard is a hidden main window that the widget can reveal. Closing the
//! dashboard returns to the widget instead of quitting.

use std::collections::HashSet;
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

pub const WIDGET_LABEL: &str = "widget";
pub const DASHBOARD_LABEL: &str = "main";
pub const QUOTA_LABEL: &str = "quota";
const QUOTA_CARD_PREFIX: &str = "quota-card-";
const QUOTA_CARD_WIDTH: f64 = 360.0;
const QUOTA_CARD_HEIGHT: f64 = 96.0;

pub fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    let app_handle = app.handle().clone();

    if let Some(main) = app.get_webview_window(DASHBOARD_LABEL) {
        let handle = app_handle.clone();
        let dashboard = main.clone();
        main.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = dashboard.hide();
                show_widget(&handle);
                let _ = handle.emit_to(WIDGET_LABEL, "deck://collapse", true);
            }
        });
    }

    if app.get_webview_window(WIDGET_LABEL).is_none() {
        match build_widget(app) {
            Ok(widget) => {
                let _ = dock_right(&widget);
                let handle = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    hover_monitor(handle).await;
                });
                let handle = app_handle.clone();
                widget.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        // The widget is the app's only always-visible entry point.
                        // Closing it would leave a headless app; keep it alive.
                        api.prevent_close();
                        show_widget(&handle);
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
    Ok(())
}

fn build_widget(app: &mut tauri::App) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, WIDGET_LABEL, WebviewUrl::App("index.html".into()))
        .title("AgentDeck")
        .inner_size(18.0, 150.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false)
        .visible(true)
        .focused(false)
        .accept_first_mouse(true)
        .initialization_script("window.__AGENTDECK_WINDOW_KIND__ = 'widget';")
        .build()
}

/// A tiny hidden controller plus one notification-sized window per subscription.
/// The controller only computes the subscription ids and keeps the card stack
/// in sync; it is intentionally invisible so the user sees only the small
/// notification-like quota slips.
pub fn open_quota_widget(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(QUOTA_LABEL).is_none() {
        build_quota_manager(app)?;
    }
    let _ = app.emit_to(QUOTA_LABEL, "deck://quota-open", true);
    Ok(())
}

fn build_quota_manager(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let window = WebviewWindowBuilder::new(app, QUOTA_LABEL, WebviewUrl::App("index.html".into()))
        .title("AgentDeck quota controller")
        .inner_size(2.0, 2.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(false)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(true)
        .focused(false)
        .initialization_script("window.__AGENTDECK_WINDOW_KIND__ = 'quota';")
        .build()?;
    let _ = window.set_ignore_cursor_events(true);
    if let Some(monitor) = window.primary_monitor()?.or(window.current_monitor()?) {
        let x = monitor.position().x;
        let y = monitor.position().y + monitor.size().height as i32 - 2;
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    Ok(window)
}

/// Create/position the small cards, hide removed ones. `show_existing` is only
/// true for an explicit open action; snapshot sync must not resurrect a card
/// the user individually dismissed.
fn sync_quota_cards(app: &AppHandle, ids: &[String], show_existing: bool) -> tauri::Result<()> {
    let mut desired = HashSet::new();
    for (index, id) in ids.iter().enumerate() {
        let label = quota_card_label(id);
        desired.insert(label.clone());
        let window = match app.get_webview_window(&label) {
            Some(window) => {
                if show_existing {
                    let _ = window.show();
                }
                window
            }
            None => build_quota_card(app, &label, id)?,
        };
        position_quota_card(&window, index)?;
    }

    for (label, window) in app.webview_windows() {
        if label.starts_with(QUOTA_CARD_PREFIX) && !desired.contains(&label) {
            let _ = window.hide();
        }
    }
    Ok(())
}

fn build_quota_card(app: &AppHandle, label: &str, id: &str) -> tauri::Result<WebviewWindow> {
    let id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_string());
    let init = format!(
        "window.__AGENTDECK_WINDOW_KIND__ = 'quota-card'; window.__AGENTDECK_QUOTA_ID__ = {id};"
    );
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("AgentDeck quota")
        .inner_size(QUOTA_CARD_WIDTH, QUOTA_CARD_HEIGHT)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(true)
        .focused(false)
        .accept_first_mouse(true)
        .initialization_script(&init)
        .build()?;
    let _ = window.set_visible_on_all_workspaces(true);
    let handle = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = handle.hide();
        }
    });
    Ok(window)
}

fn quota_card_label(id: &str) -> String {
    // Stable FNV-1a hash keeps one window per subscription across reorderings.
    let mut hash = 2_166_136_261u32;
    for byte in id.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    format!("{QUOTA_CARD_PREFIX}{hash:08x}")
}

fn position_quota_card(window: &WebviewWindow, index: usize) -> tauri::Result<()> {
    let Some(monitor) = window.primary_monitor()?.or(window.current_monitor()?) else {
        return Ok(());
    };
    let scale = window.scale_factor()?;
    let size = window.outer_size()?;
    let margin = (12.0 * scale) as i32;
    let gap = (8.0 * scale) as i32;
    let top = (48.0 * scale) as i32;
    let per_column = 8usize;
    let column = index / per_column;
    let row = index % per_column;
    let x = monitor.position().x + margin + column as i32 * (size.width as i32 + gap);
    let y = monitor.position().y + top + row as i32 * (size.height as i32 + gap);
    window.set_position(PhysicalPosition::new(x, y))?;
    Ok(())
}

pub fn show_quota_cards(app: &AppHandle, ids: &[String]) -> tauri::Result<()> {
    sync_quota_cards(app, ids, true)
}

pub fn sync_quota_cards_hidden(app: &AppHandle, ids: &[String]) -> tauri::Result<()> {
    sync_quota_cards(app, ids, false)
}

pub fn dismiss_quota_card(app: &AppHandle, id: &str) {
    if let Some(window) = app.get_webview_window(&quota_card_label(id)) {
        let _ = window.hide();
    }
}

pub fn close_quota_widget(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label == QUOTA_LABEL || label.starts_with(QUOTA_CARD_PREFIX) {
            let _ = window.hide();
        }
    }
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
    if let Some(widget) = app.get_webview_window(WIDGET_LABEL) {
        // Keep the user-selected dock side; the webview restores exact geometry.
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
    if let Some(main) = app.get_webview_window(DASHBOARD_LABEL) {
        let _ = main.hide();
    }
    show_widget(app);
    let _ = app.emit_to(WIDGET_LABEL, "deck://collapse", true);
}

/// macOS does not deliver pointer-enter events to an inactive always-on-top
/// window. Poll the global cursor so "hover to expand" works even when the
/// widget has never been clicked/focused.
async fn hover_monitor(app: AppHandle) {
    let mut inside_since: Option<std::time::Instant> = None;
    let mut outside_since: Option<std::time::Instant> = None;
    let mut last_action = std::time::Instant::now();
    // Only collapse hover-initiated expansion. A notification/approval may
    // auto-expand the widget while the pointer is elsewhere; the frontend owns
    // that 8s attention window and must not be collapsed by this poller.
    let mut hover_expanded = false;
    loop {
        tokio::time::sleep(Duration::from_millis(120)).await;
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
    use super::is_expanded_size;

    #[test]
    fn distinguishes_collapsed_and_expanded_widget_sizes() {
        assert!(!is_expanded_size(18, 150));
        assert!(!is_expanded_size(240, 24));
        assert!(is_expanded_size(260, 360));
    }
}
