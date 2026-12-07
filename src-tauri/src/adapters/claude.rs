//! Claude Code adapter.
//!
//! Three complementary sources are merged:
//! - `~/.claude/sessions/<pid>.json`: authoritative live session/pid/status.
//! - `~/.claude/projects/**/<session-id>.jsonl`: transcript-derived model,
//!   token usage, tools, todos and last assistant result.
//! - `~/.claude/projects/<project>/<session-id>/subagents/agent-*.jsonl`:
//!   subagent transcripts, linked to their parent session through `parent_id`.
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
/// Recently active subagents are exposed as child agents, even after they end.
const MAX_SUBAGENTS: usize = 8;
const NON_LIVE_WINDOW_SECS: i64 = 2 * 60 * 60;
/// Subagents stay visible for 15 minutes after their last transcript write so
/// short-lived delegated work can still be inspected once it has finished.
const SUBAGENT_WINDOW_SECS: i64 = 15 * 60;
/// A subagent transcript written within this window is treated as live.
const SUBAGENT_LIVE_WINDOW_SECS: i64 = 120;
/// A finished subagent keeps an error visible for this long.
const SUBAGENT_ERROR_WINDOW_SECS: i64 = 10 * 60;
const DEFAULT_CONTEXT_WINDOW: u64 = 200_000;

pub struct ClaudeAdapter {
    cache: HashMap<PathBuf, CachedTranscript>,
    session_cache: HashMap<PathBuf, (Option<SystemTime>, Option<SessionRecord>)>,
}

#[derive(Clone)]
struct CachedTranscript {
    size: u64,
    modified: Option<SystemTime>,
    include_sidechain: bool,
    summary: TranscriptSummary,
}

/// Metadata sidecar (`agent-<id>.meta.json`) written next to a subagent
/// transcript. Only the display-oriented fields are kept.
#[derive(Debug, Clone, Default)]
struct SubagentMeta {
    agent_type: String,
    description: String,
}

/// A subagent transcript discovered on disk, before parsing.
#[derive(Debug, Clone)]
struct SubagentCandidate {
    path: PathBuf,
    /// Session id of the parent session: the enclosing directory name.
    parent_session_id: String,
    /// Subagent id taken from `agent-<id>.jsonl`.
    agent_id: String,
    meta: SubagentMeta,
    modified: Option<SystemTime>,
    age_secs: i64,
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
        // Parent session id -> cwd, used as a fallback for subagent transcripts
        // that do not carry their own `cwd` field.
        let mut parent_projects: HashMap<String, String> = HashMap::new();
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
            if !summary.cwd.trim().is_empty() {
                parent_projects.insert(session_id.clone(), summary.cwd.clone());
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

        // Subagent transcripts live one directory deeper than main transcripts
        // and are parsed with `include_sidechain = true`. Their usage stays on
        // the child agent while main-transcript parsing skips `isSidechain`
        // lines, so a parent never double-counts its subagents' tokens.
        let subagents =
            self.collect_subagent_agents(&config_dir.join("projects"), &parent_projects, now);
        agents.extend(subagents);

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
        self.parse_cached_with(path, false)
    }

    /// Cache-aware transcript parse. `include_sidechain` is part of the cache
    /// key because a subagent transcript must aggregate its `isSidechain` lines
    /// while a main transcript must skip them.
    fn parse_cached_with(
        &mut self,
        path: &Path,
        include_sidechain: bool,
    ) -> Option<TranscriptSummary> {
        let metadata = std::fs::metadata(path).ok()?;
        let size = metadata.len();
        let modified = metadata.modified().ok();
        if let Some(cached) = self.cache.get(path) {
            if cached.size == size
                && cached.modified == modified
                && cached.include_sidechain == include_sidechain
            {
                return Some(cached.summary.clone());
            }
        }
        let raw = std::fs::read(path).ok()?;
        let text = String::from_utf8_lossy(&raw);
        let summary = parse_transcript_with(&text, include_sidechain);
        self.cache.insert(
            path.to_path_buf(),
            CachedTranscript {
                size,
                modified,
                include_sidechain,
                summary: summary.clone(),
            },
        );
        Some(summary)
    }

