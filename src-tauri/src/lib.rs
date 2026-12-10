mod adapter;
mod adapters;
mod autostart;
mod commands;
mod control;
mod deepseek_pool;
mod display;
mod ingest;
mod integrations;
mod model;
mod provider_pool;
mod scanner;
mod state;
mod sync;
mod util;
mod weather;
mod windows;
mod zcode_pool;

use state::{AppCtx, SharedState};
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tauri_plugin_notification::{Action, ActionType, NotificationExt};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("agentdeck=info,warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .try_init();

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            let settings = state::load_settings(&util::app_home());
            let widget_enabled = settings.widget_enabled;
            // Older versions registered a LaunchAgent named after the binary;
            // move it to a proper login item for the app itself.
            autostart::reconcile(app.handle(), settings.launch_at_login);
            let context: SharedState = Arc::new(AppCtx::new(app.handle().clone()));
            app.manage(context.clone());

            let ingest_state = context.clone();
            tauri::async_runtime::spawn(async move {
                ingest::serve(ingest_state).await;
            });

            let scan_state = context.clone();
            tauri::async_runtime::spawn(async move {
                scanner::run(scan_state).await;
            });

            let pool_state = context.clone();
            tauri::async_runtime::spawn(async move {
                zcode_pool::run(pool_state).await;
            });
            let deepseek_state = context.clone();
            tauri::async_runtime::spawn(async move {
                deepseek_pool::run(deepseek_state).await;
            });
            let sync_state = context.clone();
            tauri::async_runtime::spawn(async move {
                sync::run(sync_state).await;
            });
            let provider_pool_state = context.clone();
            tauri::async_runtime::spawn(async move {
                provider_pool::run(provider_pool_state).await;
            });
            let display_state = context.clone();
            tauri::async_runtime::spawn(async move {
                display::run(display_state).await;
            });

            setup_notifications(&context);
            windows::setup(app, widget_enabled)?;
            let _ = app.handle().emit("deck://ready", true);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_snapshot,
            commands::refresh,
            commands::control_agent,
            commands::resolve_approval,
            commands::save_settings,
            commands::display_open_pairing,
            commands::display_forget_device,
            commands::display_forget_all_devices,
            commands::set_widget_enabled,
            commands::install_integration,
            commands::uninstall_integration,
            commands::open_path,
            commands::clear_events,
            commands::get_app_home,
            commands::reveal_data_dir,
            commands::open_dashboard,
            commands::open_widget,
            commands::open_quota_widget,
            commands::close_quota_widget,
            commands::notify_quota_warning,
            commands::save_zcode_account,
            commands::delete_zcode_account,
            commands::set_zcode_pool_enabled,
            commands::set_zcode_pool_strategy,
            commands::refresh_zcode_pool,
            commands::refresh_deepseek_pool,
            commands::save_deepseek_account,
            commands::delete_deepseek_account,
            commands::set_deepseek_pool_enabled,
            commands::set_deepseek_pool_strategy,
            commands::save_provider_pool_account,
            commands::delete_provider_pool_account,
            commands::set_provider_pool_enabled,
            commands::set_provider_pool_strategy,
            commands::refresh_provider_pools,
            commands::github_login_start,
            commands::open_external,
            commands::open_github_login_window,
            commands::github_login_poll,
            commands::github_sync_setup_pin,
            commands::github_sync_now,
            commands::github_logout,
            commands::use_zcode_reset_card,
            commands::check_update,
            commands::download_update,
            commands::quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AgentDeck");
}

fn setup_notifications(state: &SharedState) {
    let action_type = ActionType::builder("agentdeck-approval")
        .actions(vec![
            Action::builder("approve", "批准").build(),
            Action::builder("deny", "拒绝").build(),
        ])
        .build();
    let _ = state
        .app
        .notification()
        .register_action_types(vec![action_type]);
    let shared = state.clone();
    let _ = state.app.notification().on_action(move |action| {
        let action_id = action.action_id().to_string();
        let notification_id = action.notification().map(|notification| notification.id());
        let shared = shared.clone();
        tauri::async_runtime::spawn(async move {
            match action_id.as_str() {
                "approve" | "deny" => {
                    // Native notification buttons are a second write path:
                    // refuse them while read-only with the same shared guard
                    // the IPC command and HTTP endpoint use (LOGIC-02).
                    if let Some(blocked) = state::guard_write(shared.read_only().await) {
                        tracing::warn!("{}", blocked.message);
                        return;
                    }
                    if let Some(notification_id) = notification_id {
                        shared
                            .resolve_approval_from_notification(notification_id, &action_id)
                            .await;
                    }
                }
                "tap" | "dismiss" => {
                    crate::windows::show_widget(&shared.app);
                    let _ = shared
                        .app
                        .emit_to(crate::windows::WIDGET_LABEL, "deck://expand", true);
                }
                _ => {}
            }
        });
    });
}
