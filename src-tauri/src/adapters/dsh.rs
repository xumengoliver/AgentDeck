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
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Root sessions shown at most.
const MAX_ROOT_SESSIONS: usize = 8;
/// Finished subagent sessions shown at most per parent session.
const MAX_SUBAGENTS_PER_PARENT: usize = 6;
const ROOT_SESSION_MAX_AGE_SECS: i64 = 24 * 60 * 60;
/// Just-finished subagents stay visible briefly so a delegated child that ended
/// seconds ago does not vanish from the fleet view.
const SUBAGENT_VISIBLE_AGE_SECS: i64 = 10 * 60;

pub struct DshAdapter {
    log_cache: HashMap<String, (u64, i64, LogSummary)>,
    balance_cache: Option<(Instant, QuotaWindow)>,
    balance_attempt: Option<Instant>,
    balance_rx: Mutex<Option<Receiver<QuotaWindow>>>,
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
    /// `parentSession` from the session log header; present for subagents.
    parent_session: Option<String>,
}

impl DshAdapter {
    pub fn new() -> Self {
        Self {
            log_cache: HashMap::new(),
            balance_cache: None,
            balance_attempt: None,
            balance_rx: Mutex::new(None),
        }
    }

    /// Decode (or reuse the cached decode of) one session log.
    ///
    /// Cached by file size + mtime so a live session is re-read only when DSH
    /// actually appends to it.
    fn load_log_summary(&mut self, session_id: &str, log_path: &Path) -> Option<LogSummary> {
        let meta = fs::metadata(log_path).ok();
        let size = meta.as_ref().map(|meta| meta.len()).unwrap_or(0);
        let mtime = meta
            .as_ref()
            .and_then(|meta| meta.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs() as i64)
            .unwrap_or(0);
        if let Some((cached_size, cached_mtime, cached)) = self.log_cache.get(session_id) {
            if *cached_size == size && *cached_mtime == mtime {
                return Some(cached.clone());
            }
        }
        let summary = decode_log(log_path).unwrap_or_default();
        self.log_cache
            .insert(session_id.to_string(), (size, mtime, summary.clone()));
        Some(summary)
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
        let now_secs = ctx.now.timestamp();
        let mut candidates = Vec::new();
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
                // Cheap prefilter before touching any log: empty sessions never
                // show up, and anything untouched for a day cannot become
                // visible later in this scan.
                if !projection.has_payload() || !projection.may_be_visible(now_secs) {
                    continue;
                }
                candidates.push(SessionCandidate {
                    session_id,
                    projection_path: path,
                    projection,
                    log: None,
                });
            }
        }

        candidates.sort_by(candidate_order);
        // The log header carries `parentSession`, which is not mirrored in the
        // projection cache, so decode the (few, recent) candidate logs up front.
        let mut seen_logs = HashSet::new();
        for candidate in candidates.iter_mut() {
            let Some(log_path) = log_map.get(&candidate.session_id) else {
                continue;
            };
            seen_logs.insert(candidate.session_id.clone());
            candidate.log = self.load_log_summary(&candidate.session_id, log_path);
        }
        self.log_cache.retain(|key, _| seen_logs.contains(key));

        let selected = select_sessions(candidates, now_secs);
        let mut agents = Vec::with_capacity(selected.roots.len() + selected.subagents.len());
        for candidate in selected.roots.iter().chain(selected.subagents.iter()) {
            let parent_id = candidate.parent_id();
            let is_subagent = candidate.is_subagent();
            if let Some(agent) = projection_to_agent(
                &candidate.session_id,
                &candidate.projection_path,
                &candidate.projection,
                candidate.log.as_ref(),
                parent_id.as_deref(),
                is_subagent,
            ) {
                agents.push(agent);
            }
        }

        // Account balance is account-wide, not per session. Show it once on
        // root sessions; subagents inherit the parent's context.
        if agents.iter().any(|agent| !agent.is_subagent) {
            if let Some(balance) = self.account_balance(&root) {
                for agent in agents.iter_mut().filter(|agent| !agent.is_subagent) {
                    agent.quota.retain(|quota| quota.id != "dsh-balance");
                    agent.quota.push(balance.clone());
                }
            }
        }

        AdapterOutput {
            agents,
            status: IntegrationStatus::Connected,
            note: Some("会话投影桥接 · 运行态来自 session_projcache".to_string()),
        }
    }
}