    /// Walk `projects/<project>/<parent-session-id>/subagents/agent-*.jsonl`.
    /// Read-only and fully defensive: missing/unreadable directories, files or
    /// metadata sidecars only drop that candidate.
    fn discover_subagent_transcripts(
        &self,
        projects_dir: &Path,
        now: chrono::DateTime<chrono::Utc>,
    ) -> Vec<SubagentCandidate> {
        let mut out = Vec::new();
        let Ok(projects) = std::fs::read_dir(projects_dir) else {
            return out;
        };
        for project in projects.flatten() {
            let project_dir = project.path();
            if !project_dir.is_dir() {
                continue;
            }
            let Ok(sessions) = std::fs::read_dir(&project_dir) else {
                continue;
            };
            for session in sessions.flatten() {
                let session_dir = session.path();
                if !session_dir.is_dir() {
                    continue;
                }
                let Some(parent_session_id) = dir_name(&session_dir) else {
                    continue;
                };
                let subagents_dir = session_dir.join("subagents");
                if !subagents_dir.is_dir() {
                    continue;
                }
                let Ok(entries) = std::fs::read_dir(&subagents_dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_file()
                        || path.extension().and_then(|value| value.to_str()) != Some("jsonl")
                    {
                        continue;
                    }
                    let Some(stem) = path
                        .file_stem()
                        .and_then(|value| value.to_str())
                        .map(str::to_string)
                    else {
                        continue;
                    };
                    if stem.is_empty() || is_stale_transcript_name(&stem) {
                        continue;
                    }
                    let modified = util::file_mtime(&path);
                    let age_secs = system_time_age_secs(modified, now);
                    if age_secs > SUBAGENT_WINDOW_SECS {
                        continue;
                    }
                    let meta = read_subagent_meta(&subagents_dir.join(format!("{stem}.meta.json")));
                    out.push(SubagentCandidate {
                        path,
                        parent_session_id: parent_session_id.clone(),
                        agent_id: subagent_id_from_stem(&stem),
                        meta,
                        modified,
                        age_secs,
                    });
                }
            }
        }
        out.sort_by(|a, b| {
            b.modified
                .cmp(&a.modified)
                .then_with(|| a.path.cmp(&b.path))
        });
        out.truncate(MAX_SUBAGENTS);
        out
    }

    /// Parse the discovered subagent transcripts and turn them into child
    /// agents. All tokens/tools/todos stay scoped to each child agent.
    fn collect_subagent_agents(
        &mut self,
        projects_dir: &Path,
        parent_projects: &HashMap<String, String>,
        now: chrono::DateTime<chrono::Utc>,
    ) -> Vec<Agent> {
        let candidates = self.discover_subagent_transcripts(projects_dir, now);
        let mut agents = Vec::with_capacity(candidates.len());
        for candidate in candidates {
            // Subagent transcripts mark every line `isSidechain: true`.
            let Some(summary) = self.parse_cached_with(&candidate.path, true) else {
                continue;
            };
            let parent_cwd = parent_projects
                .get(&candidate.parent_session_id)
                .map(String::as_str);
            agents.push(self.subagent_to_agent(&candidate, &summary, parent_cwd));
        }
        agents
    }

