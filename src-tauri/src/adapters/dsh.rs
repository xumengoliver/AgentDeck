//! DeepSeek Harness adapter.
//!
//! DSH persists a per-session projection cache (`session_projcache`) that is a
//! low-latency snapshot of the live agent state. We prefer that projection for
//! state/tokens/todos/context and opportunistically decode the durable JSONL
//! event log for the last assistant message and tool activity.
//!
//! Everything is read-only. A malformed session is skipped; it never fails the
//! whole scan.

use crate::adapter::{Adapter, AdapterOutput, ScanContext};
use crate::model::*;
use crate::util;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_SESSIONS: usize = 8;
const ROOT_SESSION_MAX_AGE_SECS: i64 = 24 * 60 * 60;

pub struct DshAdapter {
    log_cache: HashMap<String, (u64, i64, LogSummary)>,
}

#[derive(Debug, Clone, Default)]
struct LogSummary {
    last_result: Option<String>,
    last_tool: Option<String>,
    tool_calls: u32,
    error: Option<String>,
    model: Option<String>,
    last_activity: Option<String>,
    turn_failed: bool,
}

impl DshAdapter {
    pub fn new() -> Self {
        Self {
            log_cache: HashMap::new(),
        }
    }
}

impl Adapter for DshAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Dsh
    }

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput {
        let root = dsh_root(ctx);
        if !root.is_dir() {
            return AdapterOutput::not_installed(
                "未检测到 ~/.dsh，安装并运行 DeepSeek Harness 后会自动接入",
            );
        }
        let projection_dir = root.join("storages/session_projcache/sessions");
        if !projection_dir.is_dir() {
            return AdapterOutput::new(IntegrationStatus::NeedsSetup)
                .note("检测到 DSH，但尚未找到会话投影缓存；运行任意会话后会自动出现");
        }

        let log_map = collect_log_paths(&root.join("sessions"));
        let mut projections = Vec::new();
        if let Ok(entries) = fs::read_dir(&projection_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|value| value.to_str()) != Some("json") {
                    continue;
                }
                let session_id = path
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default()
                    .to_string();
                if session_id.is_empty() {
                    continue;
                }
                let Some(projection) = read_projection(&path) else {
                    continue;
                };
                if !projection.is_interesting(ctx) {
                    continue;
                }
                projections.push((session_id, path, projection));
            }
        }

        projections.sort_by(|a, b| b.2.updated_secs.cmp(&a.2.updated_secs));
        projections.truncate(MAX_SESSIONS);

        let mut agents = Vec::with_capacity(projections.len());
        for (session_id, path, projection) in projections {
            let log_summary = log_map.get(&session_id).and_then(|log_path| {
                let key = session_id.clone();
                let meta = fs::metadata(log_path).ok();
                let size = meta.as_ref().map(|meta| meta.len()).unwrap_or(0);
                let mtime = meta
                    .as_ref()
                    .and_then(|meta| meta.modified().ok())
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| duration.as_secs() as i64)
                    .unwrap_or(0);
                if let Some((cached_size, cached_mtime, cached)) = self.log_cache.get(&key) {
                    if *cached_size == size && *cached_mtime == mtime {
                        return Some(cached.clone());
                    }
                }
                let summary = decode_log(log_path).unwrap_or_default();
                self.log_cache.insert(key, (size, mtime, summary.clone()));
                Some(summary)
            });

            if let Some(agent) =
                projection_to_agent(&session_id, &path, &projection, log_summary.as_ref())
            {
                agents.push(agent);
            }
        }

        AdapterOutput {
            agents,
            status: IntegrationStatus::Connected,
            note: Some("会话投影桥接 · 运行态来自 session_projcache".to_string()),
        }
    }
}

