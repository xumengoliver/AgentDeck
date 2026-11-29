//! Gemini CLI adapter.
//!
//! Gemini CLI 把会话以 append-only JSONL 追加写入
//! `~/.gemini/tmp/<project>/chats/session-<timestamp>-<id前8位>.jsonl`
//!（旧版本可能写成单个对象的 `.json`）。文件不是单个 JSON 文档，而是逐行的
//! 事件记录：
//!
//! - `PartialMetadataRecord`：`{sessionId, projectHash, startTime, ...}` 启动时
//!   写入的 metadata 种子；
//! - 普通 `MessageRecord`：`{id, timestamp, type, content, ...}`，`type` 为
//!   `user | gemini | info | warning | error`，gemini 消息可能带
//!   `model` / `tokens` / `toolCalls` / `thoughts`；
//! - `{"$set": {...}}`：增量设置会话 metadata（`summary` / `directories` /
//!   `kind` / `lastUpdated` 等），迁移场景下也可能内嵌完整 `messages` 快照；
//! - `{"$patch": {...}}`：按消息 id 修补 `content`，或按 tool call id 合并
//!   `toolCalls`（补上执行结果 / 状态），以及 `updates` / `removeIds` /
//!   `orderIds` 批量视图变更；
//! - `{"$rewindTo": "<messageId>"}`：回滚到该消息之前（该消息及其之后的消息
//!   在读取端视为不存在）。
//!
//! 本适配器只读，回放策略与 CLI 自身的读取端一致：rewind → patch →
//! message → `$set` → partial metadata。逐行容忍式解析：单行损坏、未知记录
//! 类型会被忽略，单个会话解析失败不影响其它会话，也不会 panic。
//!
//! token 与 tool 调用数按回滚后的最终会话状态汇总（回滚掉的消息不再计入），
//! 与最后文本 / model / 状态使用的视图保持一致。
//!
//! 状态只能推断：JSONL 没有 pid / lock，也没有 turn 边界。文件在
//! [`ACTIVE_WINDOW_SECS`] 内被追加且存在未完成的 tool call（或最后一条有效
//! 记录是用户消息）→ `Working`；最后一条有效记录是 `error` → `Error`；否则
//! `Idle`。配额在本地不落盘，因此 `quota` 恒为空。

use crate::adapter::{Adapter, AdapterOutput, ScanContext};
use crate::model::{
    Agent, AgentCapabilities, AgentSource, AgentStatus, ContextUsage, IntegrationStatus,
    ProviderId, TokenUsage,
};
use crate::util;
use chrono::Utc;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

/// 会话日志被追加的时间窗；用于把 mtime 推断成“仍在执行”。
const ACTIVE_WINDOW_SECS: i64 = 120;
/// 最多展示的会话数（按 mtime 倒序）。
const MAX_SESSIONS: usize = 12;
/// 防御性上限：超大日志直接跳过，避免一次扫描读取巨量数据。
const MAX_SESSION_BYTES: u64 = 32 * 1024 * 1024;
/// 单条消息只保留这么多正文，够用于“最后文本 / 错误”展示即可。
const MAX_STORED_CONTENT_CHARS: usize = 600;
const MAX_LAST_RESULT_CHARS: usize = 280;
const MAX_ERROR_CHARS: usize = 300;
const MAX_NAME_CHARS: usize = 60;

pub struct GeminiAdapter {
    /// 显式指定的 Gemini home（测试 / 便携环境），优先于 GEMINI_HOME 与 ~/.gemini。
    root_override: Option<PathBuf>,
    /// 按文件路径缓存的解析结果，用 size + mtime 失效，避免每 3 秒全量重解析。
    cache: HashMap<PathBuf, CachedSession>,
}

#[derive(Debug, Clone)]
struct CachedSession {
    size: u64,
    mtime: SystemTime,
    parsed: Arc<SessionView>,
}

/// 回放 `$set` / `$patch` / `$rewindTo` 之后的最终会话视图。
#[derive(Debug, Default)]
struct SessionView {
    session_id: Option<String>,
    start_time: Option<String>,
    last_updated: Option<String>,
    summary: Option<String>,
    kind: Option<String>,
    directories: Vec<String>,
    model: Option<String>,
    messages: Vec<MessageView>,
}

#[derive(Debug)]
struct MessageView {
    id: String,
    kind: String,
    content: String,
    timestamp: Option<String>,
    model: Option<String>,
    tokens: Option<TokenUsage>,
    tool_calls: Vec<ToolCallView>,
}

impl MessageView {
    fn from_record(record: &Value) -> Option<Self> {
        let kind = record
            .get("type")
            .and_then(Value::as_str)?
            .trim()
            .to_string();
        if kind.is_empty() {
            return None;
        }
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let model = record
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(str::to_string);
        Some(Self {
            id,
            kind,
            content: content_of(record),
            timestamp: record.get("timestamp").and_then(normalize_iso_value),
            model,
            tokens: record.get("tokens").and_then(parse_tokens),
            tool_calls: parse_tool_calls(record.get("toolCalls")),
        })
    }
}

