use crate::util;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const APP_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderId {
    Claude,
    Codex,
    Dsh,
    Opencode,
    Gemini,
    Zcode,
    Cursor,
    Generic,
}

impl ProviderId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Dsh => "dsh",
            Self::Opencode => "opencode",
            Self::Gemini => "gemini",
            Self::Zcode => "zcode",
            Self::Cursor => "cursor",
            Self::Generic => "generic",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex CLI",
            Self::Dsh => "DeepSeek Harness",
            Self::Opencode => "OpenCode",
            Self::Gemini => "Gemini CLI",
            Self::Zcode => "ZCode",
            Self::Cursor => "Cursor",
            Self::Generic => "通用 Agent",
        }
    }

    pub fn vendor(self) -> &'static str {
        match self {
            Self::Claude => "Anthropic",
            Self::Codex => "OpenAI",
            Self::Dsh => "DeepSeek",
            Self::Opencode => "OpenCode",
            Self::Gemini => "Google",
            Self::Zcode => "Z.ai",
            Self::Cursor => "Anysphere",
            Self::Generic => "AgentDeck",
        }
    }

    pub fn tagline(self) -> &'static str {
        match self {
            Self::Claude => "Hooks + 会话 JSONL + statusLine",
            Self::Codex => "rollout JSONL + 额度快照",
            Self::Dsh => "会话投影 + 事件日志",
            Self::Opencode => "本地 SQLite + HTTP 事件",
            Self::Gemini => "Hooks + JSONL 会话",
            Self::Zcode => "只读 SQLite + 运行态表",
            Self::Cursor => "Hooks + transcript（实验性）",
            Self::Generic => "HTTP / Hook 通用上报",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Claude => {
                "通过官方 hooks 实时接收会话与工具事件，读取 transcript 获取 token、任务与结果；可选 statusLine 采集额度与成本。"
            }
            Self::Codex => {
                "尾随 ~/.codex/sessions 下的 rollout 事件，读取 token_count 与 rate_limits，展示 5 小时与周额度。"
            }
            Self::Dsh => {
                "读取 DSH 的会话投影缓存与持久化事件日志，展示 turn、任务、token、审批与子代理状态。"
            }
            Self::Opencode => {
                "只读读取 OpenCode 本地 SQLite，发现会话、消息、todo、成本与模型信息；服务运行时自动判定活跃。"
            }
            Self::Gemini => {
                "解析 ~/.gemini/tmp 下的 append-only 会话日志，结合文件活跃度推断状态；额度不落盘。"
            }
            Self::Zcode => {
                "只读读取 ZCode CLI 的 SQLite 数据库，通过 session_runtime_presence 与 model_usage 判断权威运行态。"
            }
            Self::Cursor => {
                "计划通过 Cursor hooks 获取 conversation 与 tool 事件；当前版本仅展示检测状态，不读取本地 IDE 数据。"
            }
            Self::Generic => {
                "任何 Agent 都可以向本地网关 POST 标准化事件，接入自研 Agent、脚本或其它 CLI 工具。"
            }
        }
    }

    pub fn docs_url(self) -> &'static str {
        match self {
            Self::Claude => "https://code.claude.com/docs/en/hooks",
            Self::Codex => "https://github.com/openai/codex",
            Self::Dsh => "https://deepseek.com",
            Self::Opencode => "https://opencode.ai/docs",
            Self::Gemini => "https://geminicli.com/docs",
            Self::Zcode => "https://z.ai",
            Self::Cursor => "https://cursor.com/docs",
            Self::Generic => "https://github.com/agentdeck",
        }
    }

    pub fn accent(self) -> &'static str {
        match self {
            Self::Claude => "#d97757",
            Self::Codex => "#19b894",
            Self::Dsh => "#5b8dff",
            Self::Opencode => "#a78bfa",
            Self::Gemini => "#6e8bff",
            Self::Zcode => "#f0b429",
            Self::Cursor => "#cbd5e1",
            Self::Generic => "#34d399",
        }
    }

    pub fn installable(self) -> bool {
        matches!(self, Self::Claude)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentStatus {
    Working,
    Approval,
    Waiting,
    Idle,
    Error,
    Paused,
    Offline,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub total: u64,
}

impl TokenUsage {
    pub fn new(input: u64, output: u64, cached: u64) -> Self {
        Self {
            input,
            output,
            cached,
            total: input.saturating_add(output).saturating_add(cached),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsage {
    pub used_pct: f32,
    pub used_tokens: u64,
    pub window: u64,
}

/// A contract percentage clamped to `0..=100`. Non-finite values (a `NaN` from
/// a bad division, infinities from a malformed payload) become 0 so they can
/// never reach a progress bar or a `NaN%` label.
fn clamp_pct(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(0.0, 100.0)
    } else {
        0.0
    }
}

impl ContextUsage {
    pub fn from_tokens(used_tokens: u64, window: u64) -> Self {
        let used_pct = if window == 0 {
            0.0
        } else {
            ((used_tokens as f64 / window as f64) * 100.0).clamp(0.0, 100.0) as f32
        };
        Self {
            used_pct: (used_pct * 10.0).round() / 10.0,
            used_tokens,
            window,
        }
    }

    /// Hook overlays and the generic event API can report a percentage outside
    /// the contract range; clamp it before it is copied onto an agent.
    pub fn sanitize(&mut self) {
        self.used_pct = clamp_pct(self.used_pct);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuotaKind {
    Session,
    Weekly,
    Credits,
    Balance,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub id: String,
    pub label: String,
    pub used_pct: f32,
    pub resets_at: Option<String>,
    pub detail: Option<String>,
    pub kind: QuotaKind,
}

impl QuotaWindow {
    pub fn new(id: &str, label: &str, used_pct: f32, kind: QuotaKind) -> Self {
        Self {
            id: id.to_string(),
            label: label.to_string(),
            used_pct: (used_pct.clamp(0.0, 100.0) * 10.0).round() / 10.0,
            resets_at: None,
            detail: None,
            kind,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Todo {
    pub id: String,
    pub text: String,
    pub status: TodoStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub stop: bool,
    pub approve: bool,
    pub open_folder: bool,
    pub resume: bool,
    pub message: bool,
    pub focus: bool,
}

impl Default for AgentCapabilities {
    fn default() -> Self {
        Self {
            stop: false,
            approve: false,
            open_folder: true,
            resume: true,
            message: false,
            focus: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentSource {
    Live,
    History,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub provider: ProviderId,
    pub session_id: String,
    pub name: String,
    pub status: AgentStatus,
    pub activity: String,
    pub project: String,
    pub project_path: String,
    pub model: String,
    pub started_at: String,
    pub updated_at: String,
    pub tokens: TokenUsage,
    pub context: ContextUsage,
    pub cost_usd: Option<f64>,
    pub quota: Vec<QuotaWindow>,
    pub todos: Vec<Todo>,
    pub progress_pct: u32,
    pub tool_calls: u32,
    pub last_tool: Option<String>,
    pub last_result: Option<String>,
    pub pid: Option<u32>,
    pub source: AgentSource,
    pub capabilities: AgentCapabilities,
    pub muted: bool,
    pub error: Option<String>,
    pub transcript_path: Option<String>,
    pub resume_command: Option<String>,
    /// Root session id when this agent is a subagent/child session.
    #[serde(default)]
    pub parent_id: Option<String>,
    /// True for subagents, delegated tasks, or other child sessions.
    #[serde(default)]
    pub is_subagent: bool,
}

impl Agent {
    pub fn progress_from_todos(todos: &[Todo]) -> u32 {
        if todos.is_empty() {
            return 0;
        }
        let completed = todos
            .iter()
            .filter(|todo| todo.status == TodoStatus::Completed)
            .count();
        ((completed as f64 / todos.len() as f64) * 100.0).round() as u32
    }

    pub fn normalize(&mut self) {
        self.progress_pct = Self::progress_from_todos(&self.todos);
        if self.tokens.total == 0 {
            self.tokens.total = self
                .tokens
                .input
                .saturating_add(self.tokens.output)
                .saturating_add(self.tokens.cached);
        }
        if self.name.trim().is_empty() {
            self.name = self.project.clone();
        }
        if self.project.is_empty() {
            self.project = self
                .project_path
                .rsplit('/')
                .next()
                .unwrap_or("workspace")
                .to_string();
        }
        self.sanitize_usage();
    }

    /// Clamp every percentage the snapshot exposes. `normalize` runs before
    /// hook overlays are applied and the generic event API assigns context
    /// directly, so the overlay path and the snapshot exit call this too; that
    /// way no entry point can put >100%, negative or NaN percentages on screen
    /// (LOGIC-08).
    pub fn sanitize_usage(&mut self) {
        self.context.sanitize();
        for quota in &mut self.quota {
            quota.used_pct = clamp_pct(quota.used_pct);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EventKind {
    Status,
    Tool,
    Todo,
    Message,
    Result,
    Error,
    Quota,
    Approval,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EventLevel {
    Info,
    Success,
    Warn,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckEvent {
    pub id: String,
    pub agent_id: String,
    pub provider: ProviderId,
    pub kind: EventKind,
    pub title: String,
    pub detail: Option<String>,
    pub at: String,
    pub level: EventLevel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalRisk {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Denied,
    Expired,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    pub agent_id: String,
    pub provider: ProviderId,
    pub session_id: String,
    pub tool: String,
    pub command: String,
    pub reason: Option<String>,
    pub risk: ApprovalRisk,
    pub cwd: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub status: ApprovalStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntegrationStatus {
    Connected,
    NeedsSetup,
    NotInstalled,
    Unsupported,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Integration {
    pub id: ProviderId,
    pub name: String,
    pub vendor: String,
    pub tagline: String,
    pub description: String,
    pub status: IntegrationStatus,
    pub sessions: u32,
    pub events: u32,
    pub last_event_at: Option<String>,
    pub installable: bool,
    pub docs_url: String,
    pub accent: String,
    pub note: Option<String>,
}

impl Integration {
    pub fn build(provider: ProviderId, status: IntegrationStatus) -> Self {
        Self {
            id: provider,
            name: provider.display_name().to_string(),
            vendor: provider.vendor().to_string(),
            tagline: provider.tagline().to_string(),
            description: provider.description().to_string(),
            status,
            sessions: 0,
            events: 0,
            last_event_at: None,
            installable: provider.installable(),
            docs_url: provider.docs_url().to_string(),
            accent: provider.accent().to_string(),
            note: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalMode {
    Ask,
    Auto,
    Off,
}

fn default_true() -> bool {
    true
}

/// Pages a paired status display can show; the wire name is the lowercase id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DisplayPage {
    Overview,
    Progress,
    Balance,
    Tasks,
    Approvals,
    Clock,
}

impl DisplayPage {
    pub const ALL: [DisplayPage; 6] = [
        DisplayPage::Overview,
        DisplayPage::Progress,
        DisplayPage::Balance,
        DisplayPage::Tasks,
        DisplayPage::Approvals,
        DisplayPage::Clock,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Overview => "总览",
            Self::Progress => "进度",
            Self::Balance => "余额",
            Self::Tasks => "任务",
            Self::Approvals => "审批",
            Self::Clock => "时钟",
        }
    }

    /// The lowercase name a display receives on the wire.
    pub fn id(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::Progress => "progress",
            Self::Balance => "balance",
            Self::Tasks => "tasks",
            Self::Approvals => "approvals",
            Self::Clock => "clock",
        }
    }
}

pub const DISPLAY_DEFAULT_PORT: u16 = 47824;

/// Longest weather city a settings file or client may keep. The screen only
/// draws the first 24 characters of the name returned by geocoding.
const MAX_WEATHER_CITY_CHARS: usize = 40;

/// One hardware screen paired with this copy of AgentDeck.
///
/// Every screen gets its own bearer token: revoking one screen then leaves the
/// others working, and a screen that moves to another computer cannot take the
/// tokens of its siblings with it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayDevice {
    pub id: String,
    /// Name the screen sends with its discovery probe. Empty for a screen that
    /// paired before per-screen pairing existed; the next probe fills it in.
    #[serde(default)]
    pub name: String,
    /// Last address the screen polled from.
    #[serde(default)]
    pub ip: String,
    /// Bearer token this one screen sends with every poll. Snapshot copies are
    /// redacted before serialization (`DisplaySettings::redact_tokens`), so the
    /// field is omitted from the wire when empty; only the on-disk settings
    /// file keeps the real value.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub token: String,
    /// Stored in UTC; the UI formats it in the local zone.
    pub paired_at: DateTime<Utc>,
    #[serde(default)]
    pub last_poll_at: Option<DateTime<Utc>>,
}

impl DisplayDevice {
    /// A screen seen for the first time, or an older single-token pairing being
    /// adopted into a device record.
    pub fn new(id: String, name: String, ip: String, token: String) -> Self {
        Self {
            id,
            name,
            ip,
            token,
            paired_at: Utc::now(),
            last_poll_at: None,
        }
    }
}

/// Bridge to a hardware status display on the LAN. Nothing listens until the
/// user enables the feed; a screen discovers the feed and is handed a token
/// over UDP, so no address or token is typed in by hand.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplaySettings {
    pub enabled: bool,
    pub port: u16,
    /// Screens allowed to read the feed, one per device.
    #[serde(default)]
    pub devices: Vec<DisplayDevice>,
    /// Pair a screen that has never been seen without opening the pairing
    /// window first. Off by default so a second AgentDeck on the same LAN does
    /// not grab a screen that was meant for this one.
    #[serde(default)]
    pub auto_pair: bool,
    /// Single token from before per-screen pairing; migrated into `devices`
    /// and never written back.
    #[serde(default, skip_serializing)]
    pub token: String,
    /// Pages in rotation order.
    pub pages: Vec<DisplayPage>,
    /// Seconds each screenful stays on screen (a paged list has several).
    pub interval_secs: u32,
    /// Show only this page instead of rotating through `pages`.
    pub pinned: Option<DisplayPage>,
    /// Leave pages with no data (e.g. no pending approvals) out of the rotation.
    #[serde(default)]
    pub skip_empty_pages: bool,
    /// City the display shows weather for. Empty means no weather row. This
    /// stays local: the whole `display` section is excluded from GitHub sync.
    #[serde(default)]
    pub weather_city: String,
}

impl Default for DisplaySettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DISPLAY_DEFAULT_PORT,
            devices: Vec::new(),
            auto_pair: false,
            token: String::new(),
            pages: DisplayPage::ALL.to_vec(),
            interval_secs: 5,
            pinned: None,
            skip_empty_pages: false,
            weather_city: String::new(),
        }
    }
}

impl DisplaySettings {
    /// The page order a display should rotate through, without duplicates.
    pub fn normalize_pages(pages: &[DisplayPage]) -> Vec<DisplayPage> {
        let mut out: Vec<DisplayPage> = Vec::with_capacity(pages.len());
        for page in pages {
            if !out.contains(page) {
                out.push(*page);
            }
        }
        out
    }

    /// Clamp whatever a settings file or a client may have sent.
    pub fn sanitize(&mut self) {
        self.token = self.token.trim().to_string();
        if self.port < 1024 {
            self.port = DISPLAY_DEFAULT_PORT;
        }
        self.interval_secs = self.interval_secs.clamp(2, 3600);
        self.pages = Self::normalize_pages(&self.pages);
        // A pin only applies to a page that is still in the rotation; a page
        // the user turned off must not come back through a stale pin.
        if self.pinned.is_some_and(|page| !self.pages.contains(&page)) {
            self.pinned = None;
        }
        self.weather_city = util::truncate_chars(self.weather_city.trim(), MAX_WEATHER_CITY_CHARS);
        let mut seen: Vec<String> = Vec::new();
        self.devices.retain_mut(|device| {
            device.token = device.token.trim().to_string();
            device.name = device.name.trim().to_string();
            device.ip = device.ip.trim().to_string();
            if device.token.is_empty() || seen.contains(&device.token) {
                return false;
            }
            seen.push(device.token.clone());
            true
        });
    }

    /// Strip the per-screen bearer tokens from a settings copy before it is
    /// serialized to a webview or the local HTTP API. Only snapshot copies are
    /// redacted; `AppState::settings` and the settings file keep the tokens so
    /// paired screens keep working after a restart (LOGIC-09).
    pub fn redact_tokens(&mut self) {
        for device in &mut self.devices {
            device.token.clear();
        }
    }

    /// A screen record by the name it probes with, if it has paired before.
    pub fn device_mut_by_name(&mut self, name: &str) -> Option<&mut DisplayDevice> {
        self.devices
            .iter_mut()
            .find(|device| !name.is_empty() && device.name == name)
    }

    /// Adopt the single token screens used before per-screen pairing as one
    /// unnamed device, so a screen that already paired keeps working across the
    /// upgrade. Returns whether anything changed.
    pub fn adopt_legacy_token(&mut self, id: String) -> bool {
        if !self.devices.is_empty() || self.token.is_empty() {
            return false;
        }
        let token = std::mem::take(&mut self.token);
        self.devices
            .push(DisplayDevice::new(id, String::new(), String::new(), token));
        true
    }
}

/// One paired screen as the settings page lists it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayDeviceStatus {
    pub id: String,
    pub name: String,
    pub ip: String,
    pub paired_at: String,
    pub last_poll_at: Option<String>,
}

/// Runtime state of the display bridge, reported next to the settings so the
/// UI can show the address to pair with, the paired screens and whether one is
/// polling.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayStatus {
    pub enabled: bool,
    pub running: bool,
    pub port: u16,
    /// LAN address a display should connect to, present once the feed runs.
    pub lan_ip: Option<String>,
    pub error: Option<String>,
    pub last_poll_at: Option<String>,
    /// Screens allowed to read the feed.
    pub devices: Vec<DisplayDeviceStatus>,
    /// Seconds left on the pairing window, when the user opened one.
    pub pairing_opens_in_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub port: u16,
    pub approval_mode: ApprovalMode,
    pub notifications: bool,
    #[serde(default = "default_true")]
    pub completion_notifications: bool,
    #[serde(default = "default_true")]
    pub subagent_completion_notifications: bool,
    pub sound: bool,
    pub launch_at_login: bool,
    pub demo_mode: bool,
    pub retention_days: u32,
    #[serde(default = "default_true")]
    pub widget_enabled: bool,
    #[serde(default)]
    pub read_only: bool,
    /// Legacy v0.5.3 setting, migrated into `widget_enabled` on load.
    #[serde(default, skip_serializing)]
    pub tray_only: bool,
    /// Hardware status display; settings files from before it existed load the
    /// disabled default.
    #[serde(default)]
    pub display: DisplaySettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            port: 47823,
            approval_mode: ApprovalMode::Ask,
            notifications: true,
            completion_notifications: true,
            subagent_completion_notifications: true,
            sound: false,
            launch_at_login: false,
            demo_mode: false,
            retention_days: 30,
            widget_enabled: true,
            read_only: false,
            tray_only: false,
            display: DisplaySettings::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub version: String,
    pub uptime_sec: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardSnapshot {
    pub agents: Vec<Agent>,
    pub events: Vec<DeckEvent>,
    pub approvals: Vec<Approval>,
    pub integrations: Vec<Integration>,
    pub settings: Settings,
    pub server: ServerInfo,
    pub zcode_pool: crate::zcode_pool::ZcodePoolSnapshot,
    pub deepseek_pool: crate::deepseek_pool::DeepseekPoolSnapshot,
    pub provider_pools: crate::provider_pool::ProviderPoolsSnapshot,
    pub sync: crate::sync::SyncSnapshot,
    #[serde(default)]
    pub display_status: DisplayStatus,
    pub updated_at: String,
    pub demo: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlAction {
    Stop,
    Pause,
    Resume,
    OpenFolder,
    Focus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    pub agent_id: String,
    pub action: ControlAction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalDecisionKind {
    Approved,
    Denied,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecision {
    pub approval_id: String,
    pub decision: ApprovalDecisionKind,
    pub remember: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlResult {
    pub ok: bool,
    pub message: String,
}

impl ControlResult {
    pub fn ok(message: impl Into<String>) -> Self {
        Self {
            ok: true,
            message: message.into(),
        }
    }

    pub fn err(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            message: message.into(),
        }
    }
}

/// A generic event accepted by the local HTTP ingestion API.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestEvent {
    #[serde(default)]
    pub provider: Option<ProviderId>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub event: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub tokens: Option<TokenUsage>,
    #[serde(default)]
    pub context: Option<ContextUsage>,
    #[serde(default)]
    pub last_result: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub todos: Option<Vec<Todo>>,
    #[serde(default)]
    pub quota: Option<Vec<QuotaWindow>>,
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub progress_pct: Option<u32>,
}

/// Extra raw hook payload preserved for provider-specific handling.
#[derive(Debug, Clone, Default)]
pub struct HookOverlay {
    pub status: Option<AgentStatus>,
    pub activity: Option<String>,
    pub last_tool: Option<String>,
    pub last_result: Option<String>,
    pub error: Option<String>,
    pub model: Option<String>,
    pub name: Option<String>,
    pub cost_usd: Option<f64>,
    pub context: Option<ContextUsage>,
    pub quota: Vec<QuotaWindow>,
    pub tokens: Option<TokenUsage>,
    pub updated_at: Option<String>,
    pub extra: HashMap<String, serde_json::Value>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The gateway reports `APP_VERSION` to the UI and to `/api/health`, and the
    /// updater compares it with the published release. 0.10.9 shipped with this
    /// constant still on 0.10.7 while the manifests said 0.10.9, so the app
    /// claimed to be a version it was not; keep every source in lockstep.
    #[test]
    fn app_version_matches_every_manifest() {
        let tauri = include_str!("../tauri.conf.json");
        assert!(
            tauri.contains(&format!("\"version\": \"{APP_VERSION}\"")),
            "tauri.conf.json does not carry {APP_VERSION}"
        );
        let cargo = include_str!("../Cargo.toml");
        assert!(
            cargo.contains(&format!("version = \"{APP_VERSION}\"")),
            "Cargo.toml does not carry {APP_VERSION}"
        );
        let package = include_str!("../../package.json");
        assert!(
            package.contains(&format!("\"version\": \"{APP_VERSION}\"")),
            "package.json does not carry {APP_VERSION}"
        );
        let demo = include_str!("../../src/demo/demoSnapshot.ts");
        assert!(
            demo.contains(&format!("version: \"{APP_VERSION}\"")),
            "the demo snapshot does not carry {APP_VERSION}"
        );
    }

    #[test]
    fn display_pages_round_trip_through_their_wire_names() {
        for page in DisplayPage::ALL {
            let json = serde_json::to_string(&page).unwrap();
            assert_eq!(json, format!("\"{}\"", page.id()));
            assert_eq!(serde_json::from_str::<DisplayPage>(&json).unwrap(), page);
        }
    }

    #[test]
    fn display_settings_dedupe_pages_and_clamp_port_and_interval() {
        let mut display = DisplaySettings {
            port: 80,
            interval_secs: 0,
            pages: vec![
                DisplayPage::Balance,
                DisplayPage::Tasks,
                DisplayPage::Balance,
            ],
            ..DisplaySettings::default()
        };
        display.sanitize();
        assert_eq!(display.port, DISPLAY_DEFAULT_PORT);
        assert_eq!(display.interval_secs, 2);
        assert_eq!(
            display.pages,
            vec![DisplayPage::Balance, DisplayPage::Tasks]
        );
    }

    #[test]
    fn sanitize_trims_and_caps_the_weather_city() {
        let mut display = DisplaySettings {
            weather_city: "  上海  ".to_string(),
            ..DisplaySettings::default()
        };
        display.sanitize();
        assert_eq!(display.weather_city, "上海");

        // A pasted long name is capped; geocoding later ellipsizes it to the
        // 24 characters a screen can draw.
        display.weather_city = format!("  {}  ", "市".repeat(60));
        display.sanitize();
        assert_eq!(display.weather_city.chars().count(), MAX_WEATHER_CITY_CHARS);
        assert!(display.weather_city.ends_with('…'));
    }

    #[test]
    fn a_pin_does_not_survive_its_page_being_turned_off() {
        let mut display = DisplaySettings::default();
        display.pages = vec![DisplayPage::Clock, DisplayPage::Tasks];
        display.pinned = Some(DisplayPage::Balance);
        display.sanitize();
        assert_eq!(display.pinned, None);
        assert_eq!(display.pages, vec![DisplayPage::Clock, DisplayPage::Tasks]);

        display.pinned = Some(DisplayPage::Tasks);
        display.sanitize();
        assert_eq!(display.pinned, Some(DisplayPage::Tasks));
    }

    #[test]
    fn display_settings_without_a_weather_city_load_empty() {
        let json = serde_json::json!({
            "enabled": true,
            "port": DISPLAY_DEFAULT_PORT,
            "pages": ["clock"],
            "intervalSecs": 5,
            "pinned": null,
        });
        let display: DisplaySettings = serde_json::from_value(json).unwrap();
        assert!(display.weather_city.is_empty());
        assert!(!display.skip_empty_pages);
    }

    #[test]
    fn a_single_legacy_token_becomes_one_unnamed_device() {
        let mut display = DisplaySettings {
            enabled: true,
            token: "k3Jd9QzXm0PqLwVe".to_string(),
            ..DisplaySettings::default()
        };
        assert!(display.adopt_legacy_token("legacy".to_string()));
        assert!(display.token.is_empty());
        assert_eq!(display.devices.len(), 1);
        assert_eq!(display.devices[0].token, "k3Jd9QzXm0PqLwVe");
        assert!(display.devices[0].name.is_empty());
        // Running it again changes nothing.
        assert!(!display.adopt_legacy_token("second".to_string()));
        assert_eq!(display.devices.len(), 1);
    }

    #[test]
    fn sanitize_drops_duplicate_and_empty_device_tokens() {
        let mut display = DisplaySettings::default();
        display.devices = vec![
            DisplayDevice::new(
                "a".into(),
                " screen-a ".into(),
                " 192.168.1.7 ".into(),
                " one ".into(),
            ),
            DisplayDevice::new("b".into(), "screen-b".into(), String::new(), "one".into()),
            DisplayDevice::new("c".into(), "screen-c".into(), String::new(), "   ".into()),
            DisplayDevice::new("d".into(), "screen-d".into(), String::new(), "two".into()),
        ];
        display.sanitize();
        let tokens: Vec<&str> = display.devices.iter().map(|d| d.token.as_str()).collect();
        assert_eq!(tokens, vec!["one", "two"]);
        assert_eq!(display.devices[0].name, "screen-a");
        assert_eq!(display.devices[0].ip, "192.168.1.7");
    }

    #[test]
    fn settings_files_without_display_section_stay_disabled() {
        let mut json = serde_json::to_value(Settings::default()).unwrap();
        json.as_object_mut().unwrap().remove("display");
        let settings: Settings = serde_json::from_value(json).unwrap();
        assert!(!settings.display.enabled);
        assert_eq!(settings.display.pages.len(), DisplayPage::ALL.len());
        assert!(settings.display.token.is_empty());
    }
}
