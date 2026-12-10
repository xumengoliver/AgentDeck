use crate::control;
use crate::model::*;
use crate::state::SharedState;
use crate::util;
use tauri::{Emitter, Manager, State};
use tokio::io::AsyncWriteExt;

async fn read_only(state: &State<'_, SharedState>) -> bool {
    state.inner.lock().await.settings.read_only
}

fn read_only_result() -> ControlResult {
    ControlResult::err("只读模式已开启，请先在设置中关闭只读模式")
}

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
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    Ok(control::control(&state, request).await)
}

#[tauri::command]
pub async fn resolve_approval(
    state: State<'_, SharedState>,
    decision: ApprovalDecision,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
pub async fn set_widget_enabled(
    state: State<'_, SharedState>,
    enabled: bool,
) -> Result<ControlResult, String> {
    {
        let mut inner = state.inner.lock().await;
        inner.settings.widget_enabled = enabled;
        if let Err(error) = inner.save_settings() {
            return Ok(ControlResult::err(error));
        }
    }
    let app = state.app.clone();
    let app_for_call = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = crate::windows::apply_widget_visible(&app_for_call, enabled);
    });
    state.emit_snapshot().await;
    Ok(ControlResult::ok(if enabled {
        "悬浮小组件已显示"
    } else {
        "悬浮小组件已隐藏"
    }))
}