#[derive(Debug, Clone)]
struct ToolCallView {
    id: String,
    name: String,
    status: String,
    /// 是否已经有执行结果（`result` 被 `$patch` 合并进来），有结果即视为已完成。
    has_result: bool,
}

#[derive(Debug, Clone)]
struct SessionFile {
    path: PathBuf,
    /// `tmp/<project>` 目录，用于解析项目路径。
    project_dir: PathBuf,
    size: u64,
    mtime: SystemTime,
}

impl GeminiAdapter {
    pub fn new() -> Self {
        Self {
            root_override: None,
            cache: HashMap::new(),
        }
    }

    /// 测试 / 便携安装：固定 Gemini home，不读取环境变量与用户目录。
    pub fn with_root(root: impl Into<PathBuf>) -> Self {
        Self {
            root_override: Some(root.into()),
            cache: HashMap::new(),
        }
    }

    fn root(&self, ctx: &ScanContext) -> PathBuf {
        if let Some(root) = &self.root_override {
            return root.clone();
        }
        if let Ok(value) = std::env::var("GEMINI_HOME") {
            let value = value.trim();
            if !value.is_empty() {
                return PathBuf::from(value);
            }
        }
        ctx.home.join(".gemini")
    }

    /// 命中缓存（size + mtime 未变）时复用解析结果，只做轻量 clone。
    fn cached_session(
        &self,
        file: &SessionFile,
        next: &mut HashMap<PathBuf, CachedSession>,
    ) -> Option<Arc<SessionView>> {
        if let Some(cached) = self.cache.get(&file.path) {
            if cached.size == file.size && cached.mtime == file.mtime {
                let parsed = Arc::clone(&cached.parsed);
                next.insert(file.path.clone(), cached.clone());
                return Some(parsed);
            }
        }
        let parsed = Arc::new(load_session(&file.path)?);
        next.insert(
            file.path.clone(),
            CachedSession {
                size: file.size,
                mtime: file.mtime,
                parsed: Arc::clone(&parsed),
            },
        );
        Some(parsed)
    }
}

impl Adapter for GeminiAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Gemini
    }

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput {
        let root = self.root(ctx);
        if !root.is_dir() {
            return AdapterOutput::not_installed(
                "未检测到 ~/.gemini（可用 GEMINI_HOME 覆盖）；安装 Gemini CLI 并运行会话后会自动接入",
            );
        }

        let files = collect_session_files(&root);
        if files.is_empty() {
            return AdapterOutput::new(IntegrationStatus::Connected)
                .note("已检测到 Gemini CLI 数据目录，尚未发现 session-*.json(l) 会话记录");
        }

        let mut next_cache: HashMap<PathBuf, CachedSession> = HashMap::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut agents = Vec::new();
        for file in files {
            if agents.len() >= MAX_SESSIONS {
                break;
            }
            if file.size == 0 || file.size > MAX_SESSION_BYTES {
                continue;
            }
            let Some(parsed) = self.cached_session(&file, &mut next_cache) else {
                continue;
            };
            let Some(agent) = build_agent(&file, &parsed, &root) else {
                continue;
            };
            if !seen.insert(agent.session_id.clone()) {
                continue;
            }
            agents.push(agent);
        }
        // 只保留本轮仍在展示的会话，缓存规模天然有界。
        self.cache = next_cache;

        AdapterOutput {
            agents,
            status: IntegrationStatus::Connected,
            note: Some("JSONL 监听中 · 额度不落盘".to_string()),
        }
    }
}

/// 读取并回放一个会话文件；任何 IO / 结构问题都返回 `None` 并静默跳过。
fn load_session(path: &Path) -> Option<SessionView> {
    let metadata = fs::metadata(path).ok()?;
    if metadata.len() == 0 || metadata.len() > MAX_SESSION_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(text.as_ref());
    let mut view = SessionView::default();

    // 旧版（<= 0.38）`.json` 会话是单个多行 JSON 文档，整文件可能无法逐行解析。
    let trimmed = text.trim();
    if trimmed.starts_with('{') {
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            apply_record(&mut view, &value);
            return Some(view);
        }
    }

    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || !line.starts_with('{') {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        apply_record(&mut view, &record);
    }
    Some(view)
}

/// 回放顺序与 CLI 读取端一致：rewind → patch → message → `$set` → partial metadata。
fn apply_record(view: &mut SessionView, record: &Value) {
    if let Some(target) = record.get("$rewindTo").and_then(Value::as_str) {
        rewind(view, target);
        return;
    }
    if let Some(patch) = record.get("$patch").filter(|value| value.is_object()) {
        apply_patch(view, patch);
        return;
    }
    if let Some(set) = record.get("$set").filter(|value| value.is_object()) {
        apply_set(view, set);
        return;
    }
    if record.get("type").and_then(Value::as_str).is_some() {
        upsert_message(view, record);
        return;
    }
    // PartialMetadataRecord：启动时写入的 metadata 种子（sessionId / projectHash / ...）。
    if record.get("sessionId").and_then(Value::as_str).is_some()
        && record.get("projectHash").is_some()
    {
        if let Some(messages) = record.get("messages").and_then(Value::as_array) {
            for message in messages {
                upsert_message(view, message);
            }
        }
        apply_metadata(view, record);
    }
}