    fn subagent_to_agent(
        &self,
        candidate: &SubagentCandidate,
        summary: &TranscriptSummary,
        parent_cwd: Option<&str>,
    ) -> Agent {
        let project_path = if !summary.cwd.trim().is_empty() {
            summary.cwd.clone()
        } else {
            parent_cwd.unwrap_or_default().to_string()
        };
        let project = util::project_name(&project_path);
        let age_secs = candidate.age_secs;
        // Still-writing and not yet `end_turn` => working, even if a tool call
        // inside it failed (tool errors are recoverable). A finished subagent
        // stays Idle unless it produced an error recently.
        let status = if age_secs < SUBAGENT_LIVE_WINDOW_SECS
            && summary.stop_reason.as_deref() != Some("end_turn")
        {
            AgentStatus::Working
        } else if summary.error.is_some() && age_secs < SUBAGENT_ERROR_WINDOW_SECS {
            AgentStatus::Error
        } else {
            AgentStatus::Idle
        };
        let source = if age_secs < SUBAGENT_LIVE_WINDOW_SECS {
            AgentSource::Live
        } else {
            AgentSource::History
        };
        let session_id = if !candidate.agent_id.trim().is_empty() {
            candidate.agent_id.clone()
        } else if !summary.session_id.is_empty()
            && summary.session_id != candidate.parent_session_id
        {
            summary.session_id.clone()
        } else {
            candidate
                .path
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_string()
        };
        let mtime_iso = candidate.modified.map(util::iso_from_system_time);
        let updated_at = mtime_iso
            .clone()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                if summary.updated_at.is_empty() {
                    util::iso_now()
                } else {
                    summary.updated_at.clone()
                }
            });
        let started_at = if summary.started_at.is_empty() {
            updated_at.clone()
        } else {
            summary.started_at.clone()
        };
        let meta_description = candidate.meta.description.trim();
        let meta_type = candidate.meta.agent_type.trim();
        let prompt = summary.name.as_deref().map(str::trim).unwrap_or_default();
        let name = if !meta_description.is_empty() {
            meta_description.to_string()
        } else if !meta_type.is_empty() {
            meta_type.to_string()
        } else if !prompt.is_empty() {
            prompt.to_string()
        } else {
            format!("Claude · {project} · 子代理")
        };
        let activity = if status == AgentStatus::Working {
            summary
                .last_tool
                .as_ref()
                .map(|tool| format!("子代理执行 {tool}"))
                .unwrap_or_else(|| "子代理生成中".to_string())
        } else if status == AgentStatus::Error {
            summary
                .error
                .as_ref()
                .map(|error| util::truncate_chars(error, 140))
                .unwrap_or_else(|| "子代理执行出错".to_string())
        } else if let Some(result) = &summary.last_result {
            util::truncate_chars(result, 120)
        } else {
            "子代理已完成".to_string()
        };
        let model = if summary.model.trim().is_empty() {
            "Claude".to_string()
        } else {
            summary.model.clone()
        };
        let mut agent = Agent {
            id: util::agent_id(ProviderId::Claude, &session_id),
            provider: ProviderId::Claude,
            session_id,
            name: util::truncate_chars(&name, 80),
            status,
            activity: util::truncate_chars(&activity, 140),
            project,
            project_path,
            model,
            started_at,
            updated_at,
            tokens: summary.tokens.clone(),
            context: summary.context.clone(),
            cost_usd: None,
            quota: Vec::new(),
            todos: summary.todos.clone(),
            progress_pct: 0,
            tool_calls: summary.tool_calls,
            last_tool: summary.last_tool.clone(),
            last_result: summary
                .last_result
                .clone()
                .map(|value| util::truncate_chars(&value, 1600)),
            // A subagent runs inside the parent process; no standalone pid.
            pid: None,
            source,
            capabilities: AgentCapabilities {
                stop: false,
                approve: false,
                open_folder: true,
                // Resume the parent session: subagents are not resumable alone.
                resume: true,
                message: false,
                focus: false,
            },
            muted: false,
            error: summary
                .error
                .clone()
                .map(|value| util::truncate_chars(&value, 500)),
            transcript_path: Some(candidate.path.to_string_lossy().to_string()),
            resume_command: Some(format!("claude --resume {}", candidate.parent_session_id)),
            parent_id: Some(candidate.parent_session_id.clone()),
            is_subagent: true,
        };
        agent.progress_pct = Agent::progress_from_todos(&agent.todos);
        agent.normalize();
        agent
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
            // Main transcripts are always root sessions; subagents are emitted
            // separately by `collect_subagent_agents` with `is_subagent = true`.
            parent_id: None,
            is_subagent: false,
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