fn open_github_url(url: &str) -> Result<(), String> {
    if !url.starts_with("https://github.com/login/device")
        && !url.starts_with("https://gist.github.com/")
    {
        return Err("只允许打开 GitHub 登录或 Gist 页面".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("无法打开浏览器：{error}"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Err("当前平台不支持自动打开浏览器".to_string())
    }
}

#[tauri::command]
pub async fn open_external(url: String) -> Result<(), String> {
    open_github_url(&url)
}

/// Open GitHub's device authorization page inside a dedicated Tauri window.
/// This bypasses every external-browser/LaunchServices failure mode and gives
/// the user the page immediately, even if the device-code request is slow.
#[tauri::command]
pub async fn open_github_login_window(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("https://github.com/login/device") {
        return Err("只允许打开 GitHub Device Flow 页面".to_string());
    }
    if let Some(window) = app.get_webview_window("github-login") {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let parsed = url
        .parse()
        .map_err(|error| format!("GitHub 登录地址无效：{error}"))?;
    tauri::WebviewWindowBuilder::new(&app, "github-login", tauri::WebviewUrl::External(parsed))
        .title("GitHub 登录")
        .inner_size(560.0, 760.0)
        .min_inner_size(420.0, 560.0)
        .resizable(true)
        .build()
        .map_err(|error| format!("无法打开 GitHub 登录窗口：{error}"))?;
    Ok(())
}

#[tauri::command]
pub async fn github_login_start(
    state: State<'_, SharedState>,
) -> Result<crate::sync::SyncSnapshot, String> {
    let result = {
        let mut sync = state.sync.lock().await;
        sync.start_login().await
    };
    state.emit_snapshot().await;
    result
}

#[tauri::command]
pub async fn github_login_poll(
    state: State<'_, SharedState>,
) -> Result<crate::sync::SyncSnapshot, String> {
    let result = {
        let mut sync = state.sync.lock().await;
        sync.poll_login().await
    };
    state.emit_snapshot().await;
    result
}

#[tauri::command]
pub async fn github_sync_setup_pin(
    state: State<'_, SharedState>,
    pin: String,
) -> Result<crate::sync::SyncSnapshot, String> {
    if read_only(&state).await {
        return Err("只读模式下不能启用配置同步".to_string());
    }
    let result = {
        let mut sync = state.sync.lock().await;
        sync.setup_pin(&pin).await
    };
    if result.is_ok() {
        state.reload_from_disk().await;
    }
    state.emit_snapshot().await;
    result
}

#[tauri::command]
pub async fn github_sync_now(
    state: State<'_, SharedState>,
) -> Result<crate::sync::SyncSnapshot, String> {
    if read_only(&state).await {
        return Err("只读模式下不能拉取或上传配置".to_string());
    }
    let result = {
        let mut sync = state.sync.lock().await;
        sync.sync_now().await
    };
    if result.is_ok() {
        state.reload_from_disk().await;
    }
    state.emit_snapshot().await;
    result
}

#[tauri::command]
pub async fn github_logout(
    state: State<'_, SharedState>,
) -> Result<crate::sync::SyncSnapshot, String> {
    let result = {
        let mut sync = state.sync.lock().await;
        sync.logout()
    };
    state.emit_snapshot().await;
    result
}

/// Open a window during which a screen that has never paired is accepted. With
/// several AgentDeck copies on one LAN, only the copy whose window is open
/// answers a new screen, so the pairing is deliberate instead of a race.
#[tauri::command]
pub async fn display_open_pairing(
    state: State<'_, SharedState>,
    seconds: Option<u64>,
) -> Result<ControlResult, String> {
    let secs = seconds.unwrap_or(120).clamp(30, 600);
    {
        let mut inner = state.inner.lock().await;
        if !inner.settings.display.enabled {
            return Ok(ControlResult::err("先打开「启用状态推送」再配对屏幕"));
        }
        inner.display_pairing_until =
            Some(std::time::Instant::now() + std::time::Duration::from_secs(secs));
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok(format!(
        "已开放配对 {secs} 秒：新屏幕在这段时间里会连到这台电脑"
    )))
}

/// Forget one paired screen. Its token stops working, so the screen is refused
/// on its next poll and has to pair again.
#[tauri::command]
pub async fn display_forget_device(
    state: State<'_, SharedState>,
    device_id: String,
) -> Result<ControlResult, String> {
    {
        let mut inner = state.inner.lock().await;
        let before = inner.settings.display.devices.len();
        inner
            .settings
            .display
            .devices
            .retain(|device| device.id != device_id);
        if inner.settings.display.devices.len() == before {
            return Ok(ControlResult::err("没有找到这台屏幕"));
        }
        if let Err(error) = inner.save_settings() {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok(
        "已解除配对：这台屏幕下次轮询会被拒绝，需要重新配对",
    ))
}

/// Forget every paired screen.
#[tauri::command]
pub async fn display_forget_all_devices(
    state: State<'_, SharedState>,
) -> Result<ControlResult, String> {
    {
        let mut inner = state.inner.lock().await;
        if inner.settings.display.devices.is_empty() {
            return Ok(ControlResult::ok("没有已配对的屏幕"));
        }
        inner.settings.display.devices.clear();
        if let Err(error) = inner.save_settings() {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("已解除全部配对"))
}

#[tauri::command]
pub async fn save_settings(
    state: State<'_, SharedState>,
    mut settings: Settings,
) -> Result<ControlResult, String> {
    if settings.port < 1024 {
        return Ok(ControlResult::err("端口必须大于 1023"));
    }
    settings.display.sanitize();
    // Screens are paired and revoked through their own commands; the settings
    // form edits the feed, not the device list, so it must not drop records.
    {
        let inner = state.inner.lock().await;
        settings.display.devices = inner.settings.display.devices.clone();
    }
    let old_port = {
        let inner = state.inner.lock().await;
        inner.settings.port
    };
    let previous_launch = {
        let inner = state.inner.lock().await;
        inner.settings.launch_at_login
    };
    let previous_widget_enabled = {
        let inner = state.inner.lock().await;
        inner.settings.widget_enabled
    };
    let mut autostart_warning: Option<String> = None;
    if settings.launch_at_login != previous_launch {
        match apply_autostart(&state.app, settings.launch_at_login) {
            Ok(warning) => autostart_warning = warning,
            Err(error) => autostart_warning = Some(error),
        }
    }
    {
        let mut inner = state.inner.lock().await;
        inner.settings = settings.clone();
        if let Err(error) = inner.save_settings() {
            return Ok(ControlResult::err(error));
        }
    }
    if previous_widget_enabled != settings.widget_enabled {
        let app = state.app.clone();
        let enabled = settings.widget_enabled;
        let app_for_call = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = crate::windows::apply_widget_visible(&app_for_call, enabled);
        });
    }
    // The display feed re-reads enable, port and token from the saved state.
    state.display_reload.send_modify(|_| ());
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

/// Bring the system login item in line with the "launch at login" setting.
/// The message, when there is one, is something the user still has to confirm
/// in the system settings.
fn apply_autostart(app: &tauri::AppHandle, enabled: bool) -> Result<Option<String>, String> {
    crate::autostart::apply(app, enabled)
}

/// Flip "launch at login" from the tray menu and save it right away. The
/// setting only changes once the system login item has been updated.
pub async fn toggle_launch_at_login(state: SharedState) -> Result<bool, String> {
    let enabled = {
        let inner = state.inner.lock().await;
        !inner.settings.launch_at_login
    };
    if let Some(warning) = apply_autostart(&state.app, enabled)? {
        tracing::info!("{warning}");
    }
    {
        let mut inner = state.inner.lock().await;
        inner.settings.launch_at_login = enabled;
        inner.save_settings()?;
    }
    state.emit_snapshot().await;
    Ok(enabled)
}

#[tauri::command]
pub async fn install_integration(
    state: State<'_, SharedState>,
    provider: ProviderId,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
    crate::windows::show_quota_popover(&state.app, None);
    Ok(ControlResult::ok("限额监控已打开"))
}

#[tauri::command]
pub async fn close_quota_widget(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    crate::windows::close_quota_popover(&state.app);
    Ok(ControlResult::ok("限额监控已收起"))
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

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_name: String,
    pub release_url: String,
    pub download_url: Option<String>,
    pub notes: String,
}

fn version_key(value: &str) -> Vec<u64> {
    value
        .trim()
        .trim_start_matches('v')
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect()
}

/// Installer names to look for on the latest release, most preferred first.
fn update_asset_suffixes() -> Vec<&'static str> {
    if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            vec!["-macOS-arm64.dmg", ".dmg"]
        } else {
            vec!["-macOS-x64.dmg", "-macOS-x86_64.dmg", ".dmg"]
        }
    } else if cfg!(target_os = "windows") {
        vec!["-windows-x64-setup.exe", "-setup.exe", ".msi"]
    } else {
        vec![".AppImage", ".deb"]
    }
}

fn find_update_asset<'a>(
    assets: &'a [serde_json::Value],
    suffixes: &[&str],
) -> Option<&'a serde_json::Value> {
    suffixes.iter().find_map(|suffix| {
        assets.iter().find(|asset| {
            asset
                .get("name")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|name| name.ends_with(suffix))
        })
    })
}