/// `$set` 记录：迁移/整档快照可能内嵌完整消息列表，先按 id 重建再合并 metadata。
fn apply_set(view: &mut SessionView, set: &Value) {
    if let Some(messages) = set.get("messages").and_then(Value::as_array) {
        view.messages.clear();
        view.model = None;
        for message in messages {
            upsert_message(view, message);
        }
    }
    apply_metadata(view, set);
}

fn apply_metadata(view: &mut SessionView, metadata: &Value) {
    if let Some(session_id) = metadata.get("sessionId").and_then(Value::as_str) {
        let session_id = session_id.trim();
        if !session_id.is_empty() {
            view.session_id = Some(session_id.to_string());
        }
    }
    if view.start_time.is_none() {
        view.start_time = metadata.get("startTime").and_then(normalize_iso_value);
    }
    if let Some(updated) = metadata.get("lastUpdated").and_then(normalize_iso_value) {
        view.last_updated = Some(updated);
    }
    if let Some(summary) = metadata.get("summary").and_then(Value::as_str) {
        let summary = summary.trim();
        if !summary.is_empty() {
            view.summary = Some(summary.to_string());
        }
    }
    if let Some(kind) = metadata.get("kind").and_then(Value::as_str) {
        let kind = kind.trim();
        if !kind.is_empty() {
            view.kind = Some(kind.to_string());
        }
    }
    if let Some(directories) = metadata.get("directories").and_then(Value::as_array) {
        view.directories = directories
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|directory| !directory.is_empty())
            .map(str::to_string)
            .collect();
    }
}

/// 普通 MessageRecord：按 id 覆盖（CLI 读取端是 id-keyed map），保留原位置。
fn upsert_message(view: &mut SessionView, record: &Value) {
    let Some(mut message) = MessageView::from_record(record) else {
        return;
    };
    if message.id.is_empty() {
        message.id = format!("auto-{}", view.messages.len());
    }
    if message.kind == "gemini" {
        if let Some(model) = message.model.clone() {
            view.model = Some(model);
        }
    }
    if let Some(existing) = view
        .messages
        .iter_mut()
        .find(|existing| existing.id == message.id)
    {
        *existing = message;
    } else {
        view.messages.push(message);
    }
}

/// `$patch` 的四种形态：单条 `{id, content?, toolCalls?}`、`updates`、
/// `removeIds`、`orderIds`。
fn apply_patch(view: &mut SessionView, patch: &Value) {
    if patch.get("id").and_then(Value::as_str).is_some() {
        patch_message(view, patch);
    }
    if let Some(updates) = patch.get("updates").and_then(Value::as_array) {
        for update in updates {
            patch_message(view, update);
        }
    }
    for key in ["removeIds", "removedIds"] {
        let Some(ids) = patch.get(key).and_then(Value::as_array) else {
            continue;
        };
        let removed: HashSet<&str> = ids.iter().filter_map(Value::as_str).collect();
        if !removed.is_empty() {
            view.messages
                .retain(|message| !removed.contains(message.id.as_str()));
        }
    }
    if let Some(order) = patch.get("orderIds").and_then(Value::as_array) {
        reorder_messages(view, order);
    }
    refresh_model(view);
}

/// 修补单条消息：替换 `content`；`toolCalls` 按 tool call id 合并结果/状态，
/// 而不是整组替换（CLI 的补丁只带增量字段）。
fn patch_message(view: &mut SessionView, patch: &Value) {
    let Some(id) = patch.get("id").and_then(Value::as_str) else {
        return;
    };
    let Some(message) = view.messages.iter_mut().find(|message| message.id == id) else {
        return;
    };
    if let Some(content) = patch.get("content").filter(|value| !value.is_null()) {
        message.content = text_value(content)
            .map(|text| util::truncate_chars(text.trim(), MAX_STORED_CONTENT_CHARS))
            .unwrap_or_default();
    }
    if let Some(call_patches) = patch.get("toolCalls").and_then(Value::as_array) {
        merge_tool_calls(&mut message.tool_calls, call_patches);
    }
    if let Some(timestamp) = patch.get("timestamp").and_then(normalize_iso_value) {
        message.timestamp = Some(timestamp);
    }
    if let Some(model) = patch.get("model").and_then(Value::as_str) {
        let model = model.trim();
        if !model.is_empty() {
            message.model = Some(model.to_string());
        }
    }
}