#[derive(Debug, Clone, Default)]
struct Projection {
    created_at_ms: i64,
    updated_secs: i64,
    cwd: String,
    title: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    open_turn: bool,
    open_step: bool,
    last_turn: Option<i64>,
    policy: Option<String>,
    permissions_preset: Option<String>,
    tokens_input: u64,
    tokens_output: u64,
    tokens_cache: u64,
    surface_tokens: u64,
    context_window: u64,
    todos: Vec<Todo>,
    error: Option<String>,
    turn_failed: bool,
    ask_pending: bool,
    user_waiting: bool,
    subagent_label: Option<String>,
    last_activity_ms: i64,
    tool_steps: u32,
    team_tasks: Vec<Todo>,
}

impl Projection {
    fn is_interesting(&self, ctx: &ScanContext) -> bool {
        let total_tokens = self.tokens_input + self.tokens_output + self.tokens_cache;
        if total_tokens == 0 && self.todos.is_empty() && self.team_tasks.is_empty() {
            return false;
        }
        if self.open_turn {
            return true;
        }
        if self.subagent_label.is_some() {
            // Finished subagent sessions are intentionally hidden from the fleet
            // view; they remain available in DSH itself.
            return false;
        }
        let now = ctx.now.timestamp();
        now.saturating_sub(self.updated_secs) <= ROOT_SESSION_MAX_AGE_SECS
    }
}

fn dsh_root(ctx: &ScanContext) -> PathBuf {
    if let Ok(value) = std::env::var("DSH_HOME") {
        if !value.trim().is_empty() {
            return PathBuf::from(value);
        }
    }
    ctx.home.join(".dsh")
}

