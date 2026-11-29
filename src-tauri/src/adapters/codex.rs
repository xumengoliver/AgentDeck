//! Codex CLI 适配器：只读解析 `$CODEX_HOME/sessions` 下 append-only 的 rollout JSONL。
//!
//! 数据来源（调研见 `research/codex-cli.md` §3/§4/§5/§8）：
//! - `$CODEX_HOME`（默认 `~/.codex`）`/sessions/YYYY/MM/DD/rollout-<ts>-<thread-id>.jsonl`；
//! - 每行 `{"timestamp","ordinal?","type","payload"}`，`type ∈ {session_meta, turn_context,
//!   response_item, event_msg, token_usage_record, compacted, …}`。
//!
//! 解析策略：
//! - 防御式逐行解析：未知 `type`、缺字段、半行、非 JSON、超长行一律跳过，绝不 panic；
//! - 文件按 append-only 处理，用 (offset, size, mtime) 增量缓存，只解析新追加的完整行；
//! - 模型取最新 `turn_context.model`（`session_configured` 兜底），cwd 以 `session_meta` 为准；
//! - token 用量取最新一条 `token_count.info`（覆盖而非累加，累计值在 `total_token_usage`），
//!   token 用量累计 + 上下文窗口占用分开记录；
//! - 额度取最新 `token_count.rate_limits`（primary/secondary → 5 小时 / 周窗口，按
//!   `window_minutes` 自适应，不硬编码窗口长度；`resets_at` 为 Unix 秒 → ISO UTC）；
//! - 任务计划取最新 `plan_update` 事件或 `update_plan` 工具调用；
//! - 最终结果取 `task_complete.last_agent_message`（`agent_message(phase=final_answer)` 兜底）。
//!
//! 状态映射（§6.4/§7.4 的简化版）：审批请求 → Approval；等待用户输入 → Waiting；
//! 最后事件是错误 / turn 以错误结束 → Error；未闭合 turn 且最近有写入 → Working；
//! 其余 → Idle。rollout 本身不含 PID，也不提供可外部控制运行中 TUI 的接口，因此
//! `pid` 留空、capabilities 保持默认（只支持打开目录 / resume）。
//!
//! 集成状态：`sessions` 目录不存在 → NotInstalled；存在 → Connected（自动监听，无需安装）。

use crate::adapter::{Adapter, AdapterOutput, ScanContext};
use crate::model::{
    Agent, AgentCapabilities, AgentSource, AgentStatus, ContextUsage, IntegrationStatus,
    ProviderId, QuotaKind, QuotaWindow, Todo, TodoStatus, TokenUsage,
};
use crate::util;
use chrono::{DateTime, Duration as ChronoDuration, TimeZone, Utc};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

type JsonMap = Map<String, Value>;

/// 展示最近 7 天内修改过的会话；更早的文件不进入看板。
const RECENT_WINDOW_SECS: i64 = 7 * 24 * 60 * 60;
/// 单次扫描最多展示的会话数（按 mtime 倒序）。
const MAX_SESSIONS: usize = 40;
/// 未闭合 turn 在此时间窗内仍有写入 → 视为仍在运行。
const ACTIVE_WINDOW_SECS: i64 = 30 * 60;
/// 最近活跃（无论是否 idle）即视为 live 会话。
const LIVE_WINDOW_SECS: i64 = 5 * 60;
/// 单行 JSON 上限：`base_instructions` / patch 全文可能很大，超长行直接跳过解析。
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
/// `session_index.jsonl` 读取上限（线程名索引）。
const MAX_SESSION_INDEX_BYTES: u64 = 4 * 1024 * 1024;
/// 目录递归深度上限（`sessions/YYYY/MM/DD` 只要 3 层）。
const MAX_SCAN_DEPTH: usize = 6;
/// 最终结果 / 错误文本截断长度。
const MAX_RESULT_CHARS: usize = 1200;
const MAX_ERROR_CHARS: usize = 400;

pub struct CodexAdapter {
    /// 自定义 CODEX_HOME（测试 / 便携环境），优先于环境变量与 `~/.codex`。
    home_override: Option<PathBuf>,
    /// 每个 rollout 文件的增量解析缓存。
    cache: HashMap<PathBuf, CachedRollout>,
}

impl CodexAdapter {
    pub fn new() -> Self {
        Self {
            home_override: None,
            cache: HashMap::new(),
        }
    }

    /// 显式指定 CODEX_HOME，便于测试与非常规安装位置；优先于默认探测逻辑。
    pub fn with_home(home: PathBuf) -> Self {
        Self {
            home_override: Some(home),
            cache: HashMap::new(),
        }
    }

    fn codex_home(&self, ctx: &ScanContext) -> PathBuf {
        if let Some(home) = &self.home_override {
            return home.clone();
        }
        if let Ok(value) = std::env::var("CODEX_HOME") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        ctx.home.join(".codex")
    }
}

impl Default for CodexAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl Adapter for CodexAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Codex
    }

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput {
        let codex_home = self.codex_home(ctx);
        let sessions_dir = codex_home.join("sessions");

        // 1) 没有 sessions 目录：Codex 未安装，或装过但从未跑过会话。
        if !sessions_dir.is_dir() {
            self.cache.clear();
            let note = if codex_home.is_dir() {
                format!(
                    "已检测到 Codex CLI 配置目录（{}），但 sessions 目录不存在；运行一次 Codex CLI 会话后会自动接入",
                    codex_home.display()
                )
            } else {
                format!(
                    "未检测到 Codex CLI 数据目录（{}）；安装并运行 Codex CLI 后会自动接入",
                    codex_home.display()
                )
            };
            return AdapterOutput::not_installed(note);
        }

        // 2) 扫描 rollout 文件（最近 7 天，最多 40 个），增量解析。
        let session_names = load_session_names(&codex_home);
        let selected = select_rollout_files(collect_rollout_files(&sessions_dir), ctx.now);
        let mut scanned_paths: HashSet<PathBuf> = HashSet::new();
        let mut agents: Vec<Agent> = Vec::new();
        for (path, _file_mtime) in &selected {
            scanned_paths.insert(path.clone());
            let Some(summary) = self.summary_for(path) else {
                continue;
            };
            if summary.lines == 0 {
                continue; // 空文件 / 全是坏行：降级为不展示，不生成空卡片
            }
            let file_mtime = self.cache.get(path).and_then(|entry| entry.mtime);
            let Some(mut agent) = build_agent(&summary, path, file_mtime, ctx.now) else {
                continue;
            };
            // session_index.jsonl 里的线程名优先于首条用户消息（最后一条记录生效）。
            if let Some(name) = session_names.get(&agent.session_id) {
                if !name.trim().is_empty() {
                    agent.name = name.trim().to_string();
                }
            }
            agents.push(agent);
        }
        self.cache.retain(|path, _| scanned_paths.contains(path));

        let note = if agents.is_empty() {
            format!(
                "已检测到 Codex CLI（{}），最近没有可用的 rollout 会话",
                sessions_dir.display()
            )
        } else {
            format!(
                "已监听 {}（最近 {} 个 rollout 会话）",
                sessions_dir.display(),
                agents.len()
            )
        };
        AdapterOutput {
            agents,
            status: IntegrationStatus::Connected,
            note: Some(note),
        }
    }
}

/// 单个 rollout 文件的增量解析状态。
#[derive(Debug, Default, Clone)]
struct CachedRollout {
    /// 已消费的完整行字节数。
    offset: u64,
    size: u64,
    mtime: Option<SystemTime>,
    summary: SessionSummary,
}

/// 最近一条需要高亮的状态事件。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum LastEventKind {
    #[default]
    None,
    /// 普通进展（开始任务 / 消息 / 工具 / 计划 / 完成 / 中断）。
    Activity,
    Approval,
    WaitingInput,
    Error,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum TurnState {
    #[default]
    Unknown,
    Running,
    Completed,
    Aborted,
    Failed,
}