fn merge_tool_calls(calls: &mut Vec<ToolCallView>, patches: &[Value]) {
    for call_patch in patches {
        let Some(object) = call_patch.as_object() else {
            continue;
        };
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let status = object
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let result = object.get("result").filter(|value| !value.is_null());
        let existing = if id.is_empty() {
            None
        } else {
            calls.iter_mut().find(|call| call.id == id)
        };
        match existing {
            Some(call) => {
                if !name.is_empty() {
                    call.name = name.to_string();
                }
                if !status.is_empty() {
                    call.status = status.to_string();
                }
                if result.is_some() {
                    call.has_result = true;
                }
            }
            // 未命中且带名字时视为新增的 tool call。
            None if !name.is_empty() => calls.push(ToolCallView {
                id: id.to_string(),
                name: name.to_string(),
                status: status.to_string(),
                has_result: result.is_some(),
            }),
            None => {}
        }
    }
}

fn rewind(view: &mut SessionView, target_id: &str) {
    match view
        .messages
        .iter()
        .position(|message| message.id == target_id)
    {
        // 读取端语义：目标消息本身也被移除（回滚到它之前的状态）。
        Some(index) => view.messages.truncate(index),
        // 目标已不存在时按 CLI 读取端处理：视为回滚到空会话。
        None => view.messages.clear(),
    }
    refresh_model(view);
}

fn reorder_messages(view: &mut SessionView, order: &[Value]) {
    let ids: Vec<&str> = order.iter().filter_map(Value::as_str).collect();
    if ids.is_empty() {
        return;
    }
    let named: HashSet<&str> = ids.iter().copied().collect();
    let messages = std::mem::take(&mut view.messages);
    let mut unnamed: Vec<MessageView> = Vec::with_capacity(messages.len());
    let mut named_messages: Vec<MessageView> = Vec::new();
    for message in messages {
        if named.contains(message.id.as_str()) {
            named_messages.push(message);
        } else {
            unnamed.push(message);
        }
    }
    // 未被 orderIds 点名的消息保持原相对顺序作为前缀，随后按 orderIds 排列。
    let mut reordered = unnamed;
    let mut seen: HashSet<&str> = HashSet::new();
    for id in ids {
        if !seen.insert(id) {
            continue;
        }
        if let Some(index) = named_messages.iter().position(|message| message.id == id) {
            reordered.push(named_messages.remove(index));
        }
    }
    // orderIds 里未命中的消息按原顺序追加，保证不丢数据。
    reordered.append(&mut named_messages);
    view.messages = reordered;
    refresh_model(view);
}

fn refresh_model(view: &mut SessionView) {
    let model = view
        .messages
        .iter()
        .rev()
        .filter(|message| message.kind == "gemini")
        .filter_map(|message| message.model.as_deref())
        .find(|model| !model.is_empty())
        .map(str::to_string);
    view.model = model;
}

fn build_agent(file: &SessionFile, view: &SessionView, root: &Path) -> Option<Agent> {
    // 只有 metadata、没有消息的会话没有可展示内容，跳过。
    if view.messages.is_empty() {
        return None;
    }
    let header_id = view
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let session_id = header_id
        .map(str::to_string)
        .or_else(|| fallback_session_id(&file.path))?;
    let resume_command = header_id.map(|id| format!("gemini --resume {id}"));

    let project_path = project_path_for(root, &file.project_dir, view);
    let project = if project_path.is_empty() {
        file.project_dir
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
            .unwrap_or_else(|| "gemini".to_string())
    } else {
        util::project_name(&project_path)
    };

    let started_at = view
        .start_time
        .clone()
        .or_else(|| first_message_timestamp(view))
        .or_else(|| util::file_mtime_iso(&file.path))
        .unwrap_or_else(util::iso_now);
    let updated_at = util::file_mtime_iso(&file.path)
        .or_else(|| view.last_updated.clone())
        .or_else(|| last_message_timestamp(view))
        .unwrap_or_else(util::iso_now);

    let fresh = util::file_age_secs(&file.path)
        .map(|seconds| seconds <= ACTIVE_WINDOW_SECS)
        .unwrap_or(false);
    let last_kind = last_significant_kind(&view.messages);
    let pending = pending_tool(&view.messages);
    let failed = last_kind == Some("error");
    let status = if failed {
        AgentStatus::Error
    } else if fresh && (pending.is_some() || last_kind == Some("user")) {
        AgentStatus::Working
    } else {
        AgentStatus::Idle
    };
    let error = if failed {
        last_error_text(view).or_else(|| Some("Gemini CLI 模型调用失败".to_string()))
    } else {
        None
    };
    let activity = match status {
        AgentStatus::Error => util::truncate_chars(error.as_deref().unwrap_or("模型调用失败"), 120),
        AgentStatus::Working => match pending
            .map(|call| call.name.trim())
            .filter(|name| !name.is_empty())
        {
            Some(name) => format!("运行工具 · {name}"),
            None => "等待模型响应".to_string(),
        },
        _ => {
            if fresh {
                "等待输入".to_string()
            } else {
                "会话空闲".to_string()
            }
        }
    };

    let last_result = last_gemini_text(view)
        .map(|text| util::truncate_chars(&util::one_line(&text), MAX_LAST_RESULT_CHARS));
    let last_tool = last_tool_name(view);
    let model = view
        .model
        .clone()
        .filter(|model| !model.trim().is_empty())
        .unwrap_or_else(|| "unknown".to_string());
    let name = view
        .summary
        .as_deref()
        .map(|summary| util::truncate_chars(&util::one_line(summary), MAX_NAME_CHARS))
        .filter(|summary| !summary.is_empty())
        .unwrap_or_else(|| {
            if view.kind.as_deref() == Some("subagent") {
                format!("Gemini · {project} · 子会话")
            } else {
                format!("Gemini · {project}")
            }
        });
    let (tokens, tool_calls) = summarize(&view.messages);

    let mut agent = Agent {
        id: util::agent_id(ProviderId::Gemini, &session_id),
        provider: ProviderId::Gemini,
        session_id,
        name,
        status,
        activity,
        project,
        project_path: project_path.clone(),
        model,
        started_at,
        updated_at,
        tokens,
        context: ContextUsage::default(),
        cost_usd: None,
        quota: Vec::new(),
        todos: Vec::new(),
        progress_pct: 0,
        tool_calls,
        last_tool,
        last_result,
        pid: None,
        source: if fresh {
            AgentSource::Live
        } else {
            AgentSource::History
        },
        capabilities: AgentCapabilities {
            stop: false,
            approve: false,
            open_folder: !project_path.is_empty(),
            resume: true,
            message: false,
            focus: false,
        },
        muted: false,
        error,
        transcript_path: Some(file.path.to_string_lossy().to_string()),
        resume_command,
        parent_id: None,
        is_subagent: false,
    };
    agent.normalize();
    Some(agent)
}