impl DshAdapter {
    /// Read the DeepSeek platform balance through DSH's saved account token.
    /// Cached for two minutes; failures are silent and never block the fleet.
    fn account_balance(&mut self, dsh_root: &Path) -> Option<QuotaWindow> {
        // Pick up a background fetch if one completed. Never block the scan
        // loop on a network request.
        let mut fetching = false;
        if let Ok(mut guard) = self.balance_rx.lock() {
            if let Some(receiver) = guard.as_ref() {
                match receiver.try_recv() {
                    Ok(quota) => {
                        self.balance_cache = Some((Instant::now(), quota));
                        *guard = None;
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                    Err(mpsc::TryRecvError::Disconnected) => {
                        *guard = None;
                    }
                }
            }
            fetching = guard.is_some();
        }
        if let Some((fetched, quota)) = &self.balance_cache {
            if fetched.elapsed() < Duration::from_secs(120) {
                return Some(quota.clone());
            }
        }
        if fetching
            || self
                .balance_attempt
                .map(|attempt| attempt.elapsed() < Duration::from_secs(60))
                .unwrap_or(false)
        {
            return self.balance_cache.as_ref().map(|(_, quota)| quota.clone());
        }
        self.balance_attempt = Some(Instant::now());
        let Some(token) = read_dsh_account_token(dsh_root) else {
            return self.balance_cache.as_ref().map(|(_, quota)| quota.clone());
        };
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            if let Some(quota) = fetch_account_balance(&token) {
                let _ = sender.send(quota);
            }
        });
        if let Ok(mut guard) = self.balance_rx.lock() {
            *guard = Some(receiver);
        }
        self.balance_cache.as_ref().map(|(_, quota)| quota.clone())
    }
}

fn read_dsh_account_token(dsh_root: &Path) -> Option<String> {
    let text = fs::read_to_string(dsh_root.join(".credentials.yaml")).ok()?;
    let mut in_record = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("deepseek-account-platform/default:") {
            in_record = true;
            continue;
        }
        if !in_record {
            continue;
        }
        if let Some(value) = trimmed.strip_prefix("token:") {
            let value = value.trim().trim_matches(['"', '\'']);
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
        // A non-indented, non-empty line means the record ended.
        if !line.starts_with(' ') && !line.is_empty() {
            break;
        }
    }
    None
}

fn fetch_account_balance(token: &str) -> Option<QuotaWindow> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(4))
        .build()
        .ok()?;
    let response = client
        .get("https://platform.deepseek.com/api/v0/users/get_user_summary")
        .header("x-dsh-auth-token", token)
        .header("Accept", "application/json")
        .header("User-Agent", "AgentDeck/0.1")
        .send()
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let value: Value = response.json().ok()?;
    parse_balance_quota(&value)
}

fn parse_balance_quota(value: &Value) -> Option<QuotaWindow> {
    let data = value
        .get("data")
        .and_then(|data| data.get("biz_data"))
        .or_else(|| value.get("data"))?;
    let mut parts = Vec::new();
    for (key, prefix) in [("normal_wallets", ""), ("bonus_wallets", "赠金 ")] {
        let Some(wallets) = data.get(key).and_then(|value| value.as_array()) else {
            continue;
        };
        for wallet in wallets {
            let balance = wallet
                .get("balance")
                .and_then(|value| value.as_str())
                .unwrap_or("0");
            let amount: f64 = balance.parse().unwrap_or(0.0);
            if amount <= 0.0 && key == "bonus_wallets" {
                continue;
            }
            let currency = wallet
                .get("currency")
                .and_then(|value| value.as_str())
                .unwrap_or("CNY");
            let symbol = match currency {
                "USD" => "$",
                "CNY" => "¥",
                _ => "",
            };
            parts.push(format!("{prefix}{symbol}{amount:.2}"));
        }
    }
    if parts.is_empty() {
        return None;
    }
    let detail = parts.join(" · ");
    Some(QuotaWindow {
        id: "dsh-balance".to_string(),
        label: "账户余额".to_string(),
        used_pct: 0.0,
        resets_at: None,
        detail: Some(detail),
        kind: QuotaKind::Balance,
    })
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
    /// A session with no tokens and no work items carries nothing to show.
    fn has_payload(&self) -> bool {
        let total_tokens = self.tokens_input + self.tokens_output + self.tokens_cache;
        total_tokens > 0 || !self.todos.is_empty() || !self.team_tasks.is_empty()
    }

    fn is_recent(&self, now_secs: i64, max_age_secs: i64) -> bool {
        now_secs.saturating_sub(self.updated_secs) <= max_age_secs
    }

    /// Conservative prefilter used before logs are decoded: covers every
    /// session that could still be selected later (root 24h window, subagent
    /// 10min window, open turns).
    fn may_be_visible(&self, now_secs: i64) -> bool {
        self.open_turn || self.is_recent(now_secs, ROOT_SESSION_MAX_AGE_SECS)
    }
}

