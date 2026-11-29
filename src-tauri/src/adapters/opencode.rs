//! OpenCode 适配器：只读 OpenCode 本地 SQLite 数据库与服务注册文件。
//!
//! 数据来源（调研见 `research/dsh-opencode.md` §3.3 / §3.6 / §3.7）：
//!
//! * `<data>/opencode.db` —— 当前版 OpenCode 的 SQLite（WAL 模式）。数据目录为
//!   `$XDG_DATA_HOME/opencode`（macOS/Linux 默认 `~/.local/share/opencode`），
//!   数据库路径可用 `OPENCODE_DB` 覆盖。**只读打开**（`mode=ro` + `PRAGMA
//!   query_only=ON`），绝不写库，避免破坏 OpenCode 的并发/迁移。
//! * `<state>/service*.json` —— 后台共享 server 的注册文件（`$XDG_STATE_HOME/opencode`），
//!   结构为 `{id, version, url, pid, password}`；用于取运行 PID 与判断服务是否在跑。
//!
//! 读取的表：`session`（标题/目录/时间，以及后续迁移追加的 cost 与 tokens_* 列）、
//! `message`（`data` JSON：role/modelID/providerID/tokens/cost/time/finish/error）、
//! `part`（`data` JSON：text/tool 等 part）与 `todo`（content/status/position）。
//! 所有可选列/表/JSON 字段都按“存在才读、解析失败即跳过”处理：跨版本 schema
//! 迁移不会让适配器 panic，也不会让一个坏会话影响其它会话。
//!
//! 旧版（pre-1.2）的 `storage/` JSON 树仅被探测并提示，不做完整解析（以 DB 为准，
//! 避免重复计数）。

use crate::adapter::{Adapter, AdapterOutput, ScanContext};
use crate::model::{
    Agent, AgentCapabilities, AgentSource, AgentStatus, ContextUsage, IntegrationStatus,
    ProviderId, Todo, TodoStatus, TokenUsage,
};
use crate::util;
use chrono::{DateTime, Utc};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Row};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 单次扫描最多输出多少个会话（按 time_updated 倒序）。
const MAX_SESSIONS: usize = 40;
/// 每个父会话最多保留多少个子会话，避免一个任务的 subagent 刷满整份列表。
const MAX_CHILD_SESSIONS_PER_PARENT: usize = 6;
/// 每个会话最多读取多少条 message（同时作为旧 schema 的 token/cost 兜底求和窗口）。
const MAX_MESSAGES: usize = 100;
/// 单条消息最多读取多少个 part。
const MAX_PARTS: usize = 60;
/// 每个会话最多读取多少条 todo。
const MAX_TODOS: usize = 60;
/// 会话最近活动在该窗口内且服务在跑，才认为可能处于 working。
const WORKING_WINDOW_SECS: i64 = 90;
/// 最近一次执行失败在该窗口内才把状态标成 error，更早的失败降级为 idle。
const ERROR_WINDOW_SECS: i64 = 30 * 60;

pub struct OpenCodeAdapter {
    /// 显式指定的数据根（`.../opencode`，测试/便携场景）——优先于默认 XDG 推导。
    data_root: Option<PathBuf>,
    /// 显式指定的 state 根（`.../opencode`，测试/便携场景）。
    state_root: Option<PathBuf>,
}

impl OpenCodeAdapter {
    pub fn new() -> Self {
        Self {
            data_root: None,
            state_root: None,
        }
    }

    /// 显式指定 data/state 根目录（两者都应指向 `opencode` 这一级）。
    /// 便于测试与非常规安装位置，优先级高于 XDG / 主目录探测。
    pub fn with_roots(data_root: PathBuf, state_root: PathBuf) -> Self {
        Self {
            data_root: Some(data_root),
            state_root: Some(state_root),
        }
    }

    fn resolve_paths(&self, ctx: &ScanContext) -> ResolvedPaths {
        let data_candidates = match &self.data_root {
            Some(root) => vec![root.clone()],
            None => default_data_roots(ctx),
        };
        let state_candidates = match &self.state_root {
            Some(root) => vec![root.clone()],
            None => default_state_roots(ctx),
        };

        let data_root = data_candidates
            .iter()
            .find(|path| path.exists())
            .cloned()
            .unwrap_or_else(|| {
                data_candidates
                    .first()
                    .cloned()
                    .unwrap_or_else(|| ctx.home.join(".local/share/opencode"))
            });
        let state_root = state_candidates
            .iter()
            .find(|path| path.is_dir())
            .cloned()
            .unwrap_or_else(|| {
                state_candidates
                    .first()
                    .cloned()
                    .unwrap_or_else(|| ctx.home.join(".local/state/opencode"))
            });

        let db_path = if let Some(root) = &self.data_root {
            root.join("opencode.db")
        } else if let Some(explicit) = env_path("OPENCODE_DB") {
            explicit
        } else {
            data_candidates
                .iter()
                .map(|root| root.join("opencode.db"))
                .find(|path| path.is_file())
                .unwrap_or_else(|| data_root.join("opencode.db"))
        };

        ResolvedPaths {
            data_root,
            state_root,
            db_path,
        }
    }
}

impl Default for OpenCodeAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl Adapter for OpenCodeAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Opencode
    }

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput {
        let paths = self.resolve_paths(ctx);
        let service = discover_service(&paths.state_root);
        let db_exists = paths.db_path.is_file();

        if !db_exists {
            let legacy_storage = paths.data_root.join("storage").is_dir();
            if legacy_storage {
                return AdapterOutput::new(IntegrationStatus::NeedsSetup).note(format!(
                    "检测到旧版 OpenCode JSON storage（{}），当前版本只读新版 opencode.db；运行一次新版 OpenCode 完成迁移即可自动接入",
                    paths.data_root.join("storage").display()
                ));
            }
            if let Some(service) = &service {
                let note = if service.alive {
                    "检测到 OpenCode 后台服务，但未找到 opencode.db；可能尚未迁移，运行一次 OpenCode 后重试"
                } else {
                    "检测到 OpenCode 服务注册文件（进程未运行），但未找到 opencode.db"
                };
                return AdapterOutput::new(IntegrationStatus::Connected).note(note);
            }
            return AdapterOutput::not_installed(format!(
                "未检测到 OpenCode 数据（{}）",
                paths.db_path.display()
            ));
        }

        match load_database(&paths.db_path, service.as_ref(), ctx.now) {
            Ok(Some(agents)) => {
                let note = build_note(service.as_ref(), agents.len());
                AdapterOutput {
                    agents,
                    status: IntegrationStatus::Connected,
                    note: Some(note),
                }
            }
            Ok(None) => AdapterOutput::new(IntegrationStatus::NeedsSetup).note(
                "OpenCode 数据库 schema 尚未就绪（未找到 session 表），启动一次 OpenCode 后重试",
            ),
            Err(error) => AdapterOutput::new(IntegrationStatus::NeedsSetup)
                .note(format!("无法只读打开 OpenCode 数据库：{error}")),
        }
    }
}

