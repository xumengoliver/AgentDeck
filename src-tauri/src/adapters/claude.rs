//! Claude Code adapter.
//!
//! Two complementary sources are merged:
//! - `~/.claude/sessions/<pid>.json`: authoritative live session/pid/status.
//! - `~/.claude/projects/**/<session-id>.jsonl`: transcript-derived model,
//!   token usage, tools, todos and last assistant result.
//!
//! Optional statusLine snapshots written by the local gateway provide the only
//! official local quota/cost data (`rate_limits`, `cost.total_cost_usd`).

use crate::adapter::{Adapter, AdapterOutput, ScanContext};
use crate::model::*;
use crate::util;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const MAX_SESSIONS: usize = 8;
const NON_LIVE_WINDOW_SECS: i64 = 2 * 60 * 60;
const DEFAULT_CONTEXT_WINDOW: u64 = 200_000;

pub struct ClaudeAdapter {
    cache: HashMap<PathBuf, CachedTranscript>,
    session_cache: HashMap<PathBuf, (Option<SystemTime>, Option<SessionRecord>)>,
}

#[derive(Clone)]
struct CachedTranscript {
    size: u64,
    modified: Option<SystemTime>,
    summary: TranscriptSummary,
}

#[derive(Debug, Clone, Default)]
struct SessionRecord {
    session_id: String,
    cwd: String,
    status: String,
    pid: u32,
    started_at: Option<String>,
    name: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct TranscriptSummary {
    session_id: String,
    cwd: String,
    model: String,
    tokens: TokenUsage,
    context: ContextUsage,
    started_at: String,
    updated_at: String,
    name: Option<String>,
    last_result: Option<String>,
    error: Option<String>,
    tool_calls: u32,
    last_tool: Option<String>,
    todos: Vec<Todo>,
    stop_reason: Option<String>,
    activity: Option<String>,
}

impl ClaudeAdapter {
    pub fn new() -> Self {
        Self {
            cache: HashMap::new(),
            session_cache: HashMap::new(),
        }
    }

    fn config_dir(ctx: &ScanContext) -> PathBuf {
        if let Ok(value) = std::env::var("CLAUDE_CONFIG_DIR") {
            if !value.trim().is_empty() {
                return PathBuf::from(value);
            }
        }
        ctx.home.join(".claude")
    }
}

impl Adapter for ClaudeAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Claude
    }

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput {
        let config_dir = Self::config_dir(ctx);
        if !config_dir.is_dir() {
            return AdapterOutput::not_installed(
                "未检测到 ~/.claude；运行 Claude Code 后会自动接入，也可安装 hooks 获取实时审批",
            );
        }

        let hooks_installed =
            settings_contains(&config_dir.join("settings.json"), "agentdeck-hook");
        let records = self.read_session_records(&config_dir.join("sessions"));
        let record_by_session: HashMap<String, SessionRecord> = records
            .values()
            .filter(|record| !record.session_id.is_empty())
            .map(|record| (record.session_id.clone(), record.clone()))
            .collect();

        let mut transcripts = self.discover_transcripts(&config_dir.join("projects"));
        transcripts.sort_by(|a, b| b.1.cmp(&a.1));
        if transcripts.len() > 32 {
            transcripts.truncate(32);
        }

        let now = chrono::Utc::now();
        let mut agents = Vec::new();
        for (path, _mtime) in transcripts {
            let Some(summary) = self.parse_cached(&path) else {
                continue;
            };
            let session_id = if !summary.session_id.is_empty() {
                summary.session_id.clone()
            } else {
                path.file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default()
                    .to_string()
            };
            if session_id.is_empty() {
                continue;
            }
            let record = record_by_session.get(&session_id).cloned();
            let alive = record
                .as_ref()
                .map(|record| util::process_alive(record.pid))
                .unwrap_or(false);
            let age = util::file_age_secs(&path).unwrap_or(i64::MAX);
            let is_recent = age <= NON_LIVE_WINDOW_SECS;
            if !alive && !is_recent {
                continue;
            }
            let mut agent = self.to_agent(
                &session_id,
                &path,
                &summary,
                record.as_ref(),
                alive,
                age,
                ctx,
            );
            if agent.status == AgentStatus::Error && !alive {
                agent.source = AgentSource::History;
            }
            agents.push(agent);
            if agents.len() >= MAX_SESSIONS {
                break;
            }
        }

        // Keep the most recently updated agents (alive first).
        agents.sort_by(|a, b| {
            let alive_rank = |agent: &Agent| {
                if agent.source == AgentSource::Live {
                    0
                } else {
                    1
                }
            };
            alive_rank(a)
                .cmp(&alive_rank(b))
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });
        agents.truncate(MAX_SESSIONS);

        let status = if !hooks_installed && agents.is_empty() {
            IntegrationStatus::NeedsSetup
        } else if hooks_installed {
            IntegrationStatus::Connected
        } else if !agents.is_empty() {
            IntegrationStatus::NeedsSetup
        } else {
            IntegrationStatus::Connected
        };
        AdapterOutput {
            agents,
            status,
            note: Some(if hooks_installed {
                "Hooks 已安装 · transcript 增量解析".to_string()
            } else {
                "仅文件观测 · 安装 hooks 后可实时审批并采集额度".to_string()
            }),
        }
    }
}