/// One projection cache entry plus (when a durable log exists) its log summary.
struct SessionCandidate {
    session_id: String,
    projection_path: PathBuf,
    projection: Projection,
    log: Option<LogSummary>,
}

impl SessionCandidate {
    /// Session id of the parent session, from the log header's `parentSession`.
    fn parent_id(&self) -> Option<String> {
        resolve_parent_session(&self.session_id, self.log.as_ref())
    }

    /// Subagent sessions are those DSH itself marks as subagents, plus any
    /// session whose log header names a parent (covers projections written
    /// before the subagent identity row existed).
    fn is_subagent(&self) -> bool {
        self.projection.subagent_label.is_some() || self.parent_id().is_some()
    }
}

#[derive(Default)]
struct SelectedSessions {
    roots: Vec<SessionCandidate>,
    subagents: Vec<SessionCandidate>,
}

fn candidate_order(a: &SessionCandidate, b: &SessionCandidate) -> std::cmp::Ordering {
    b.projection
        .updated_secs
        .cmp(&a.projection.updated_secs)
        .then_with(|| a.session_id.cmp(&b.session_id))
}

/// Pick the sessions that deserve a card in the fleet view.
///
/// Root sessions keep their 24h history and stay capped at
/// [`MAX_ROOT_SESSIONS`]. Subagents show while running and for
/// [`SUBAGENT_VISIBLE_AGE_SECS`] after finishing, capped at
/// [`MAX_SUBAGENTS_PER_PARENT`] per parent.
fn select_sessions(candidates: Vec<SessionCandidate>, now_secs: i64) -> SelectedSessions {
    let mut selected = SelectedSessions::default();
    for candidate in candidates {
        if !candidate.projection.has_payload() {
            continue;
        }
        if candidate.is_subagent() {
            if candidate.projection.open_turn
                || candidate
                    .projection
                    .is_recent(now_secs, SUBAGENT_VISIBLE_AGE_SECS)
            {
                selected.subagents.push(candidate);
            }
        } else if candidate.projection.open_turn
            || candidate
                .projection
                .is_recent(now_secs, ROOT_SESSION_MAX_AGE_SECS)
        {
            selected.roots.push(candidate);
        }
    }

    selected.roots.sort_by(candidate_order);
    selected.roots.truncate(MAX_ROOT_SESSIONS);

    selected.subagents.sort_by(candidate_order);
    let mut per_parent: HashMap<String, usize> = HashMap::new();
    selected.subagents.retain(|candidate| {
        let parent = candidate.parent_id().unwrap_or_default();
        let count = per_parent.entry(parent).or_insert(0);
        if *count >= MAX_SUBAGENTS_PER_PARENT {
            return false;
        }
        *count += 1;
        true
    });
    selected
}