/// 一个 rollout 文件的聚合结果；只保留展示所需字段，不保存完整正文。
#[derive(Debug, Clone, Default)]
struct SessionSummary {
    lines: u32,
    session_id: Option<String>,
    thread_name: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    started_at: Option<DateTime<Utc>>,
    updated_at: Option<DateTime<Utc>>,
    tokens: Option<TokenUsage>,
    context_used: Option<u64>,
    context_window: Option<u64>,
    quota: Vec<QuotaWindow>,
    plan_type: Option<String>,
    todos: Vec<Todo>,
    last_agent_final: Option<String>,
    last_agent_message: Option<String>,
    first_user_message: Option<String>,
    last_error: Option<String>,
    last_tool: Option<String>,
    api_tool_calls: u32,
    event_tool_calls: u32,
    last_activity: Option<String>,
    last_approval: Option<String>,
    last_question: Option<String>,
    last_event_kind: LastEventKind,
    turn_state: TurnState,
    turn_error: Option<String>,
}

impl SessionSummary {
    /// 逐行应用 rollout 内容；纯解析，不读文件，方便单元测试。
    ///
    /// 与文件读取的增量解析保持同一语义：只消费以换行结尾的完整行，
    /// 文件尾部尚未 flush 完整的半行一律忽略。
    fn apply_bytes(&mut self, bytes: &[u8]) {
        let complete = match bytes.iter().rposition(|byte| *byte == b'\n') {
            Some(index) => index + 1,
            None => return,
        };
        for line in bytes[..complete].split(|byte| *byte == b'\n') {
            if line.is_empty() {
                continue;
            }
            self.apply_line(&String::from_utf8_lossy(line));
        }
    }

