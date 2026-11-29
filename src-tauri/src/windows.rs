//! Window lifecycle for the floating widget + full dashboard.
//!
//! AgentDeck starts as a small always-on-top widget docked to the right edge.
//! The dashboard is a hidden main window that the widget can reveal. Closing the
//! dashboard returns to the widget instead of quitting.

use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

pub const WIDGET_LABEL: &str = "widget";
pub const DASHBOARD_LABEL: &str = "main";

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
        .inner_size(20.0, 190.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false)
        .visible(true)
        .focused(false)
        .initialization_script("window.__AGENTDECK_WINDOW_KIND__ = 'widget';")
        .build()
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
        let _ = dock_right(&widget);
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