/// The parent session declared by a log header, ignoring empty and
/// self-referential values so a malformed log can never build a cycle.
fn resolve_parent_session(session_id: &str, log: Option<&LogSummary>) -> Option<String> {
    let parent = log?.parent_session.as_deref()?.trim();
    if parent.is_empty() || parent == session_id {
        return None;
    }
    Some(parent.to_string())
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
    parent_id: Option<&str>,
    is_subagent: bool,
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
    // A finished task with its final assistant message must not stay red
    // because of an earlier transport retry or a stale projection failure.
    let completed_turn = !open_turn
        && log.and_then(|log| log.last_result.as_ref()).is_some()
        && (projection.todos.is_empty()
            || projection
                .todos
                .iter()
                .all(|todo| todo.status == TodoStatus::Completed));
    // Live activity always wins over historical errors: a tool failure or a
    // retry earlier in the same session must not paint a running agent red.
    let status = if projection.user_waiting {
        AgentStatus::Approval
    } else if projection.ask_pending && open_turn {
        AgentStatus::Approval
    } else if open_turn {
        AgentStatus::Working
    } else if !completed_turn
        && (log.map(|log| log.turn_failed).unwrap_or(false)
            || projection.error.is_some()
            || log.and_then(|log| log.error.as_ref()).is_some())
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
        parent_id: parent_id.map(|value| value.to_string()),
        is_subagent,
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
    // The first JSON line is the session header; subagent logs name their
    // parent session there. Only that line is trusted for `parentSession`.
    let mut header_checked = false;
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
        if !header_checked {
            header_checked = true;
            if kind == "session" {
                summary.parent_session = value
                    .get("parentSession")
                    .and_then(|value| value.as_str())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| value.to_string());
            }
        }
        let data = value.get("data");
        match kind {
            "assistant/message" => {
                if let Some(message) = data.and_then(|data| data.get("message")) {
                    let is_error = message
                        .get("isError")
                        .and_then(|value| value.as_bool())
                        .unwrap_or(false);
                    let text = message_text(message);
                    if is_error {
                        if !text.is_empty() {
                            summary.error = Some(util::truncate_chars(&text, 800));
                            summary.turn_failed = true;
                        }
                    } else if !text.is_empty() {
                        // A successful assistant message after earlier retry/tool
                        // failures means the session recovered; do not keep the
                        // stale error painted on a completed task.
                        summary.error = None;
                        summary.turn_failed = false;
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
                        } else {
                            // The turn ended successfully after any retries.
                            summary.error = None;
                            summary.turn_failed = false;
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
        let agent =
            projection_to_agent("session-demo", &path, &projection, None, None, false).unwrap();
        assert_eq!(agent.status, AgentStatus::Working);
        assert_eq!(agent.progress_pct, 50);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn successful_turn_clears_retry_error() {
        let bytes = r#"{"type":"session","version":4}
{"type":"assistant/attempt","seq":1,"data":{"error":"DeepSeek Messages transport failed"}}
{"type":"llm/retry","seq":2,"data":{"retry":1}}
{"type":"assistant/message","seq":3,"data":{"message":{"role":"assistant","content":[{"type":"text","text":"最终答案"}]}}}
{"type":"turn/end","seq":4,"data":{"reason":{"kind":"completed"}}}"#;
        let summary = parse_log_bytes(bytes.as_bytes());
        assert_eq!(summary.error, None);
        assert!(!summary.turn_failed);
        assert_eq!(summary.last_result.as_deref(), Some("最终答案"));
    }

    #[test]
    fn parsers_keep_failed_turn_red() {
        let bytes = r#"{"type":"session","version":4}
{"type":"assistant/message","seq":1,"data":{"message":{"role":"assistant","content":[{"type":"text","text":"部分输出"}]}}}
{"type":"turn/end","seq":2,"data":{"reason":{"kind":"error","error":"boom"}}}"#;
        let summary = parse_log_bytes(bytes.as_bytes());
        assert!(summary.turn_failed);
        assert_eq!(summary.error.as_deref(), Some("boom"));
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
        assert!(summary.parent_session.is_none());
    }

    fn test_projection(updated_secs: i64, open_turn: bool) -> Projection {
        Projection {
            updated_secs,
            open_turn,
            tokens_input: 10,
            ..Default::default()
        }
    }

    fn test_candidate(
        session_id: &str,
        updated_secs: i64,
        open_turn: bool,
        subagent_label: Option<&str>,
        parent_session: Option<&str>,
    ) -> SessionCandidate {
        SessionCandidate {
            session_id: session_id.to_string(),
            projection_path: PathBuf::new(),
            projection: Projection {
                subagent_label: subagent_label.map(|value| value.to_string()),
                ..test_projection(updated_secs, open_turn)
            },
            log: parent_session.map(|parent| LogSummary {
                parent_session: Some(parent.to_string()),
                ..Default::default()
            }),
        }
    }

    #[test]
    fn reads_parent_session_from_log_header() {
        let subagent = concat!(
            r#"{"type":"session","version":4,"id":"child-uuid","cwd":"/tmp/demo","parentSession":"session-parent-uuid","origin":"subagent","delegationDepth":1}"#,
            "\n",
            r#"{"type":"assistant/message","seq":1,"data":{"message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}}"#
        );
        let summary = parse_log_bytes(subagent.as_bytes());
        assert_eq!(
            summary.parent_session.as_deref(),
            Some("session-parent-uuid")
        );
        assert_eq!(summary.last_result.as_deref(), Some("done"));

        let root = concat!(
            r#"{"type":"session","version":4,"id":"session-root-uuid","cwd":"/tmp/demo"}"#,
            "\n",
            r#"{"type":"tool/call","seq":1,"data":{"name":"Read"}}"#
        );
        let summary = parse_log_bytes(root.as_bytes());
        assert!(summary.parent_session.is_none());
        assert_eq!(summary.last_tool.as_deref(), Some("Read"));

        // A malformed header must neither panic nor fabricate a parent.
        let malformed =
            "{not json}\n{\"type\":\"tool/call\",\"seq\":1,\"data\":{\"name\":\"Bash\"}}";
        let summary = parse_log_bytes(malformed.as_bytes());
        assert!(summary.parent_session.is_none());
        assert_eq!(summary.last_tool.as_deref(), Some("Bash"));
    }

    #[test]
    fn resolves_parent_session_sanely() {
        let log = |parent: &str| LogSummary {
            parent_session: Some(parent.to_string()),
            ..Default::default()
        };
        assert_eq!(
            resolve_parent_session("child", Some(&log("session-parent"))).as_deref(),
            Some("session-parent")
        );
        assert_eq!(
            resolve_parent_session("child", Some(&log("  session-parent  "))).as_deref(),
            Some("session-parent")
        );
        assert!(resolve_parent_session("child", Some(&log("   "))).is_none());
        assert!(resolve_parent_session("child-1", Some(&log("child-1"))).is_none());
        assert!(resolve_parent_session("child", None).is_none());
    }

    #[test]
    fn maps_parent_relation_to_agent() {
        let projection = test_projection(1000, true);
        let path = Path::new("/tmp/dsh-projection.json");
        let child = projection_to_agent(
            "child-1",
            path,
            &projection,
            None,
            Some("session-parent"),
            true,
        )
        .unwrap();
        assert!(child.is_subagent);
        assert_eq!(child.parent_id.as_deref(), Some("session-parent"));
        assert_eq!(child.session_id, "child-1");
        assert_eq!(child.id, "dsh:child-1");
        assert_eq!(child.status, AgentStatus::Working);

        let root =
            projection_to_agent("session-root", path, &projection, None, None, false).unwrap();
        assert!(!root.is_subagent);
        assert!(root.parent_id.is_none());
    }

    #[test]
    fn filters_sessions_by_kind_and_recency() {
        let now = 1_000_000;
        let candidates = vec![
            test_candidate("root-fresh", now - 60, false, None, None),
            test_candidate(
                "root-stale",
                now - ROOT_SESSION_MAX_AGE_SECS - 10,
                false,
                None,
                None,
            ),
            test_candidate(
                "root-live-stale",
                now - ROOT_SESSION_MAX_AGE_SECS - 100,
                true,
                None,
                None,
            ),
            test_candidate(
                "sub-fresh",
                now - 60,
                false,
                Some("刚结束的子代理"),
                Some("session-p"),
            ),
            test_candidate(
                "sub-stale",
                now - SUBAGENT_VISIBLE_AGE_SECS - 10,
                false,
                Some("更早结束的子代理"),
                Some("session-p"),
            ),
            test_candidate(
                "sub-live-stale",
                now - 3600,
                true,
                Some("仍在运行"),
                Some("session-p"),
            ),
            // No subagent identity row in the projection: only the log header
            // names the parent, which must still classify it as a child.
            test_candidate("sub-header-only", now - 120, false, None, Some("session-p")),
        ];
        let selected = select_sessions(candidates, now);
        let root_ids: Vec<&str> = selected
            .roots
            .iter()
            .map(|candidate| candidate.session_id.as_str())
            .collect();
        assert_eq!(root_ids, vec!["root-fresh", "root-live-stale"]);
        let subagent_ids: Vec<&str> = selected
            .subagents
            .iter()
            .map(|candidate| candidate.session_id.as_str())
            .collect();
        assert_eq!(
            subagent_ids,
            vec!["sub-fresh", "sub-header-only", "sub-live-stale"]
        );
        assert!(selected
            .subagents
            .iter()
            .all(|candidate| candidate.parent_id().as_deref() == Some("session-p")));
    }

    #[test]
    fn hides_sessions_without_payload() {
        let now = 1_000_000;
        let mut candidate = test_candidate("root-empty", now - 60, true, None, None);
        candidate.projection.tokens_input = 0;
        candidate.projection.tokens_output = 0;
        candidate.projection.tokens_cache = 0;
        let selected = select_sessions(vec![candidate], now);
        assert!(selected.roots.is_empty());
        assert!(selected.subagents.is_empty());
    }

    #[test]
    fn caps_roots_and_subagents_per_parent() {
        let now = 1_000_000;
        let mut candidates = Vec::new();
        for index in 0..10 {
            candidates.push(test_candidate(
                &format!("root-{index:02}"),
                now - index as i64,
                false,
                None,
                None,
            ));
        }
        for index in 0..8 {
            candidates.push(test_candidate(
                &format!("a-child-{index}"),
                now - index as i64,
                true,
                Some("parent A"),
                Some("session-a"),
            ));
            candidates.push(test_candidate(
                &format!("orphan-{index}"),
                now - index as i64,
                true,
                Some("no parent id"),
                None,
            ));
        }
        for index in 0..3 {
            candidates.push(test_candidate(
                &format!("b-child-{index}"),
                now - index as i64,
                true,
                Some("parent B"),
                Some("session-b"),
            ));
        }
        let selected = select_sessions(candidates, now);
        assert_eq!(selected.roots.len(), MAX_ROOT_SESSIONS);
        assert_eq!(selected.roots[0].session_id, "root-00");
        assert_eq!(selected.roots[MAX_ROOT_SESSIONS - 1].session_id, "root-07");
        let count_parent = |parent: Option<&str>| {
            selected
                .subagents
                .iter()
                .filter(|candidate| candidate.parent_id().as_deref() == parent)
                .count()
        };
        assert_eq!(count_parent(Some("session-a")), MAX_SUBAGENTS_PER_PARENT);
        assert_eq!(count_parent(Some("session-b")), 3);
        // Subagents without a known parent share one bucket.
        assert_eq!(count_parent(None), MAX_SUBAGENTS_PER_PARENT);
        assert_eq!(
            selected.subagents.len(),
            MAX_SUBAGENTS_PER_PARENT + 3 + MAX_SUBAGENTS_PER_PARENT
        );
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
    #[test]
    fn parses_platform_balance_payload() {
        let payload: Value = serde_json::from_str(
            r#"{
          "code": 0,
          "data": {
            "biz_code": 0,
            "biz_data": {
              "normal_wallets": [{"currency": "CNY", "balance": "231.7179168000000000"}],
              "bonus_wallets": [{"currency": "CNY", "balance": "0"}],
              "total_costs": {}
            }
          }
        }"#,
        )
        .unwrap();
        let quota = parse_balance_quota(&payload).expect("balance parses");
        assert_eq!(quota.kind, QuotaKind::Balance);
        assert_eq!(quota.detail.as_deref(), Some("¥231.72"));
        assert_eq!(quota.label, "账户余额");
    }

    #[test]
    fn extracts_token_from_dsh_credentials() {
        let dir = std::env::temp_dir().join(format!("dsh-cred-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(".credentials.yaml"),
            "version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: account\n    payload:\n      version: 1\n      token: abcDEF123\n      issuer: deepseek\n  another/record:\n    payload:\n      token: wrong\n",
        ).unwrap();
        assert_eq!(read_dsh_account_token(&dir).as_deref(), Some("abcDEF123"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
