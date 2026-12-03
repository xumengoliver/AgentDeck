//! Window lifecycle for the floating widget + full dashboard.
//!
//! AgentDeck starts as a small always-on-top widget docked to the right edge.
//! The dashboard is a hidden main window that the widget can reveal. Closing the
//! dashboard returns to the widget instead of quitting.

use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

pub const WIDGET_LABEL: &str = "widget";
pub const DASHBOARD_LABEL: &str = "main";
pub const QUOTA_LABEL: &str = "quota";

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

/// A separate always-on-top reset board for 5h / weekly subscription limits.
/// It is created lazily so users who only want the agent widget are not given
/// a second floating window at every launch.
pub fn open_quota_widget(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(QUOTA_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }

    let window = WebviewWindowBuilder::new(app, QUOTA_LABEL, WebviewUrl::App("index.html".into()))
        .title("AgentDeck · 限额重置")
        .inner_size(380.0, 480.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(true)
        .focused(true)
        .accept_first_mouse(true)
        .initialization_script("window.__AGENTDECK_WINDOW_KIND__ = 'quota';")
        .build()?;

    position_quota(&window)?;
    let handle = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = handle.hide();
        }
    });
    let _ = window.set_visible_on_all_workspaces(true);
    Ok(())
}

fn position_quota(window: &WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.primary_monitor()?.or(window.current_monitor()?) else {
        return Ok(());
    };
    let size = window.outer_size()?;
    let margin = 18i32;
    let x = monitor.position().x + margin;
    let y = monitor.position().y + (monitor.size().height as i32 - size.height as i32).max(0) / 2;
    window.set_position(PhysicalPosition::new(x, y))?;
    Ok(())
}

pub fn close_quota_widget(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(QUOTA_LABEL) {
        let _ = window.hide();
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