/// The release asset's file name, so the download keeps the name the release
/// page shows (and the installer keeps its extension).
fn update_file_name(download_url: &str) -> Option<&str> {
    download_url
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty() && !name.contains('/') && !name.contains('\\'))
}

#[tauri::command]
pub async fn check_update(state: State<'_, SharedState>) -> Result<UpdateInfo, String> {
    let response = state
        .http
        .get("https://api.github.com/repos/xumengoliver/AgentDeck/releases/latest")
        .header(reqwest::header::USER_AGENT, "AgentDeck-update-check")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("检查更新失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("GitHub 返回 {}", response.status().as_u16()));
    }
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("更新响应解析失败：{error}"))?;
    let latest = value
        .get("tag_name")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .trim_start_matches('v')
        .to_string();
    let current = crate::model::APP_VERSION.to_string();
    let available = !latest.is_empty() && version_key(&latest) > version_key(&current);
    let download_url = value
        .get("assets")
        .and_then(serde_json::Value::as_array)
        .and_then(|assets| {
            find_update_asset(assets, &update_asset_suffixes()).and_then(|asset| {
                asset
                    .get("browser_download_url")?
                    .as_str()
                    .map(str::to_string)
            })
        });
    Ok(UpdateInfo {
        current_version: current,
        latest_version: latest,
        update_available: available,
        release_name: value
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("AgentDeck")
            .to_string(),
        release_url: value
            .get("html_url")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("https://github.com/xumengoliver/AgentDeck/releases")
            .to_string(),
        download_url,
        notes: value
            .get("body")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(4000)
            .collect(),
    })
}

/// Streaming progress for the settings page's update card. Single-word fields,
/// so it serializes the same with or without `rename_all = "camelCase"`.
#[derive(Clone, serde::Serialize)]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
}