impl ClaudeAdapter {
    fn read_session_records(&mut self, dir: &Path) -> HashMap<u32, SessionRecord> {
        let mut out = HashMap::new();
        let Ok(entries) = std::fs::read_dir(dir) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }
            let Some(pid) = path
                .file_stem()
                .and_then(|value| value.to_str())
                .and_then(|stem| stem.parse::<u32>().ok())
            else {
                continue;
            };
            let modified = util::file_mtime(&path);
            if let Some((cached_modified, cached)) = self.session_cache.get(&path) {
                if cached_modified == &modified {
                    if let Some(record) = cached {
                        out.insert(pid, record.clone());
                    }
                    continue;
                }
            }
            let record = util::read_json::<Value>(&path).map(|value| {
                let started = value
                    .get("startedAt")
                    .and_then(|value| value.as_i64())
                    .filter(|value| *value > 0)
                    .map(util::iso_from_millis);
                SessionRecord {
                    session_id: value
                        .get("sessionId")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    cwd: value
                        .get("cwd")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    status: value
                        .get("status")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    pid,
                    started_at: started,
                    name: value
                        .get("name")
                        .and_then(|value| value.as_str())
                        .map(|value| value.to_string()),
                }
            });
            self.session_cache.insert(path, (modified, record.clone()));
            if let Some(record) = record {
                out.insert(pid, record);
            }
        }
        out
    }

    fn discover_transcripts(&self, projects_dir: &Path) -> Vec<(PathBuf, SystemTime)> {
        let mut out = Vec::new();
        let Ok(projects) = std::fs::read_dir(projects_dir) else {
            return out;
        };
        for project in projects.flatten() {
            let project_path = project.path();
            if !project_path.is_dir() {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&project_path) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let name = path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default();
                if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
                    continue;
                }
                if name.contains("superseded") || name.contains("orphaned") || name.contains(".wip")
                {
                    continue;
                }
                if let Some(modified) = util::file_mtime(&path) {
                    out.push((path, modified));
                }
            }
        }
        out
    }

    fn parse_cached(&mut self, path: &Path) -> Option<TranscriptSummary> {
        let metadata = std::fs::metadata(path).ok()?;
        let size = metadata.len();
        let modified = metadata.modified().ok();
        if let Some(cached) = self.cache.get(path) {
            if cached.size == size && cached.modified == modified {
                return Some(cached.summary.clone());
            }
        }
        let raw = std::fs::read(path).ok()?;
        let text = String::from_utf8_lossy(&raw);
        let summary = parse_transcript(&text);
        self.cache.insert(
            path.to_path_buf(),
            CachedTranscript {
                size,
                modified,
                summary: summary.clone(),
            },
        );
        Some(summary)
    }

    fn to_agent(
        &self,
        session_id: &str,
        path: &Path,
        summary: &TranscriptSummary,
        record: Option<&SessionRecord>,
        alive: bool,
        age_secs: i64,
        ctx: &ScanContext,
    ) -> Agent {
        let project_path = if summary.cwd.is_empty() {
            record.map(|record| record.cwd.clone()).unwrap_or_default()
        } else {
            summary.cwd.clone()
        };
        let project = util::project_name(&project_path);
        let status = if let Some(record) = record.filter(|_| alive) {
            match record.status.as_str() {
                "busy" | "shell" => AgentStatus::Working,
                "waiting" => AgentStatus::Approval,
                "idle" => AgentStatus::Idle,
                _ => {
                    if summary.stop_reason.as_deref() == Some("tool_use") {
                        AgentStatus::Working
                    } else {
                        AgentStatus::Idle
                    }
                }
            }
        } else if summary.error.is_some() && (alive || age_secs < 600) {
            AgentStatus::Error
        } else if (alive || age_secs < 120)
            && (summary.stop_reason.as_deref() == Some("tool_use") || summary.stop_reason.is_none())
        {
            AgentStatus::Working
        } else {
            AgentStatus::Idle
        };

        let statusline = read_statusline_cache(&ctx.app_home, session_id);
        let quota = statusline
            .as_ref()
            .map(|value| parse_statusline_quota(value))
            .unwrap_or_default();
        let cost_usd = statusline.as_ref().and_then(|value| {
            value
                .get("cost")
                .and_then(|cost| cost.get("total_cost_usd"))
                .and_then(|value| value.as_f64())
        });
        let context = statusline
            .as_ref()
            .and_then(parse_statusline_context)
            .unwrap_or_else(|| {
                if summary.context.window > 0 {
                    summary.context.clone()
                } else if summary.context.used_tokens > 0 {
                    ContextUsage::from_tokens(summary.context.used_tokens, DEFAULT_CONTEXT_WINDOW)
                } else {
                    ContextUsage::default()
                }
            });

        let activity = if let Some(activity) = summary.activity.clone() {
            activity
        } else if status == AgentStatus::Approval {
            "等待审批或用户输入".to_string()
        } else if status == AgentStatus::Working {
            summary
                .last_tool
                .as_ref()
                .map(|tool| format!("正在执行 {tool}"))
                .unwrap_or_else(|| "模型生成中".to_string())
        } else if let Some(result) = &summary.last_result {
            util::truncate_chars(result, 120)
        } else {
            "空闲，等待下一条指令".to_string()
        };

        let name = record
            .and_then(|record| record.name.clone())
            .or_else(|| summary.name.clone())
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| format!("Claude · {project}"));

        let updated_at = if alive {
            util::iso_now()
        } else {
            summary.updated_at.clone()
        };
        let pid = record
            .map(|record| record.pid)
            .filter(|pid| util::process_alive(*pid));
        let mut agent = Agent {
            id: util::agent_id(ProviderId::Claude, session_id),
            provider: ProviderId::Claude,
            session_id: session_id.to_string(),
            name: util::truncate_chars(&name, 80),
            status,
            activity: util::truncate_chars(&activity, 140),
            project,
            project_path,
            model: if summary.model.is_empty() {
                "Claude".to_string()
            } else {
                summary.model.clone()
            },
            started_at: record
                .and_then(|record| record.started_at.clone())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| summary.started_at.clone()),
            updated_at,
            tokens: summary.tokens.clone(),
            context,
            cost_usd,
            quota,
            todos: summary.todos.clone(),
            progress_pct: 0,
            tool_calls: summary.tool_calls,
            last_tool: summary.last_tool.clone(),
            last_result: summary
                .last_result
                .clone()
                .map(|value| util::truncate_chars(&value, 1600)),
            pid,
            source: if alive || age_secs < 120 {
                AgentSource::Live
            } else {
                AgentSource::History
            },
            capabilities: AgentCapabilities {
                stop: alive,
                approve: false,
                open_folder: true,
                resume: true,
                message: false,
                focus: false,
            },
            muted: false,
            error: summary
                .error
                .clone()
                .map(|value| util::truncate_chars(&value, 500)),
            transcript_path: Some(path.to_string_lossy().to_string()),
            resume_command: Some(format!("claude --resume {session_id}")),
        };
        agent.progress_pct = Agent::progress_from_todos(&agent.todos);
        agent.normalize();
        agent
    }
}

