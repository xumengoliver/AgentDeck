use crate::model::*;
use crate::state::SharedState;
use crate::util;

pub fn expand_tilde(path: &str) -> String {
    if path == "~" {
        return util::home_dir().to_string_lossy().to_string();
    }
    if let Some(rest) = path.strip_prefix("~/") {
        return util::home_dir().join(rest).to_string_lossy().to_string();
    }
    path.to_string()
}

pub fn open_folder(path: &str) -> ControlResult {
    let expanded = expand_tilde(path);
    if expanded.trim().is_empty() {
        return ControlResult::err("项目目录为空，无法打开");
    }
    let target = std::path::Path::new(&expanded);
    if !target.exists() {
        return ControlResult::err(format!("目录不存在：{expanded}"));
    }
    match open::that(target) {
        Ok(_) => ControlResult::ok(format!("已打开 {expanded}")),
        Err(error) => ControlResult::err(format!("打开目录失败：{error}")),
    }
}

pub async fn control(shared: &SharedState, request: ControlRequest) -> ControlResult {
    let agent = {
        let inner = shared.inner.lock().await;
        inner
            .agents
            .iter()
            .find(|agent| agent.id == request.agent_id)
            .cloned()
    };
    let Some(agent) = agent else {
        return ControlResult::err("未找到该 Agent 会话，可能已离线");
    };

    match request.action {
        ControlAction::OpenFolder | ControlAction::Focus => open_folder(&agent.project_path),
        ControlAction::Stop => stop_agent(shared, &agent).await,
        ControlAction::Pause | ControlAction::Resume => ControlResult::err(
            "当前适配器不支持暂停/恢复：请使用停止，或在对应 Agent 的终端里继续会话",
        ),
    }
}

async fn stop_agent(shared: &SharedState, agent: &Agent) -> ControlResult {
    if !agent.capabilities.stop {
        return ControlResult::err("出于安全考虑，该 Agent 不支持从面板直接停止");
    }
    let Some(pid) = agent.pid else {
        return ControlResult::err("没有可用的进程 PID，无法停止该会话");
    };
    if !util::process_alive(pid) {
        let mut inner = shared.inner.lock().await;
        inner.update_overlay(agent.provider, &agent.session_id, |overlay| {
            overlay.status = Some(AgentStatus::Offline);
            overlay.activity = Some("进程已不存在".to_string());
        });
        drop(inner);
        shared.emit_snapshot().await;
        return ControlResult::err(format!("进程 {pid} 已不存在，会话可能已经结束"));
    }

    let name = util::process_name(pid).unwrap_or_default();
    if agent.provider == ProviderId::Claude && !util::is_probably_claude_process(pid) {
        return ControlResult::err(format!(
            "安全校验未通过：PID {pid} 的进程名为 {name}，不像是 Claude Code 进程"
        ));
    }

    let (killed, forced) = terminate_process(pid).await;
    {
        let mut inner = shared.inner.lock().await;
        inner.update_overlay(agent.provider, &agent.session_id, |overlay| {
            overlay.status = Some(AgentStatus::Offline);
            overlay.activity = Some("进程已从 AgentDeck 停止".to_string());
        });
        inner.add_event(
            &agent.id,
            agent.provider,
            EventKind::System,
            format!("已停止 {}", agent.name),
            Some(format!("PID {pid} · 会话记录仍保留，可稍后恢复")),
            EventLevel::Warn,
        );
    }
    shared.emit_snapshot().await;
    if killed {
        if forced {
            ControlResult::ok(format!(
                "已强制停止 {}（PID {pid}）；未保存的上下文可能丢失",
                agent.name
            ))
        } else {
            ControlResult::ok(format!("已停止 {}（PID {pid}）", agent.name))
        }
    } else {
        ControlResult::err(format!("无法停止 PID {pid}，可能权限不足或进程已退出"))
    }
}

/// Try a graceful termination first, then force-kill if the process is still
/// alive. We never signal a pid that hasn't been validated by the caller.
async fn terminate_process(pid: u32) -> (bool, bool) {
    #[cfg(unix)]
    {
        let graceful = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !graceful {
            return (util::kill_process(pid), true);
        }
        tokio::time::sleep(std::time::Duration::from_millis(1_800)).await;
        if util::process_alive(pid) {
            let forced = util::kill_process(pid);
            return (forced, true);
        }
        return (true, false);
    }
    #[cfg(windows)]
    {
        let graceful = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T"])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !graceful {
            return (util::kill_process(pid), true);
        }
        tokio::time::sleep(std::time::Duration::from_millis(1_800)).await;
        if util::process_alive(pid) {
            let forced = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .status()
                .map(|status| status.success())
                .unwrap_or(false);
            return (forced || util::kill_process(pid), true);
        }
        return (true, false);
    }
    #[cfg(not(any(unix, windows)))]
    {
        (util::kill_process(pid), true)
    }
}