struct ResolvedPaths {
    data_root: PathBuf,
    state_root: PathBuf,
    db_path: PathBuf,
}

fn env_path(key: &str) -> Option<PathBuf> {
    let value = std::env::var(key).ok()?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(PathBuf::from(trimmed))
}

fn default_data_roots(ctx: &ScanContext) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(root) = env_path("XDG_DATA_HOME") {
        roots.push(root.join("opencode"));
    }
    roots.push(ctx.home.join(".local/share/opencode"));
    if cfg!(windows) {
        roots.push(ctx.home.join("AppData/Local/opencode"));
    }
    roots.push(ctx.home.join("Library/Application Support/opencode"));
    roots
}

fn default_state_roots(ctx: &ScanContext) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(root) = env_path("XDG_STATE_HOME") {
        roots.push(root.join("opencode"));
    }
    roots.push(ctx.home.join(".local/state/opencode"));
    if cfg!(windows) {
        roots.push(ctx.home.join("AppData/Local/opencode"));
    }
    roots.push(ctx.home.join("Library/Application Support/opencode"));
    roots
}

/// 后台服务注册文件解析结果。`alive` 表示注册的 PID 当前仍然存活。
#[derive(Debug, Clone)]
struct ServiceInfo {
    pid: Option<u32>,
    url: Option<String>,
    version: Option<String>,
    alive: bool,
}

/// 扫描 `<state>/service*.json`，优先返回“存活 + 最新”的那份注册信息。
fn discover_service(state_root: &Path) -> Option<ServiceInfo> {
    let entries = std::fs::read_dir(state_root).ok()?;
    let mut candidates: Vec<(bool, std::time::SystemTime, ServiceInfo)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !(name.starts_with("service") && name.ends_with(".json")) {
            continue;
        }
        let path = entry.path();
        let Ok(raw) = std::fs::read(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        let pid = value
            .get("pid")
            .and_then(json_as_i64)
            .and_then(|value| u32::try_from(value).ok())
            .filter(|value| *value > 0);
        let alive = pid.map(util::process_alive).unwrap_or(false);
        let modified = std::fs::metadata(&path)
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .unwrap_or(std::time::UNIX_EPOCH);
        candidates.push((
            alive,
            modified,
            ServiceInfo {
                pid: if alive { pid } else { None },
                url: value.get("url").and_then(Value::as_str).map(str::to_string),
                version: value
                    .get("version")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                alive,
            },
        ));
    }
    candidates.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| right.1.cmp(&left.1)));
    candidates.into_iter().next().map(|(_, _, info)| info)
}

fn build_note(service: Option<&ServiceInfo>, agent_count: usize) -> String {
    let mut parts: Vec<String> = vec!["只读 SQLite".to_string()];
    match service {
        Some(info) if info.alive => {
            let mut live = String::from("后台服务运行中");
            let mut details: Vec<String> = Vec::new();
            if let Some(pid) = info.pid {
                details.push(format!("pid {pid}"));
            }
            if let Some(version) = info.version.as_deref().filter(|value| !value.is_empty()) {
                if version.starts_with('v') {
                    details.push(version.to_string());
                } else {
                    details.push(format!("v{version}"));
                }
            }
            if let Some(url) = info.url.as_deref().filter(|value| !value.is_empty()) {
                details.push(url.to_string());
            }
            if !details.is_empty() {
                live.push_str(&format!("（{}）", details.join(" · ")));
            }
            parts.push(live);
        }
        Some(_) => parts.push("service 注册文件对应进程未运行，展示历史会话".to_string()),
        None => parts.push("未发现 service*.json，展示历史会话".to_string()),
    }
    parts.push(format!("{agent_count} 个会话"));
    parts.join(" · ")
}

/// 只读打开数据库并收集所有可读会话；`Ok(None)` 表示 schema 尚未就绪。
fn load_database(
    db_path: &Path,
    service: Option<&ServiceInfo>,
    now: DateTime<Utc>,
) -> Result<Option<Vec<Agent>>, String> {
    let connection = open_readonly(db_path)?;
    let schema = Schema {
        session: ColumnSet::load(&connection, "session"),
        message: ColumnSet::load(&connection, "message"),
        part: ColumnSet::load(&connection, "part"),
        todo: ColumnSet::load(&connection, "todo"),
    };
    if schema.session.is_empty() || !schema.session.has("id") {
        return Ok(None);
    }

    let sessions = read_sessions(&connection, &schema.session)?;
    let mut agents = Vec::with_capacity(sessions.len());
    for session in &sessions {
        agents.push(build_agent(&connection, &schema, session, service, now));
    }
    Ok(Some(agents))
}

/// 以严格只读的方式打开 SQLite（WAL 数据库不写入、不触发迁移）。
fn open_readonly(db_path: &Path) -> Result<Connection, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let first_error = match Connection::open_with_flags(db_path, flags) {
        Ok(connection) => {
            configure_connection(&connection);
            return Ok(connection);
        }
        Err(error) => error.to_string(),
    };

    // 极端情况下（例如 OpenCode 崩溃后只剩 -wal 而无 -shm），普通只读打开会失败；
    // 此时用 immutable URI 兜底：仍然绝不写库，只是可能读不到未 checkpoint 的最新数据。
    let uri = format!("file:{}?mode=ro&immutable=1", escape_uri_path(db_path));
    let connection = Connection::open_with_flags(&uri, flags | OpenFlags::SQLITE_OPEN_URI)
        .map_err(|error| format!("{first_error}; 只读回退打开也失败：{error}"))?;
    configure_connection(&connection);
    Ok(connection)
}

fn configure_connection(connection: &Connection) {
    let _ = connection.busy_timeout(Duration::from_millis(300));
    let _ = connection.execute_batch("PRAGMA query_only = ON;");
}

fn escape_uri_path(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    let raw = if cfg!(windows) {
        raw.replace('\\', "/")
    } else {
        raw
    };
    let mut escaped = String::with_capacity(raw.len() + 8);
    for character in raw.chars() {
        match character {
            '%' => escaped.push_str("%25"),
            '?' => escaped.push_str("%3F"),
            '#' => escaped.push_str("%23"),
            other => escaped.push(other),
        }
    }
    escaped
}

struct Schema {
    session: ColumnSet,
    message: ColumnSet,
    part: ColumnSet,
    todo: ColumnSet,
}

/// 一张表的列名集合；表不存在时为空。用于跨版本 schema 的“存在才读”。
struct ColumnSet(Vec<String>);

impl ColumnSet {
    fn load(connection: &Connection, table: &str) -> Self {
        // 表名全部是代码内常量，不存在注入风险；PRAGMA 也不支持参数绑定。
        let sql = format!("PRAGMA table_info({table})");
        let Ok(mut statement) = connection.prepare(&sql) else {
            return Self(Vec::new());
        };
        let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(1)) else {
            return Self(Vec::new());
        };
        Self(rows.flatten().collect())
    }

    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn has(&self, name: &str) -> bool {
        self.0
            .iter()
            .any(|column| column.eq_ignore_ascii_case(name))
    }
}