/// Push one progress sample to the settings UI. Progress is cosmetic, so a
/// failed emit (e.g. the window closed mid-download) must never abort it.
fn emit_update_progress(state: &State<'_, SharedState>, downloaded: u64, total: Option<u64>) {
    let _ = state.app.emit(
        "deck://update-progress",
        UpdateProgress { downloaded, total },
    );
}

/// Bytes between progress events: a flat 256 KiB, or 2% of the asset when that
/// is coarser, so a large installer does not spam hundreds of events.
fn update_progress_step(total: Option<u64>) -> u64 {
    const BYTE_STEP: u64 = 256 * 1024;
    const MAX_REPORTS: u64 = 50;
    total
        .map(|total| (total / MAX_REPORTS).max(BYTE_STEP))
        .unwrap_or(BYTE_STEP)
}

/// Stream `response` into `file`, emitting `deck://update-progress` as chunks
/// land, and return the number of bytes written.
async fn write_update_file(
    state: &State<'_, SharedState>,
    response: &mut reqwest::Response,
    file: &std::path::Path,
    total: Option<u64>,
) -> Result<u64, String> {
    let mut output = tokio::fs::File::create(file)
        .await
        .map_err(|error| format!("写入更新包失败：{error}"))?;
    let mut downloaded = 0u64;
    let mut next_report = update_progress_step(total);
    emit_update_progress(state, downloaded, total);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取更新包失败：{error}"))?
    {
        output
            .write_all(&chunk)
            .await
            .map_err(|error| format!("写入更新包失败：{error}"))?;
        downloaded += chunk.len() as u64;
        if downloaded >= next_report {
            emit_update_progress(state, downloaded, total);
            next_report = downloaded + update_progress_step(total);
        }
    }
    output
        .flush()
        .await
        .map_err(|error| format!("写入更新包失败：{error}"))?;
    emit_update_progress(state, downloaded, total);
    Ok(downloaded)
}

#[tauri::command]
pub async fn download_update(
    state: State<'_, SharedState>,
    download_url: String,
    latest_version: String,
) -> Result<ControlResult, String> {
    let allowed =
        download_url.starts_with("https://github.com/xumengoliver/AgentDeck/releases/download/");
    if !allowed {
        return Ok(ControlResult::err("非法的更新下载地址"));
    }
    let mut response = state
        .http
        .get(&download_url)
        .header(reqwest::header::USER_AGENT, "AgentDeck-update")
        .timeout(std::time::Duration::from_secs(180))
        .send()
        .await
        .map_err(|error| format!("下载更新失败：{error}"))?;
    if !response.status().is_success() {
        return Ok(ControlResult::err(format!(
            "下载更新失败：HTTP {}",
            response.status().as_u16()
        )));
    }
    let total = response.content_length();
    let dir = dirs::download_dir().ok_or_else(|| "找不到下载目录".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建下载目录：{error}"))?;
    let file_name = update_file_name(&download_url)
        .map(str::to_string)
        .unwrap_or_else(|| format!("AgentDeck-{latest_version}-update.bin"));
    let file = dir.join(file_name);
    if let Err(error) = write_update_file(&state, &mut response, &file, total).await {
        // The stream failed halfway: drop the partial installer so a retry
        // does not leave a corrupt file in the download folder.
        let _ = tokio::fs::remove_file(&file).await;
        return Err(error);
    }
    let path = file.to_string_lossy().to_string();
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("/usr/bin/open")
            .arg(&file)
            .spawn();
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Err(error) = open::that(&file) {
            return Ok(ControlResult::err(format!(
                "更新包已下载，但无法打开：{error}"
            )));
        }
    }
    Ok(ControlResult::ok(format!(
        "更新包已下载并通过安装器打开：{path}"
    )))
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
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
    if read_only(&state).await {
        return Ok(read_only_result());
    }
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
pub async fn refresh_provider_pools(
    state: State<'_, SharedState>,
) -> Result<ControlResult, String> {
    state.refresh_provider_pools().await;
    Ok(ControlResult::ok("其他账号池已刷新"))
}

#[tauri::command]
pub async fn save_provider_pool_account(
    state: State<'_, SharedState>,
    provider: String,
    account: crate::provider_pool::AccountInput,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        if let Err(error) = inner.provider_pools.upsert(&provider, account) {
            return Ok(ControlResult::err(error));
        }
        if let Err(error) = inner.provider_pools.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.refresh_provider_pools().await;
    Ok(ControlResult::ok("账号已保存"))
}

#[tauri::command]
pub async fn delete_provider_pool_account(
    state: State<'_, SharedState>,
    provider: String,
    id: String,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        if !inner.provider_pools.delete(&provider, &id) {
            return Ok(ControlResult::err("账号不存在"));
        }
        if let Err(error) = inner.provider_pools.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("账号已删除"))
}