/// token（按最终会话状态汇总）与 tool 调用数。
fn summarize(messages: &[MessageView]) -> (TokenUsage, u32) {
    let mut usage = TokenUsage::default();
    let mut tool_calls = 0u32;
    for message in messages {
        if let Some(tokens) = &message.tokens {
            usage.input = usage.input.saturating_add(tokens.input);
            usage.output = usage.output.saturating_add(tokens.output);
            usage.cached = usage.cached.saturating_add(tokens.cached);
            usage.total = usage.total.saturating_add(tokens.total);
        }
        tool_calls = tool_calls.saturating_add(message.tool_calls.len() as u32);
    }
    (usage, tool_calls)
}

fn collect_session_files(root: &Path) -> Vec<SessionFile> {
    let mut files = Vec::new();
    let Ok(entries) = fs::read_dir(root.join("tmp")) else {
        return files;
    };
    for entry in entries.flatten() {
        let project_dir = entry.path();
        if !project_dir.is_dir() {
            continue;
        }
        collect_chat_sessions(&project_dir.join("chats"), &project_dir, 0, &mut files);
    }
    files.sort_by(|left, right| {
        right
            .mtime
            .cmp(&left.mtime)
            .then_with(|| left.path.cmp(&right.path))
    });
    files
}

fn collect_chat_sessions(
    chats: &Path,
    project_dir: &Path,
    depth: usize,
    files: &mut Vec<SessionFile>,
) {
    // 新版子代理会话可能放在 chats/<parentSession>/ 下，允许一层嵌套。
    if depth > 1 {
        return;
    }
    let Ok(entries) = fs::read_dir(chats) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_dir() {
            collect_chat_sessions(&path, project_dir, depth + 1, files);
            continue;
        }
        if !is_session_file(&path) {
            continue;
        }
        let mtime = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        files.push(SessionFile {
            path,
            project_dir: project_dir.to_path_buf(),
            size: metadata.len(),
            mtime,
        });
    }
}

fn is_session_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if !name.starts_with("session-") {
        return false;
    }
    matches!(
        path.extension().and_then(|extension| extension.to_str()),
        Some("jsonl") | Some("json")
    )
}

/// `~/.gemini/projects.json`（路径 → slug）与 `.project_root` 都能把目录映射回
/// 真实项目路径；两者都可能缺失，最后退回会话 metadata 里的绝对目录。
fn project_path_for(root: &Path, project_dir: &Path, view: &SessionView) -> String {
    if let Ok(raw) = fs::read_to_string(project_dir.join(".project_root")) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(slug) = project_dir.file_name().and_then(|name| name.to_str()) {
        if let Some(path) = projects_slug_path(root, slug) {
            return path;
        }
    }
    if let Some(directory) = view
        .directories
        .iter()
        .find(|directory| Path::new(directory).is_absolute())
    {
        return directory.clone();
    }
    String::new()
}

fn projects_slug_path(root: &Path, slug: &str) -> Option<String> {
    let value: Value = util::read_json(&root.join("projects.json"))?;
    let projects = value.get("projects")?.as_object()?;
    for (path, value) in projects {
        if value.as_str().map(str::trim) == Some(slug) {
            let path = path.trim();
            if !path.is_empty() {
                return Some(path.to_string());
            }
        }
    }
    None
}