    fn apply_line(&mut self, raw: &str) {
        let line = raw.trim();
        if line.is_empty() || line.len() > MAX_LINE_BYTES {
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let Some(object) = value.as_object() else {
            return;
        };
        self.lines = self.lines.saturating_add(1);

        let timestamp = ts_field(object, "timestamp");
        merge_latest(&mut self.updated_at, timestamp);
        merge_earliest(&mut self.started_at, timestamp);

        let outer = object
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let payload = object.get("payload").and_then(Value::as_object);
        match outer {
            "session_meta" => self.apply_session_meta(payload, object),
            "turn_context" => self.apply_turn_context(payload),
            "event_msg" => self.apply_event_msg(payload),
            "response_item" => self.apply_response_item(payload),
            "token_usage_record" => self.apply_token_usage_record(payload),
            // compacted / dynamic_tools_updated / realtime_item 等：当前不需要，忽略。
            _ => {}
        }
    }

    fn apply_session_meta(&mut self, payload: Option<&JsonMap>, outer: &JsonMap) {
        // 旧格式可能没有 payload 层，字段直接挂在行上。
        let source = payload.unwrap_or(outer);
        if self.session_id.is_none() {
            self.session_id = first_string(source, &["session_id", "sessionId", "id"]);
        }
        if self.thread_name.is_none() {
            self.thread_name =
                first_string(source, &["thread_name", "threadName", "name", "title"]);
        }
        if self.cwd.is_none() {
            self.cwd = first_string(source, &["cwd", "working_directory", "workingDirectory"]);
        }
        if self.model.is_none() {
            self.model = first_string(source, &["model", "model_id", "modelId"]);
        }
        if let Some(started) = ts_field(source, "timestamp") {
            merge_earliest(&mut self.started_at, Some(started));
        }
    }

    fn apply_turn_context(&mut self, payload: Option<&JsonMap>) {
        let Some(payload) = payload else {
            return;
        };
        // 项目路径以 session_meta.cwd 为准，turn_context.cwd 仅兜底。
        if self.cwd.is_none() {
            self.cwd = first_string(payload, &["cwd", "working_directory", "workingDirectory"]);
        }
        if let Some(model) = first_string(payload, &["model", "model_id", "modelId"]) {
            self.model = Some(model);
        }
    }

    fn apply_event_msg(&mut self, payload: Option<&JsonMap>) {
        let Some(payload) = payload else {
            return;
        };
        let kind = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match kind {
            "task_started" | "turn_started" => {
                self.turn_state = TurnState::Running;
                self.last_event_kind = LastEventKind::Activity;
                self.last_error = None;
                self.turn_error = None;
                self.last_activity = Some("开始新一轮任务".to_string());
                if let Some(window) =
                    u64_field(payload, &["model_context_window", "modelContextWindow"])
                {
                    if window > 0 {
                        self.context_window = Some(window);
                    }
                }
                if self.started_at.is_none() {
                    if let Some(secs) = u64_field(payload, &["started_at", "startedAt"]) {
                        merge_earliest(&mut self.started_at, timestamp_seconds(secs as i64));
                    }
                }
            }
            "task_complete" | "turn_complete" => {
                self.last_event_kind = LastEventKind::Activity;
                if let Some(completed) = ts_field(payload, "completed_at") {
                    merge_latest(&mut self.updated_at, Some(completed));
                }
                if let Some(message) =
                    first_string(payload, &["last_agent_message", "lastAgentMessage"])
                {
                    self.last_agent_final = Some(message);
                }
                if let Some(error) = payload.get("error").and_then(error_text) {
                    self.turn_state = TurnState::Failed;
                    self.turn_error = Some(error.clone());
                    self.last_error = Some(error);
                    self.last_activity = Some("任务执行失败".to_string());
                } else {
                    self.turn_state = TurnState::Completed;
                    self.last_error = None;
                    self.turn_error = None;
                    self.last_activity = Some("完成任务".to_string());
                }
            }
            "turn_aborted" => {
                self.turn_state = TurnState::Aborted;
                self.last_event_kind = LastEventKind::Activity;
                self.last_activity = Some("任务被中断".to_string());
                if let Some(error) = payload.get("error").and_then(error_text) {
                    self.last_error = Some(error);
                }
            }
            "token_count" => self.apply_token_count(payload),
            "agent_message" => {
                if let Some(message) = first_string(payload, &["message", "text"]) {
                    let phase = first_string(payload, &["phase"]).unwrap_or_default();
                    if matches!(phase.as_str(), "commentary" | "partial_answer") {
                        self.last_activity = Some("正在生成回复".to_string());
                    } else {
                        self.last_agent_final = Some(message.clone());
                        self.last_activity = Some("生成回复".to_string());
                    }
                    self.last_agent_message = Some(message);
                    self.last_event_kind = LastEventKind::Activity;
                }
            }
            "user_message" => {
                if let Some(message) = first_string(payload, &["message", "text"]) {
                    if self.first_user_message.is_none() {
                        self.first_user_message = Some(message);
                    }
                    self.last_activity = Some("收到用户指令".to_string());
                    self.last_event_kind = LastEventKind::Activity;
                }
            }
            "plan_update" => {
                self.apply_plan(payload.get("plan"));
                self.last_activity = Some(match first_string(payload, &["explanation"]) {
                    Some(explanation) => format!(
                        "更新任务计划：{}",
                        util::truncate_chars(&util::one_line(&explanation), 60)
                    ),
                    None => "更新任务计划".to_string(),
                });
                self.last_event_kind = LastEventKind::Activity;
            }
            "exec_command_begin" => {
                self.event_tool_calls = self.event_tool_calls.saturating_add(1);
                self.last_tool = Some("shell".to_string());
                self.last_activity =
                    Some(match command_from_object(payload, &["command", "cmd"]) {
                        Some(command) => format!("运行 {}", util::truncate_chars(&command, 90)),
                        None => "执行命令".to_string(),
                    });
                self.last_event_kind = LastEventKind::Activity;
            }
            "exec_command_end" => {
                let exit_code = payload
                    .get("exit_code")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                if exit_code != 0 {
                    self.last_activity = Some(format!("命令退出码 {exit_code}"));
                }
            }
            "patch_apply_begin" => {
                self.event_tool_calls = self.event_tool_calls.saturating_add(1);
                self.last_tool = Some("apply_patch".to_string());
                self.last_activity = Some("修改文件".to_string());
                self.last_event_kind = LastEventKind::Activity;
            }
            "patch_apply_end" => {
                if payload.get("success").and_then(Value::as_bool) == Some(false) {
                    self.last_activity = Some("文件修改失败".to_string());
                }
            }
            "mcp_tool_call_begin" => {
                self.event_tool_calls = self.event_tool_calls.saturating_add(1);
                let tool = payload
                    .get("invocation")
                    .and_then(Value::as_object)
                    .and_then(|invocation| first_string(invocation, &["tool", "name"]));
                self.last_tool = Some(tool.clone().unwrap_or_else(|| "mcp".to_string()));
                self.last_activity = Some(match tool {
                    Some(tool) => format!("调用 MCP 工具 {tool}"),
                    None => "调用 MCP 工具".to_string(),
                });
                self.last_event_kind = LastEventKind::Activity;
            }
            "web_search_begin" => {
                self.event_tool_calls = self.event_tool_calls.saturating_add(1);
                self.last_tool = Some("web_search".to_string());
                self.last_activity = Some(match first_string(payload, &["query", "q"]) {
                    Some(query) => {
                        format!(
                            "联网搜索 {}",
                            util::truncate_chars(&util::one_line(&query), 60)
                        )
                    }
                    None => "联网搜索".to_string(),
                });
                self.last_event_kind = LastEventKind::Activity;
            }
            "exec_approval_request" | "apply_patch_approval_request" | "request_permissions" => {
                self.last_event_kind = LastEventKind::Approval;
                self.last_approval = approval_detail(payload);
                self.last_activity = Some("等待审批".to_string());
            }
            "request_user_input" => {
                self.last_event_kind = LastEventKind::WaitingInput;
                self.last_question = first_string(payload, &["question", "prompt", "message"])
                    .or_else(|| payload.get("questions").and_then(content_text));
                self.last_activity = Some("等待用户输入".to_string());
            }
            "error" | "stream_error" => {
                let error = payload
                    .get("message")
                    .and_then(error_text)
                    .or_else(|| payload.get("error").and_then(error_text));
                if let Some(error) = error {
                    self.last_activity = Some(format!(
                        "执行出错：{}",
                        util::truncate_chars(&util::one_line(&error), 80)
                    ));
                    self.last_error = Some(error);
                    self.last_event_kind = LastEventKind::Error;
                }
            }
            "session_configured" => {
                if self.session_id.is_none() {
                    self.session_id = first_string(payload, &["session_id", "thread_id"]);
                }
                if self.cwd.is_none() {
                    self.cwd = first_string(payload, &["cwd", "working_directory"]);
                }
                if self.model.is_none() {
                    self.model = first_string(payload, &["model"]);
                }
                if let Some(window) = u64_field(payload, &["model_context_window"]) {
                    if window > 0 {
                        self.context_window = Some(window);
                    }
                }
            }
            "context_compacted" => {
                self.last_activity = Some("上下文已压缩".to_string());
            }
            _ => {}
        }
    }

    fn apply_response_item(&mut self, payload: Option<&JsonMap>) {
        let Some(payload) = payload else {
            return;
        };
        let kind = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match kind {
            "function_call" => {
                self.api_tool_calls = self.api_tool_calls.saturating_add(1);
                let name = first_string(payload, &["name"]).unwrap_or_default();
                let arguments = parse_embedded_json(payload.get("arguments"));
                let arguments = arguments.as_ref().and_then(Value::as_object);
                if name == "update_plan" {
                    if let Some(plan) = arguments.and_then(|object| object.get("plan")) {
                        self.apply_plan(Some(plan));
                    }
                    self.last_tool = Some("update_plan".to_string());
                    self.last_activity = Some("更新任务计划".to_string());
                } else if is_shell_tool(&name) {
                    self.last_tool = Some("shell".to_string());
                    self.last_activity = Some(
                        match arguments
                            .and_then(|object| command_from_object(object, &["cmd", "command"]))
                        {
                            Some(command) => format!("运行 {}", util::truncate_chars(&command, 90)),
                            None => "执行命令".to_string(),
                        },
                    );
                } else if is_patch_tool(&name) {
                    self.last_tool = Some("apply_patch".to_string());
                    self.last_activity = Some("修改文件".to_string());
                } else if is_search_tool(&name) {
                    self.last_tool = Some("web_search".to_string());
                    self.last_activity = Some(
                        match arguments.and_then(|object| first_string(object, &["query", "q"])) {
                            Some(query) => format!(
                                "联网搜索 {}",
                                util::truncate_chars(&util::one_line(&query), 60)
                            ),
                            None => "联网搜索".to_string(),
                        },
                    );
                } else {
                    self.last_tool = Some(display_tool_name(&name));
                    self.last_activity = Some(format!(
                        "调用工具 {}",
                        util::truncate_chars(&display_tool_name(&name), 40)
                    ));
                }
                self.last_event_kind = LastEventKind::Activity;
            }
            "custom_tool_call" => {
                self.api_tool_calls = self.api_tool_calls.saturating_add(1);
                let name = first_string(payload, &["name"]).unwrap_or_default();
                self.last_tool = Some(display_tool_name(&name));
                self.last_activity = Some(if is_patch_tool(&name) {
                    "修改文件".to_string()
                } else {
                    format!(
                        "调用工具 {}",
                        util::truncate_chars(&display_tool_name(&name), 40)
                    )
                });
                self.last_event_kind = LastEventKind::Activity;
            }
            "local_shell_call" => {
                self.api_tool_calls = self.api_tool_calls.saturating_add(1);
                self.last_tool = Some("shell".to_string());
                let command = payload
                    .get("action")
                    .and_then(Value::as_object)
                    .and_then(|action| command_from_object(action, &["command", "cmd"]));
                self.last_activity = Some(match command {
                    Some(command) => format!("运行 {}", util::truncate_chars(&command, 90)),
                    None => "执行命令".to_string(),
                });
                self.last_event_kind = LastEventKind::Activity;
            }
            "message" => {
                let role = payload
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let text = payload.get("content").and_then(content_text);
                match (role, text) {
                    ("user", Some(text)) => {
                        if self.first_user_message.is_none() {
                            self.first_user_message = Some(text);
                        }
                    }
                    ("assistant", Some(text)) => {
                        // 与 event_msg.agent_message 内容重复，只作最终结果的兜底。
                        self.last_agent_message = Some(text);
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    fn apply_token_usage_record(&mut self, payload: Option<&JsonMap>) {
        let Some(payload) = payload else {
            return;
        };
        let usage = payload
            .get("thread_token_usage")
            .or_else(|| payload.get("threadTokenUsage"))
            .or_else(|| payload.get("turn_token_usage"))
            .or_else(|| payload.get("turnTokenUsage"))
            .and_then(parse_usage);
        if let Some(usage) = usage {
            self.context_used = Some(usage.total);
            self.tokens = Some(usage);
        }
        if let Some(window) = u64_field(payload, &["model_context_window", "modelContextWindow"]) {
            if window > 0 {
                self.context_window = Some(window);
            }
        }
    }

    fn apply_token_count(&mut self, payload: &JsonMap) {
        if let Some(info) = payload.get("info").and_then(Value::as_object) {
            if let Some(window) = u64_field(info, &["model_context_window", "modelContextWindow"]) {
                if window > 0 {
                    self.context_window = Some(window);
                }
            }
            let total = info
                .get("total_token_usage")
                .or_else(|| info.get("totalTokenUsage"))
                .and_then(parse_usage);
            let last = info
                .get("last_token_usage")
                .or_else(|| info.get("lastTokenUsage"))
                .and_then(parse_usage);
            // 上下文占用优先用最近一次响应（≈ 当前 prompt + 输出），累计值兜底。
            if let Some(used) = last
                .as_ref()
                .map(|usage| usage.total)
                .or_else(|| total.as_ref().map(|usage| usage.total))
            {
                if used > 0 {
                    self.context_used = Some(used);
                }
            }
            if let Some(usage) = total.or(last) {
                self.tokens = Some(usage);
            }
        } else {
            // 旧版本没有 info 层，累计用量直接挂在 payload 上。
            if let Some(usage) = payload
                .get("total_token_usage")
                .and_then(parse_usage)
                .or_else(|| payload.get("last_token_usage").and_then(parse_usage))
            {
                if usage.total > 0 {
                    self.context_used = Some(usage.total);
                }
                self.tokens = Some(usage);
            }
        }
        if let Some(window) = u64_field(payload, &["model_context_window", "modelContextWindow"]) {
            if window > 0 {
                self.context_window = Some(window);
            }
        }
        self.apply_rate_limits(
            payload
                .get("rate_limits")
                .or_else(|| payload.get("rateLimits")),
        );
    }

    fn apply_rate_limits(&mut self, value: Option<&Value>) {
        let Some(value) = value else {
            return;
        };
        let Some(object) = value.as_object() else {
            return;
        };
        if let Some(plan) = first_string(object, &["plan_type", "planType", "plan"]) {
            self.plan_type = Some(plan);
        }
        let mut windows: Vec<QuotaWindow> = Vec::new();
        for (tier, key, alt) in [
            ("primary", "primary", "primary_limit"),
            ("secondary", "secondary", "secondary_limit"),
        ] {
            let raw = object.get(key).or_else(|| object.get(alt));
            if let Some(window) = raw.and_then(|raw| quota_window_from(raw, tier)) {
                if !windows.iter().any(|existing| existing.id == window.id) {
                    windows.push(window);
                }
            }
        }
        if windows.is_empty() {
            return;
        }
        if let Some(plan) = self.plan_type.clone() {
            for window in windows.iter_mut() {
                window.detail = Some(match window.detail.take() {
                    Some(detail) => format!("{detail} · {plan} 计划"),
                    None => format!("{plan} 计划"),
                });
            }
        }
        self.quota = windows;
    }

    /// 应用最新一份 plan（`plan_update.plan` / `update_plan.arguments.plan`）。
    fn apply_plan(&mut self, value: Option<&Value>) {
        let Some(items) = value.and_then(Value::as_array) else {
            return;
        };
        let mut todos: Vec<Todo> = Vec::with_capacity(items.len());
        for (index, item) in items.iter().enumerate() {
            let (text, status) = match item {
                Value::String(text) => (text.clone(), TodoStatus::Pending),
                Value::Object(object) => (
                    first_string(object, &["step", "text", "title"]).unwrap_or_default(),
                    todo_status(&first_string(object, &["status"]).unwrap_or_default()),
                ),
                _ => continue,
            };
            let text = util::one_line(&text);
            if text.is_empty() {
                continue;
            }
            todos.push(Todo {
                id: format!("t{}", index + 1),
                text: util::truncate_chars(&text, 160),
                status,
            });
        }
        // 显式下发的空 plan 视为清空。
        self.todos = todos;
    }
}

/// 把一个 rollout 聚合结果转成统一 `Agent`；空文件 / 无法确定会话 ID 时返回 None。
fn build_agent(
    summary: &SessionSummary,
    path: &Path,
    file_mtime: Option<SystemTime>,
    now: DateTime<Utc>,
) -> Option<Agent> {
    if summary.lines == 0 {
        return None;
    }
    let session_id = summary
        .session_id
        .clone()
        .filter(|id| !id.trim().is_empty())
        .or_else(|| session_id_from_path(path))?;
    let cwd = summary.cwd.clone().unwrap_or_default();
    let project = if cwd.trim().is_empty() {
        "codex".to_string()
    } else {
        util::project_name(&cwd)
    };

    let mtime_dt = file_mtime.map(DateTime::<Utc>::from);
    let mut updated = summary.updated_at.or(mtime_dt).unwrap_or(now);
    if let Some(mtime_dt) = mtime_dt {
        if mtime_dt > updated {
            updated = mtime_dt;
        }
    }
    let started = summary
        .started_at
        .map(|started| started.min(updated))
        .unwrap_or(updated);
    let age_secs = (now - updated).num_seconds().max(0);

    let status = status_for(summary, age_secs);
    let source = match status {
        AgentStatus::Working | AgentStatus::Approval | AgentStatus::Waiting => AgentSource::Live,
        _ if age_secs <= LIVE_WINDOW_SECS => AgentSource::Live,
        _ => AgentSource::History,
    };

    let tokens = summary.tokens.clone().unwrap_or_default();
    let mut context = ContextUsage::default();
    if let Some(window) = summary.context_window.filter(|window| *window > 0) {
        // 上下文占用：优先最近一次响应用量，缺失时退回累计用量。
        let used = summary.context_used.unwrap_or(tokens.total);
        context = ContextUsage::from_tokens(used, window);
    }

    let last_result = summary
        .last_agent_final
        .as_deref()
        .or(summary.last_agent_message.as_deref())
        .map(|text| util::truncate_chars(&util::one_line(text), MAX_RESULT_CHARS))
        .filter(|text| !text.is_empty());

    let error = if status == AgentStatus::Error {
        summary
            .last_error
            .clone()
            .or_else(|| summary.turn_error.clone())
            .map(|text| util::truncate_chars(&util::one_line(&text), MAX_ERROR_CHARS))
            .filter(|text| !text.is_empty())
    } else {
        None
    };

    let name = summary
        .thread_name
        .clone()
        .or_else(|| {
            summary
                .first_user_message
                .as_deref()
                .map(|message| util::truncate_chars(&util::one_line(message), 40))
        })
        .filter(|name| !name.is_empty())
        .unwrap_or_default();

    let model = summary
        .model
        .clone()
        .filter(|model| !model.trim().is_empty())
        .unwrap_or_else(|| "codex".to_string());

    Some(Agent {
        id: String::new(), // 由 state 层按 provider + session 统一生成
        provider: ProviderId::Codex,
        session_id: session_id.clone(),
        name,
        status,
        activity: activity_for(summary, status, error.as_deref()),
        project,
        project_path: cwd,
        model,
        started_at: util::iso_from(started),
        updated_at: util::iso_from(updated),
        tokens,
        context,
        cost_usd: None, // rollout 不含 cost；额度由 rate_limits 单独展示
        quota: summary.quota.clone(),
        todos: summary.todos.clone(),
        progress_pct: 0, // normalize 时按 todos 计算
        tool_calls: summary.api_tool_calls.max(summary.event_tool_calls),
        last_tool: summary.last_tool.clone(),
        last_result,
        pid: None, // rollout 不含 PID，写锁/lsof 属于后续增强
        source,
        capabilities: AgentCapabilities::default(),
        muted: false,
        error,
        transcript_path: Some(path.to_string_lossy().to_string()),
        resume_command: Some(format!("codex resume {session_id}")),
        parent_id: None,
        is_subagent: false,
    })
}

fn status_for(summary: &SessionSummary, age_secs: i64) -> AgentStatus {
    let recent = age_secs <= ACTIVE_WINDOW_SECS;
    match summary.last_event_kind {
        LastEventKind::Approval if recent => return AgentStatus::Approval,
        LastEventKind::WaitingInput if recent => return AgentStatus::Waiting,
        LastEventKind::Error => return AgentStatus::Error,
        _ => {}
    }
    match summary.turn_state {
        TurnState::Running if recent => AgentStatus::Working,
        TurnState::Failed => AgentStatus::Error,
        _ => AgentStatus::Idle,
    }
}

fn activity_for(summary: &SessionSummary, status: AgentStatus, error: Option<&str>) -> String {
    match status {
        AgentStatus::Approval => summary
            .last_approval
            .as_deref()
            .map(|detail| {
                format!(
                    "等待审批：{}",
                    util::truncate_chars(&util::one_line(detail), 90)
                )
            })
            .unwrap_or_else(|| "等待审批".to_string()),
        AgentStatus::Waiting => summary
            .last_question
            .as_deref()
            .map(|question| {
                format!(
                    "等待用户输入：{}",
                    util::truncate_chars(&util::one_line(question), 90)
                )
            })
            .unwrap_or_else(|| "等待用户输入".to_string()),
        AgentStatus::Error => error
            .map(|text| util::truncate_chars(&util::one_line(text), 120))
            .filter(|text| !text.is_empty())
            .or_else(|| summary.last_activity.clone())
            .unwrap_or_else(|| "执行失败".to_string()),
        AgentStatus::Working => summary
            .last_activity
            .clone()
            .unwrap_or_else(|| "正在执行任务".to_string()),
        _ => match summary.turn_state {
            TurnState::Completed => "已完成 · 等待下一条指令".to_string(),
            TurnState::Aborted => "任务已中断 · 等待下一条指令".to_string(),
            TurnState::Failed => "任务执行失败 · 等待下一条指令".to_string(),
            _ => "空闲 · 等待下一条指令".to_string(),
        },
    }
}

// ---------------------------------------------------------------------------
// rollout 文件发现与增量解析
// ---------------------------------------------------------------------------

fn collect_rollout_files(root: &Path) -> Vec<(PathBuf, SystemTime)> {
    let mut files: Vec<(PathBuf, SystemTime)> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((directory, depth)) = stack.pop() {
        if depth > MAX_SCAN_DEPTH {
            continue;
        }
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if file_type.is_dir() {
                let hidden = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with('.'))
                    .unwrap_or(false);
                if !hidden {
                    stack.push((path, depth + 1));
                }
            } else if file_type.is_file() {
                let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                    continue;
                };
                if !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
                    continue;
                }
                let Ok(metadata) = entry.metadata() else {
                    continue;
                };
                let mtime = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                files.push((path, mtime));
            }
        }
    }
    files
}

fn select_rollout_files(
    mut files: Vec<(PathBuf, SystemTime)>,
    now: DateTime<Utc>,
) -> Vec<(PathBuf, SystemTime)> {
    files.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
    let cutoff = now - ChronoDuration::seconds(RECENT_WINDOW_SECS);
    let mut selected: Vec<(PathBuf, SystemTime)> = files
        .iter()
        .filter(|(_, mtime)| DateTime::<Utc>::from(*mtime) >= cutoff)
        .take(MAX_SESSIONS)
        .cloned()
        .collect();
    // 全部超出时间窗时，至少展示最近一个历史会话（source 标记为 history）。
    if selected.is_empty() {
        if let Some(newest) = files.first() {
            selected.push(newest.clone());
        }
    }
    selected
}

/// 读取线程名索引：`$CODEX_HOME/session_index.jsonl`，最后一条同名记录生效。
fn load_session_names(codex_home: &Path) -> HashMap<String, String> {
    let mut names = HashMap::new();
    let path = codex_home.join("session_index.jsonl");
    let Ok(metadata) = fs::metadata(&path) else {
        return names;
    };
    if metadata.len() == 0 || metadata.len() > MAX_SESSION_INDEX_BYTES {
        return names;
    }
    let Ok(text) = fs::read_to_string(&path) else {
        return names;
    };
    for line in text.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let Some(object) = value.as_object() else {
            continue;
        };
        let Some(id) = first_string(object, &["id", "thread_id", "threadId", "session_id"]) else {
            continue;
        };
        let Some(name) = first_string(object, &["thread_name", "threadName", "name", "title"])
        else {
            continue;
        };
        names.insert(id, name);
    }
    names
}

impl CodexAdapter {
    /// 增量解析一个 rollout 文件：只读取上次 offset 之后追加的完整行。
    fn summary_for(&mut self, path: &Path) -> Option<SessionSummary> {
        let metadata = fs::metadata(path).ok()?;
        let size = metadata.len();
        let mtime = metadata.modified().ok();
        let entry = self.cache.entry(path.to_path_buf()).or_default();
        if entry.size == size && entry.mtime == mtime && entry.offset <= size {
            return Some(entry.summary.clone());
        }
        // 文件被截断 / 替换（更小或 mtime 回退）→ 重新解析。
        let replaced = size < entry.offset
            || matches!((entry.mtime, mtime), (Some(old), Some(new)) if new < old);
        if replaced {
            *entry = CachedRollout::default();
        }
        let mut file = fs::File::open(path).ok()?;
        if entry.offset > 0 && file.seek(SeekFrom::Start(entry.offset)).is_err() {
            return None;
        }
        let mut reader = BufReader::new(file);
        let mut line: Vec<u8> = Vec::new();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line) {
                Ok(0) => break,
                Ok(read) => {
                    if line.last() != Some(&b'\n') {
                        // 末尾半行尚未 flush 完成：不推进 offset，下一轮重读。
                        break;
                    }
                    entry.offset = entry.offset.saturating_add(read as u64);
                    if line.len() <= MAX_LINE_BYTES {
                        let text = String::from_utf8_lossy(&line);
                        entry
                            .summary
                            .apply_line(text.trim_end_matches(|ch| ch == '\n' || ch == '\r'));
                    }
                }
                Err(_) => break,
            }
        }
        entry.size = size;
        entry.mtime = mtime;
        Some(entry.summary.clone())
    }
}