#[tauri::command]
pub async fn set_provider_pool_enabled(
    state: State<'_, SharedState>,
    provider: String,
    enabled: bool,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        inner.provider_pools.set_enabled(&provider, enabled);
        if let Err(error) = inner.provider_pools.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok(if enabled {
        "账号池已启用"
    } else {
        "账号池已停用"
    }))
}

#[tauri::command]
pub async fn set_provider_pool_strategy(
    state: State<'_, SharedState>,
    provider: String,
    strategy: crate::provider_pool::PoolStrategy,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        inner.provider_pools.set_strategy(&provider, strategy);
        if let Err(error) = inner.provider_pools.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("切换策略已更新"))
}

#[tauri::command]
pub async fn refresh_deepseek_pool(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    state.refresh_deepseek_pool().await;
    Ok(ControlResult::ok("DeepSeek 余额已刷新"))
}

#[tauri::command]
pub async fn save_deepseek_account(
    state: State<'_, SharedState>,
    account: crate::deepseek_pool::DeepseekAccountInput,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        if let Err(error) = inner.deepseek_pool.upsert(account) {
            return Ok(ControlResult::err(error));
        }
        if let Err(error) = inner.deepseek_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.refresh_deepseek_pool().await;
    state.emit_snapshot().await;
    Ok(ControlResult::ok("DeepSeek 账号已保存"))
}

#[tauri::command]
pub async fn delete_deepseek_account(
    state: State<'_, SharedState>,
    id: String,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        if !inner.deepseek_pool.delete(&id) {
            return Ok(ControlResult::err("DeepSeek 账号不存在"));
        }
        if let Err(error) = inner.deepseek_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("DeepSeek 账号已删除"))
}

#[tauri::command]
pub async fn set_deepseek_pool_enabled(
    state: State<'_, SharedState>,
    enabled: bool,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        inner.deepseek_pool.set_enabled(enabled);
        if let Err(error) = inner.deepseek_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    if enabled {
        state.refresh_deepseek_pool().await;
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok(if enabled {
        "DeepSeek 账号池已启用"
    } else {
        "DeepSeek 账号池已停用"
    }))
}