fn first_message_timestamp(view: &SessionView) -> Option<String> {
    view.messages
        .iter()
        .find_map(|message| message.timestamp.clone())
}

fn last_message_timestamp(view: &SessionView) -> Option<String> {
    view.messages
        .iter()
        .rev()
        .find_map(|message| message.timestamp.clone())
}

/// 跳过 info / warning 后的最后一条有效记录类型。
fn last_significant_kind(messages: &[MessageView]) -> Option<&str> {
    messages
        .iter()
        .rev()
        .map(|message| message.kind.as_str())
        .find(|kind| *kind != "info" && *kind != "warning")
}

fn pending_tool(messages: &[MessageView]) -> Option<&ToolCallView> {
    messages
        .iter()
        .rev()
        .flat_map(|message| message.tool_calls.iter().rev())
        .find(|call| !call.has_result && is_unfinished_status(&call.status))
}

fn is_unfinished_status(status: &str) -> bool {
    matches!(
        status,
        "scheduled"
            | "pending"
            | "executing"
            | "running"
            | "in_progress"
            | "in-progress"
            | "awaiting_approval"
    )
}

fn last_tool_name(view: &SessionView) -> Option<String> {
    view.messages
        .iter()
        .rev()
        .flat_map(|message| message.tool_calls.iter().rev())
        .map(|call| call.name.trim())
        .find(|name| !name.is_empty())
        .map(str::to_string)
}

fn last_gemini_text(view: &SessionView) -> Option<String> {
    view.messages
        .iter()
        .rev()
        .filter(|message| message.kind == "gemini")
        .map(|message| message.content.trim())
        .find(|content| !content.is_empty())
        .map(str::to_string)
}

fn last_error_text(view: &SessionView) -> Option<String> {
    view.messages
        .iter()
        .rev()
        .filter(|message| message.kind == "error")
        .map(|message| message.content.trim())
        .find(|content| !content.is_empty())
        .map(|content| util::truncate_chars(&util::one_line(content), MAX_ERROR_CHARS))
}

fn fallback_session_id(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let trimmed = stem.strip_prefix("session-").unwrap_or(stem).trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn content_of(record: &Value) -> String {
    for key in ["content", "displayContent"] {
        let Some(raw) = record.get(key).and_then(text_value) else {
            continue;
        };
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return util::truncate_chars(trimmed, MAX_STORED_CONTENT_CHARS);
        }
    }
    String::new()
}

/// 消息正文可能是字符串，也可能是 `[{text}]` 形式的 parts 数组。
fn text_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Array(parts) => {
            let texts: Vec<&str> = parts
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect();
            if texts.is_empty() {
                None
            } else {
                Some(texts.join("\n"))
            }
        }
        _ => None,
    }
}

fn parse_tool_calls(value: Option<&Value>) -> Vec<ToolCallView> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let object = item.as_object()?;
            let name = object
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| object.get("displayName").and_then(Value::as_str))
                .unwrap_or_default()
                .trim()
                .to_string();
            if name.is_empty() {
                return None;
            }
            let id = object
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let status = object
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let has_result = object
                .get("result")
                .map(|value| !value.is_null())
                .unwrap_or(false);
            Some(ToolCallView {
                id,
                name,
                status,
                has_result,
            })
        })
        .collect()
}

fn parse_tokens(value: &Value) -> Option<TokenUsage> {
    let object = value.as_object()?;
    let input = number_u64(object.get("input"));
    let output = number_u64(object.get("output"));
    let cached = number_u64(object.get("cached"));
    let thoughts = number_u64(object.get("thoughts"));
    let tool = number_u64(object.get("tool"));
    let mut total = number_u64(object.get("total"));
    if total == 0 {
        // prompt 已包含 cached，兜底时不重复加 cached。
        total = input
            .saturating_add(output)
            .saturating_add(thoughts)
            .saturating_add(tool);
    }
    if input == 0 && output == 0 && cached == 0 && total == 0 {
        return None;
    }
    Some(TokenUsage {
        input,
        output,
        cached,
        total,
    })
}

fn number_u64(value: Option<&Value>) -> u64 {
    let Some(value) = value else {
        return 0;
    };
    if let Some(number) = value.as_u64() {
        return number;
    }
    if let Some(number) = value.as_f64() {
        if number.is_finite() && number > 0.0 {
            return number as u64;
        }
    }
    if let Some(text) = value.as_str() {
        return text.trim().parse::<u64>().unwrap_or(0);
    }
    0
}

fn normalize_iso_value(value: &Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        return normalize_iso_text(text);
    }
    if let Some(epoch) = value.as_i64() {
        return normalize_epoch(epoch);
    }
    if let Some(epoch) = value.as_f64() {
        if epoch.is_finite() {
            return normalize_epoch(epoch as i64);
        }
    }
    None
}