// ---------------------------------------------------------------------------
// 纯函数：时间 / 字符串 / 数字 / JSON 字段提取
// ---------------------------------------------------------------------------

fn parse_rollout_bytes(bytes: &[u8]) -> SessionSummary {
    let mut summary = SessionSummary::default();
    summary.apply_bytes(bytes);
    summary
}

fn merge_latest(slot: &mut Option<DateTime<Utc>>, candidate: Option<DateTime<Utc>>) {
    if let Some(candidate) = candidate {
        if slot.map_or(true, |current| candidate > current) {
            *slot = Some(candidate);
        }
    }
}

fn merge_earliest(slot: &mut Option<DateTime<Utc>>, candidate: Option<DateTime<Utc>>) {
    if let Some(candidate) = candidate {
        if slot.map_or(true, |current| candidate < current) {
            *slot = Some(candidate);
        }
    }
}

fn ts_field(object: &JsonMap, key: &str) -> Option<DateTime<Utc>> {
    parse_ts_value(object.get(key))
}

fn parse_ts_value(value: Option<&Value>) -> Option<DateTime<Utc>> {
    let value = value?;
    if let Some(text) = value.as_str() {
        let text = text.trim();
        if text.is_empty() {
            return None;
        }
        if let Ok(parsed) = DateTime::parse_from_rfc3339(text) {
            return Some(parsed.with_timezone(&Utc));
        }
        if let Ok(secs) = text.parse::<i64>() {
            return timestamp_seconds(secs);
        }
        return None;
    }
    if let Some(secs) = value.as_i64() {
        return timestamp_seconds(secs);
    }
    if let Some(secs) = value.as_f64() {
        return timestamp_seconds(secs as i64);
    }
    None
}