fn settings_contains(path: &Path, needle: &str) -> bool {
    std::fs::read_to_string(path)
        .map(|content| content.contains(needle))
        .unwrap_or(false)
}

fn parse_transcript(text: &str) -> TranscriptSummary {
    let mut summary = TranscriptSummary::default();
    let mut seen_messages: HashSet<String> = HashSet::new();
    let mut last_usage: Option<(u64, u64, u64, u64)> = None;
    let mut first_user_seen = false;
    let mut last_event_at = String::new();
    for line in text.lines() {
        if line.len() > 8 * 1024 * 1024 {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if summary.session_id.is_empty() {
            if let Some(session_id) = value.get("sessionId").and_then(|value| value.as_str()) {
                summary.session_id = session_id.to_string();
            }
        }
        if let Some(cwd) = value.get("cwd").and_then(|value| value.as_str()) {
            if !cwd.trim().is_empty() {
                summary.cwd = cwd.to_string();
            }
        }
        if let Some(timestamp) = value.get("timestamp").and_then(|value| value.as_str()) {
            if summary.started_at.is_empty() {
                summary.started_at = timestamp.to_string();
            }
            last_event_at = timestamp.to_string();
        }
        if value.get("isSidechain").and_then(|value| value.as_bool()) == Some(true) {
            continue;
        }
        if value
            .get("isApiErrorMessage")
            .and_then(|value| value.as_bool())
            == Some(true)
        {
            summary.error = message_text(value.get("message")).filter(|text| !text.is_empty());
            continue;
        }
        match value
            .get("type")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
        {
            "user" => {
                if let Some(message) = value.get("message") {
                    let content = message.get("content");
                    if let Some(array) = content.and_then(|value| value.as_array()) {
                        for block in array {
                            if block.get("type").and_then(|value| value.as_str())
                                != Some("tool_result")
                            {
                                continue;
                            }
                            if block.get("is_error").and_then(|value| value.as_bool()) == Some(true)
                            {
                                let error = block
                                    .get("content")
                                    .and_then(|value| {
                                        value
                                            .as_str()
                                            .map(|text| text.to_string())
                                            .or_else(|| Some(value.to_string()))
                                    })
                                    .unwrap_or_else(|| "工具执行失败".to_string());
                                summary.error = Some(util::truncate_chars(&error, 800));
                            }
                        }
                    }
                    if !first_user_seen
                        && value.get("isMeta").and_then(|value| value.as_bool()) != Some(true)
                        && value
                            .get("isCompactSummary")
                            .and_then(|value| value.as_bool())
                            != Some(true)
                    {
                        let has_tool_result = content
                            .and_then(|value| value.as_array())
                            .map(|array| {
                                array.iter().any(|block| {
                                    block.get("type").and_then(|value| value.as_str())
                                        == Some("tool_result")
                                })
                            })
                            .unwrap_or(false);
                        if !has_tool_result {
                            let text = message_text(Some(message));
                            if let Some(text) = text.filter(|text| {
                                let clean = text.trim();
                                !clean.is_empty()
                                    && !clean.starts_with('<')
                                    && !clean.starts_with("Caveat:")
                                    && !clean.starts_with("Stop hook feedback")
                            }) {
                                summary.name = Some(util::truncate_chars(&text, 48));
                                first_user_seen = true;
                            }
                        }
                    }
                }
            }
            "assistant" => {
                let Some(message) = value.get("message") else {
                    continue;
                };
                if summary.model.is_empty() {
                    if let Some(model) = message.get("model").and_then(|value| value.as_str()) {
                        summary.model = model.to_string();
                    }
                }
                if let Some(reason) = message.get("stop_reason").and_then(|value| value.as_str()) {
                    summary.stop_reason = Some(reason.to_string());
                }
                if let Some(usage) = message.get("usage") {
                    let input = usage
                        .get("input_tokens")
                        .and_then(|value| value.as_u64())
                        .unwrap_or(0);
                    let output = usage
                        .get("output_tokens")
                        .and_then(|value| value.as_u64())
                        .unwrap_or(0);
                    let cache_create = usage
                        .get("cache_creation_input_tokens")
                        .and_then(|value| value.as_u64())
                        .unwrap_or(0);
                    let cache_read = usage
                        .get("cache_read_input_tokens")
                        .and_then(|value| value.as_u64())
                        .unwrap_or(0);
                    last_usage = Some((input, output, cache_create, cache_read));
                    let message_id = message
                        .get("id")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                        .to_string();
                    if message_id.is_empty() || seen_messages.insert(message_id) {
                        summary.tokens.input =
                            summary.tokens.input.saturating_add(input + cache_create);
                        summary.tokens.output = summary.tokens.output.saturating_add(output);
                        summary.tokens.cached = summary.tokens.cached.saturating_add(cache_read);
                        summary.tokens.total = summary
                            .tokens
                            .input
                            .saturating_add(summary.tokens.output)
                            .saturating_add(summary.tokens.cached);
                    }
                }
                let Some(content) = message.get("content").and_then(|value| value.as_array())
                else {
                    continue;
                };
                for block in content {
                    match block
                        .get("type")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                    {
                        "text" => {
                            if let Some(text) = block.get("text").and_then(|value| value.as_str()) {
                                let clean = util::one_line(text);
                                if !clean.is_empty() {
                                    summary.last_result = Some(util::truncate_chars(&clean, 2000));
                                    summary.activity = Some(util::truncate_chars(&clean, 140));
                                }
                            }
                        }
                        "tool_use" => {
                            let name = block
                                .get("name")
                                .and_then(|value| value.as_str())
                                .unwrap_or("tool")
                                .to_string();
                            summary.tool_calls = summary.tool_calls.saturating_add(1);
                            summary.last_tool = Some(name.clone());
                            summary.activity = Some(format!("调用 {name}"));
                            if name.eq_ignore_ascii_case("TodoWrite") {
                                if let Some(todos) = parse_todos(block.get("input")) {
                                    summary.todos = todos;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    if let Some((input, output, cache_create, cache_read)) = last_usage {
        let used = input + cache_create + cache_read;
        summary.context = ContextUsage::from_tokens(used, DEFAULT_CONTEXT_WINDOW);
    }
    if summary.updated_at.is_empty() {
        summary.updated_at = if last_event_at.is_empty() {
            util::iso_now()
        } else {
            last_event_at
        };
    } else if !last_event_at.is_empty() && last_event_at > summary.updated_at {
        summary.updated_at = last_event_at;
    }
    summary
}

fn parse_todos(input: Option<&Value>) -> Option<Vec<Todo>> {
    let array = input?.get("todos")?.as_array()?;
    let todos: Vec<Todo> = array
        .iter()
        .enumerate()
        .filter_map(|(index, todo)| {
            let text = todo
                .get("content")
                .or_else(|| todo.get("text"))
                .and_then(|value| value.as_str())?
                .trim()
                .to_string();
            if text.is_empty() {
                return None;
            }
            let status = match todo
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
        .collect();
    if todos.is_empty() {
        None
    } else {
        Some(todos)
    }
}

fn message_text(message: Option<&Value>) -> Option<String> {
    let message = message?;
    if let Some(text) = message.get("content").and_then(|value| value.as_str()) {
        return Some(util::one_line(text));
    }
    let content = message.get("content")?.as_array()?;
    let mut parts = Vec::new();
    for block in content {
        if let Some(text) = block.get("text").and_then(|value| value.as_str()) {
            parts.push(text.to_string());
        }
    }
    let joined = util::one_line(&parts.join(" "));
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn read_statusline_cache(app_home: &Path, session_id: &str) -> Option<Value> {
    util::read_json::<Value>(
        &app_home
            .join("statusline/claude")
            .join(format!("{session_id}.json")),
    )
}

fn parse_statusline_context(payload: &Value) -> Option<ContextUsage> {
    let context = payload.get("context_window")?;
    let window = context
        .get("context_window_size")
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    if window == 0 {
        return None;
    }
    let pct = context
        .get("used_percentage")
        .and_then(|value| value.as_f64());
    if let Some(pct) = pct.filter(|value| *value > 0.0) {
        return Some(ContextUsage {
            used_pct: pct as f32,
            used_tokens: ((pct / 100.0) * window as f64) as u64,
            window,
        });
    }
    let usage = context.get("current_usage")?;
    let used = [
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "output_tokens",
    ]
    .iter()
    .filter_map(|key| usage.get(*key).and_then(|value| value.as_u64()))
    .sum::<u64>();
    if used == 0 {
        return None;
    }
    Some(ContextUsage::from_tokens(used, window))
}

fn parse_statusline_quota(payload: &Value) -> Vec<QuotaWindow> {
    let Some(limits) = payload.get("rate_limits") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (key, id, label, kind) in [
        ("five_hour", "5h", "5 小时窗口", QuotaKind::Session),
        ("seven_day", "7d", "本周额度", QuotaKind::Weekly),
        ("spend_limit", "spend", "周期用量", QuotaKind::Credits),
    ] {
        let Some(window) = limits.get(key) else {
            continue;
        };
        let used = window
            .get("used_percentage")
            .and_then(|value| value.as_f64())
            .unwrap_or(0.0);
        let mut quota = QuotaWindow::new(id, label, used as f32, kind);
        if let Some(resets) = window.get("resets_at").and_then(|value| value.as_i64()) {
            quota.resets_at = Some(util::iso_from_seconds(resets));
        }
        out.push(quota);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_transcript_fields() {
        let lines = [
            r#"{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/Users/example/demo","message":{"role":"user","content":"帮我修一下测试"}}"#,
            r#"{"type":"assistant","sessionId":"s1","timestamp":"2026-01-01T00:00:03.000Z","cwd":"/Users/example/demo","message":{"id":"m1","role":"assistant","model":"claude-sonnet-5","stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"pytest"}}],"usage":{"input_tokens":100,"output_tokens":20,"cache_creation_input_tokens":50,"cache_read_input_tokens":200}}}"#,
            r#"{"type":"assistant","sessionId":"s1","timestamp":"2026-01-01T00:00:08.000Z","cwd":"/Users/example/demo","message":{"id":"m2","role":"assistant","model":"claude-sonnet-5","stop_reason":"end_turn","content":[{"type":"text","text":"测试通过了"}],"usage":{"input_tokens":120,"output_tokens":30,"cache_creation_input_tokens":0,"cache_read_input_tokens":300}}}"#,
        ];
        let summary = parse_transcript(&lines.join("\n"));
        assert_eq!(summary.session_id, "s1");
        assert_eq!(summary.model, "claude-sonnet-5");
        assert_eq!(summary.tool_calls, 1);
        assert_eq!(summary.last_tool.as_deref(), Some("Bash"));
        assert_eq!(summary.last_result.as_deref(), Some("测试通过了"));
        assert_eq!(summary.name.as_deref(), Some("帮我修一下测试"));
        assert_eq!(summary.tokens.input, 270);
        assert_eq!(summary.tokens.output, 50);
        assert!(summary.context.used_tokens > 0);
    }

    #[test]
    fn parses_todos_and_errors() {
        let lines = [
            r#"{"type":"assistant","sessionId":"s1","message":{"id":"m1","model":"claude-sonnet-5","content":[{"type":"tool_use","name":"TodoWrite","input":{"todos":[{"content":"写实现","status":"completed"},{"content":"跑测试","status":"in_progress"}]}}]}}"#,
            r#"{"type":"user","sessionId":"s1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"Exit code 1"}]}}"#,
        ];
        let summary = parse_transcript(&lines.join("\n"));
        assert_eq!(summary.todos.len(), 2);
        assert!(summary
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("Exit code"));
    }

    #[test]
    fn missing_config_is_not_installed() {
        let mut adapter = ClaudeAdapter::new();
        let ctx = ScanContext {
            now: chrono::Utc::now(),
            home: PathBuf::from("/nonexistent-claude-home"),
            app_home: PathBuf::from("/nonexistent-agentdeck-app"),
            settings: Settings::default(),
        };
        if std::env::var("CLAUDE_CONFIG_DIR").is_err() {
            let output = adapter.scan(&ctx);
            assert_eq!(output.status, IntegrationStatus::NotInstalled);
        }
    }
}
