use crate::adapter::InstallContext;
use crate::model::{ControlResult, ProviderId};
use crate::util;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

const HOOK_MARKER: &str = "agentdeck-hook";
const STATUSLINE_MARKER: &str = "agentdeck-statusline";

const HOOK_EVENTS: &[(&str, Option<&str>)] = &[
    ("SessionStart", None),
    ("UserPromptSubmit", None),
    ("PreToolUse", Some("Bash|Write|Edit|MultiEdit|NotebookEdit")),
    ("PostToolUse", None),
    ("PostToolUseFailure", None),
    ("Notification", None),
    ("Stop", None),
    ("SubagentStop", None),
    ("StopFailure", None),
    ("SessionEnd", None),
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeInstallState {
    installed_at: String,
    hook_script: String,
    statusline_script: Option<String>,
    statusline_installed: bool,
    settings_backup: Option<String>,
    port: u16,
}

pub fn install(provider: ProviderId, ctx: &InstallContext) -> ControlResult {
    match provider {
        ProviderId::Claude => install_claude(ctx),
        ProviderId::Codex => ControlResult::ok(
            "Codex CLI 无需安装：AgentDeck 已自动监听 ~/.codex/sessions 的 rollout 记录",
        ),
        ProviderId::Dsh => ControlResult::ok("DSH 无需安装：已自动读取会话投影缓存与事件日志"),
        ProviderId::Opencode => {
            ControlResult::ok("OpenCode 无需安装：已自动只读本地 SQLite 与会话服务")
        }
        ProviderId::Zcode => ControlResult::ok("ZCode 无需安装：已通过只读 SQLite 发现会话"),
        ProviderId::Gemini => {
            ControlResult::ok("Gemini CLI 无需安装：已自动监听 ~/.gemini/tmp 的会话日志")
        }
        ProviderId::Cursor => ControlResult::err(
            "Cursor 尚不支持自动安装：当前版本只展示检测状态，实验性 hooks 接入将在后续版本提供",
        ),
        ProviderId::Generic => ControlResult::ok("通用 HTTP 入口已就绪，无需安装"),
    }
}

pub fn uninstall(provider: ProviderId, ctx: &InstallContext) -> ControlResult {
    match provider {
        ProviderId::Claude => uninstall_claude(ctx),
        ProviderId::Generic => ControlResult::ok("通用 HTTP 入口始终可用，无需移除"),
        _ => ControlResult::err("该平台是自动检测适配器，没有可移除的安装项"),
    }
}

fn claude_config_dir(ctx: &InstallContext) -> PathBuf {
    if let Ok(value) = std::env::var("CLAUDE_CONFIG_DIR") {
        if !value.trim().is_empty() {
            return PathBuf::from(value);
        }
    }
    ctx.home.join(".claude")
}

fn install_claude(ctx: &InstallContext) -> ControlResult {
    if cfg!(windows) {
        return ControlResult::err(
            "Windows 的 Claude hooks 自动安装尚未开放；请参考接入页文档手动把 hook JSON 转发到本地网关",
        );
    }
    let config_dir = claude_config_dir(ctx);
    let settings_path = config_dir.join("settings.json");
    let bin_dir = ctx.app_home.join("bin");
    let integrations_dir = ctx.app_home.join("integrations");
    let backups_dir = ctx.app_home.join("backups");
    if let Err(error) = util::ensure_dir(&bin_dir)
        .and_then(|_| util::ensure_dir(&integrations_dir))
        .and_then(|_| util::ensure_dir(&backups_dir))
    {
        return ControlResult::err(format!("无法创建 AgentDeck 目录：{error}"));
    }

    let hook_script = bin_dir.join("agentdeck-hook");
    let hook_body = hook_script_body(ctx.port);
    if let Err(error) = write_executable(&hook_script, &hook_body) {
        return ControlResult::err(format!("无法写入 hook 脚本：{error}"));
    }

    let settings_existed = settings_path.exists();
    let mut settings = match read_json_object(&settings_path) {
        Some(settings) => settings,
        None if settings_existed => {
            return ControlResult::err(
                "无法解析现有的 ~/.claude/settings.json；为避免破坏配置，AgentDeck 未做任何修改",
            );
        }
        None => Map::new(),
    };
    let backup_path = settings_path.exists().then(|| {
        let backup = backups_dir.join(format!(
            "claude-settings-{}.json",
            Utc::now().format("%Y%m%d-%H%M%S")
        ));
        let _ = fs::copy(&settings_path, &backup);
        backup.to_string_lossy().to_string()
    });

    let mut statusline_installed = false;
    let mut statusline_script: Option<String> = None;
    if settings.get("statusLine").is_none() {
        let script = bin_dir.join("agentdeck-statusline");
        let body = statusline_script_body(ctx.port);
        if write_executable(&script, &body).is_ok() {
            settings.insert(
                "statusLine".to_string(),
                json!({
                    "type": "command",
                    "command": format!("\"{}\"", quote_path(&script)),
                    "padding": 0,
                    "refreshInterval": 5
                }),
            );
            statusline_installed = true;
            statusline_script = Some(script.to_string_lossy().to_string());
        }
    }

    let hooks = settings
        .entry("hooks".to_string())
        .or_insert_with(|| json!({}));
    if !hooks.is_object() {
        *hooks = json!({});
    }
    if let Some(hooks_obj) = hooks.as_object_mut() {
        for (event, matcher) in HOOK_EVENTS {
            let entry = hooks_obj
                .entry((*event).to_string())
                .or_insert_with(|| json!([]));
            if !entry.is_array() {
                *entry = json!([]);
            }
            let array = entry.as_array_mut().expect("array ensured above");
            let already = array.iter().any(|group| {
                group
                    .get("hooks")
                    .and_then(|value| value.as_array())
                    .map(|hooks| {
                        hooks.iter().any(|hook| {
                            hook.get("command")
                                .and_then(|value| value.as_str())
                                .map(|command| command.contains(HOOK_MARKER))
                                .unwrap_or(false)
                        })
                    })
                    .unwrap_or(false)
            });
            if already {
                continue;
            }
            let command = format!("\"{}\"", quote_path(&hook_script));
            let mut hook = Map::new();
            hook.insert("type".to_string(), json!("command"));
            hook.insert("command".to_string(), json!(command));
            hook.insert("timeout".to_string(), json!(60));
            hook.insert("statusMessage".to_string(), json!("AgentDeck 同步中"));
            let mut group = Map::new();
            if let Some(matcher) = matcher {
                group.insert("matcher".to_string(), json!(matcher));
            }
            group.insert("hooks".to_string(), json!([Value::Object(hook)]));
            array.push(Value::Object(group));
        }
    }

    if let Some(parent) = settings_path.parent() {
        if let Err(error) = util::ensure_dir(parent) {
            return ControlResult::err(format!("无法创建 Claude 配置目录：{error}"));
        }
    }
    if let Err(error) = util::write_json(&settings_path, &Value::Object(settings.clone())) {
        return ControlResult::err(format!("无法写入 Claude settings.json：{error}"));
    }

    let state = ClaudeInstallState {
        installed_at: util::iso_now(),
        hook_script: hook_script.to_string_lossy().to_string(),
        statusline_script,
        statusline_installed,
        settings_backup: backup_path,
        port: ctx.port,
    };
    if let Err(error) = util::write_json(&integrations_dir.join("claude.json"), &state) {
        return ControlResult::err(format!("Claude hooks 已写入，但元数据保存失败：{error}"));
    }

    ControlResult::ok(if statusline_installed {
        "Claude Code 接入完成：已安装状态 hooks 与 statusLine（额度、成本与上下文可实时采集）"
    } else {
        "Claude Code 接入完成：已安装状态 hooks；检测到已有 statusLine，额度采集保持用户原配置"
    })
}

fn uninstall_claude(ctx: &InstallContext) -> ControlResult {
    let config_dir = claude_config_dir(ctx);
    let settings_path = config_dir.join("settings.json");
    let state_path = ctx.app_home.join("integrations").join("claude.json");
    let state: Option<ClaudeInstallState> = util::read_json(&state_path);
    let Some(mut settings) = read_json_object(&settings_path) else {
        let _ = fs::remove_file(&state_path);
        return ControlResult::ok("未找到 Claude 配置文件，已清理 AgentDeck 安装元数据");
    };

    if let Some(hooks) = settings
        .get_mut("hooks")
        .and_then(|value| value.as_object_mut())
    {
        let events: Vec<String> = hooks.keys().cloned().collect();
        for event in events {
            if let Some(array) = hooks.get_mut(&event).and_then(|value| value.as_array_mut()) {
                array.retain(|group| {
                    !group
                        .get("hooks")
                        .and_then(|value| value.as_array())
                        .map(|hooks| {
                            hooks.iter().any(|hook| {
                                hook.get("command")
                                    .and_then(|value| value.as_str())
                                    .map(|command| command.contains(HOOK_MARKER))
                                    .unwrap_or(false)
                            })
                        })
                        .unwrap_or(false)
                });
                if array.is_empty() {
                    hooks.remove(&event);
                }
            }
        }
        if hooks.is_empty() {
            settings.remove("hooks");
        }
    }

    let remove_statusline = settings
        .get("statusLine")
        .and_then(|value| value.get("command"))
        .and_then(|value| value.as_str())
        .map(|command| command.contains(STATUSLINE_MARKER))
        .unwrap_or(false);
    if remove_statusline {
        settings.remove("statusLine");
    }

    if let Err(error) = util::write_json(&settings_path, &Value::Object(settings)) {
        return ControlResult::err(format!("无法更新 Claude settings.json：{error}"));
    }
    if let Some(state) = state {
        let _ = fs::remove_file(state.hook_script);
        if let Some(script) = state.statusline_script {
            let _ = fs::remove_file(script);
        }
    }
    let _ = fs::remove_file(state_path);
    let _ = remove_empty_dir(&ctx.app_home.join("integrations"));
    let _ = remove_empty_dir(&ctx.app_home.join("bin"));
    ControlResult::ok(
        "Claude Code 接入已移除：hooks 与 statusLine 已恢复，备份保留在 ~/.agentdeck/backups",
    )
}

fn hook_script_body(port: u16) -> String {
    format!(
        "#!/bin/sh\n# Auto-generated by AgentDeck. Forwards Claude Code hook JSON to the local bridge.\n# Remove this file and the matching hooks in settings.json to uninstall.\ncurl -sS --max-time 55 -X POST -H 'Content-Type: application/json' --data-binary @- 'http://127.0.0.1:{port}/hooks/claude' 2>/dev/null\nexit 0\n"
    )
}

fn statusline_script_body(port: u16) -> String {
    format!(
        "#!/bin/sh\n# Auto-generated by AgentDeck: tee Claude statusLine snapshots into the local bridge.\ninput=$(cat)\n(printf '%s' \"$input\" | curl -sS --max-time 0.3 -X POST -H 'Content-Type: application/json' --data-binary @- 'http://127.0.0.1:{port}/statusline/claude' >/dev/null 2>&1 &)\nprintf 'AgentDeck · 状态已同步'\n"
    )
}

/// Keep generated hook scripts pointed at the current gateway port after a
/// settings change and restart. This is a no-op when Claude hooks aren't installed.
pub fn sync_ports(ctx: &InstallContext) {
    let state_path = ctx.app_home.join("integrations").join("claude.json");
    let Some(mut state) = util::read_json::<ClaudeInstallState>(&state_path) else {
        return;
    };
    if state.port == ctx.port {
        return;
    }
    let hook_script = PathBuf::from(&state.hook_script);
    if hook_script.exists() {
        let _ = write_executable(&hook_script, &hook_script_body(ctx.port));
    }
    if state.statusline_installed {
        if let Some(script) = state.statusline_script.as_ref().map(PathBuf::from) {
            let _ = write_executable(&script, &statusline_script_body(ctx.port));
        }
    }
    state.port = ctx.port;
    let _ = util::write_json(&state_path, &state);
}

fn read_json_object(path: &Path) -> Option<Map<String, Value>> {
    let raw = fs::read(path).ok()?;
    let value: Value = serde_json::from_slice(&raw).ok()?;
    value.as_object().cloned()
}

fn write_executable(path: &Path, body: &str) -> std::io::Result<()> {
    fs::write(path, body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(path)?.permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(path, permissions)?;
    }
    Ok(())
}

fn quote_path(path: &Path) -> String {
    path.to_string_lossy().replace('"', "\\\"")
}

fn remove_empty_dir(path: &Path) -> std::io::Result<()> {
    if path.is_dir() && fs::read_dir(path)?.next().is_none() {
        fs::remove_dir(path)?;
    }
    Ok(())
}

pub fn default_install_context(port: u16, settings: crate::model::Settings) -> InstallContext {
    InstallContext::new(util::home_dir(), util::app_home(), port, settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Windows hook installation is not supported yet, so this integration
    // path is only exercised on macOS/Linux.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn claude_settings_merge_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("agentdeck-int-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        std::fs::write(
            dir.join(".claude/settings.json"),
            r#"{"theme":"dark","hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo user-hook"}]}]}}"#,
        )
        .unwrap();
        let ctx = InstallContext::new(
            dir.clone(),
            dir.join("app"),
            47823,
            crate::model::Settings::default(),
        );
        let first = install_claude(&ctx);
        assert!(first.ok, "{}", first.message);
        let raw = std::fs::read_to_string(dir.join(".claude/settings.json")).unwrap();
        assert!(raw.contains("user-hook"));
        assert!(raw.contains("agentdeck-hook"));
        let second = install_claude(&ctx);
        assert!(second.ok);
        let raw2 = std::fs::read_to_string(dir.join(".claude/settings.json")).unwrap();
        assert_eq!(
            raw.matches("agentdeck-hook").count(),
            raw2.matches("agentdeck-hook").count()
        );
        let removed = uninstall_claude(&ctx);
        assert!(removed.ok, "{}", removed.message);
        let raw3 = std::fs::read_to_string(dir.join(".claude/settings.json")).unwrap();
        assert!(!raw3.contains("agentdeck-hook"));
        assert!(raw3.contains("user-hook"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
