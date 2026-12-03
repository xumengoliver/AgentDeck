use crate::control;
use crate::model::*;
use crate::state::SharedState;
use crate::util;
use tauri::State;
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;

#[tauri::command]
pub async fn get_snapshot(state: State<'_, SharedState>) -> Result<DashboardSnapshot, String> {
    state.note_snapshot_read();
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn refresh(state: State<'_, SharedState>) -> Result<DashboardSnapshot, String> {
    Ok(state.scan_and_emit().await)
}

#[tauri::command]
pub async fn control_agent(
    state: State<'_, SharedState>,
    request: ControlRequest,
) -> Result<ControlResult, String> {
    Ok(control::control(&state, request).await)
}

#[tauri::command]
pub async fn resolve_approval(
    state: State<'_, SharedState>,
    decision: ApprovalDecision,
) -> Result<ControlResult, String> {
    let resolved = {
        let mut inner = state.inner.lock().await;
        inner.resolve_approval(&decision.approval_id, decision.decision)
    };
    let Some(approval) = resolved else {
        return Ok(ControlResult::err("审批请求不存在或已被处理"));
    };
    state.emit_snapshot().await;
    Ok(ControlResult::ok(match approval.status {
        ApprovalStatus::Approved => "已批准，Agent 将继续执行",
        ApprovalStatus::Denied => "已拒绝该操作",
        _ => "审批请求已处理",
    }))
}

#[tauri::command]
pub async fn save_settings(
    state: State<'_, SharedState>,
    settings: Settings,
) -> Result<ControlResult, String> {
    if settings.port < 1024 {
        return Ok(ControlResult::err("端口必须大于 1023"));
    }
    let old_port = {
        let inner = state.inner.lock().await;
        inner.settings.port
    };
    let previous_launch = {
        let inner = state.inner.lock().await;
        inner.settings.launch_at_login
    };
    let mut autostart_warning: Option<String> = None;
    if settings.launch_at_login != previous_launch {
        let autolaunch = state.app.autolaunch();
        let autostart_result = if settings.launch_at_login {
            autolaunch.enable()
        } else {
            autolaunch.disable()
        };
        if let Err(error) = autostart_result {
            autostart_warning = Some(format!("开机自启更新失败：{error}"));
        }
    }
    {
        let mut inner = state.inner.lock().await;
        inner.settings = settings.clone();
        if let Err(error) = inner.save_settings() {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    if let Some(warning) = autostart_warning {
        return Ok(ControlResult::ok(format!("设置已保存；{warning}")));
    }
    if old_port != settings.port {
        Ok(ControlResult::ok(format!(
            "设置已保存。端口从 {old_port} 改为 {}，重启 AgentDeck 后生效",
            settings.port
        )))
    } else {
        Ok(ControlResult::ok("设置已保存"))
    }
}

#[tauri::command]
pub async fn install_integration(
    state: State<'_, SharedState>,
    provider: ProviderId,
) -> Result<ControlResult, String> {
    let (home, app_home, port, settings) = {
        let inner = state.inner.lock().await;
        (
            inner.home.clone(),
            inner.app_home.clone(),
            inner.settings.port,
            inner.settings.clone(),
        )
    };
    let ctx = crate::adapter::InstallContext::new(home, app_home, port, settings);
    let result = crate::integrations::install(provider, &ctx);
    state.scan_and_emit().await;
    Ok(result)
}

#[tauri::command]
pub async fn uninstall_integration(
    state: State<'_, SharedState>,
    provider: ProviderId,
) -> Result<ControlResult, String> {
    let (home, app_home, port, settings) = {
        let inner = state.inner.lock().await;
        (
            inner.home.clone(),
            inner.app_home.clone(),
            inner.settings.port,
            inner.settings.clone(),
        )
    };
    let ctx = crate::adapter::InstallContext::new(home, app_home, port, settings);
    let result = crate::integrations::uninstall(provider, &ctx);
    state.scan_and_emit().await;
    Ok(result)
}

#[tauri::command]
pub async fn open_path(path: String) -> Result<ControlResult, String> {
    Ok(control::open_folder(&path))
}

#[tauri::command]
pub async fn clear_events(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    {
        let mut inner = state.inner.lock().await;
        inner.events.clear();
        inner.previous.clear();
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("活动记录已清空"))
}

#[tauri::command]
pub async fn get_app_home(state: State<'_, SharedState>) -> Result<String, String> {
    let inner = state.inner.lock().await;
    Ok(inner.app_home.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn reveal_data_dir(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    let path = {
        let inner = state.inner.lock().await;
        inner.app_home.clone()
    };
    if let Err(error) = util::ensure_dir(&path) {
        return Ok(ControlResult::err(format!("无法创建数据目录：{error}")));
    }
    Ok(control::open_folder(&path.to_string_lossy()))
}

#[tauri::command]
pub async fn open_dashboard(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    crate::windows::open_dashboard(&state.app);
    Ok(ControlResult::ok("已打开完整控制台"))
}

#[tauri::command]
pub async fn open_widget(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    crate::windows::open_widget(&state.app);
    Ok(ControlResult::ok("已切换到悬浮小组件"))
}

#[tauri::command]
pub fn open_quota_widget(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    match crate::windows::open_quota_widget(&state.app) {
        Ok(()) => Ok(ControlResult::ok("限额重置小组件已打开")),
        Err(error) => {
            tracing::error!("failed to open quota widget: {error}");
            Err(format!("无法打开限额小组件：{error}"))
        }
    }
}

#[tauri::command]
pub async fn close_quota_widget(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    crate::windows::close_quota_widget(&state.app);
    Ok(ControlResult::ok("限额重置小组件已收起"))
}

#[tauri::command]
pub fn show_quota_cards(
    state: State<'_, SharedState>,
    ids: Vec<String>,
) -> Result<ControlResult, String> {
    crate::windows::show_quota_cards(&state.app, &ids)
        .map_err(|error| format!("无法显示限额悬浮条：{error}"))?;
    Ok(ControlResult::ok("限额悬浮条已显示"))
}

#[tauri::command]
pub fn sync_quota_cards(
    state: State<'_, SharedState>,
    ids: Vec<String>,
) -> Result<ControlResult, String> {
    crate::windows::sync_quota_cards_hidden(&state.app, &ids)
        .map_err(|error| format!("无法同步限额悬浮条：{error}"))?;
    Ok(ControlResult::ok("限额悬浮条已同步"))
}

#[tauri::command]
pub fn dismiss_quota_card(
    state: State<'_, SharedState>,
    id: String,
) -> Result<ControlResult, String> {
    crate::windows::dismiss_quota_card(&state.app, &id);
    Ok(ControlResult::ok("已收起该限额悬浮条"))
}

#[tauri::command]
pub async fn notify_quota_warning(
    state: State<'_, SharedState>,
    title: String,
    body: String,
) -> Result<ControlResult, String> {
    let enabled = { state.inner.lock().await.settings.notifications };
    if enabled {
        state.notify_native(None, &title, &body, false);
    }
    Ok(ControlResult::ok(if enabled {
        "已发送额度提醒"
    } else {
        "系统通知已关闭"
    }))
}

#[tauri::command]
pub async fn quit_app(state: State<'_, SharedState>) -> Result<(), String> {
    state.app.exit(0);
    Ok(())
}

#[tauri::command]
pub async fn save_zcode_account(
    state: State<'_, SharedState>,
    account: crate::zcode_pool::ZcodeAccountInput,
) -> Result<ControlResult, String> {
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        if let Err(error) = inner.zcode_pool.upsert(account) {
            return Ok(ControlResult::err(error));
        }
        if let Err(error) = inner.zcode_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.refresh_zcode_pool().await;
    state.emit_snapshot().await;
    Ok(ControlResult::ok("账号已保存"))
}

#[tauri::command]
pub async fn delete_zcode_account(
    state: State<'_, SharedState>,
    id: String,
) -> Result<ControlResult, String> {
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        if !inner.zcode_pool.delete(&id) {
            return Ok(ControlResult::err("账号不存在"));
        }
        if let Err(error) = inner.zcode_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("账号已删除"))
}

#[tauri::command]
pub async fn set_zcode_pool_enabled(
    state: State<'_, SharedState>,
    enabled: bool,
) -> Result<ControlResult, String> {
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        inner.zcode_pool.set_enabled(enabled);
        if let Err(error) = inner.zcode_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    if enabled {
        state.refresh_zcode_pool().await;
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok(if enabled {
        "ZCode 账号池已启用"
    } else {
        "ZCode 账号池已停用"
    }))
}

#[tauri::command]
pub async fn set_zcode_pool_strategy(
    state: State<'_, SharedState>,
    strategy: crate::zcode_pool::ZcodePoolStrategy,
) -> Result<ControlResult, String> {
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        inner.zcode_pool.set_strategy(strategy);
        if let Err(error) = inner.zcode_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("账号切换策略已更新"))
}

#[tauri::command]
pub async fn refresh_zcode_pool(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    state.refresh_zcode_pool().await;
    Ok(ControlResult::ok("账号额度已刷新"))
}