fn normalize_iso_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return Some(util::iso_from(parsed.with_timezone(&Utc)));
    }
    // 没有时区后缀的 ISO：按 UTC 兜底，避免前端展示成 1970。
    if trimmed.len() >= 19 && trimmed.as_bytes().get(10) == Some(&b'T') {
        let candidate = format!("{trimmed}Z");
        if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(&candidate) {
            return Some(util::iso_from(parsed.with_timezone(&Utc)));
        }
    }
    trimmed.parse::<i64>().ok().and_then(normalize_epoch)
}

fn normalize_epoch(value: i64) -> Option<String> {
    let magnitude = value.unsigned_abs();
    let millis = if magnitude >= 1_000_000_000_000 {
        value
    } else if magnitude >= 1_000_000_000 {
        value.saturating_mul(1000)
    } else {
        return None;
    };
    Some(util::iso_from_millis(millis))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Settings;
    use std::fs;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentdeck-gemini-{tag}-{}", uuid::Uuid::now_v7()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn context(home: PathBuf) -> ScanContext {
        ScanContext {
            now: Utc::now(),
            home: home.clone(),
            app_home: home,
            settings: Settings::default(),
        }
    }

    fn write_session(root: &Path, project: &str, file: &str, lines: &[&str]) -> PathBuf {
        let chats = root.join("tmp").join(project).join("chats");
        let _ = fs::create_dir_all(&chats);
        let path = chats.join(file);
        let mut body = String::new();
        for line in lines {
            body.push_str(line);
            body.push('\n');
        }
        let _ = fs::write(&path, body);
        path
    }

    #[test]
    fn scan_reports_not_installed_when_gemini_home_missing() {
        let home = temp_dir("missing");
        let mut adapter = GeminiAdapter::with_root(home.join(".gemini"));
        let output = adapter.scan(&context(home.clone()));
        assert_eq!(output.status, IntegrationStatus::NotInstalled);
        assert!(output.agents.is_empty());
        assert!(output.note.is_some());
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn parses_jsonl_session_and_project_metadata() {
        let home = temp_dir("parse");
        let root = home.join(".gemini");
        let project_dir = root.join("tmp").join("demo-project");
        let _ = fs::create_dir_all(&project_dir);
        let _ = fs::write(
            project_dir.join(".project_root"),
            "/Users/dev/demo-project\n",
        );

        let session = write_session(
            &root,
            "demo-project",
            "session-2026-11-29T07-00-00-9e0c27b5.jsonl",
            &[
                r#"{"$set":{"sessionId":"9e0c27b5-3a1d-4f2b-8c6e-61a0b3d92f44","projectHash":"4f2a","startTime":"2026-11-29T07:00:00.000Z","lastUpdated":"2026-11-29T07:12:00.000Z","summary":"版本发布说明","kind":"main","directories":["/Users/dev/demo-project"]}}"#,
                r#"{"id":"m1","timestamp":"2026-11-29T07:00:05.000Z","type":"user","content":"帮我整理发布说明"}"#,
                r#"{"id":"m2","timestamp":"2026-11-29T07:00:09.000Z","type":"gemini","content":"我先看一遍变更。","model":"gemini-3-pro","tokens":{"input":1200,"output":300,"cached":400,"thoughts":100,"total":1500},"toolCalls":[{"id":"call-1","name":"read_file","status":"success","result":[{"text":"ok"}],"timestamp":"2026-11-29T07:00:10.000Z"}]}"#,
                r#"{"id":"m3","timestamp":"2026-11-29T07:00:30.000Z","type":"gemini","content":[{"text":"发布说明已整理完成。"}],"model":"gemini-3-pro","tokens":{"input":800,"output":200,"cached":0,"total":1000}}"#,
            ],
        );

        let mut adapter = GeminiAdapter::with_root(root.clone());
        let output = adapter.scan(&context(home.clone()));
        assert_eq!(output.status, IntegrationStatus::Connected);
        assert_eq!(output.agents.len(), 1);
        let agent = &output.agents[0];
        assert_eq!(agent.session_id, "9e0c27b5-3a1d-4f2b-8c6e-61a0b3d92f44");
        assert_eq!(agent.name, "版本发布说明");
        assert_eq!(agent.project, "demo-project");
        assert_eq!(agent.project_path, "/Users/dev/demo-project");
        assert_eq!(agent.model, "gemini-3-pro");
        assert_eq!(agent.status, AgentStatus::Idle);
        assert_eq!(agent.tool_calls, 1);
        assert_eq!(agent.last_tool.as_deref(), Some("read_file"));
        assert_eq!(agent.last_result.as_deref(), Some("发布说明已整理完成。"));
        assert_eq!(agent.tokens.input, 2000);
        assert_eq!(agent.tokens.output, 500);
        assert_eq!(agent.tokens.cached, 400);
        assert_eq!(agent.tokens.total, 2500);
        assert_eq!(
            agent.transcript_path.as_deref(),
            Some(session.to_string_lossy().as_ref())
        );
        assert_eq!(
            agent.resume_command.as_deref(),
            Some("gemini --resume 9e0c27b5-3a1d-4f2b-8c6e-61a0b3d92f44")
        );
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn applies_patch_and_rewind_and_infers_status() {
        let home = temp_dir("control");
        let root = home.join(".gemini");
        let _ = fs::create_dir_all(root.join("tmp"));
        let _ = fs::write(
            root.join("projects.json"),
            r#"{"projects":{"/Users/dev/control-room":"control-room"}}"#,
        );

        // 会话 A：$patch 合并 tool 结果、$rewindTo 丢弃尾部、$removeIds 删消息；
        // 最终一条 gemini 消息带未完成 tool 且 mtime 很新 → Working。
        write_session(
            &root,
            "control-room",
            "session-2026-11-29T08-00-00-aaaa0001.jsonl",
            &[
                r#"{"sessionId":"aaaa0001-1111-4111-8111-000000000001","projectHash":"4f2a","startTime":"2026-11-29T08:00:00.000Z","directories":["/Users/dev/control-room"]}"#,
                r#"{"id":"m1","type":"user","content":"跑一下构建","timestamp":"2026-11-29T08:00:01.000Z"}"#,
                r#"{"id":"m2","type":"gemini","content":"先草稿","model":"gemini-3-flash","tokens":{"input":100,"output":20,"cached":0,"total":120},"toolCalls":[{"id":"call-1","name":"run_shell_command","status":"scheduled"}]}"#,
                r#"{"$patch":{"id":"m2","content":"构建命令已就绪","toolCalls":[{"id":"call-1","result":[{"functionResponse":{"response":"ok"}}]}]}}"#,
                r#"{"id":"m3","type":"user","content":"继续","timestamp":"2026-11-29T08:00:20.000Z"}"#,
                r#"{"id":"m4","type":"gemini","content":"旧的收尾","model":"gemini-3-flash","tokens":{"input":50,"output":10,"cached":0,"total":60}}"#,
                r#"{"$rewindTo":"m3"}"#,
                r#"{"id":"m5","type":"gemini","content":"最终结果","model":"gemini-3-pro","tokens":{"input":70,"output":30,"cached":10,"total":110},"toolCalls":[{"id":"call-2","name":"write_file","status":"scheduled"}]}"#,
                r#"{"$patch":{"removeIds":["m1"]}}"#,
            ],
        );

        // 会话 B：最后一条有效记录是 error → Error。
        write_session(
            &root,
            "control-room",
            "session-2026-11-29T08-10-00-bbbb0002.jsonl",
            &[
                r#"{"$set":{"sessionId":"bbbb0002-2222-4222-8222-000000000002","startTime":"2026-11-29T08:10:00.000Z"}}"#,
                r#"{"id":"e1","type":"user","content":"清空配额测试","timestamp":"2026-11-29T08:10:01.000Z"}"#,
                r#"{"id":"e2","type":"gemini","content":"","model":"gemini-3-pro","tokens":{"input":90,"output":0,"cached":0,"total":90}}"#,
                r#"{"id":"e3","type":"error","content":"429 RESOURCE_EXHAUSTED: quota exceeded","timestamp":"2026-11-29T08:10:05.000Z"}"#,
            ],
        );

        let mut adapter = GeminiAdapter::with_root(root.clone());
        let output = adapter.scan(&context(home.clone()));
        assert_eq!(output.status, IntegrationStatus::Connected);
        assert_eq!(output.agents.len(), 2);
        let working = output
            .agents
            .iter()
            .find(|agent| agent.session_id.starts_with("aaaa"))
            .expect("working session");
        let failed = output
            .agents
            .iter()
            .find(|agent| agent.session_id.starts_with("bbbb"))
            .expect("failed session");

        // $patch 合并 tool result（保留 name/status）；$rewindTo 丢弃 m3/m4；
        // $removeIds 删除 m1；最终视图 = [m2, m5]。
        assert_eq!(working.status, AgentStatus::Working);
        assert!(
            working.activity.contains("write_file"),
            "activity: {}",
            working.activity
        );
        assert_eq!(working.last_result.as_deref(), Some("最终结果"));
        assert_eq!(working.model, "gemini-3-pro");
        assert_eq!(working.last_tool.as_deref(), Some("write_file"));
        // 被回滚的 m4 不再计入 token / tool 汇总。
        assert_eq!(working.tokens.input, 170);
        assert_eq!(working.tokens.output, 50);
        assert_eq!(working.tokens.cached, 10);
        assert_eq!(working.tokens.total, 230);
        // call-1 在 $patch 后仍然存在（按 id 合并而非整组替换）+ call-2。
        assert_eq!(working.tool_calls, 2);
        assert_eq!(working.project_path, "/Users/dev/control-room");
        assert_eq!(working.project, "control-room");

        assert_eq!(failed.status, AgentStatus::Error);
        assert!(failed
            .error
            .as_deref()
            .unwrap_or("")
            .contains("429 RESOURCE_EXHAUSTED"));
        assert_eq!(failed.last_result, None);
        let _ = fs::remove_dir_all(home);
    }
}