#[derive(Debug, Clone, Default)]
struct RawSession {
    id: String,
    title: Option<String>,
    directory: Option<String>,
    /// 父会话 id（`session.parent_id`）；非空即表示这是子代理/子会话。
    parent_id: Option<String>,
    created_ms: Option<i64>,
    updated_ms: Option<i64>,
    cost: Option<f64>,
    tokens: Option<TokenUsage>,
}

fn read_sessions(connection: &Connection, columns: &ColumnSet) -> Result<Vec<RawSession>, String> {
    let mut select: Vec<&'static str> = Vec::new();
    for name in [
        "id",
        "title",
        "directory",
        "parent_id",
        "time_created",
        "time_updated",
    ] {
        if columns.has(name) {
            select.push(name);
        }
    }
    for name in [
        "tokens_input",
        "tokens_output",
        "tokens_reasoning",
        "tokens_cache_read",
        "tokens_cache_write",
        "cost",
    ] {
        if columns.has(name) {
            select.push(name);
        }
    }
    if !columns.has("id") || select.is_empty() {
        return Ok(Vec::new());
    }
    let order = if columns.has("time_updated") {
        " ORDER BY time_updated DESC"
    } else if columns.has("time_created") {
        " ORDER BY time_created DESC"
    } else {
        ""
    };
    let sql = format!(
        "SELECT {} FROM session{} LIMIT {}",
        select.join(", "),
        order,
        MAX_SESSIONS
    );
    let mut statement = connection
        .prepare(&sql)
        .map_err(|error| error.to_string())?;
    let mut rows = statement.query([]).map_err(|error| error.to_string())?;
    let index = |name: &str| {
        select
            .iter()
            .position(|column| column.eq_ignore_ascii_case(name))
    };
    let has_usage_columns = [
        "tokens_input",
        "tokens_output",
        "tokens_reasoning",
        "tokens_cache_read",
        "tokens_cache_write",
    ]
    .iter()
    .any(|column| columns.has(column));

    let mut sessions = Vec::new();
    let mut children_per_parent: HashMap<String, usize> = HashMap::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let id = column_text(row, index("id")).unwrap_or_default();
        if id.trim().is_empty() {
            continue;
        }
        let parent_id = column_text(row, index("parent_id"))
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        // 子会话按父会话限流：一个任务拉起大量 subagent 时，只保留最近若干个。
        if let Some(parent) = parent_id.as_deref() {
            let count = children_per_parent.entry(parent.to_string()).or_insert(0);
            if *count >= MAX_CHILD_SESSIONS_PER_PARENT {
                continue;
            }
            *count += 1;
        }
        let tokens = has_usage_columns.then(|| {
            TokenUsage::new(
                column_u64(row, index("tokens_input")),
                column_u64(row, index("tokens_output"))
                    .saturating_add(column_u64(row, index("tokens_reasoning"))),
                column_u64(row, index("tokens_cache_read"))
                    .saturating_add(column_u64(row, index("tokens_cache_write"))),
            )
        });
        sessions.push(RawSession {
            id,
            title: column_text(row, index("title")),
            directory: column_text(row, index("directory")),
            parent_id,
            created_ms: column_i64(row, index("time_created")),
            updated_ms: column_i64(row, index("time_updated")),
            cost: column_f64(row, index("cost")),
            tokens,
        });
    }
    Ok(sessions)
}

#[derive(Debug, Clone, Default)]
struct MessageTokens {
    input: u64,
    output: u64,
    reasoning: u64,
    cache_read: u64,
    cache_write: u64,
}

impl MessageTokens {
    fn to_usage(&self) -> TokenUsage {
        // reasoning 是模型生成的一部分，合并进 output；cache 读写合并进 cached，
        // 这样 total 与 OpenCode 自身 TokenUsage.Info.total 的口径一致。
        TokenUsage::new(
            self.input,
            self.output.saturating_add(self.reasoning),
            self.cache_read.saturating_add(self.cache_write),
        )
    }
}

#[derive(Debug, Clone, Default)]
struct MessageInfo {
    id: String,
    role: String,
    model: Option<String>,
    cost: Option<f64>,
    tokens: Option<MessageTokens>,
    created_ms: Option<i64>,
    completed_ms: Option<i64>,
    finish: Option<String>,
    error: Option<String>,
    embedded_text: Option<String>,
}

impl MessageInfo {
    fn activity_ms(&self) -> Option<i64> {
        self.completed_ms
            .map(to_millis)
            .or_else(|| self.created_ms.map(to_millis))
    }

    /// 该条 assistant 消息是否以失败收尾（error 对象或 finish == "error"）。
    fn error_text(&self) -> Option<String> {
        if let Some(error) = self.error.as_deref().filter(|value| !value.is_empty()) {
            return Some(error.to_string());
        }
        if self.finish.as_deref() == Some("error") {
            return Some("执行失败".to_string());
        }
        None
    }
}

fn read_messages(
    connection: &Connection,
    session_id: &str,
    columns: &ColumnSet,
) -> Vec<MessageInfo> {
    if columns.is_empty() || !columns.has("data") || !columns.has("session_id") {
        return Vec::new();
    }
    let mut select: Vec<&'static str> = Vec::new();
    if columns.has("id") {
        select.push("id");
    }
    select.push("data");
    if columns.has("time_created") {
        select.push("time_created");
    }
    let order = if columns.has("time_created") {
        " ORDER BY time_created DESC"
    } else {
        ""
    };
    let sql = format!(
        "SELECT {} FROM message WHERE session_id = ?1{} LIMIT {}",
        select.join(", "),
        order,
        MAX_MESSAGES
    );
    let Ok(mut statement) = connection.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(mut rows) = statement.query(rusqlite::params![session_id]) else {
        return Vec::new();
    };

    let data_index = select.iter().position(|column| *column == "data");
    let id_index = select.iter().position(|column| *column == "id");
    let created_index = select.iter().position(|column| *column == "time_created");
    let mut messages = Vec::new();
    while let Ok(Some(row)) = rows.next() {
        let Some(data) = json_column(row, data_index.unwrap_or(usize::MAX)) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&data) else {
            continue;
        };
        let id = column_text(row, id_index)
            .or_else(|| value.get("id").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_default();
        let created_ms = column_i64(row, created_index)
            .or_else(|| value.pointer("/time/created").and_then(json_as_i64));
        messages.push(parse_message(id, created_ms, &value));
    }
    messages
}