/// 兼容 Unix 秒与毫秒（`resets_at` / `started_at` 等字段都是秒）。
fn timestamp_seconds(secs: i64) -> Option<DateTime<Utc>> {
    if secs > 1_000_000_000_000 {
        Utc.timestamp_millis_opt(secs).single()
    } else if secs > 0 {
        Utc.timestamp_opt(secs, 0).single()
    } else {
        None
    }
}

fn non_empty_string(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

fn first_string(object: &JsonMap, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| object.get(*key).and_then(non_empty_string))
}

fn value_u64(value: &Value) -> Option<u64> {
    if let Some(number) = value.as_u64() {
        return Some(number);
    }
    if let Some(number) = value.as_i64() {
        return (number >= 0).then_some(number as u64);
    }
    value
        .as_f64()
        .filter(|number| number.is_finite() && *number >= 0.0)
        .map(|number| number as u64)
}

fn u64_field(object: &JsonMap, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|key| object.get(*key).and_then(value_u64))
}

fn f64_field(object: &JsonMap, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|key| {
        object.get(*key).and_then(|value| {
            value
                .as_f64()
                .or_else(|| value.as_u64().map(|number| number as f64))
        })
    })
}

/// 提取 message content：字符串、`[{"type":"output_text","text":"…"}]` 或对象。
fn content_text(value: &Value) -> Option<String> {
    match value {
        Value::String(_) => non_empty_string(value),
        Value::Array(items) => {
            let mut parts: Vec<String> = Vec::new();
            for item in items {
                if let Some(text) = item.as_str() {
                    let text = text.trim();
                    if !text.is_empty() {
                        parts.push(text.to_string());
                    }
                    continue;
                }
                if let Some(object) = item.as_object() {
                    if let Some(text) = first_string(object, &["text"]) {
                        parts.push(text);
                    }
                }
            }
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        Value::Object(object) => first_string(object, &["text", "message"]),
        _ => None,
    }
}

/// 错误字段归一化：字符串 / `{message}` / 布尔值都兼容。
fn error_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::Bool(true) => Some("任务执行失败".to_string()),
        Value::Bool(false) => None,
        Value::String(text) => {
            let text = util::one_line(text);
            if text.is_empty() {
                None
            } else {
                Some(text)
            }
        }
        Value::Object(object) => {
            if let Some(text) = first_string(object, &["message", "error", "description", "text"]) {
                return Some(util::one_line(&text));
            }
            let raw = util::one_line(&value.to_string());
            if raw.is_empty() {
                None
            } else {
                Some(util::truncate_chars(&raw, 240))
            }
        }
        other => {
            let text = util::one_line(&other.to_string());
            if text.is_empty() {
                None
            } else {
                Some(util::truncate_chars(&text, 240))
            }
        }
    }
}

