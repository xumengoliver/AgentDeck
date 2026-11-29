mod adapter;
mod adapters;
mod commands;
mod control;
mod ingest;
mod integrations;
mod model;
mod scanner;
mod state;
mod util;

use state::{AppCtx, SharedState};
use std::sync::Arc;
use tauri::{Emitter, Manager};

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
        .setup(|app| {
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

            let _ = app.handle().emit("deck://ready", true);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_snapshot,
            commands::refresh,
            commands::control_agent,
            commands::resolve_approval,
            commands::save_settings,
            commands::install_integration,
            commands::uninstall_integration,
            commands::open_path,
            commands::clear_events,
            commands::get_app_home,
            commands::reveal_data_dir,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AgentDeck");
}