fn parse_message(id: String, created_ms: Option<i64>, data: &Value) -> MessageInfo {
    MessageInfo {
        id,
        role: data
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        model: model_from_message(data),
        cost: data.get("cost").and_then(json_as_f64),
        tokens: data.get("tokens").map(parse_message_tokens),
        created_ms,
        completed_ms: data
            .pointer("/time/completed")
            .and_then(json_as_i64)
            .map(to_millis),
        finish: data
            .get("finish")
            .and_then(Value::as_str)
            .map(str::to_string),
        error: data.get("error").and_then(error_text_from_json),
        embedded_text: embedded_text(data),
    }
}

fn parse_message_tokens(value: &Value) -> MessageTokens {
    MessageTokens {
        input: value.get("input").and_then(json_as_u64).unwrap_or(0),
        output: value.get("output").and_then(json_as_u64).unwrap_or(0),
        reasoning: value.get("reasoning").and_then(json_as_u64).unwrap_or(0),
        cache_read: value
            .pointer("/cache/read")
            .and_then(json_as_u64)
            .unwrap_or(0),
        cache_write: value
            .pointer("/cache/write")
            .and_then(json_as_u64)
            .unwrap_or(0),
    }
}

fn model_from_message(data: &Value) -> Option<String> {
    let provider = data
        .get("providerID")
        .and_then(Value::as_str)
        .or_else(|| data.pointer("/model/providerID").and_then(Value::as_str));
    let model = data
        .get("modelID")
        .and_then(Value::as_str)
        .or_else(|| data.pointer("/model/modelID").and_then(Value::as_str));
    match (provider, model) {
        (Some(provider), Some(model)) if !provider.is_empty() && !model.is_empty() => {
            Some(format!("{provider}/{model}"))
        }
        (_, Some(model)) if !model.is_empty() => Some(model.to_string()),
        (Some(provider), _) if !provider.is_empty() => Some(provider.to_string()),
        _ => None,
    }
}

fn error_text_from_json(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => Some(text.to_string()).filter(|text| !text.is_empty()),
        Value::Object(map) => {
            for key in ["message", "type", "name"] {
                if let Some(text) = map.get(key).and_then(Value::as_str) {
                    if !text.is_empty() {
                        return Some(text.to_string());
                    }
                }
            }
            None
        }
        other => Some(other.to_string()),
    }
}

fn embedded_text(data: &Value) -> Option<String> {
    let content = data.get("content")?.as_array()?;
    let mut text = String::new();
    for item in content {
        let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();
        if kind != "text" {
            continue;
        }
        let Some(value) = item.get("text").and_then(Value::as_str) else {
            continue;
        };
        if value.trim().is_empty() {
            continue;
        }
        if !text.is_empty() {
            text.push(' ');
        }
        text.push_str(value);
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(util::truncate_chars(&util::one_line(trimmed), 360))
}

#[derive(Debug, Clone, Default)]
struct PartInfo {
    kind: String,
    text: Option<String>,
    tool: Option<String>,
    status: Option<String>,
}

fn read_parts(connection: &Connection, message_id: &str, columns: &ColumnSet) -> Vec<PartInfo> {
    if message_id.trim().is_empty()
        || columns.is_empty()
        || !columns.has("data")
        || !columns.has("message_id")
    {
        return Vec::new();
    }
    let mut select: Vec<&'static str> = vec!["data"];
    if columns.has("time_created") {
        select.push("time_created");
    }
    let order = if columns.has("time_created") {
        " ORDER BY time_created ASC"
    } else {
        ""
    };
    let sql = format!(
        "SELECT {} FROM part WHERE message_id = ?1{} LIMIT {}",
        select.join(", "),
        order,
        MAX_PARTS
    );
    let Ok(mut statement) = connection.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(mut rows) = statement.query(rusqlite::params![message_id]) else {
        return Vec::new();
    };
    let data_index = select.iter().position(|column| *column == "data");
    let mut parts = Vec::new();
    while let Ok(Some(row)) = rows.next() {
        let Some(data) = json_column(row, data_index.unwrap_or(usize::MAX)) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&data) else {
            continue;
        };
        parts.push(parse_part(&value));
    }
    parts
}

fn parse_part(data: &Value) -> PartInfo {
    let kind = data
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let text = if kind == "text" {
        data.get("text").and_then(Value::as_str).map(str::to_string)
    } else {
        None
    };
    PartInfo {
        kind,
        text,
        tool: data.get("tool").and_then(Value::as_str).map(str::to_string),
        status: data
            .pointer("/state/status")
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

fn read_todos(connection: &Connection, session_id: &str, columns: &ColumnSet) -> Vec<Todo> {
    if columns.is_empty() || !columns.has("content") || !columns.has("session_id") {
        return Vec::new();
    }
    let mut select: Vec<&'static str> = vec!["content"];
    if columns.has("status") {
        select.push("status");
    }
    if columns.has("position") {
        select.push("position");
    }
    let order = if columns.has("position") {
        " ORDER BY position ASC"
    } else {
        ""
    };
    let sql = format!(
        "SELECT {} FROM todo WHERE session_id = ?1{} LIMIT {}",
        select.join(", "),
        order,
        MAX_TODOS
    );
    let Ok(mut statement) = connection.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(mut rows) = statement.query(rusqlite::params![session_id]) else {
        return Vec::new();
    };
    let index = |name: &str| {
        select
            .iter()
            .position(|column| column.eq_ignore_ascii_case(name))
    };
    let mut todos = Vec::new();
    while let Ok(Some(row)) = rows.next() {
        let content = column_text(row, index("content")).unwrap_or_default();
        if content.trim().is_empty() {
            continue;
        }
        let status = match column_text(row, index("status"))
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "completed" | "complete" | "done" => TodoStatus::Completed,
            "in_progress" | "in-progress" | "active" | "running" => TodoStatus::InProgress,
            _ => TodoStatus::Pending,
        };
        let id = column_text(row, index("position"))
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| todos.len().to_string());
        todos.push(Todo {
            id,
            text: util::truncate_chars(&util::one_line(&content), 200),
            status,
        });
    }
    todos
}