fn read_projection(path: &Path) -> Option<Projection> {
    let raw = fs::read(path).ok()?;
    let value: Value = serde_json::from_slice(&raw).ok()?;
    let record = value.get("record")?;
    let identity = record.get("identity");
    let rows = record.get("rows")?;
    let row_val = |name: &str| rows.get(name).and_then(|row| row.get("val"));

    let cwd = row_val("workingDirectory")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string())
        .or_else(|| {
            identity
                .and_then(|identity| identity.get("cwd"))
                .and_then(|value| value.as_str())
                .map(|value| value.to_string())
        })
        .unwrap_or_default();
    let created_at_ms = identity
        .and_then(|identity| identity.get("createdAt"))
        .and_then(|value| value.as_i64())
        .unwrap_or(0);
    let updated_ms = row_val("timeContext")
        .and_then(|value| value.get("lastMessageTime"))
        .and_then(|value| value.as_i64())
        .unwrap_or(created_at_ms);
    let updated_secs = if updated_ms > 0 { updated_ms / 1000 } else { 0 };

    let title = row_val("title")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    let model_sel = row_val("modelSelection");
    let model = model_sel
        .and_then(|value| value.get("lastUsed"))
        .and_then(|value| value.get("model"))
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    let provider = model_sel
        .and_then(|value| value.get("lastUsed"))
        .and_then(|value| value.get("provider"))
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());

    let turn = row_val("turnBoundary");
    let open_turn = turn
        .and_then(|value| value.get("openTurnStartSeq"))
        .map(|value| !value.is_null())
        .unwrap_or(false);
    let last_turn = turn
        .and_then(|value| value.get("lastTurn"))
        .and_then(|value| value.as_i64());
    let stats = row_val("sessionStats");
    let open_step = stats
        .and_then(|value| value.get("openStep"))
        .map(|value| !value.is_null())
        .unwrap_or(false);
    let tool_steps = stats
        .and_then(|value| value.get("steps"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0) as u32;

    let policy = row_val("approvalState")
        .and_then(|value| value.get("policy"))
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    let permissions_preset = row_val("permissions")
        .and_then(|value| value.get("preset"))
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());

    let totals = row_val("tokenUsage").and_then(|value| value.get("totals"));
    let tokens_input = totals
        .and_then(|value| value.get("uncachedInputTokens"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    let tokens_output = totals
        .and_then(|value| value.get("outputTokens"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    let tokens_cache = totals
        .and_then(|value| value.get("cacheReadTokens"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0)
        + totals
            .and_then(|value| value.get("cacheWriteTokens"))
            .and_then(|value| value.as_u64())
            .unwrap_or(0);

    let pressure = row_val("contextPressure");
    let surface_tokens = pressure
        .and_then(|value| value.get("surfaceTokens"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    let context_window = pressure
        .and_then(|value| value.get("contextWindow"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0);

    let todos = parse_todos(row_val("todos"));
    let team_tasks = parse_team_tasks(row_val("agentTeam"));
    let ask_pending = policy.as_deref() == Some("ask") && open_turn;
    let user_waiting = row_val("userQuestions")
        .and_then(|value| value.get("questions"))
        .and_then(|value| value.get("active"))
        .and_then(|value| value.as_array())
        .map(|values| !values.is_empty())
        .unwrap_or(false);
    let subagent_label = row_val("subagent")
        .and_then(|value| value.get("identity"))
        .and_then(|value| value.get("label"))
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    let goal_error = row_val("goal")
        .and_then(|value| value.get("failure"))
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    let retry = row_val("llmRetry")
        .map(|value| {
            value
                .as_object()
                .map(|object| !object.is_empty())
                .unwrap_or(false)
        })
        .unwrap_or(false);

    Some(Projection {
        created_at_ms,
        updated_secs,
        cwd,
        title,
        model,
        provider,
        open_turn,
        open_step,
        last_turn,
        policy,
        permissions_preset,
        tokens_input,
        tokens_output,
        tokens_cache,
        surface_tokens,
        context_window,
        todos,
        error: goal_error,
        turn_failed: false,
        ask_pending: ask_pending || retry,
        user_waiting,
        subagent_label,
        last_activity_ms: updated_ms,
        tool_steps,
        team_tasks,
    })
}

fn parse_todos(value: Option<&Value>) -> Vec<Todo> {
    let Some(array) = value.and_then(|value| value.as_array()) else {
        return Vec::new();
    };
    array
        .iter()
        .enumerate()
        .filter_map(|(index, value)| {
            let text = value
                .get("content")
                .or_else(|| value.get("text"))
                .and_then(|value| value.as_str())?
                .trim()
                .to_string();
            if text.is_empty() {
                return None;
            }
            let status = match value
                .get("status")
                .and_then(|value| value.as_str())
                .unwrap_or("pending")
            {
                "completed" => TodoStatus::Completed,
                "in_progress" | "in-progress" => TodoStatus::InProgress,
                _ => TodoStatus::Pending,
            };
            Some(Todo {
                id: format!("todo-{index}"),
                text,
                status,
            })
        })
        .collect()
}

fn parse_team_tasks(value: Option<&Value>) -> Vec<Todo> {
    let Some(tasks) = value
        .and_then(|value| value.get("tasks"))
        .and_then(|value| value.as_array())
    else {
        return Vec::new();
    };
    tasks
        .iter()
        .enumerate()
        .filter_map(|(index, task)| {
            let text = task
                .get("subject")
                .and_then(|value| value.as_str())?
                .trim()
                .to_string();
            if text.is_empty() {
                return None;
            }
            let status = match task
                .get("status")
                .and_then(|value| value.as_str())
                .unwrap_or("pending")
            {
                "completed" | "done" => TodoStatus::Completed,
                "in_progress" | "active" | "running" => TodoStatus::InProgress,
                _ => TodoStatus::Pending,
            };
            Some(Todo {
                id: format!("task-{index}"),
                text,
                status,
            })
        })
        .collect()
}

fn projection_to_agent(
    session_id: &str,
    projection_path: &Path,
    projection: &Projection,
    log: Option<&LogSummary>,
) -> Option<Agent> {
    let project_path = if projection.cwd.is_empty() {
        String::new()
    } else {
        projection.cwd.clone()
    };
    let project = util::project_name(&project_path);
    let has_project_path = !project_path.is_empty();
    let name = projection
        .subagent_label
        .clone()
        .or_else(|| projection.title.clone())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| format!("DSH · {project}"));
    let model = log
        .and_then(|log| log.model.clone())
        .or_else(|| {
            let model = projection.model.clone()?;
            let provider = projection.provider.clone().unwrap_or_default();
            Some(if provider.is_empty() {
                model
            } else {
                format!("{model} · {provider}")
            })
        })
        .unwrap_or_else(|| "DeepSeek".to_string());

    let open_turn = projection.open_turn;
    // Live activity always wins over historical errors: a tool failure or a
    // retry earlier in the same session must not paint a running agent red.
    let status = if projection.user_waiting {
        AgentStatus::Approval
    } else if projection.ask_pending && open_turn {
        AgentStatus::Approval
    } else if open_turn {
        AgentStatus::Working
    } else if log.map(|log| log.turn_failed).unwrap_or(false)
        || projection.error.is_some()
        || log.and_then(|log| log.error.as_ref()).is_some()
    {
        AgentStatus::Error
    } else {
        AgentStatus::Idle
    };

    let last_tool = log.and_then(|log| log.last_tool.clone());
    let last_result = log.and_then(|log| log.last_result.clone());
    let activity = if let Some(activity) = log.and_then(|log| log.last_activity.clone()) {
        activity
    } else if status == AgentStatus::Approval {
        if projection.user_waiting {
            "等待你回答问题".to_string()
        } else {
            "等待审批".to_string()
        }
    } else if status == AgentStatus::Working {
        "正在执行任务".to_string()
    } else if let Some(result) = &last_result {
        util::truncate_chars(result, 120)
    } else if !projection.todos.is_empty() || !projection.team_tasks.is_empty() {
        "等待下一条指令".to_string()
    } else {
        "会话已结束".to_string()
    };

    let todos = if !projection.todos.is_empty() {
        projection.todos.clone()
    } else {
        projection.team_tasks.clone()
    };
    let tool_calls = log
        .map(|log| log.tool_calls)
        .filter(|count| *count > 0)
        .unwrap_or(projection.tool_steps);

    let started_at = if projection.created_at_ms > 0 {
        util::iso_from_millis(projection.created_at_ms)
    } else {
        util::iso_now()
    };
    let updated_at = if projection.updated_secs > 0 {
        util::iso_from_seconds(projection.updated_secs)
    } else {
        util::file_mtime_iso(projection_path).unwrap_or_else(util::iso_now)
    };

    let context = if projection.context_window > 0 {
        ContextUsage::from_tokens(projection.surface_tokens, projection.context_window)
    } else {
        ContextUsage::default()
    };

    let mut agent = Agent {
        id: util::agent_id(ProviderId::Dsh, session_id),
        provider: ProviderId::Dsh,
        session_id: session_id.to_string(),
        name: util::truncate_chars(&name, 80),
        status,
        activity: util::truncate_chars(&activity, 140),
        project,
        project_path,
        model,
        started_at,
        updated_at,
        tokens: TokenUsage::new(
            projection.tokens_input,
            projection.tokens_output,
            projection.tokens_cache,
        ),
        context,
        cost_usd: None,
        quota: Vec::new(),
        todos,
        progress_pct: 0,
        tool_calls,
        last_tool,
        last_result: last_result.map(|value| util::truncate_chars(&value, 1600)),
        pid: None,
        source: if open_turn {
            AgentSource::Live
        } else {
            AgentSource::History
        },
        capabilities: AgentCapabilities {
            stop: false,
            approve: false,
            open_folder: has_project_path,
            resume: false,
            message: false,
            focus: false,
        },
        muted: false,
        error: if status == AgentStatus::Error {
            log.and_then(|log| log.error.clone())
                .or_else(|| projection.error.clone())
                .map(|value| util::truncate_chars(&value, 500))
        } else {
            None
        },
        transcript_path: Some(projection_path.to_string_lossy().to_string()),
        resume_command: None,
    };
    agent.progress_pct = Agent::progress_from_todos(&agent.todos);
    agent.normalize();
    Some(agent)
}

fn collect_log_paths(sessions_dir: &Path) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    let Ok(projects) = fs::read_dir(sessions_dir) else {
        return map;
    };
    for project in projects.flatten() {
        let project_path = project.path();
        if !project_path.is_dir() {
            continue;
        }
        let Ok(sessions) = fs::read_dir(&project_path) else {
            continue;
        };
        for session in sessions.flatten() {
            let session_path = session.path();
            if !session_path.is_dir() {
                continue;
            }
            let log_path = session_path.join("session.v4.jsonl.zstd");
            if !log_path.is_file() {
                continue;
            }
            if let Some(name) = session_path.file_name().and_then(|value| value.to_str()) {
                map.insert(name.to_string(), log_path);
            }
        }
    }
    map
}

fn decode_log(path: &Path) -> Option<LogSummary> {
    let file = fs::File::open(path).ok()?;
    let mut decoder = zstd::stream::read::Decoder::new(file).ok()?;
    let mut bytes = Vec::with_capacity(1 << 20);
    // Bound the amount of decompressed data we keep in memory; DSH logs are
    // compact, but a corrupted/hostile frame must not exhaust memory.
    decoder
        .by_ref()
        .take(64 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(parse_log_bytes(&bytes))
}

fn parse_log_bytes(bytes: &[u8]) -> LogSummary {
    let mut summary = LogSummary::default();
    for line in bytes.split(|byte| *byte == b'\n') {
        if line.len() < 8 || line.len() > 8 * 1024 * 1024 {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let kind = value
            .get("type")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        let data = value.get("data");
        match kind {
            "assistant/message" => {
                if let Some(message) = data.and_then(|data| data.get("message")) {
                    let text = message_text(message);
                    if !text.is_empty() {
                        summary.last_result = Some(text.clone());
                        summary.last_activity = Some(util::truncate_chars(&text, 140));
                    }
                    if let Some(source) = message.get("source") {
                        if let Some(model) = source.get("model").and_then(|value| value.as_str()) {
                            summary.model = Some(model.to_string());
                        }
                    }
                }
            }
            "tool/call" => {
                if let Some(name) = data
                    .and_then(|data| data.get("name"))
                    .and_then(|value| value.as_str())
                {
                    summary.last_tool = Some(name.to_string());
                    summary.tool_calls = summary.tool_calls.saturating_add(1);
                    summary.last_activity = Some(format!("调用工具 {name}"));
                }
            }
            "tool/result" => {
                let is_error = data
                    .and_then(|data| data.get("message"))
                    .and_then(|message| message.get("isError"))
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false);
                if is_error {
                    if let Some(text) = data
                        .and_then(|data| data.get("message"))
                        .map(message_text)
                        .filter(|text| !text.is_empty())
                    {
                        summary.error = Some(util::truncate_chars(&text, 800));
                    }
                }
            }
            "turn/end" => {
                if let Some(reason) = data.and_then(|data| data.get("reason")) {
                    if reason.is_object() || reason.is_string() {
                        let reason_text = reason.as_str().unwrap_or("");
                        let failed = reason_text.contains("error")
                            || reason_text.contains("failed")
                            || reason_text.contains("aborted")
                            || reason.get("kind").and_then(|value| value.as_str()) == Some("error");
                        if failed {
                            summary.turn_failed = true;
                            if let Some(error) =
                                reason.get("error").and_then(|value| value.as_str())
                            {
                                summary.error = Some(util::truncate_chars(error, 800));
                            } else if let Some(error) = reason
                                .get("error")
                                .and_then(|value| value.get("message"))
                                .and_then(|value| value.as_str())
                            {
                                summary.error = Some(util::truncate_chars(error, 800));
                            }
                        }
                    }
                }
            }
            "assistant/attempt" => {
                if let Some(error) = data
                    .and_then(|data| data.get("error"))
                    .and_then(|value| value.as_str())
                {
                    summary.error = Some(util::truncate_chars(error, 800));
                }
            }
            "llm/retry" => {
                summary.last_activity = Some("模型请求失败，正在重试".to_string());
            }
            _ => {}
        }
    }
    summary
}

fn message_text(message: &Value) -> String {
    if let Some(text) = message.get("content").and_then(|value| value.as_str()) {
        return util::one_line(text);
    }
    let Some(content) = message.get("content").and_then(|value| value.as_array()) else {
        return String::new();
    };
    let mut parts = Vec::new();
    for part in content {
        if let Some(text) = part.get("text").and_then(|value| value.as_str()) {
            parts.push(text.to_string());
        }
    }
    util::one_line(&parts.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_projection_values() {
        let raw = r#"{
          "version": 7,
          "record": {
            "identity": {"createdAt": 1795746516874, "cwd": "/Users/example/demo"},
            "rows": {
              "workingDirectory": {"ver":1,"seq":2,"val":"/Users/example/demo"},
              "title": {"ver":1,"seq":3,"val":"演示会话"},
              "turnBoundary": {"ver":1,"seq":4,"val":{"openTurnStartSeq":5,"lastTurn":1}},
              "sessionStats": {"ver":1,"seq":5,"val":{"openStep":{"turn":1,"step":2},"steps":8}},
              "modelSelection": {"ver":1,"seq":6,"val":{"lastUsed":{"provider":"deepseek-account","model":"deepseek-flash"}}},
              "tokenUsage": {"ver":1,"seq":7,"val":{"totals":{"uncachedInputTokens":100,"outputTokens":20,"cacheReadTokens":300,"cacheWriteTokens":0}}},
              "contextPressure": {"ver":1,"seq":8,"val":{"surfaceTokens":1000,"contextWindow":10000}},
              "todos": {"ver":1,"seq":9,"val":[{"content":"写测试","status":"completed"},{"content":"收尾","status":"pending"}]}
            }
          }
        }"#;
        let dir = std::env::temp_dir().join(format!("dsh-proj-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session-demo.json");
        std::fs::write(&path, raw).unwrap();
        let projection = read_projection(&path).expect("projection parses");
        assert!(projection.open_turn);
        assert_eq!(projection.title.as_deref(), Some("演示会话"));
        assert_eq!(projection.tokens_cache, 300);
        assert_eq!(projection.todos.len(), 2);
        let agent = projection_to_agent("session-demo", &path, &projection, None).unwrap();
        assert_eq!(agent.status, AgentStatus::Working);
        assert_eq!(agent.progress_pct, 50);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parses_log_summary() {
        let bytes = r#"{"type":"session","version":4}
{"type":"tool/call","seq":1,"data":{"name":"Bash"}}
{"type":"assistant/message","seq":2,"data":{"message":{"role":"assistant","content":[{"type":"text","text":"实现了适配器"}]}}}
{"type":"turn/end","seq":3,"data":{"reason":"completed"}}"#;
        let summary = parse_log_bytes(bytes.as_bytes());
        assert_eq!(summary.last_tool.as_deref(), Some("Bash"));
        assert_eq!(summary.last_result.as_deref(), Some("实现了适配器"));
        assert!(!summary.turn_failed);
    }

    #[test]
    fn missing_home_is_not_installed() {
        let mut adapter = DshAdapter::new();
        let mut settings = Settings::default();
        settings.port = 0;
        let ctx = ScanContext {
            now: chrono::Utc::now(),
            home: std::path::PathBuf::from("/nonexistent-agentdeck-home"),
            app_home: std::path::PathBuf::from("/nonexistent-agentdeck-app"),
            settings,
        };
        // DSH_HOME may be set in CI; only assert when it is not.
        if std::env::var("DSH_HOME").is_err() {
            let output = adapter.scan(&ctx);
            assert_eq!(output.status, IntegrationStatus::NotInstalled);
        }
    }
}