/// 命令行文本：字符串原样，数组用空格拼接。
fn command_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let text = util::one_line(text);
            if text.is_empty() {
                None
            } else {
                Some(text)
            }
        }
        Value::Array(items) => {
            let parts: Vec<String> = items
                .iter()
                .filter_map(|item| match item {
                    Value::Null => None,
                    Value::String(text) => Some(text.clone()),
                    other => Some(other.to_string()),
                })
                .collect();
            let joined = util::one_line(&parts.join(" "));
            if joined.is_empty() {
                None
            } else {
                Some(joined)
            }
        }
        _ => None,
    }
}

fn command_from_object(object: &JsonMap, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| object.get(*key).and_then(command_text))
}

/// 工具调用参数是 JSON 字符串（如 `"{\"cmd\":\"ls\"}"`），需要二次解析。
fn parse_embedded_json(value: Option<&Value>) -> Option<Value> {
    match value? {
        Value::String(raw) => {
            let raw = raw.trim();
            if raw.is_empty() {
                None
            } else {
                serde_json::from_str::<Value>(raw).ok()
            }
        }
        other => Some(other.clone()),
    }
}

fn approval_detail(payload: &JsonMap) -> Option<String> {
    if let Some(command) = command_from_object(payload, &["command", "cmd"]) {
        return Some(command);
    }
    if let Some(patch) = first_string(payload, &["patch", "proposed_patch", "proposedPatch"]) {
        return Some(util::one_line(&patch));
    }
    if let Some(reason) = first_string(payload, &["reason", "justification"]) {
        return Some(util::one_line(&reason));
    }
    first_string(payload, &["tool", "name"])
}

fn is_shell_tool(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "exec_command" | "shell" | "local_shell" | "container.exec" | "write_stdin"
    ) || lower.contains("exec_command")
}

fn is_patch_tool(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "apply_patch" || lower == "edit" || lower.contains("apply_patch")
}

fn is_search_tool(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "web_search" || lower.contains("web_search")
}

fn display_tool_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        "tool".to_string()
    } else {
        util::truncate_chars(trimmed, 40)
    }
}

fn todo_status(raw: &str) -> TodoStatus {
    let normalized = raw.trim().to_ascii_lowercase().replace(['-', ' '], "_");
    match normalized.as_str() {
        "completed" | "complete" | "done" => TodoStatus::Completed,
        "in_progress" | "inprogress" | "running" | "active" => TodoStatus::InProgress,
        _ => TodoStatus::Pending,
    }
}

fn parse_usage(value: &Value) -> Option<TokenUsage> {
    let object = value.as_object()?;
    let input = u64_field(object, &["input_tokens", "inputTokens"]).unwrap_or(0);
    let output = u64_field(object, &["output_tokens", "outputTokens"]).unwrap_or(0);
    let cached = u64_field(
        object,
        &[
            "cached_input_tokens",
            "cachedInputTokens",
            "cache_read_input_tokens",
        ],
    )
    .unwrap_or(0);
    let total = u64_field(object, &["total_tokens", "totalTokens"]).unwrap_or(0);
    if input == 0 && output == 0 && cached == 0 && total == 0 {
        return None;
    }
    let total = if total > 0 {
        total
    } else {
        input.saturating_add(output).saturating_add(cached)
    };
    Some(TokenUsage {
        input,
        output,
        cached,
        total,
    })
}

/// `RateLimitWindow` → `QuotaWindow`；按 `window_minutes` 自适应命名，不硬编码窗口长度。
fn quota_window_from(value: &Value, tier: &str) -> Option<QuotaWindow> {
    let object = value.as_object()?;
    let used_percent = f64_field(object, &["used_percent", "usedPercent"])? as f32;
    let minutes = u64_field(
        object,
        &[
            "window_minutes",
            "windowMinutes",
            "window_duration_mins",
            "windowDurationMins",
        ],
    );
    let resets_at = reset_time(object);
    let (id, label, kind) = match minutes {
        Some(mins) if mins <= 360 => (
            "5h".to_string(),
            "5 小时窗口".to_string(),
            QuotaKind::Session,
        ),
        Some(mins) if mins >= 1440 => ("7d".to_string(), "本周额度".to_string(), QuotaKind::Weekly),
        Some(mins) => (
            format!("window-{mins}m"),
            format!("{mins} 分钟额度"),
            if tier == "secondary" {
                QuotaKind::Weekly
            } else {
                QuotaKind::Session
            },
        ),
        None => (
            tier.to_string(),
            if tier == "secondary" {
                "次额度窗口".to_string()
            } else {
                "主额度窗口".to_string()
            },
            if tier == "secondary" {
                QuotaKind::Weekly
            } else {
                QuotaKind::Session
            },
        ),
    };
    let mut window = QuotaWindow::new(&id, &label, used_percent, kind);
    window.resets_at = resets_at;
    window.detail = minutes.map(|mins| format!("{mins} 分钟窗口"));
    Some(window)
}

fn reset_time(object: &JsonMap) -> Option<String> {
    if let Some(ts) = ts_field(object, "resets_at").or_else(|| ts_field(object, "resetsAt")) {
        return Some(util::iso_from(ts));
    }
    // 旧版本 / 个别来源用相对秒数（issue #14728）。
    let seconds = u64_field(object, &["resets_in_seconds", "resetsInSeconds"])?;
    Some(util::iso_from_seconds(
        Utc::now()
            .timestamp()
            .saturating_add(seconds.min(i64::MAX as u64) as i64),
    ))
}