fn dir_name(path: &Path) -> Option<String> {
    path.file_name()
        .and_then(|value| value.to_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Names that are never the current transcript of a live subagent.
fn is_stale_transcript_name(stem: &str) -> bool {
    let lower = stem.to_ascii_lowercase();
    lower.contains("superseded") || lower.contains("orphaned") || lower.contains(".wip")
}

/// `agent-<id>.jsonl` -> subagent id `<id>`; odd names are kept verbatim.
fn subagent_id_from_stem(stem: &str) -> String {
    let stripped = stem.strip_prefix("agent-").unwrap_or(stem).trim();
    if stripped.is_empty() {
        stem.to_string()
    } else {
        stripped.to_string()
    }
}

fn system_time_age_secs(modified: Option<SystemTime>, now: chrono::DateTime<chrono::Utc>) -> i64 {
    let Some(modified) = modified else {
        return i64::MAX;
    };
    let modified: chrono::DateTime<chrono::Utc> = modified.into();
    now.signed_duration_since(modified).num_seconds().max(0)
}

/// Read `agent-<id>.meta.json`; missing, unreadable or malformed sidecars are
/// simply treated as empty metadata.
fn read_subagent_meta(path: &Path) -> SubagentMeta {
    let Some(value) = util::read_json::<Value>(path) else {
        return SubagentMeta::default();
    };
    let pick = |keys: &[&str]| -> String {
        for key in keys {
            if let Some(text) = value.get(*key).and_then(|value| value.as_str()) {
                let clean = util::one_line(text);
                if !clean.is_empty() {
                    return util::truncate_chars(&clean, 120);
                }
            }
        }
        String::new()
    };
    SubagentMeta {
        description: pick(&["description", "taskDescription", "summary", "title"]),
        agent_type: pick(&["agentType", "agent_type", "subagentType", "subagent_type"]),
    }
}

/// Parse a main-session transcript. `isSidechain` lines (subagent turns) are
/// skipped so a parent session never adds its subagents' tokens to its own.
fn parse_transcript(text: &str) -> TranscriptSummary {
    parse_transcript_with(text, false)
}

/// Parse one transcript JSONL file. `include_sidechain` must be `true` for a
/// subagent transcript, where every line is marked `isSidechain: true`.
fn parse_transcript_with(text: &str, include_sidechain: bool) -> TranscriptSummary {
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
        if !include_sidechain
            && value.get("isSidechain").and_then(|value| value.as_bool()) == Some(true)
        {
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

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "agentdeck-claude-test-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create temp root");
        root
    }

    fn write_fixture(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create fixture dir");
        }
        std::fs::write(path, content).expect("write fixture");
    }

    /// Backdate a synthetic transcript so the recency windows can be exercised.
    fn backdate(path: &Path, age_secs: u64) {
        let modified = SystemTime::now() - std::time::Duration::from_secs(age_secs);
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("open fixture");
        file.set_times(std::fs::FileTimes::new().set_modified(modified))
            .expect("set fixture mtime");
    }

    /// Synthetic subagent transcript: every line is a sidechain line carrying
    /// the parent's `sessionId`, exactly like Claude Code writes them.
    fn subagent_lines(parent: &str, agent_id: &str, finished: bool) -> String {
        let (stop_reason, content) = if finished {
            (
                "end_turn",
                serde_json::json!([{"type": "text", "text": "结构扫描完成"}]),
            )
        } else {
            (
                "tool_use",
                serde_json::json!([{
                    "type": "tool_use",
                    "id": "toolu_sub_2",
                    "name": "Read",
                    "input": {"file_path": "/tmp/demo"}
                }]),
            )
        };
        [
            serde_json::json!({
                "type": "user",
                "sessionId": parent,
                "agentId": agent_id,
                "isSidechain": true,
                "timestamp": "2026-01-01T00:00:00.000Z",
                "cwd": "/Users/example/demo",
                "message": {"role": "user", "content": "扫描项目结构并汇报"}
            }),
            serde_json::json!({
                "type": "assistant",
                "sessionId": parent,
                "agentId": agent_id,
                "isSidechain": true,
                "timestamp": "2026-01-01T00:00:03.000Z",
                "cwd": "/Users/example/demo",
                "message": {
                    "id": "msg_sub_1",
                    "role": "assistant",
                    "model": "claude-sonnet-5",
                    "stop_reason": "tool_use",
                    "content": [{
                        "type": "tool_use",
                        "id": "toolu_sub_1",
                        "name": "Grep",
                        "input": {"pattern": "main"}
                    }],
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 20,
                        "cache_creation_input_tokens": 50,
                        "cache_read_input_tokens": 200
                    }
                }
            }),
            serde_json::json!({
                "type": "assistant",
                "sessionId": parent,
                "agentId": agent_id,
                "isSidechain": true,
                "timestamp": "2026-01-01T00:00:06.000Z",
                "cwd": "/Users/example/demo",
                "message": {
                    "id": "msg_sub_2",
                    "role": "assistant",
                    "model": "claude-sonnet-5",
                    "stop_reason": stop_reason,
                    "content": content,
                    "usage": {
                        "input_tokens": 120,
                        "output_tokens": 30,
                        "cache_creation_input_tokens": 0,
                        "cache_read_input_tokens": 300
                    }
                }
            }),
        ]
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n")
    }

    #[test]
    fn scans_subagent_transcript_and_meta() {
        let root = temp_root("subagent-scan");
        let parent = "11111111-1111-4111-8111-111111111111";
        let subagents = root
            .join("projects/-Users-example-demo")
            .join(parent)
            .join("subagents");
        let transcript = subagents.join("agent-a1.jsonl");
        write_fixture(&transcript, &subagent_lines(parent, "a1", true));
        write_fixture(
            &subagents.join("agent-a1.meta.json"),
            r#"{"agentType":"Explore","description":"扫描项目结构","toolUseId":"toolu_sub_1","spawnDepth":1}"#,
        );
        backdate(&transcript, 5 * 60);

        let mut adapter = ClaudeAdapter::new();
        let candidates =
            adapter.discover_subagent_transcripts(&root.join("projects"), chrono::Utc::now());
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].parent_session_id, parent);
        assert_eq!(candidates[0].agent_id, "a1");
        assert_eq!(candidates[0].meta.agent_type, "Explore");
        assert_eq!(candidates[0].meta.description, "扫描项目结构");

        // The transcript lines carry the parent's sessionId and are all
        // sidechain lines; parsing them requires the sidechain flag.
        let summary = adapter
            .parse_cached_with(&candidates[0].path, true)
            .expect("parse synthetic subagent transcript");
        assert_eq!(summary.session_id, parent);
        assert_eq!(summary.tokens.input, 270);
        assert_eq!(summary.tokens.output, 50);
        assert_eq!(summary.tokens.cached, 500);
        assert_eq!(summary.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(summary.name.as_deref(), Some("扫描项目结构并汇报"));

        let agent = adapter.subagent_to_agent(&candidates[0], &summary, None);
        assert_eq!(agent.session_id, "a1");
        assert_eq!(agent.parent_id.as_deref(), Some(parent));
        assert!(agent.is_subagent);
        assert_eq!(agent.name, "扫描项目结构");
        assert_eq!(agent.status, AgentStatus::Idle);
        assert_eq!(agent.source, AgentSource::History);
        assert_eq!(agent.tokens.input, 270);
        assert_eq!(agent.project, "demo");
        // Compare as paths: Windows accepts mixed `/` and `\` separators.
        assert_eq!(
            agent.transcript_path.as_deref().map(std::path::Path::new),
            Some(transcript.as_path())
        );
        let expected_resume = format!("claude --resume {parent}");
        assert_eq!(
            agent.resume_command.as_deref(),
            Some(expected_resume.as_str())
        );

        // Main-session parsing skips sidechain lines, so a child's usage is
        // never double-counted into the parent session.
        let main_line = serde_json::json!({
            "type": "assistant",
            "isSidechain": false,
            "message": {
                "id": "msg_main",
                "model": "claude-sonnet-5",
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 5,
                    "cache_creation_input_tokens": 0,
                    "cache_read_input_tokens": 0
                }
            }
        })
        .to_string();
        let sidechain_line = serde_json::json!({
            "type": "assistant",
            "isSidechain": true,
            "message": {
                "id": "msg_side",
                "model": "claude-sonnet-5",
                "usage": {
                    "input_tokens": 900,
                    "output_tokens": 90,
                    "cache_creation_input_tokens": 0,
                    "cache_read_input_tokens": 0
                }
            }
        })
        .to_string();
        let mixed = format!("{main_line}\n{sidechain_line}");
        assert_eq!(parse_transcript(&mixed).tokens.input, 10);
        assert_eq!(parse_transcript(&mixed).tokens.output, 5);
        assert_eq!(parse_transcript_with(&mixed, true).tokens.input, 910);
        assert_eq!(parse_transcript_with(&mixed, true).tokens.output, 95);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn maps_subagent_parent_ids_and_recency() {
        let root = temp_root("subagent-parents");
        let projects = root.join("projects/-Users-example-demo");
        let parent_a = "aaaaaaaa-1111-4111-8111-111111111111";
        let parent_b = "bbbbbbbb-2222-4222-8222-222222222222";

        let subagents_a = projects.join(parent_a).join("subagents");
        for index in 0..10u64 {
            let agent_id = format!("a{index}");
            let path = subagents_a.join(format!("agent-{agent_id}.jsonl"));
            write_fixture(&path, &subagent_lines(parent_a, &agent_id, true));
            if index != 0 {
                write_fixture(
                    &subagents_a.join(format!("agent-{agent_id}.meta.json")),
                    &format!(r#"{{"agentType":"general-purpose","description":"子任务 {index}"}}"#),
                );
            }
            backdate(&path, 10 + index);
        }

        let subagents_b = projects.join(parent_b).join("subagents");
        let live = subagents_b.join("agent-b1.jsonl");
        write_fixture(&live, &subagent_lines(parent_b, "b1", false));
        write_fixture(
            &subagents_b.join("agent-b1.meta.json"),
            r#"{"agentType":"Plan"}"#,
        );
        backdate(&live, 5);
        let stale = subagents_b.join("agent-b-old.jsonl");
        write_fixture(&stale, &subagent_lines(parent_b, "b-old", true));
        backdate(&stale, SUBAGENT_WINDOW_SECS as u64 + 60);
        let errored = subagents_b.join("agent-b-err.jsonl");
        let mut errored_content = subagent_lines(parent_b, "b-err", true);
        errored_content.push_str(&format!(
            "\n{}",
            serde_json::json!({
                "type": "user",
                "sessionId": parent_b,
                "agentId": "b-err",
                "isSidechain": true,
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "toolu_sub_1",
                        "is_error": true,
                        "content": "Exit code 1"
                    }]
                }
            })
        ));
        write_fixture(&errored, &errored_content);
        backdate(&errored, 8);

        let mut adapter = ClaudeAdapter::new();
        let projects_root = root.join("projects");
        let candidates = adapter.discover_subagent_transcripts(&projects_root, chrono::Utc::now());
        // The 15-minute window drops the long-finished subagent and the cap
        // keeps only the freshest entries across parents.
        assert_eq!(candidates.len(), MAX_SUBAGENTS);
        assert!(!candidates
            .iter()
            .any(|candidate| candidate.agent_id == "b-old"));

        let mut agents = Vec::new();
        for candidate in &candidates {
            let summary = adapter
                .parse_cached_with(&candidate.path, true)
                .expect("parse synthetic subagent transcript");
            agents.push(adapter.subagent_to_agent(candidate, &summary, None));
        }
        for agent in &agents {
            assert!(agent.is_subagent);
            assert!(agent.parent_id.is_some());
        }
        let parents: HashSet<&str> = agents
            .iter()
            .filter_map(|agent| agent.parent_id.as_deref())
            .collect();
        assert_eq!(parents.len(), 2);
        assert!(parents.contains(parent_a));
        assert!(parents.contains(parent_b));

        let live_agent = agents
            .iter()
            .find(|agent| agent.session_id == "b1")
            .expect("fresh subagent with metadata");
        assert_eq!(live_agent.status, AgentStatus::Working);
        assert_eq!(live_agent.source, AgentSource::Live);
        let errored_agent = agents
            .iter()
            .find(|agent| agent.session_id == "b-err")
            .expect("recently failed subagent");
        assert_eq!(errored_agent.status, AgentStatus::Error);
        let fresh_agent = agents
            .iter()
            .find(|agent| agent.session_id == "a0")
            .expect("fresh subagent without metadata");
        assert_eq!(fresh_agent.status, AgentStatus::Idle);
        // Without a meta sidecar the first user prompt becomes the name.
        assert_eq!(fresh_agent.name, "扫描项目结构并汇报");

        let _ = std::fs::remove_dir_all(&root);
    }
}