/// 用 SQLite JSON1 统计会话内 tool part 数量与最近一次工具名。
///
/// 走 SQL 聚合避免把全部（可能很大的）tool part 读进内存。若 JSON1 不可用
/// （理论上 bundled SQLite 一定可用）或数据异常，返回 `None` 由调用方降级。
fn read_tool_stats(
    connection: &Connection,
    session_id: &str,
    columns: &ColumnSet,
) -> Option<(u32, Option<String>)> {
    if columns.is_empty() || !columns.has("data") || !columns.has("session_id") {
        return None;
    }
    let order = if columns.has("time_created") {
        " ORDER BY time_created DESC LIMIT 1"
    } else {
        " LIMIT 1"
    };
    let sql = format!(
        "SELECT COUNT(*), \
         (SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.tool') END FROM part \
          WHERE session_id = ?1 AND CASE WHEN json_valid(data) THEN json_extract(data, '$.type') END = 'tool'{order}) \
         FROM part WHERE session_id = ?1 \
         AND CASE WHEN json_valid(data) THEN json_extract(data, '$.type') END = 'tool'"
    );
    connection
        .query_row(&sql, rusqlite::params![session_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .ok()
        .map(|(count, tool)| (u32::try_from(count.max(0)).unwrap_or(0), tool))
}

fn aggregate_messages(messages: &[MessageInfo]) -> (TokenUsage, Option<f64>) {
    let mut input = 0u64;
    let mut output = 0u64;
    let mut cached = 0u64;
    let mut cost: Option<f64> = None;
    for message in messages
        .iter()
        .filter(|message| message.role == "assistant")
    {
        if let Some(tokens) = &message.tokens {
            let usage = tokens.to_usage();
            input = input.saturating_add(usage.input);
            output = output.saturating_add(usage.output);
            cached = cached.saturating_add(usage.cached);
        }
        if let Some(value) = message.cost {
            cost = Some(cost.unwrap_or(0.0) + value);
        }
    }
    (TokenUsage::new(input, output, cached), cost)
}

fn message_text(
    connection: &Connection,
    message: &MessageInfo,
    part: &ColumnSet,
) -> Option<String> {
    if !message.id.is_empty() {
        let parts = read_parts(connection, &message.id, part);
        let mut text = String::new();
        for part in parts.iter().filter(|part| part.kind == "text") {
            let Some(value) = part.text.as_deref() else {
                continue;
            };
            if value.trim().is_empty() {
                continue;
            }
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(value);
        }
        if !text.trim().is_empty() {
            return Some(util::truncate_chars(&util::one_line(&text), 360));
        }
    }
    message.embedded_text.clone()
}

fn build_agent(
    connection: &Connection,
    schema: &Schema,
    raw: &RawSession,
    service: Option<&ServiceInfo>,
    now: DateTime<Utc>,
) -> Agent {
    let messages = read_messages(connection, &raw.id, &schema.message);
    let newest = messages.first();
    let newest_is_user = newest
        .map(|message| message.role == "user")
        .unwrap_or(false);
    let newest_is_assistant = newest
        .map(|message| message.role == "assistant")
        .unwrap_or(false);
    let newest_completed = newest
        .map(|message| message.completed_ms.is_some())
        .unwrap_or(false);

    let mut last_result: Option<String> = None;
    let mut last_tool: Option<String> = None;
    let mut running_tool: Option<String> = None;
    let mut latest_message_tool_calls = 0u32;

    let mut assistants = messages
        .iter()
        .filter(|message| message.role == "assistant");
    if let Some(assistant) = assistants.next() {
        if !assistant.id.is_empty() {
            let parts = read_parts(connection, &assistant.id, &schema.part);
            let mut text = String::new();
            for part in &parts {
                match part.kind.as_str() {
                    "text" => {
                        let Some(value) = part.text.as_deref() else {
                            continue;
                        };
                        if value.trim().is_empty() {
                            continue;
                        }
                        if !text.is_empty() {
                            text.push(' ');
                        }
                        text.push_str(value);
                    }
                    "tool" => {
                        latest_message_tool_calls = latest_message_tool_calls.saturating_add(1);
                        let Some(tool) = part.tool.as_deref() else {
                            continue;
                        };
                        last_tool = Some(tool.to_string());
                        if matches!(part.status.as_deref(), Some("pending") | Some("running")) {
                            running_tool = Some(tool.to_string());
                        }
                    }
                    _ => {}
                }
            }
            if !text.trim().is_empty() {
                last_result = Some(util::truncate_chars(&util::one_line(&text), 360));
            }
        }
        if last_result.is_none() {
            last_result = message_text(connection, assistant, &schema.part);
        }
        if last_result.is_none() {
            for older in assistants.take(2) {
                last_result = message_text(connection, older, &schema.part);
                if last_result.is_some() {
                    break;
                }
            }
        }
    }

    let (tool_calls, latest_tool) = match read_tool_stats(connection, &raw.id, &schema.part) {
        Some((count, tool)) => (count, tool),
        None => (latest_message_tool_calls, last_tool.clone()),
    };
    if let Some(tool) = latest_tool {
        last_tool = Some(tool);
    }

    let (aggregated_tokens, aggregated_cost) = aggregate_messages(&messages);
    let tokens = raw.tokens.clone().unwrap_or(aggregated_tokens);
    let cost_usd = raw.cost.or(aggregated_cost);

    let model = messages
        .iter()
        .filter(|message| message.role == "assistant")
        .find_map(|message| message.model.clone())
        .or_else(|| messages.iter().find_map(|message| message.model.clone()))
        .unwrap_or_else(|| "未知模型".to_string());

    let updated_ms = {
        let message_ms = messages.iter().filter_map(MessageInfo::activity_ms).max();
        match (raw.updated_ms.map(to_millis), message_ms) {
            (Some(session_ms), Some(message_ms)) => Some(session_ms.max(message_ms)),
            (session_ms, message_ms) => session_ms.or(message_ms),
        }
    };
    let created_ms = raw.created_ms.map(to_millis).or_else(|| {
        messages
            .iter()
            .filter_map(|message| message.created_ms.map(to_millis))
            .min()
    });
    let updated_at = updated_ms
        .map(util::iso_from_millis)
        .unwrap_or_else(|| util::iso_from(now));
    let started_at = created_ms
        .map(util::iso_from_millis)
        .unwrap_or_else(|| updated_at.clone());

    let service_alive = service.map(|info| info.alive).unwrap_or(false);
    let fresh = is_fresh(now, updated_ms, WORKING_WINDOW_SECS);
    let current_error = newest.and_then(|message| {
        if message.role == "assistant" {
            message.error_text()
        } else {
            None
        }
    });
    let (status, activity) = if let Some(error) = current_error.as_deref() {
        if is_fresh(now, updated_ms, ERROR_WINDOW_SECS) {
            (
                AgentStatus::Error,
                format!(
                    "执行失败：{}",
                    util::truncate_chars(&util::one_line(error), 80)
                ),
            )
        } else {
            (AgentStatus::Idle, "历史会话 · 上次执行失败".to_string())
        }
    } else if service_alive && fresh && !messages.is_empty() {
        if newest_is_assistant && newest_completed {
            (AgentStatus::Idle, "刚刚完成 · 等待下一条指令".to_string())
        } else if let Some(tool) = running_tool.as_deref() {
            (AgentStatus::Working, format!("工具执行中：{tool}"))
        } else if newest_is_user {
            (AgentStatus::Working, "等待模型响应".to_string())
        } else {
            (AgentStatus::Working, "模型生成中".to_string())
        }
    } else if service_alive {
        (AgentStatus::Idle, "空闲 · 服务运行中".to_string())
    } else {
        (AgentStatus::Idle, "历史会话 · 服务未运行".to_string())
    };

    let error_text = if status == AgentStatus::Error {
        current_error.map(|value| util::truncate_chars(&util::one_line(&value), 300))
    } else {
        None
    };

    let project_path = raw
        .directory
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string();
    let project = if project_path.is_empty() {
        String::new()
    } else {
        util::project_name(&project_path)
    };
    let name = raw
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| util::truncate_chars(value, 80))
        .unwrap_or_else(|| project.clone());

    let todos = read_todos(connection, &raw.id, &schema.todo);

    let mut agent = Agent {
        id: util::agent_id(ProviderId::Opencode, &raw.id),
        provider: ProviderId::Opencode,
        session_id: raw.id.clone(),
        name,
        status,
        activity: util::truncate_chars(&activity, 140),
        project,
        project_path,
        model,
        started_at,
        updated_at,
        tokens,
        context: ContextUsage::default(),
        cost_usd,
        quota: Vec::new(),
        todos,
        progress_pct: 0,
        tool_calls,
        last_tool,
        last_result,
        pid: service.and_then(|info| info.pid),
        source: if service_alive {
            AgentSource::Live
        } else {
            AgentSource::History
        },
        capabilities: AgentCapabilities {
            stop: false,
            approve: false,
            open_folder: true,
            resume: true,
            message: false,
            focus: false,
        },
        muted: false,
        error: error_text,
        transcript_path: None,
        resume_command: Some(format!("opencode --session {}", raw.id)),
        parent_id: raw.parent_id.clone(),
        is_subagent: raw
            .parent_id
            .as_deref()
            .map(|parent| !parent.trim().is_empty())
            .unwrap_or(false),
    };
    agent.normalize();
    if agent.name.trim().is_empty() {
        agent.name = "OpenCode 会话".to_string();
    }
    agent
}

fn is_fresh(now: DateTime<Utc>, updated_ms: Option<i64>, window_secs: i64) -> bool {
    let Some(updated_ms) = updated_ms else {
        return false;
    };
    let age_ms = now.timestamp_millis().saturating_sub(updated_ms);
    age_ms >= -5_000 && age_ms <= window_secs.saturating_mul(1000)
}

/// 时间戳统一换算成毫秒：OpenCode 现在存毫秒，旧版本/第三方可能写秒。
fn to_millis(value: i64) -> i64 {
    if value <= 0 {
        value
    } else if value < 100_000_000_000 {
        value.saturating_mul(1000)
    } else {
        value
    }
}

fn json_column(row: &Row<'_>, index: usize) -> Option<Vec<u8>> {
    match row.get_ref(index).ok()? {
        ValueRef::Text(bytes) => Some(bytes.to_vec()),
        ValueRef::Blob(bytes) => Some(bytes.to_vec()),
        _ => None,
    }
}

fn column_text(row: &Row<'_>, index: Option<usize>) -> Option<String> {
    let index = index?;
    match row.get_ref(index).ok()? {
        ValueRef::Text(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Integer(value) => Some(value.to_string()),
        ValueRef::Real(value) => Some(value.to_string()),
        ValueRef::Null | ValueRef::Blob(_) => None,
    }
}

fn column_i64(row: &Row<'_>, index: Option<usize>) -> Option<i64> {
    let index = index?;
    match row.get_ref(index).ok()? {
        ValueRef::Integer(value) => Some(value),
        ValueRef::Real(value) => Some(value as i64),
        ValueRef::Text(bytes) => std::str::from_utf8(bytes).ok()?.trim().parse::<i64>().ok(),
        ValueRef::Null | ValueRef::Blob(_) => None,
    }
}

fn column_u64(row: &Row<'_>, index: Option<usize>) -> u64 {
    column_i64(row, index).unwrap_or(0).max(0) as u64
}

fn column_f64(row: &Row<'_>, index: Option<usize>) -> Option<f64> {
    let index = index?;
    match row.get_ref(index).ok()? {
        ValueRef::Real(value) => Some(value),
        ValueRef::Integer(value) => Some(value as f64),
        ValueRef::Text(bytes) => std::str::from_utf8(bytes).ok()?.trim().parse::<f64>().ok(),
        ValueRef::Null | ValueRef::Blob(_) => None,
    }
}

fn json_as_i64(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|value| i64::try_from(value).ok()))
        .or_else(|| value.as_f64().map(|value| value as i64))
        .or_else(|| value.as_str().and_then(|value| value.trim().parse().ok()))
}