/// 从文件名兜底解析 thread uuid：`rollout-<local ts>-<uuid>[_<rollout_id>].jsonl`。
fn session_id_from_path(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_string_lossy().to_string();
    let stem = name
        .strip_suffix(".jsonl")
        .or_else(|| name.strip_suffix(".jsonl.zst"))
        .unwrap_or(name.as_str());
    let bytes = stem.as_bytes();
    if bytes.len() >= 36 {
        for index in 0..=bytes.len() - 36 {
            let window = &bytes[index..index + 36];
            if is_uuid(window) {
                return Some(String::from_utf8_lossy(window).to_string());
            }
        }
    }
    let trimmed = stem.strip_prefix("rollout-").unwrap_or(stem);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn is_uuid(bytes: &[u8]) -> bool {
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let hyphen = matches!(index, 8 | 13 | 18 | 23);
        if hyphen {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Settings;

    fn parse_time(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text)
            .expect("测试用固定时间")
            .with_timezone(&Utc)
    }

    fn context(home: PathBuf) -> ScanContext {
        ScanContext {
            now: Utc::now(),
            home: home.clone(),
            app_home: home,
            settings: Settings::default(),
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentdeck-codex-{tag}-{}", uuid::Uuid::now_v7()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn parses_modern_rollout_fields() {
        let rollout = r#"{"timestamp":"2026-11-29T10:00:00.000Z","ordinal":0,"type":"session_meta","payload":{"session_id":"019e1f88-5232-7270-93c7-af4eb01c3426","timestamp":"2026-11-29T10:00:00.000Z","cwd":"/Users/example/projects/billing-api","originator":"codex_cli_rs","cli_version":"0.172.0","git":{"branch":"main"}}}
{"timestamp":"2026-11-29T10:00:01.000Z","ordinal":1,"type":"turn_context","payload":{"turn_id":"turn-1","cwd":"/Users/example/projects/billing-api","approval_policy":"never","model":"gpt-5.2-codex","effort":"medium"}}
{"timestamp":"2026-11-29T10:00:02.000Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1","started_at":1795946402,"model_context_window":272000}}
{"timestamp":"2026-11-29T10:00:03.000Z","type":"event_msg","payload":{"type":"user_message","message":"为账单 API 生成契约测试"}}
{"timestamp":"2026-11-29T10:00:04.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":11000,"cached_input_tokens":9000,"cache_write_input_tokens":0,"output_tokens":400,"reasoning_output_tokens":100,"total_tokens":11400},"last_token_usage":{"input_tokens":9000,"cached_input_tokens":7000,"cache_write_input_tokens":0,"output_tokens":200,"reasoning_output_tokens":50,"total_tokens":9200},"model_context_window":272000},"rate_limits":{"limit_id":"codex","limit_name":null,"primary":{"used_percent":57.0,"window_minutes":300,"resets_at":1795951800},"secondary":{"used_percent":53.0,"window_minutes":10080,"resets_at":1796551200},"credits":null,"plan_type":"plus","rate_limit_reached_type":null}}}
{"timestamp":"2026-11-29T10:00:05.000Z","type":"event_msg","payload":{"type":"plan_update","explanation":"拆分契约测试步骤","plan":[{"step":"读取 OpenAPI 快照","status":"completed"},{"step":"生成测试骨架","status":"in_progress"},{"step":"更新 CI","status":"pending"}]}}
{"timestamp":"2026-11-29T10:00:06.000Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"pytest tests/contracts -q\",\"workdir\":\"/Users/example/projects/billing-api\"}","call_id":"call_1"}}
{"timestamp":"2026-11-29T10:00:07.000Z","type":"event_msg","payload":{"type":"agent_message","message":"契约测试已补齐，剩余 CI 配置。","phase":"final_answer"}}
{"timestamp":"2026-11-29T10:00:08.000Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1","last_agent_message":"契约测试已补齐：3 个用例通过，CI 待更新。","started_at":1795946402,"completed_at":1795946408,"duration_ms":6000}}
"#;
        let summary = parse_rollout_bytes(rollout.as_bytes());
        let now = parse_time("2026-11-29T12:00:00.000Z");
        let path = Path::new(
            "/tmp/agentdeck-codex-test/rollout-2026-11-29T10-00-00-019e1f88-5232-7270-93c7-af4eb01c3426.jsonl",
        );
        let mut agent = build_agent(&summary, path, None, now).expect("应生成 Agent");
        agent.normalize();

        assert_eq!(agent.provider, ProviderId::Codex);
        assert_eq!(agent.session_id, "019e1f88-5232-7270-93c7-af4eb01c3426");
        assert_eq!(agent.model, "gpt-5.2-codex");
        assert_eq!(agent.project, "billing-api");
        assert_eq!(agent.project_path, "/Users/example/projects/billing-api");
        assert_eq!(agent.name, "为账单 API 生成契约测试");
        assert_eq!(
            agent.resume_command.as_deref(),
            Some("codex resume 019e1f88-5232-7270-93c7-af4eb01c3426")
        );
        assert_eq!(
            agent.started_at,
            util::iso_from(parse_time("2026-11-29T10:00:00.000Z"))
        );
        assert_eq!(
            agent.updated_at,
            util::iso_from(parse_time("2026-11-29T10:00:08.000Z"))
        );

        // token：累计值取 total_token_usage
        assert_eq!(agent.tokens.input, 11_000);
        assert_eq!(agent.tokens.output, 400);
        assert_eq!(agent.tokens.cached, 9_000);
        assert_eq!(agent.tokens.total, 11_400);
        // 上下文：优先最近一次响应（9200），窗口来自 info.model_context_window
        assert_eq!(agent.context.used_tokens, 9_200);
        assert_eq!(agent.context.window, 272_000);
        assert!(
            (agent.context.used_pct - 3.4).abs() < 0.1,
            "used_pct={}",
            agent.context.used_pct
        );

        // 额度：5h / 7d 两个窗口，resets_at 转 ISO UTC
        assert_eq!(agent.quota.len(), 2);
        assert_eq!(agent.quota[0].id, "5h");
        assert_eq!(agent.quota[0].label, "5 小时窗口");
        assert_eq!(agent.quota[0].kind, QuotaKind::Session);
        assert!((agent.quota[0].used_pct - 57.0).abs() < 0.01);
        assert_eq!(
            agent.quota[0].resets_at.as_deref(),
            Some(util::iso_from_seconds(1795951800).as_str())
        );
        assert!(agent.quota[0]
            .detail
            .as_deref()
            .unwrap_or_default()
            .contains("plus 计划"));
        assert_eq!(agent.quota[1].id, "7d");
        assert_eq!(agent.quota[1].kind, QuotaKind::Weekly);
        assert!((agent.quota[1].used_pct - 53.0).abs() < 0.01);

        // todo / 进度
        assert_eq!(agent.todos.len(), 3);
        assert_eq!(agent.todos[0].status, TodoStatus::Completed);
        assert_eq!(agent.todos[1].status, TodoStatus::InProgress);
        assert_eq!(agent.todos[2].status, TodoStatus::Pending);
        assert_eq!(agent.progress_pct, 33);

        // 工具 / 最终结果 / 状态
        assert_eq!(agent.tool_calls, 1);
        assert_eq!(agent.last_tool.as_deref(), Some("shell"));
        assert_eq!(
            agent.last_result.as_deref(),
            Some("契约测试已补齐：3 个用例通过，CI 待更新。")
        );
        assert_eq!(agent.status, AgentStatus::Idle);
        assert_eq!(agent.source, AgentSource::History);
        assert_eq!(agent.activity, "已完成 · 等待下一条指令");
        assert!(agent.error.is_none());
        assert!(agent.capabilities.resume);
        assert!(!agent.capabilities.stop);
        assert!(agent
            .transcript_path
            .as_deref()
            .unwrap_or_default()
            .ends_with(".jsonl"));
    }

    #[test]
    fn defensive_parsing_ignores_broken_lines() {
        let rollout = "\nnot json\n[]\nnull\n\"text\"\n\
{\"type\":\"event_msg\"}\n\
{\"timestamp\":\"bad-time\",\"type\":\"event_msg\",\"payload\":null}\n\
{\"type\":\"session_meta\",\"payload\":{\"session_id\":\"\",\"cwd\":\"\"}}\n\
{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":null,\"rate_limits\":null}}\n\
{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":\"oops\",\"total_tokens\":-1},\"model_context_window\":\"big\"}}}\n\
{\"type\":\"response_item\",\"payload\":{\"type\":\"function_call\",\"name\":\"\",\"arguments\":\"not json\"}}\n\
{\"type\":\"event_msg\",\"payload\":{\"type\":\"plan_update\",\"plan\":\"not-array\"}}\n\
{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"error\":{\"message\":\"boom\"}}}\n\
{\"timestamp\":\"2026-11-29T10:00:00.000Z\",\"type\":\"future_item\",\"payload\":{\"x\":1}}\n\
{\"type\":\"event_msg\",\"payload\":{\"type\":\"plan_update\",\"plan\":[{\"step\":\"ok\",\"status\":\"weird\"},{\"step\":\"\",\"status\":\"completed\"},42]}}\n\
{\"timestamp\":\"2026-11-29T10:00:01.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":10,\"output_tokens\":2,\"total_tokens\":12},\"model_context_window\":1000}}}\n";
        let summary = parse_rollout_bytes(rollout.as_bytes());

        assert!(summary.lines >= 8, "lines={}", summary.lines);
        assert!(summary.session_id.is_none());
        assert!(summary.todos.len() == 1, "todos={:?}", summary.todos);
        assert_eq!(summary.todos[0].text, "ok");
        assert_eq!(summary.todos[0].status, TodoStatus::Pending);
        assert_eq!(summary.turn_state, TurnState::Failed);
        assert_eq!(summary.last_error.as_deref(), Some("boom"));

        // 最后一个坏行信息不全/非法，但不影响后续合法行的覆盖
        let summary2 = parse_rollout_bytes(rollout.as_bytes());
        assert_eq!(summary2.tokens.map(|usage| usage.total), Some(12));
        assert_eq!(summary2.context_window, Some(1000));

        // 去掉末尾换行后，最后一行视为“尚未写完的半行”，必须被忽略
        let partial = &rollout.as_bytes()[..rollout.len() - 1];
        let summary3 = parse_rollout_bytes(partial);
        assert!(summary3.tokens.is_none());
        assert_eq!(summary3.lines, summary2.lines.saturating_sub(1));
        assert_eq!(summary3.context_window, None);

        // 空文件不生成 Agent
        let now = parse_time("2026-11-29T12:00:00.000Z");
        let empty = parse_rollout_bytes(b"");
        let path = Path::new(
            "/tmp/agentdeck-codex-test/rollout-2026-11-29T10-00-00-019e1f88-5232-7270-93c7-af4eb01c3427.jsonl",
        );
        assert!(build_agent(&empty, path, None, now).is_none());

        // 无法从 session_meta 拿到 ID 时，用文件名里的 uuid 兜底，且极端数据不 panic
        let mut agent = build_agent(&summary, path, None, now).expect("文件名兜底应生成 Agent");
        agent.normalize();
        assert_eq!(agent.session_id, "019e1f88-5232-7270-93c7-af4eb01c3427");
        assert_eq!(agent.status, AgentStatus::Error);
        assert_eq!(agent.error.as_deref(), Some("boom"));
        assert_eq!(agent.activity, "boom");
        assert_eq!(agent.model, "codex");
        assert_eq!(agent.project, "codex");
    }

    #[test]
    fn incremental_parsing_matches_full_parse_and_maps_status() {
        let part1 = r#"{"timestamp":"2026-11-29T10:00:00.000Z","type":"session_meta","payload":{"session_id":"019e1f88-5232-7270-93c7-af4eb01c3428","cwd":"/Users/example/projects/docs-site"}}
{"timestamp":"2026-11-29T10:00:01.000Z","type":"turn_context","payload":{"model":"gpt-5.2-codex"}}
{"timestamp":"2026-11-29T10:00:02.000Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1","model_context_window":200000}}
{"timestamp":"2026-11-29T10:00:03.000Z","type":"event_msg","payload":{"type":"exec_approval_request","turn_id":"turn-1","command":["rm","-rf","build"]}}
"#;
        let part2 = r#"{"timestamp":"2026-11-29T10:00:04.000Z","type":"event_msg","payload":{"type":"exec_command_begin","turn_id":"turn-1","command":["pytest","-q"]}}
{"timestamp":"2026-11-29T10:00:05.000Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1","error":"context window exceeded"}}
"#;
        let base = parse_time("2026-11-29T10:00:00.000Z");
        let path = Path::new(
            "/tmp/agentdeck-codex-test/rollout-2026-11-29T10-00-00-019e1f88-5232-7270-93c7-af4eb01c3428.jsonl",
        );

        // 审批请求：最近 → Approval
        let approval = parse_rollout_bytes(part1.as_bytes());
        let agent = build_agent(&approval, path, None, base + ChronoDuration::seconds(10))
            .expect("审批会话");
        assert_eq!(agent.status, AgentStatus::Approval);
        assert!(agent.activity.starts_with("等待审批："));
        assert!(agent.activity.contains("rm -rf build"));

        // 审批请求已过期：降级为 Idle
        let stale = build_agent(
            &approval,
            path,
            None,
            base + ChronoDuration::seconds(3 * 3600),
        )
        .expect("历史会话");
        assert_eq!(stale.status, AgentStatus::Idle);
        assert_eq!(stale.source, AgentSource::History);

        // 增量解析（part1 + part2）与一次性解析结果完全一致
        let mut incremental = parse_rollout_bytes(part1.as_bytes());
        incremental.apply_bytes(part2.as_bytes());
        let full = parse_rollout_bytes(format!("{part1}{part2}").as_bytes());
        assert_eq!(format!("{incremental:?}"), format!("{full:?}"));

        // turn 以错误结束 → Error
        let failed = build_agent(&incremental, path, None, base + ChronoDuration::seconds(20))
            .expect("失败会话");
        assert_eq!(failed.status, AgentStatus::Error);
        assert_eq!(failed.error.as_deref(), Some("context window exceeded"));
        assert_eq!(failed.activity, "context window exceeded");
        assert_eq!(failed.tool_calls, 1);
        assert_eq!(failed.last_tool.as_deref(), Some("shell"));
        assert_eq!(failed.progress_pct, 0);
        assert_eq!(failed.source, AgentSource::Live);
    }

    #[test]
    fn scan_reports_not_installed_and_connected_with_incremental_refresh() {
        let root = temp_dir("scan");
        // 1) 目录不存在 → NotInstalled
        let mut missing = CodexAdapter::with_home(root.join("missing-codex"));
        let output = missing.scan(&context(root.clone()));
        assert_eq!(output.status, IntegrationStatus::NotInstalled);
        assert!(output.agents.is_empty());
        assert!(output.note.is_some());

        // 2) CODEX_HOME 存在但没有 sessions → 仍为 NotInstalled，且 note 提及 sessions
        let error_only_home = root.join("error-only");
        let _ = fs::create_dir_all(&error_only_home);
        let mut no_sessions = CodexAdapter::with_home(error_only_home);
        let output = no_sessions.scan(&context(root.clone()));
        assert_eq!(output.status, IntegrationStatus::NotInstalled);
        assert!(output.note.unwrap_or_default().contains("sessions"));

        // 3) 有 rollout 文件 → Connected + 一个 Agent；追加内容后增量刷新状态
        let codex_home = root.join("codex-home");
        let day_dir = codex_home.join("sessions/2026/11/29");
        let _ = fs::create_dir_all(&day_dir);
        let rollout_path =
            day_dir.join("rollout-2026-11-29T10-00-00-019e1f88-5232-7270-93c7-af4eb01c3429.jsonl");
        let now = Utc::now();
        let stamp = |offset: i64| {
            (now + ChronoDuration::seconds(offset))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        };
        let first = format!(
            "{{\"timestamp\":\"{}\",\"type\":\"session_meta\",\"payload\":{{\"session_id\":\"019e1f88-5232-7270-93c7-af4eb01c3429\",\"timestamp\":\"{}\",\"cwd\":\"/Users/example/projects/risk-engine\"}}}}\n\
             {{\"timestamp\":\"{}\",\"type\":\"turn_context\",\"payload\":{{\"model\":\"gpt-5.2-codex\"}}}}\n\
             {{\"timestamp\":\"{}\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"task_started\",\"model_context_window\":258400}}}}\n\
             {{\"timestamp\":\"{}\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"token_count\",\"info\":{{\"total_token_usage\":{{\"input_tokens\":100,\"output_tokens\":20,\"total_tokens\":120}},\"last_token_usage\":{{\"input_tokens\":100,\"output_tokens\":20,\"total_tokens\":120}},\"model_context_window\":258400}},\"rate_limits\":{{\"primary\":{{\"used_percent\":10,\"window_minutes\":300,\"resets_at\":1796124600}},\"secondary\":{{\"used_percent\":5,\"window_minutes\":10080,\"resets_at\":1796700000}},\"plan_type\":\"pro\"}}}}}}\n",
            stamp(-30),
            stamp(-30),
            stamp(-20),
            stamp(-15),
            stamp(-10)
        );
        fs::write(&rollout_path, first.as_bytes()).expect("写入 rollout");
        let mut adapter = CodexAdapter::with_home(codex_home.clone());
        let output = adapter.scan(&context(root.clone()));
        assert_eq!(output.status, IntegrationStatus::Connected);
        assert_eq!(output.agents.len(), 1);
        let agent = &output.agents[0];
        assert_eq!(agent.session_id, "019e1f88-5232-7270-93c7-af4eb01c3429");
        assert_eq!(agent.status, AgentStatus::Working);
        assert_eq!(agent.project, "risk-engine");
        assert_eq!(agent.quota.len(), 2);
        assert_eq!(
            output
                .note
                .as_deref()
                .unwrap_or_default()
                .contains("已监听"),
            true
        );

        // 追加完成事件后再次扫描：缓存命中 offset，只解析新增行
        let second = format!(
            "{{\"timestamp\":\"{}\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"agent_message\",\"message\":\"回归通过\",\"phase\":\"final_answer\"}}}}\n\
             {{\"timestamp\":\"{}\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"task_complete\",\"last_agent_message\":\"回归通过\"}}}}\n",
            stamp(-2),
            stamp(-1)
        );
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&rollout_path)
            .expect("打开 rollout");
        use std::io::Write;
        file.write_all(second.as_bytes()).expect("追加 rollout");
        let output = adapter.scan(&context(root.clone()));
        assert_eq!(output.agents.len(), 1);
        let agent = &output.agents[0];
        assert_eq!(agent.status, AgentStatus::Idle);
        assert_eq!(agent.last_result.as_deref(), Some("回归通过"));
        assert_eq!(agent.tokens.total, 120);

        // 无变化时缓存命中，结果稳定
        let output = adapter.scan(&context(root.clone()));
        assert_eq!(output.agents.len(), 1);
        assert_eq!(output.agents[0].status, AgentStatus::Idle);

        let _ = fs::remove_dir_all(root);
    }
}