#[tauri::command]
pub async fn set_deepseek_pool_strategy(
    state: State<'_, SharedState>,
    strategy: crate::deepseek_pool::DeepseekStrategy,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let app_home = { state.inner.lock().await.app_home.clone() };
    {
        let mut inner = state.inner.lock().await;
        inner.deepseek_pool.set_strategy(strategy);
        if let Err(error) = inner.deepseek_pool.save(&app_home) {
            return Ok(ControlResult::err(error));
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok("DeepSeek 切换策略已更新"))
}

#[tauri::command]
pub async fn refresh_zcode_pool(state: State<'_, SharedState>) -> Result<ControlResult, String> {
    {
        let mut inner = state.inner.lock().await;
        inner.zcode_pool.clear_failures();
    }
    state.refresh_zcode_pool().await;
    Ok(ControlResult::ok("账号额度已刷新"))
}
#[tauri::command]
pub async fn use_zcode_reset_card(
    state: State<'_, SharedState>,
    account_id: String,
    reset_type: String,
) -> Result<ControlResult, String> {
    if read_only(&state).await {
        return Ok(read_only_result());
    }
    let (account, card) = {
        let inner = state.inner.lock().await;
        let account = inner
            .zcode_pool
            .config
            .accounts
            .iter()
            .find(|item| item.id == account_id)
            .cloned()
            .ok_or_else(|| "账号不存在".to_string())?;
        let cards = inner
            .zcode_pool
            .snapshot("", chrono::Utc::now().timestamp_millis())
            .accounts
            .into_iter()
            .find(|item| item.id == account_id)
            .map(|item| item.reset_cards)
            .unwrap_or_default();
        let card = if reset_type == "week" {
            cards.week.first().cloned()
        } else if reset_type == "five_hour" {
            cards.five_hour.first().cloned()
        } else {
            return Err("未知的重置卡类型".to_string());
        };
        (account, card.ok_or_else(|| "没有可用的重置卡".to_string())?)
    };
    let cards =
        crate::zcode_pool::use_reset_card(&state.http, &account, &reset_type, &card).await?;
    let quotas =
        crate::zcode_pool::refresh_quotas(&state.http, std::slice::from_ref(&account)).await;
    {
        let mut inner = state.inner.lock().await;
        inner.zcode_pool.apply_reset_cards(&account.id, cards);
        for (id, quota) in quotas {
            inner.zcode_pool.apply_quota(&id, quota);
        }
    }
    state.emit_snapshot().await;
    Ok(ControlResult::ok(if reset_type == "week" {
        "已使用周额度重置卡"
    } else {
        "已使用 5 小时额度重置卡"
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_the_most_preferred_installer_asset() {
        let assets = vec![
            json!({
                "name": "AgentDeck-0.11.0-source.zip",
                "browser_download_url": "https://example.com/source.zip"
            }),
            json!({
                "name": "AgentDeck-0.11.0-windows-x64.msi",
                "browser_download_url": "https://example.com/setup.msi"
            }),
            json!({
                "name": "AgentDeck-0.11.0-windows-x64-setup.exe",
                "browser_download_url": "https://example.com/setup.exe"
            }),
        ];
        let picked = find_update_asset(&assets, &["-windows-x64-setup.exe", ".msi"]).unwrap();
        assert_eq!(
            picked["browser_download_url"],
            "https://example.com/setup.exe"
        );
    }

    #[test]
    fn falls_back_to_the_next_suffix() {
        let assets = vec![json!({
            "name": "AgentDeck-0.11.0-windows-x64.msi",
            "browser_download_url": "https://example.com/setup.msi"
        })];
        let picked = find_update_asset(&assets, &["-windows-x64-setup.exe", ".msi"]).unwrap();
        assert_eq!(
            picked["browser_download_url"],
            "https://example.com/setup.msi"
        );
    }

    #[test]
    fn ignores_assets_without_a_match() {
        let assets = vec![json!({"name": "AgentDeck-0.11.0-source.zip"})];
        assert!(find_update_asset(&assets, &["-setup.exe", ".msi"]).is_none());
    }

    #[test]
    fn keeps_the_asset_name_from_the_download_url() {
        assert_eq!(
            update_file_name(
                "https://github.com/xumengoliver/AgentDeck/releases/download/v0.11.0/AgentDeck-0.11.0-windows-x64-setup.exe"
            ),
            Some("AgentDeck-0.11.0-windows-x64-setup.exe")
        );
        assert_eq!(update_file_name("https://example.com/"), None);
    }

    #[test]
    fn prefers_the_current_platform_installer() {
        let suffixes = update_asset_suffixes();
        assert!(!suffixes.is_empty());
        #[cfg(target_os = "windows")]
        assert_eq!(suffixes[0], "-windows-x64-setup.exe");
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        assert_eq!(suffixes[0], "-macOS-arm64.dmg");
    }

    #[test]
    fn reports_progress_in_bounded_steps() {
        // No content length: fall back to a flat byte step.
        assert_eq!(update_progress_step(None), 256 * 1024);
        // Small assets still move in the byte step rather than 2% ticks.
        assert_eq!(update_progress_step(Some(4 * 1024 * 1024)), 256 * 1024);
        // Large installers report every 2% instead.
        assert_eq!(
            update_progress_step(Some(100 * 1024 * 1024)),
            2 * 1024 * 1024
        );
    }

    #[test]
    fn serializes_update_progress_for_the_settings_listener() {
        let known = UpdateProgress {
            downloaded: 50,
            total: Some(100),
        };
        assert_eq!(
            serde_json::to_value(known).unwrap(),
            json!({"downloaded": 50, "total": 100})
        );
        let unknown = UpdateProgress {
            downloaded: 50,
            total: None,
        };
        assert_eq!(
            serde_json::to_value(unknown).unwrap(),
            json!({"downloaded": 50, "total": null})
        );
    }
}