fn json_as_u64(value: &Value) -> Option<u64> {
    json_as_i64(value).map(|value| value.max(0) as u64)
}

fn json_as_f64(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|value| value.trim().parse().ok()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Settings;
    use serde_json::json;
    use std::path::PathBuf;

    fn temp_root(tag: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("agentdeck-opencode-{tag}-{}", uuid::Uuid::now_v7()));
        let _ = std::fs::create_dir_all(&root);
        root
    }

    fn context(home: PathBuf) -> ScanContext {
        ScanContext {
            now: Utc::now(),
            home: home.clone(),
            app_home: home,
            settings: Settings::default(),
        }
    }

    fn create_fixture_db(db_path: &Path, with_usage_columns: bool) {
        if let Some(parent) = db_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let usage = if with_usage_columns {
            ", cost REAL DEFAULT 0 NOT NULL\
             , tokens_input INTEGER DEFAULT 0 NOT NULL\
             , tokens_output INTEGER DEFAULT 0 NOT NULL\
             , tokens_reasoning INTEGER DEFAULT 0 NOT NULL\
             , tokens_cache_read INTEGER DEFAULT 0 NOT NULL\
             , tokens_cache_write INTEGER DEFAULT 0 NOT NULL"
        } else {
            ""
        };
        let connection = Connection::open(db_path).unwrap();
        connection
            .execute_batch(&format!(
                "CREATE TABLE session (\
                    id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT,\
                    directory TEXT, title TEXT, version TEXT, share_url TEXT,\
                    summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER,\
                    summary_diffs TEXT, revert TEXT, permission TEXT,\
                    time_created INTEGER, time_updated INTEGER, time_compacting INTEGER,\
                    time_archived INTEGER{usage});\
                 CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);\
                 CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);\
                 CREATE TABLE todo (session_id TEXT, content TEXT, status TEXT, priority TEXT, position INTEGER, time_created INTEGER, time_updated INTEGER);"
            ))
            .unwrap();
    }

    fn write_service(state_root: &Path, pid: u32) {
        let _ = std::fs::create_dir_all(state_root);
        let value = json!({
            "id": "svc-test",
            "version": "2.0.0",
            "url": "http://127.0.0.1:49374",
            "pid": pid,
            "password": "redacted"
        });
        std::fs::write(state_root.join("service.json"), value.to_string()).unwrap();
    }

    /// 一个“正在执行”的会话 + 一个“已完成”的历史会话，覆盖 session 聚合列路径。
    fn seed_active_fixture(db_path: &Path) {
        create_fixture_db(db_path, true);
        let now = Utc::now().timestamp_millis();
        let connection = Connection::open(db_path).unwrap();
        connection
            .execute(
                "INSERT INTO session \
                 (id, title, directory, time_created, time_updated, cost, \
                  tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                rusqlite::params![
                    "ses_active",
                    "修复登录流程",
                    "/tmp/opencode-demo",
                    now - 60_000,
                    now - 2_000,
                    0.0123_f64,
                    1200_i64,
                    300_i64,
                    20_i64,
                    8000_i64,
                    100_i64
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO session \
                 (id, title, directory, time_created, time_updated, cost, \
                  tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                rusqlite::params![
                    "ses_done",
                    "数据库迁移收尾",
                    "/tmp/opencode-second",
                    now - 3_600_000,
                    now - 600_000,
                    0.34_f64,
                    42_100_i64,
                    9_720_i64,
                    0_i64,
                    71_400_i64,
                    0_i64
                ],
            )
            .unwrap();

        let user_data = json!({
            "role": "user",
            "time": {"created": now - 5_000}
        })
        .to_string();
        let assistant_data = json!({
            "role": "assistant",
            "modelID": "qwen3-coder",
            "providerID": "ollama",
            "cost": 0.0123_f64,
            "tokens": {
                "input": 1200, "output": 300, "reasoning": 20,
                "cache": {"read": 8000, "write": 100},
                "total": 9620
            },
            "time": {"created": now - 4_000},
            "finish": null
        })
        .to_string();
        let done_data = json!({
            "role": "assistant",
            "modelID": "qwen3-coder",
            "providerID": "ollama",
            "cost": 0.34_f64,
            "tokens": {"input": 42_100, "output": 9_720, "cache": {"read": 71_400, "write": 0}},
            "time": {"created": now - 601_000, "completed": now - 600_000},
            "finish": "stop"
        })
        .to_string();
        connection
            .execute(
                "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params!["msg_u1", "ses_active", now - 5_000, now - 5_000, user_data],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params!["msg_a1", "ses_active", now - 4_000, now - 4_000, assistant_data],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params!["msg_done", "ses_done", now - 601_000, now - 600_000, done_data],
            )
            .unwrap();

        let text_part = json!({
            "type": "text",
            "text": "正在修复登录态刷新……"
        })
        .to_string();
        let tool_part = json!({
            "type": "tool",
            "tool": "read",
            "callID": "call_1",
            "state": {"status": "running", "input": {"filePath": "/tmp/opencode-demo/auth.ts"}}
        })
        .to_string();
        connection
            .execute(
                "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params!["prt_1", "msg_a1", "ses_active", now - 3_800, now - 3_800, text_part],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params!["prt_2", "msg_a1", "ses_active", now - 3_000, now - 3_000, tool_part],
            )
            .unwrap();
        let done_part = json!({
            "type": "text",
            "text": "迁移完成：12 个测试通过，0 个错误。"
        })
        .to_string();
        connection
            .execute(
                "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params!["prt_3", "msg_done", "ses_done", now - 600_500, now - 600_500, done_part],
            )
            .unwrap();

        for (position, content, status) in [
            (0_i64, "复现问题", "completed"),
            (1_i64, "修复登录", "in_progress"),
        ] {
            connection
                .execute(
                    "INSERT INTO todo (session_id, content, status, priority, position, time_created, time_updated) \
                     VALUES (?1, ?2, ?3, 'high', ?4, ?5, ?5)",
                    rusqlite::params!["ses_active", content, status, position, now],
                )
                .unwrap();
        }
        for (position, content) in [(0_i64, "编写迁移脚本"), (1_i64, "验证回滚")] {
            connection
                .execute(
                    "INSERT INTO todo (session_id, content, status, priority, position, time_created, time_updated) \
                     VALUES (?1, ?2, 'completed', 'medium', ?3, ?4, ?4)",
                    rusqlite::params!["ses_done", content, position, now],
                )
                .unwrap();
        }
    }

    #[test]
    fn scan_reads_sessions_service_and_usage() {
        let root = temp_root("active");
        let data_root = root.join("data/opencode");
        let state_root = root.join("state/opencode");
        let db_path = data_root.join("opencode.db");
        seed_active_fixture(&db_path);
        write_service(&state_root, std::process::id());

        let mut adapter = OpenCodeAdapter::with_roots(data_root.clone(), state_root.clone());
        let output = adapter.scan(&context(root.join("home")));

        assert_eq!(output.status, IntegrationStatus::Connected);
        assert_eq!(output.agents.len(), 2);
        let note = output.note.clone().unwrap_or_default();
        assert!(note.contains("服务运行中"), "note: {note}");
        assert!(note.contains("2 个会话"), "note: {note}");

        let active = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "ses_active")
            .expect("active session");
        assert_eq!(active.status, AgentStatus::Working);
        assert_eq!(active.source, AgentSource::Live);
        assert_eq!(active.pid, Some(std::process::id()));
        assert_eq!(active.model, "ollama/qwen3-coder");
        assert_eq!(active.tokens.input, 1200);
        assert_eq!(active.tokens.output, 320);
        assert_eq!(active.tokens.cached, 8100);
        assert_eq!(active.tokens.total, 9620);
        assert!((active.cost_usd.unwrap_or_default() - 0.0123).abs() < 1e-6);
        assert_eq!(active.todos.len(), 2);
        assert_eq!(active.progress_pct, 50);
        assert_eq!(active.last_tool.as_deref(), Some("read"));
        assert_eq!(active.tool_calls, 1);
        assert!(
            active
                .last_result
                .as_deref()
                .unwrap_or_default()
                .contains("正在修复"),
            "last_result: {:?}",
            active.last_result
        );
        assert!(
            active.activity.contains("read"),
            "activity: {}",
            active.activity
        );
        assert!(active.name.contains("修复登录流程"));
        assert_eq!(
            active.resume_command.as_deref(),
            Some("opencode --session ses_active")
        );

        let finished = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "ses_done")
            .expect("finished session");
        assert_eq!(finished.status, AgentStatus::Idle);
        assert_eq!(finished.progress_pct, 100);
        assert_eq!(finished.tool_calls, 0);
        assert!(finished.last_tool.is_none());
        assert!(
            finished
                .last_result
                .as_deref()
                .unwrap_or_default()
                .contains("迁移完成"),
            "last_result: {:?}",
            finished.last_result
        );

        let _ = std::fs::remove_dir_all(root);
    }

    /// 插入一条子会话（`session.parent_id` 指向父会话，模拟 subagent 会话）。
    fn insert_child_session(
        db_path: &Path,
        id: &str,
        parent_id: &str,
        title: &str,
        updated_ms: i64,
    ) {
        let connection = Connection::open(db_path).unwrap();
        connection
            .execute(
                "INSERT INTO session (id, parent_id, title, directory, time_created, time_updated) \
                 VALUES (?1, ?2, ?3, '/tmp/opencode-demo', ?4, ?5)",
                rusqlite::params![id, parent_id, title, updated_ms - 5_000, updated_ms],
            )
            .unwrap();
    }

    #[test]
    fn scan_marks_child_sessions_with_parent_id() {
        let root = temp_root("children");
        let data_root = root.join("data/opencode");
        let state_root = root.join("state/opencode");
        let db_path = data_root.join("opencode.db");
        seed_active_fixture(&db_path);
        write_service(&state_root, std::process::id());
        let now = Utc::now().timestamp_millis();
        insert_child_session(
            &db_path,
            "ses_child_1",
            "ses_active",
            "子代理：修复鉴权",
            now - 1_000,
        );
        insert_child_session(
            &db_path,
            "ses_child_2",
            "ses_active",
            "子代理：补充测试",
            now - 3_000,
        );

        let mut adapter = OpenCodeAdapter::with_roots(data_root, state_root);
        let output = adapter.scan(&context(root.join("home")));

        assert_eq!(output.status, IntegrationStatus::Connected);
        assert_eq!(output.agents.len(), 4);
        assert!(output.note.clone().unwrap_or_default().contains("4 个会话"));

        let child = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "ses_child_1")
            .expect("child session");
        assert_eq!(child.parent_id.as_deref(), Some("ses_active"));
        assert!(child.is_subagent);
        assert!(child.name.contains("修复鉴权"));
        assert_eq!(child.source, AgentSource::Live);
        assert_eq!(
            child.resume_command.as_deref(),
            Some("opencode --session ses_child_1")
        );

        let parent = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "ses_active")
            .expect("parent session");
        assert_eq!(parent.parent_id, None);
        assert!(!parent.is_subagent);
        let history = output
            .agents
            .iter()
            .find(|agent| agent.session_id == "ses_done")
            .expect("history session");
        assert_eq!(history.parent_id, None);
        assert!(!history.is_subagent);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn caps_child_sessions_per_parent() {
        let root = temp_root("children-cap");
        let data_root = root.join("data/opencode");
        let state_root = root.join("state/opencode");
        let db_path = data_root.join("opencode.db");
        seed_active_fixture(&db_path);
        write_service(&state_root, std::process::id());
        let now = Utc::now().timestamp_millis();
        for index in 0..8_i64 {
            insert_child_session(
                &db_path,
                &format!("ses_child_{index}"),
                "ses_active",
                &format!("子代理 {index}"),
                now - 1_000 - index * 1_000,
            );
        }
        // 另一个父会话也带一个子会话，验证限流是按父会话分别计算的。
        insert_child_session(
            &db_path,
            "ses_child_other",
            "ses_done",
            "历史任务的子代理",
            now - 500,
        );

        let mut adapter = OpenCodeAdapter::with_roots(data_root, state_root);
        let output = adapter.scan(&context(root.join("home")));

        let children: Vec<_> = output
            .agents
            .iter()
            .filter(|agent| agent.is_subagent)
            .collect();
        assert_eq!(children.len(), MAX_CHILD_SESSIONS_PER_PARENT + 1);
        let active_children = children
            .iter()
            .filter(|agent| agent.parent_id.as_deref() == Some("ses_active"))
            .count();
        assert_eq!(active_children, MAX_CHILD_SESSIONS_PER_PARENT);
        // 保留的是最近更新的 6 个（倒序扫描），更旧的被裁掉。
        assert!(output
            .agents
            .iter()
            .any(|agent| agent.session_id == "ses_child_0"));
        assert!(output
            .agents
            .iter()
            .any(|agent| agent.session_id == "ses_child_5"));
        assert!(!output
            .agents
            .iter()
            .any(|agent| agent.session_id == "ses_child_6"));
        assert!(!output
            .agents
            .iter()
            .any(|agent| agent.session_id == "ses_child_7"));
        assert!(output
            .agents
            .iter()
            .any(|agent| agent.session_id == "ses_child_other"));
        // 主会话仍然完整保留。
        assert!(output
            .agents
            .iter()
            .any(|agent| agent.session_id == "ses_active" && !agent.is_subagent));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn scan_tolerates_legacy_schema_and_embedded_message_content() {
        let root = temp_root("legacy");
        let data_root = root.join("data/opencode");
        let state_root = root.join("state/opencode");
        let db_path = data_root.join("opencode.db");
        create_fixture_db(&db_path, false);
        let now = Utc::now().timestamp_millis();
        let connection = Connection::open(&db_path).unwrap();
        connection
            .execute(
                "INSERT INTO session (id, title, directory, time_created, time_updated) \
                 VALUES ('ses_legacy', '旧版会话', '/tmp/opencode-legacy', ?1, ?2)",
                rusqlite::params![now - 3_600_000, now - 600_000],
            )
            .unwrap();
        let message = json!({
            "role": "assistant",
            "modelID": "qwen3-coder",
            "providerID": "ollama",
            "cost": 0.02_f64,
            "tokens": {"input": 100, "output": 20, "reasoning": 5, "cache": {"read": 300, "write": 0}},
            "content": [{"type": "text", "text": "旧版消息内容：任务完成"}],
            "time": {"created": now - 601_000, "completed": now - 600_000},
            "finish": "stop"
        })
        .to_string();
        connection
            .execute(
                "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params!["msg_legacy", "ses_legacy", now - 601_000, now - 600_000, message],
            )
            .unwrap();
        drop(connection);

        let mut adapter = OpenCodeAdapter::with_roots(data_root, state_root);
        let output = adapter.scan(&context(root.join("home")));

        assert_eq!(output.status, IntegrationStatus::Connected);
        assert_eq!(output.agents.len(), 1);
        let agent = &output.agents[0];
        assert_eq!(agent.session_id, "ses_legacy");
        assert_eq!(agent.status, AgentStatus::Idle);
        assert_eq!(agent.source, AgentSource::History);
        assert_eq!(agent.pid, None);
        assert_eq!(agent.model, "ollama/qwen3-coder");
        assert_eq!(agent.tokens.input, 100);
        assert_eq!(agent.tokens.output, 25);
        assert_eq!(agent.tokens.cached, 300);
        assert_eq!(agent.tokens.total, 425);
        assert!((agent.cost_usd.unwrap_or_default() - 0.02).abs() < 1e-6);
        assert!(
            agent
                .last_result
                .as_deref()
                .unwrap_or_default()
                .contains("旧版消息内容"),
            "last_result: {:?}",
            agent.last_result
        );
        let note = output.note.unwrap_or_default();
        assert!(note.contains("未发现 service"), "note: {note}");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn missing_data_root_reports_not_installed() {
        let root = temp_root("missing");
        let data_root = root.join("data/opencode");
        let state_root = root.join("state/opencode");
        let mut adapter = OpenCodeAdapter::with_roots(data_root, state_root);
        let output = adapter.scan(&context(root.join("home")));
        assert_eq!(output.status, IntegrationStatus::NotInstalled);
        assert!(output.agents.is_empty());
        assert!(output
            .note
            .unwrap_or_default()
            .contains("未检测到 OpenCode"));
        let _ = std::fs::remove_dir_all(root);
    }
}
