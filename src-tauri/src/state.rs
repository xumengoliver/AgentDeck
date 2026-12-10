use crate::adapter::{Adapter, ScanContext};
use crate::adapters;
use crate::model::*;
use crate::util;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{oneshot, Mutex};

pub const EVENT_LIMIT: usize = 240;
pub const APPROVAL_LIMIT: usize = 30;

/// Refusal returned by every write entry point while read-only mode is on.
/// Tauri IPC, the local HTTP API and native notification actions all share this
/// wording (and `guard_write`) so a new write path cannot drift to a different
/// message or slip past the check.
pub const READ_ONLY_MESSAGE: &str = "只读模式已开启，请先在设置中关闭只读模式";

/// The standard refusal result for a blocked write.
pub fn read_only_result() -> ControlResult {
    ControlResult::err(READ_ONLY_MESSAGE)
}

/// `Some(result)` when a write must be refused, `None` when it may proceed.
/// Callers pass the current `settings.read_only`; this is the single policy
/// helper behind IPC, HTTP and notification writes.
pub fn guard_write(read_only: bool) -> Option<ControlResult> {
    read_only.then(read_only_result)
}

/// Outcome of applying a user decision to an approval. Produced by
/// `AppState::resolve_approval_guarded`, the one place the read-only policy is
/// enforced for the IPC, HTTP and notification approval writes.
#[derive(Debug)]
pub enum ApprovalWrite {
    ReadOnly,
    NotFound,
    Resolved(Approval),
}

pub type SharedState = Arc<AppCtx>;

pub struct AppCtx {
    pub app: AppHandle,
    pub started: Instant,
    pub inner: Mutex<AppState>,
    pub snapshot_reads: AtomicU64,
    pub http: reqwest::Client,
    pub sync: Mutex<crate::sync::SyncManager>,
    /// Weather cache for the display feed. Runtime only, so snapshots and sync
    /// never carry the last reading.
    pub weather: Mutex<crate::weather::Cache>,
    /// Wakes the display listener whenever its settings may have changed.
    pub display_reload: tokio::sync::watch::Sender<()>,
}

pub struct AppState {
    pub home: PathBuf,
    pub app_home: PathBuf,
    pub settings: Settings,
    pub zcode_pool: crate::zcode_pool::ZcodePool,
    pub deepseek_pool: crate::deepseek_pool::DeepseekPool,
    pub provider_pools: crate::provider_pool::ProviderPools,
    pub adapters: Vec<Box<dyn Adapter>>,
    pub agents: Vec<Agent>,
    pub events: VecDeque<DeckEvent>,
    pub approvals: Vec<Approval>,
    pub waiters: HashMap<String, oneshot::Sender<ApprovalDecisionKind>>,
    pub hook_overlays: HashMap<String, HookOverlay>,
    pub generic_agents: HashMap<String, Agent>,
    pub previous: HashMap<String, Agent>,
    pub integrations: Vec<Integration>,
    pub server_running: bool,
    pub server_port: u16,
    pub server_error: Option<String>,
    pub scan_count: u64,
    pub pending_notifications: Vec<(String, String)>,
    pub notification_approvals: HashMap<i32, String>,
    pub display_running: bool,
    pub display_error: Option<String>,
    pub display_last_poll: Option<String>,
    /// Until when a screen that has never paired may be accepted. Runtime only:
    /// restarting the app closes the window.
    pub display_pairing_until: Option<std::time::Instant>,
}

impl AppCtx {
    pub fn new(app: AppHandle) -> Self {
        let home = util::home_dir();
        let app_home = util::app_home();
        let app_home_for_sync = app_home.clone();
        let http = reqwest::Client::new();
        let state = AppState::new(home, app_home);
        Self {
            app,
            started: Instant::now(),
            inner: Mutex::new(state),
            snapshot_reads: AtomicU64::new(0),
            http: http.clone(),
            sync: Mutex::new(crate::sync::SyncManager::load(app_home_for_sync, http)),
            weather: Mutex::new(crate::weather::Cache::default()),
            display_reload: tokio::sync::watch::channel(()).0,
        }
    }

    pub fn note_snapshot_read(&self) {
        self.snapshot_reads.fetch_add(1, Ordering::Relaxed);
    }

    pub async fn snapshot(&self) -> DashboardSnapshot {
        let sync = self.sync.lock().await.snapshot();
        let inner = self.inner.lock().await;
        let mut snapshot = inner.snapshot(self.started.elapsed().as_secs());
        snapshot.sync = sync;
        snapshot
    }

    /// Reload settings and account pools after applying a remote sync.
    pub async fn reload_from_disk(&self) {
        {
            let mut inner = self.inner.lock().await;
            inner.settings = load_settings(&inner.app_home);
            inner.zcode_pool = crate::zcode_pool::ZcodePool::load(&inner.app_home);
            inner.deepseek_pool = crate::deepseek_pool::DeepseekPool::load(&inner.app_home);
        }
        self.display_reload.send_modify(|_| ());
    }

    pub async fn emit_snapshot(&self) {
        let snapshot = self.snapshot().await;
        let _ = self.app.emit("deck://snapshot", snapshot);
    }

    /// Refresh every enabled Coding Plan account in parallel. The API keys are
    /// held only in the local pool file and never included in a snapshot.
    pub async fn refresh_zcode_pool(&self) {
        let accounts = {
            let mut inner = self.inner.lock().await;
            inner.zcode_pool.begin_refresh()
        };
        if accounts.is_empty() {
            return;
        }
        let results = crate::zcode_pool::refresh_quotas(&self.http, &accounts).await;
        let cards = crate::zcode_pool::refresh_reset_cards(&self.http, &accounts).await;
        let expiries =
            crate::zcode_pool::refresh_subscription_expiries(&self.http, &accounts).await;
        {
            let mut inner = self.inner.lock().await;
            for (id, quota) in results {
                inner.zcode_pool.apply_quota(&id, quota);
            }
            for (id, cards) in cards {
                inner.zcode_pool.apply_reset_cards(&id, cards);
            }
            let mut changed = false;
            for (id, expiry) in expiries {
                if inner.zcode_pool.apply_subscription_expiry(&id, expiry) {
                    changed = true;
                }
            }
            if changed {
                let _ = inner.zcode_pool.save(&inner.app_home);
            }
        }
        self.emit_snapshot().await;
    }

    /// Poll DeepSeek balance for every configured key. Low balances emit one
    /// native notification until the account recovers above its threshold.
    pub async fn refresh_provider_pools(&self) {
        let accounts = {
            let mut inner = self.inner.lock().await;
            inner.provider_pools.begin_refresh()
        };
        if accounts.is_empty() {
            return;
        }
        let results = crate::provider_pool::refresh_balances(&self.http, accounts).await;
        {
            let mut inner = self.inner.lock().await;
            for (id, balance) in results {
                inner.provider_pools.apply_balance(&id, balance);
            }
        }
        self.emit_snapshot().await;
    }

    pub async fn refresh_deepseek_pool(&self) {
        let accounts = {
            let mut inner = self.inner.lock().await;
            inner.deepseek_pool.begin_refresh()
        };
        if accounts.is_empty() {
            return;
        }
        let results = crate::deepseek_pool::refresh_balances(&self.http, &accounts).await;
        let alerts = {
            let mut inner = self.inner.lock().await;
            for (id, balance) in results {
                inner.deepseek_pool.apply_balance(&id, balance);
            }
            inner.deepseek_pool.low_balance_alerts()
        };
        let notifications = {
            let inner = self.inner.lock().await;
            inner.settings.notifications
        };
        if notifications {
            for (label, total, currency) in alerts {
                self.notify_native(
                    None,
                    "DeepSeek 余额不足",
                    &format!("{label} 剩余 {currency} {total:.2}，请及时充值"),
                    false,
                );
            }
        }
        self.emit_snapshot().await;
    }

    pub async fn scan_and_emit(&self) -> DashboardSnapshot {
        let (snapshot, notifications) = {
            let mut inner = self.inner.lock().await;
            inner.scan();
            let enabled = inner.settings.notifications;
            let notifications: Vec<(String, String)> = if enabled {
                std::mem::take(&mut inner.pending_notifications)
            } else {
                Vec::new()
            };
            (
                inner.snapshot(self.started.elapsed().as_secs()),
                notifications,
            )
        };
        let _ = self.app.emit("deck://snapshot", snapshot.clone());
        for (title, body) in notifications {
            self.notify_native(None, &title, &body, false);
        }
        snapshot
    }

    /// Show a native system notification. `notification_id` is used to map
    /// action buttons back to an approval request.
    pub fn notify_native(
        &self,
        notification_id: Option<i32>,
        title: &str,
        body: &str,
        approval_actions: bool,
    ) {
        let mut builder = self
            .app
            .notification()
            .builder()
            .title(title.to_string())
            .body(body.to_string());
        if let Some(id) = notification_id {
            builder = builder.id(id);
        }
        if approval_actions {
            builder = builder.action_type_id("agentdeck-approval");
        }
        if let Err(error) = builder.show() {
            tracing::warn!("failed to show native notification: {error}");
        }
    }

    pub async fn notify_approval(&self, approval: &Approval) {
        let enabled = { self.inner.lock().await.settings.notifications };
        if !enabled {
            return;
        }
        let notification_id = notification_id_for(&approval.id);
        {
            let mut inner = self.inner.lock().await;
            inner
                .notification_approvals
                .insert(notification_id, approval.id.clone());
        }
        let title = format!("需要审批 · {}", approval.tool);
        let body = util::truncate_chars(&approval.command, 180);
        self.notify_native(Some(notification_id), &title, &body, true);
    }

    /// Resolve an approval from a notification action, if the notification
    /// still maps to a pending request. Read-only mode is enforced inside
    /// `resolve_approval_guarded`, together with the IPC and HTTP paths.
    pub async fn resolve_approval_from_notification(&self, notification_id: i32, action: &str) {
        let decision = match action {
            "approve" => ApprovalDecisionKind::Approved,
            "deny" => ApprovalDecisionKind::Denied,
            _ => return,
        };
        let approval_id = {
            let inner = self.inner.lock().await;
            inner.notification_approvals.get(&notification_id).cloned()
        };
        let Some(approval_id) = approval_id else {
            return;
        };
        let outcome = {
            let mut inner = self.inner.lock().await;
            inner.resolve_approval_guarded(&approval_id, decision)
        };
        match outcome {
            ApprovalWrite::Resolved(_) => self.emit_snapshot().await,
            ApprovalWrite::ReadOnly => {
                tracing::warn!("只读模式已开启，已忽略通知审批动作：{approval_id}");
            }
            ApprovalWrite::NotFound => {}
        }
    }

    /// Current read-only flag for write paths outside the Tauri commands
    /// (native notification actions), so they can be guarded in the same way.
    pub async fn read_only(&self) -> bool {
        self.inner.lock().await.settings.read_only
    }
}

pub fn notification_id_for(approval_id: &str) -> i32 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    approval_id.hash(&mut hasher);
    let value = hasher.finish() as i32;
    if value == 0 {
        1
    } else {
        value.abs()
    }
}

impl AppState {
    pub fn new(home: PathBuf, app_home: PathBuf) -> Self {
        let settings = load_settings(&app_home);
        let install_ctx = crate::adapter::InstallContext::new(
            home.clone(),
            app_home.clone(),
            settings.port,
            settings.clone(),
        );
        crate::integrations::sync_ports(&install_ctx);
        let mut integrations = Vec::new();
        for provider in [
            ProviderId::Claude,
            ProviderId::Codex,
            ProviderId::Dsh,
            ProviderId::Opencode,
            ProviderId::Zcode,
            ProviderId::Gemini,
            ProviderId::Cursor,
        ] {
            integrations.push(Integration::build(
                provider,
                IntegrationStatus::NotInstalled,
            ));
        }
        integrations.push(Integration::build(
            ProviderId::Generic,
            IntegrationStatus::Connected,
        ));
        Self {
            home,
            app_home: app_home.clone(),
            settings: settings.clone(),
            zcode_pool: crate::zcode_pool::ZcodePool::load(&app_home),
            deepseek_pool: crate::deepseek_pool::DeepseekPool::load(&app_home),
            provider_pools: crate::provider_pool::ProviderPools::load(&app_home),
            adapters: adapters::default_adapters(),
            agents: Vec::new(),
            events: VecDeque::new(),
            approvals: Vec::new(),
            waiters: HashMap::new(),
            hook_overlays: HashMap::new(),
            generic_agents: HashMap::new(),
            previous: HashMap::new(),
            integrations,
            server_running: false,
            server_port: settings.port,
            server_error: None,
            scan_count: 0,
            pending_notifications: Vec::new(),
            notification_approvals: HashMap::new(),
            display_running: false,
            display_error: None,
            display_last_poll: None,
            display_pairing_until: None,
        }
    }

    pub fn settings_path(&self) -> PathBuf {
        self.app_home.join("settings.json")
    }

    pub fn save_settings(&self) -> Result<(), String> {
        util::write_json(&self.settings_path(), &self.settings)
            .map_err(|error| format!("无法保存设置：{error}"))
    }

    pub fn snapshot(&self, uptime_sec: u64) -> DashboardSnapshot {
        let pool_url = format!("http://127.0.0.1:{}/zcode-pool", self.server_port);
        let agents = self
            .agents
            .iter()
            .cloned()
            .map(|mut agent| {
                // Contract boundary: clamp whatever percentage an adapter, a
                // hook overlay or a future write path left in the state, so
                // no snapshot can carry >100%, negative or NaN values.
                agent.sanitize_usage();
                agent
            })
            .collect();
        let mut settings = self.settings.clone();
        // Bearer tokens stay out of every webview and out of the local HTTP
        // API; the settings file and the live state keep them (LOGIC-09).
        settings.display.redact_tokens();
        DashboardSnapshot {
            agents,
            events: self.events.iter().cloned().collect(),
            approvals: self.approvals.clone(),
            integrations: self.integrations.clone(),
            settings,
            zcode_pool: self
                .zcode_pool
                .snapshot(pool_url, Utc::now().timestamp_millis()),
            deepseek_pool: self.deepseek_pool.snapshot(
                format!("http://127.0.0.1:{}/deepseek-pool", self.server_port),
                Utc::now().timestamp_millis(),
            ),
            provider_pools: self.provider_pools.snapshot(
                &format!("http://127.0.0.1:{}", self.server_port),
                Utc::now().timestamp_millis(),
            ),
            server: ServerInfo {
                running: self.server_running,
                host: "127.0.0.1".to_string(),
                port: self.server_port,
                version: APP_VERSION.to_string(),
                uptime_sec,
            },
            updated_at: util::iso_now(),
            demo: false,
            sync: crate::sync::SyncSnapshot::default(),
            display_status: self.display_status(),
        }
    }

    /// Bridge state for the settings page: whether the LAN feed is up, the
    /// address to pair a display with, and when one last polled.
    fn display_status(&self) -> DisplayStatus {
        let display = &self.settings.display;
        let running = display.enabled && self.display_running;
        DisplayStatus {
            enabled: display.enabled,
            running,
            port: display.port,
            lan_ip: if running {
                crate::display::lan_ip()
            } else {
                None
            },
            error: self.display_error.clone(),
            last_poll_at: self.display_last_poll.clone(),
            devices: display
                .devices
                .iter()
                .map(|device| DisplayDeviceStatus {
                    id: device.id.clone(),
                    name: device.name.clone(),
                    ip: device.ip.clone(),
                    paired_at: device
                        .paired_at
                        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                    last_poll_at: device
                        .last_poll_at
                        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
                })
                .collect(),
            pairing_opens_in_secs: self.display_pairing_until.and_then(|until| {
                until
                    .checked_duration_since(std::time::Instant::now())
                    .map(|left| left.as_secs().max(1))
            }),
        }
    }

    pub fn scan(&mut self) {
        self.scan_count = self.scan_count.saturating_add(1);
        let ctx = ScanContext {
            now: Utc::now(),
            home: self.home.clone(),
            app_home: self.app_home.clone(),
            settings: self.settings.clone(),
        };

        let mut merged: HashMap<String, Agent> = HashMap::new();
        let mut provider_states: Vec<(ProviderId, IntegrationStatus, Option<String>)> = Vec::new();

        for adapter in self.adapters.iter_mut() {
            let provider = adapter.provider();
            let output = adapter.scan(&ctx);
            for mut agent in output.agents {
                if agent.session_id.trim().is_empty() {
                    continue;
                }
                agent.id = util::agent_id(agent.provider, &agent.session_id);
                agent.normalize();
                merged.insert(agent.id.clone(), agent);
            }
            provider_states.push((provider, output.status, output.note));
        }

        for agent in self.generic_agents.values() {
            if !merged.contains_key(&agent.id) {
                let mut agent = agent.clone();
                agent.normalize();
                merged.insert(agent.id.clone(), agent);
            }
        }

        self.apply_scan_results(merged, provider_states);
    }

    /// Publish one scan: expire approvals before applying hook overlays, then
    /// refresh agents, events and integrations. Split out of `scan` so tests
    /// can drive the snapshot pipeline without running every adapter.
    fn apply_scan_results(
        &mut self,
        mut merged: HashMap<String, Agent>,
        provider_states: Vec<(ProviderId, IntegrationStatus, Option<String>)>,
    ) {
        // Expire first so an expired approval downgrades its hook overlay
        // before overlays are applied: the same snapshot must never show
        // "待审批" on the agent while the approval page says "已过期"
        // (LOGIC-03).
        self.expire_approvals();

        let overlays = self.hook_overlays.clone();
        for agent in merged.values_mut() {
            apply_overlay(agent, &overlays);
            normalize_parent_id(agent);
        }

        self.agents = merged.into_values().collect();
        self.sort_agents();

        let old = std::mem::take(&mut self.previous);
        let new_events = diff_events(&old, &self.agents);
        let completion_notifications = completion_notifications(&old, &self.agents, &self.settings);
        self.pending_notifications.extend(completion_notifications);
        self.previous = self
            .agents
            .iter()
            .map(|agent| (agent.id.clone(), agent.clone()))
            .collect();
        self.push_events(new_events);

        self.rebuild_integrations(provider_states);
    }

    fn sort_agents(&mut self) {
        self.agents.sort_by(|a, b| {
            status_weight(a.status)
                .cmp(&status_weight(b.status))
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.name.cmp(&b.name))
        });
    }

    fn expire_approvals(&mut self) {
        let now = Utc::now();
        let mut expired: Vec<(String, String, ProviderId, String, String)> = Vec::new();
        for approval in self.approvals.iter_mut() {
            if approval.status != ApprovalStatus::Pending {
                continue;
            }
            let is_expired = approval
                .expires_at
                .as_deref()
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .map(|expires| now > expires.with_timezone(&Utc))
                .unwrap_or(false);
            if is_expired {
                approval.status = ApprovalStatus::Expired;
                expired.push((
                    approval.id.clone(),
                    approval.agent_id.clone(),
                    approval.provider,
                    approval.session_id.clone(),
                    approval.command.clone(),
                ));
            }
        }
        for (approval_id, agent_id, provider, session_id, command) in expired {
            self.waiters.remove(&approval_id);
            self.downgrade_expired_approval_overlay(provider, &session_id);
            self.add_event(
                &agent_id,
                provider,
                EventKind::Approval,
                "审批请求已过期",
                Some(command),
                EventLevel::Warn,
            );
        }
        // Drop very old resolved approvals, keep the list readable.
        if self.approvals.len() > APPROVAL_LIMIT {
            let mut resolved: Vec<usize> = self
                .approvals
                .iter()
                .enumerate()
                .filter(|(_, approval)| approval.status != ApprovalStatus::Pending)
                .map(|(index, _)| index)
                .collect();
            resolved.reverse();
            for index in resolved {
                if self.approvals.len() <= APPROVAL_LIMIT {
                    break;
                }
                self.approvals.remove(index);
            }
        }
    }

    /// Mirror an expired approval into its hook overlay. The Agent card reads
    /// the overlay status for up to ten minutes, so without this downgrade the
    /// card would keep showing "待审批" while the approval page already says
    /// "已过期" (LOGIC-03).
    fn downgrade_expired_approval_overlay(&mut self, provider: ProviderId, session_id: &str) {
        let key = overlay_key(provider, session_id);
        let Some(overlay) = self.hook_overlays.get_mut(&key) else {
            return;
        };
        // A later hook may already have reported newer activity; only clear the
        // state that still points at the expired approval.
        if overlay.status != Some(AgentStatus::Approval) {
            return;
        }
        overlay.status = Some(AgentStatus::Idle);
        overlay.updated_at = Some(util::iso_now());
        overlay.activity = Some("审批已过期，Agent 恢复空闲".to_string());
    }

    fn rebuild_integrations(
        &mut self,
        provider_states: Vec<(ProviderId, IntegrationStatus, Option<String>)>,
    ) {
        let mut integrations = Vec::new();
        for (provider, status, note) in provider_states {
            let mut integration = Integration::build(provider, status);
            integration.note = note;
            integration.sessions = self
                .agents
                .iter()
                .filter(|agent| agent.provider == provider)
                .count() as u32;
            let provider_events: Vec<&DeckEvent> = self
                .events
                .iter()
                .filter(|event| event.provider == provider)
                .collect();
            integration.events = provider_events.len() as u32;
            integration.last_event_at = provider_events.iter().map(|event| event.at.clone()).max();
            integrations.push(integration);
        }

        let mut generic = Integration::build(ProviderId::Generic, IntegrationStatus::Connected);
        generic.sessions = self
            .agents
            .iter()
            .filter(|agent| agent.provider == ProviderId::Generic)
            .count() as u32;
        generic.events = self
            .events
            .iter()
            .filter(|event| event.provider == ProviderId::Generic)
            .count() as u32;
        generic.last_event_at = self
            .events
            .iter()
            .filter(|event| event.provider == ProviderId::Generic)
            .map(|event| event.at.clone())
            .max();
        generic.note = Some(if self.server_running {
            format!(
                "端点已就绪 · POST 127.0.0.1:{}/api/v1/events",
                self.server_port
            )
        } else {
            self.server_error
                .clone()
                .unwrap_or_else(|| "本地网关未启动".to_string())
        });
        integrations.push(generic);
        self.integrations = integrations;
    }

    pub fn add_event(
        &mut self,
        agent_id: &str,
        provider: ProviderId,
        kind: EventKind,
        title: impl Into<String>,
        detail: Option<String>,
        level: EventLevel,
    ) -> String {
        let event = DeckEvent {
            id: uuid::Uuid::now_v7().to_string(),
            agent_id: agent_id.to_string(),
            provider,
            kind,
            title: title.into(),
            detail: detail.map(|value| util::truncate_chars(&value, 360)),
            at: util::iso_now(),
            level,
        };
        let id = event.id.clone();
        self.events.push_front(event);
        while self.events.len() > EVENT_LIMIT {
            self.events.pop_back();
        }
        id
    }

    fn push_events(&mut self, events: Vec<DeckEvent>) {
        for event in events {
            self.events.push_front(event);
        }
        while self.events.len() > EVENT_LIMIT {
            self.events.pop_back();
        }
    }

    pub fn set_integration_note(&mut self, provider: ProviderId, note: String) {
        if let Some(integration) = self
            .integrations
            .iter_mut()
            .find(|item| item.id == provider)
        {
            integration.note = Some(note);
        }
    }

    pub fn create_approval(
        &mut self,
        provider: ProviderId,
        session_id: &str,
        tool: String,
        command: String,
        reason: Option<String>,
        cwd: String,
    ) -> (Approval, oneshot::Receiver<ApprovalDecisionKind>) {
        let (sender, receiver) = oneshot::channel();
        let id = uuid::Uuid::now_v7().to_string();
        let now = Utc::now();
        let approval = Approval {
            id: id.clone(),
            agent_id: util::agent_id(provider, session_id),
            provider,
            session_id: session_id.to_string(),
            tool,
            command: command.clone(),
            reason,
            risk: assess_risk(&command),
            cwd,
            created_at: util::iso_from(now),
            expires_at: Some(util::iso_from(now + ChronoDuration::seconds(60))),
            status: ApprovalStatus::Pending,
        };
        self.waiters.insert(id.clone(), sender);
        self.approvals.push(approval.clone());
        let overlay = self
            .hook_overlays
            .entry(overlay_key(provider, session_id))
            .or_default();
        overlay.status = Some(AgentStatus::Approval);
        overlay.updated_at = Some(util::iso_now());
        overlay.activity = Some(format!("等待审批：{}", util::truncate_chars(&command, 80)));
        (approval, receiver)
    }

    /// Resolve an approval on behalf of the user, enforcing read-only mode right
    /// here so the Tauri IPC command, the local HTTP endpoint and the native
    /// notification actions all share one guard (LOGIC-02). `resolve_approval`
    /// itself is private so no unguarded path can call it.
    pub fn resolve_approval_guarded(
        &mut self,
        approval_id: &str,
        decision: ApprovalDecisionKind,
    ) -> ApprovalWrite {
        if guard_write(self.settings.read_only).is_some() {
            return ApprovalWrite::ReadOnly;
        }
        match self.resolve_approval(approval_id, decision) {
            Some(approval) => ApprovalWrite::Resolved(approval),
            None => ApprovalWrite::NotFound,
        }
    }

    fn resolve_approval(
        &mut self,
        approval_id: &str,
        decision: ApprovalDecisionKind,
    ) -> Option<Approval> {
        let approval = self
            .approvals
            .iter_mut()
            .find(|approval| approval.id == approval_id)?;
        if approval.status != ApprovalStatus::Pending {
            return Some(approval.clone());
        }
        approval.status = match decision {
            ApprovalDecisionKind::Approved => ApprovalStatus::Approved,
            ApprovalDecisionKind::Denied => ApprovalStatus::Denied,
        };
        let approval = approval.clone();
        self.notification_approvals
            .retain(|_, id| id != approval_id);
        if let Some(sender) = self.waiters.remove(approval_id) {
            let _ = sender.send(decision);
        }
        let overlay = self
            .hook_overlays
            .entry(overlay_key(approval.provider, &approval.session_id))
            .or_default();
        overlay.status = Some(match decision {
            ApprovalDecisionKind::Approved => AgentStatus::Working,
            ApprovalDecisionKind::Denied => AgentStatus::Paused,
        });
        overlay.updated_at = Some(util::iso_now());
        overlay.activity = Some(match decision {
            ApprovalDecisionKind::Approved => "审批通过，继续执行".to_string(),
            ApprovalDecisionKind::Denied => "审批被拒绝，已暂停".to_string(),
        });
        let (title, level) = match decision {
            ApprovalDecisionKind::Approved => ("审批通过", EventLevel::Success),
            ApprovalDecisionKind::Denied => ("审批已拒绝", EventLevel::Warn),
        };
        self.add_event(
            &approval.agent_id,
            approval.provider,
            EventKind::Approval,
            title,
            Some(format!("{} · {}", approval.tool, approval.command)),
            level,
        );
        Some(approval)
    }

    pub fn update_overlay(
        &mut self,
        provider: ProviderId,
        session_id: &str,
        f: impl FnOnce(&mut HookOverlay),
    ) {
        let overlay = self
            .hook_overlays
            .entry(overlay_key(provider, session_id))
            .or_default();
        f(overlay);
        overlay.updated_at = Some(util::iso_now());
    }

    pub fn ingest_generic(&mut self, event: IngestEvent) -> (String, ProviderId) {
        let provider = event.provider.unwrap_or(ProviderId::Generic);
        let session_id = event
            .session_id
            .clone()
            .unwrap_or_else(|| "main".to_string());
        let id = util::agent_id(provider, &session_id);
        let now = util::iso_now();
        let project_path = event
            .cwd
            .clone()
            .or_else(|| event.project.clone())
            .unwrap_or_default();
        let project = event
            .project
            .clone()
            .unwrap_or_else(|| util::project_name(&project_path));
        let status = event
            .status
            .as_deref()
            .and_then(status_from_str)
            .unwrap_or(AgentStatus::Working);
        let agent = self
            .generic_agents
            .entry(id.clone())
            .or_insert_with(|| Agent {
                id: id.clone(),
                provider,
                session_id: session_id.clone(),
                name: event.title.clone().unwrap_or_else(|| project.clone()),
                status,
                activity: event
                    .title
                    .clone()
                    .or_else(|| event.detail.clone())
                    .unwrap_or_else(|| "收到事件".to_string()),
                project: project.clone(),
                project_path: project_path.clone(),
                model: event.model.clone().unwrap_or_else(|| "unknown".to_string()),
                started_at: now.clone(),
                updated_at: now.clone(),
                tokens: TokenUsage::default(),
                context: ContextUsage::default(),
                cost_usd: None,
                quota: Vec::new(),
                todos: Vec::new(),
                progress_pct: 0,
                tool_calls: 0,
                last_tool: None,
                last_result: None,
                pid: event.pid,
                source: AgentSource::Live,
                capabilities: AgentCapabilities {
                    open_folder: true,
                    ..Default::default()
                },
                muted: false,
                error: None,
                transcript_path: None,
                resume_command: None,
                parent_id: None,
                is_subagent: false,
            });
        agent.status = status;
        agent.updated_at = now.clone();
        if let Some(tokens) = event.tokens {
            agent.tokens = tokens;
        }
        if let Some(context) = event.context {
            agent.context = context;
        }
        if let Some(quota) = event.quota {
            agent.quota = quota;
        }
        if let Some(todos) = event.todos {
            agent.todos = todos;
            agent.progress_pct = Agent::progress_from_todos(&agent.todos);
        }
        if let Some(progress) = event.progress_pct {
            agent.progress_pct = progress.min(100);
        }
        if let Some(result) = event.last_result.clone() {
            agent.last_result = Some(result);
        }
        if let Some(error) = event.error.clone() {
            agent.error = Some(error);
            agent.status = AgentStatus::Error;
        }
        if let Some(cost) = event.cost_usd {
            agent.cost_usd = Some(cost);
        }
        if let Some(model) = event.model.clone() {
            agent.model = model;
        }
        if let Some(pid) = event.pid {
            agent.pid = Some(pid);
        }
        if let Some(title) = event.title.clone() {
            agent.activity = title;
        } else if let Some(detail) = event.detail.clone() {
            agent.activity = detail;
        }
        if let Some(tool) = event.event.as_deref() {
            if matches!(tool, "tool" | "tool_use" | "tool_call") {
                agent.last_tool = event.title.clone();
                agent.tool_calls = agent.tool_calls.saturating_add(1);
            }
        }
        agent.name = if agent.name.trim().is_empty() {
            project
        } else {
            agent.name.clone()
        };
        agent.normalize();

        if let Some(title) = event.title.clone().or_else(|| event.event.clone()) {
            let kind = match event.event.as_deref() {
                Some("tool") | Some("tool_use") | Some("tool_call") => EventKind::Tool,
                Some("result") | Some("done") | Some("completed") => EventKind::Result,
                Some("error") | Some("failed") => EventKind::Error,
                Some("approval") => EventKind::Approval,
                Some("quota") => EventKind::Quota,
                Some("todo") | Some("task") => EventKind::Todo,
                Some("status") => EventKind::Status,
                _ => EventKind::Message,
            };
            let level = match kind {
                EventKind::Error => EventLevel::Error,
                EventKind::Approval => EventLevel::Warn,
                EventKind::Result => EventLevel::Success,
                _ => EventLevel::Info,
            };
            self.add_event(
                &id,
                provider,
                kind,
                title,
                event.detail.clone().or_else(|| event.last_result.clone()),
                level,
            );
        }
        (id, provider)
    }
}

/// Adapters know parent sessions by raw session id. The UI groups by the
/// stable `provider:session` agent id, so normalize once here.
fn normalize_parent_id(agent: &mut Agent) {
    let Some(parent) = agent.parent_id.clone() else {
        agent.is_subagent = false;
        return;
    };
    let parent = parent.trim();
    if parent.is_empty() {
        agent.parent_id = None;
        agent.is_subagent = false;
        return;
    }
    let prefix = format!("{}:", agent.provider.as_str());
    let full_id = if parent.starts_with(&prefix) {
        parent.to_string()
    } else {
        util::agent_id(agent.provider, parent)
    };
    if full_id == agent.id {
        agent.parent_id = None;
        agent.is_subagent = false;
    } else {
        agent.parent_id = Some(full_id);
    }
}

pub fn load_settings(app_home: &PathBuf) -> Settings {
    let path = app_home.join("settings.json");
    let mut settings: Settings = util::read_json(&path).unwrap_or_default();
    if settings.port < 1024 {
        settings.port = Settings::default().port;
    }
    if settings.retention_days == 0 {
        settings.retention_days = 30;
    }
    settings.display.sanitize();
    if settings
        .display
        .adopt_legacy_token(crate::display::new_token())
    {
        let _ = util::write_json(&path, &settings);
    }
    if settings.tray_only {
        // v0.5.3 and older used "trayOnly" to hide the floating widget.
        settings.widget_enabled = false;
        settings.tray_only = false;
        let _ = util::write_json(&path, &settings);
    }
    settings
}

pub fn overlay_key(provider: ProviderId, session_id: &str) -> String {
    format!("{}:{}", provider.as_str(), session_id)
}

fn status_weight(status: AgentStatus) -> u8 {
    match status {
        AgentStatus::Approval => 0,
        AgentStatus::Error => 1,
        AgentStatus::Working => 2,
        AgentStatus::Waiting => 3,
        AgentStatus::Paused => 4,
        AgentStatus::Idle => 5,
        AgentStatus::Offline => 6,
    }
}

pub fn status_from_str(value: &str) -> Option<AgentStatus> {
    match value.trim().to_lowercase().as_str() {
        "working" | "running" | "busy" | "active" | "in_progress" => Some(AgentStatus::Working),
        "approval" | "waiting_approval" | "needs_approval" | "permission" => {
            Some(AgentStatus::Approval)
        }
        "waiting" | "input" | "needs_input" => Some(AgentStatus::Waiting),
        "idle" | "done" | "completed" | "finished" => Some(AgentStatus::Idle),
        "error" | "failed" | "failure" => Some(AgentStatus::Error),
        "paused" | "stopped" => Some(AgentStatus::Paused),
        "offline" | "ended" | "exited" => Some(AgentStatus::Offline),
        _ => None,
    }
}

fn apply_overlay(agent: &mut Agent, overlays: &HashMap<String, HookOverlay>) {
    let Some(overlay) = overlays.get(&overlay_key(agent.provider, &agent.session_id)) else {
        return;
    };
    let fresh = overlay
        .updated_at
        .as_deref()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|updated| Utc::now() - updated.with_timezone(&Utc) < ChronoDuration::minutes(10))
        .unwrap_or(false);
    if !fresh {
        return;
    }
    if let Some(status) = overlay.status {
        if agent.status != AgentStatus::Offline || status == AgentStatus::Offline {
            agent.status = status;
        }
    }
    if let Some(activity) = &overlay.activity {
        agent.activity = activity.clone();
    }
    if let Some(last_tool) = &overlay.last_tool {
        agent.last_tool = Some(last_tool.clone());
    }
    if let Some(last_result) = &overlay.last_result {
        agent.last_result = Some(last_result.clone());
    }
    if let Some(error) = &overlay.error {
        agent.error = Some(error.clone());
    }
    if let Some(model) = &overlay.model {
        agent.model = model.clone();
    }
    if let Some(name) = &overlay.name {
        if !name.trim().is_empty() {
            agent.name = name.clone();
        }
    }
    if let Some(cost) = overlay.cost_usd {
        agent.cost_usd = Some(cost);
    }
    if let Some(context) = &overlay.context {
        agent.context = context.clone();
    }
    if let Some(tokens) = &overlay.tokens {
        agent.tokens = tokens.clone();
    }
    if !overlay.quota.is_empty() {
        agent.quota = overlay.quota.clone();
    }
    if let Some(updated_at) = &overlay.updated_at {
        if updated_at > &agent.updated_at {
            agent.updated_at = updated_at.clone();
        }
    }
    if let Some(todos) = overlay
        .extra
        .get("todos")
        .and_then(|value| value.as_array())
    {
        let mapped: Vec<Todo> = todos
            .iter()
            .filter_map(|todo| {
                Some(Todo {
                    id: todo.get("id")?.as_str()?.to_string(),
                    text: todo.get("text")?.as_str()?.to_string(),
                    status: match todo.get("status")?.as_str()? {
                        "completed" => TodoStatus::Completed,
                        "in_progress" => TodoStatus::InProgress,
                        _ => TodoStatus::Pending,
                    },
                })
            })
            .collect();
        if !mapped.is_empty() {
            agent.todos = mapped;
        }
    }
    // Overlays are applied after `Agent::normalize`, so clamp the percentages
    // they just copied: a hook cannot push the UI above 100% (LOGIC-08).
    agent.sanitize_usage();
    agent.progress_pct = Agent::progress_from_todos(&agent.todos);
}

fn diff_events(old: &HashMap<String, Agent>, current: &[Agent]) -> Vec<DeckEvent> {
    let mut events = Vec::new();
    let now = util::iso_now();
    for agent in current {
        let Some(previous) = old.get(&agent.id) else {
            events.push(make_event(
                agent,
                EventKind::Status,
                format!("接入会话 · {}", agent.name),
                Some(format!(
                    "{} · {}{}",
                    agent.provider.display_name(),
                    agent.project,
                    if agent.pid.is_some() {
                        format!(" · PID {}", agent.pid.unwrap_or_default())
                    } else {
                        String::new()
                    }
                )),
                EventLevel::Info,
                &now,
            ));
            continue;
        };
        if previous.status != agent.status {
            let (title, level) = match agent.status {
                AgentStatus::Working => ("恢复执行".to_string(), EventLevel::Info),
                AgentStatus::Approval => ("等待审批".to_string(), EventLevel::Warn),
                AgentStatus::Waiting => ("等待输入".to_string(), EventLevel::Warn),
                AgentStatus::Error => ("出现异常".to_string(), EventLevel::Error),
                AgentStatus::Idle => ("任务完成，会话空闲".to_string(), EventLevel::Success),
                AgentStatus::Paused => ("已暂停".to_string(), EventLevel::Warn),
                AgentStatus::Offline => ("会话已离线".to_string(), EventLevel::Info),
            };
            events.push(make_event(
                agent,
                EventKind::Status,
                title,
                agent.error.clone().or_else(|| Some(agent.activity.clone())),
                level,
                &now,
            ));
        }
        if agent.tool_calls > previous.tool_calls || agent.last_tool != previous.last_tool {
            if let Some(tool) = &agent.last_tool {
                events.push(make_event(
                    agent,
                    EventKind::Tool,
                    format!("工具调用 · {tool}"),
                    Some(agent.activity.clone()),
                    EventLevel::Info,
                    &now,
                ));
            }
        }
        let previous_done = previous
            .todos
            .iter()
            .filter(|todo| todo.status == TodoStatus::Completed)
            .count();
        let current_done = agent
            .todos
            .iter()
            .filter(|todo| todo.status == TodoStatus::Completed)
            .count();
        if current_done > previous_done {
            if let Some(done) = agent
                .todos
                .iter()
                .find(|todo| todo.status == TodoStatus::Completed)
            {
                events.push(make_event(
                    agent,
                    EventKind::Todo,
                    format!("任务完成 · {}", done.text),
                    Some(format!("{}/{} 项已完成", current_done, agent.todos.len())),
                    EventLevel::Success,
                    &now,
                ));
            }
        }
        if agent.last_result != previous.last_result {
            if let Some(result) = &agent.last_result {
                events.push(make_event(
                    agent,
                    EventKind::Result,
                    "产生新的任务结果".to_string(),
                    Some(result.clone()),
                    EventLevel::Success,
                    &now,
                ));
            }
        }
        if agent.error != previous.error {
            if let Some(error) = &agent.error {
                events.push(make_event(
                    agent,
                    EventKind::Error,
                    "Agent 报错".to_string(),
                    Some(error.clone()),
                    EventLevel::Error,
                    &now,
                ));
            }
        }
        for quota in &agent.quota {
            if quota.used_pct < 90.0 {
                continue;
            }
            let previous_pct = previous
                .quota
                .iter()
                .find(|old| old.id == quota.id)
                .map(|old| old.used_pct)
                .unwrap_or(0.0);
            if previous_pct < 90.0 {
                events.push(make_event(
                    agent,
                    EventKind::Quota,
                    format!("额度告警 · {} {:.0}%", quota.label, quota.used_pct),
                    quota.detail.clone().or_else(|| quota.resets_at.clone()),
                    EventLevel::Warn,
                    &now,
                ));
            }
        }
    }
    events.sort_by(|a, b| a.at.cmp(&b.at));
    events
}

fn completion_notifications(
    old: &HashMap<String, Agent>,
    current: &[Agent],
    settings: &Settings,
) -> Vec<(String, String)> {
    if !settings.notifications {
        return Vec::new();
    }
    let mut notifications = Vec::new();
    for agent in current {
        if agent.status != AgentStatus::Idle {
            continue;
        }
        let Some(previous) = old.get(&agent.id) else {
            continue;
        };
        if previous.status == AgentStatus::Idle || previous.status == AgentStatus::Offline {
            continue;
        }
        if agent.is_subagent && !settings.subagent_completion_notifications {
            continue;
        }
        if !agent.is_subagent && !settings.completion_notifications {
            continue;
        }
        let remaining = if agent.is_subagent {
            let parent_id = agent.parent_id.as_deref();
            current
                .iter()
                .filter(|item| {
                    item.is_subagent
                        && item.id != agent.id
                        && item.parent_id.as_deref() == parent_id
                        && !matches!(
                            item.status,
                            AgentStatus::Idle | AgentStatus::Offline | AgentStatus::Error
                        )
                })
                .count()
        } else {
            current
                .iter()
                .filter(|item| {
                    item.is_subagent
                        && item.parent_id.as_deref() == Some(agent.id.as_str())
                        && !matches!(
                            item.status,
                            AgentStatus::Idle | AgentStatus::Offline | AgentStatus::Error
                        )
                })
                .count()
        };
        let task = if agent.name.trim().is_empty() {
            agent.activity.trim()
        } else {
            agent.name.trim()
        };
        let task = if task.is_empty() {
            agent.session_id.as_str()
        } else {
            task
        };
        let parent_name = agent
            .parent_id
            .as_deref()
            .and_then(|parent_id| current.iter().find(|item| item.id == parent_id))
            .map(|parent| parent.name.as_str())
            .unwrap_or("");
        let waiting = if remaining > 0 {
            format!("还有 {remaining} 个子 Agent 未完成")
        } else if agent.is_subagent {
            "所有子 Agent 已完成".to_string()
        } else {
            "没有待完成子 Agent".to_string()
        };
        let title = if agent.is_subagent {
            format!("子 Agent 完成 · {task}")
        } else {
            format!("主 Agent 完成 · {task}")
        };
        let body = if agent.is_subagent && !parent_name.is_empty() {
            format!(
                "{} · {} · {} · 主 Agent「{}」",
                waiting,
                agent.provider.display_name(),
                agent.project,
                parent_name
            )
        } else {
            format!(
                "{} · {} · {}",
                waiting,
                agent.provider.display_name(),
                agent.project
            )
        };
        notifications.push((title, body));
    }
    notifications
}

fn make_event(
    agent: &Agent,
    kind: EventKind,
    title: String,
    detail: Option<String>,
    level: EventLevel,
    at: &str,
) -> DeckEvent {
    DeckEvent {
        id: uuid::Uuid::now_v7().to_string(),
        agent_id: agent.id.clone(),
        provider: agent.provider,
        kind,
        title,
        detail: detail.map(|value| util::truncate_chars(&value, 320)),
        at: at.to_string(),
        level,
    }
}

pub fn assess_risk(command: &str) -> ApprovalRisk {
    let lower = command.to_lowercase();
    let high_markers = [
        "rm -rf",
        "sudo ",
        "git push --force",
        "git reset --hard",
        "drop table",
        "truncate table",
        "mkfs",
        "dd if=",
        "chmod 777",
        "> /dev/",
        "shutdown",
        "reboot",
        "| sh",
        "| bash",
    ];
    if high_markers.iter().any(|marker| lower.contains(marker)) {
        return ApprovalRisk::High;
    }
    let medium_markers = [
        "write",
        "edit",
        "multi_edit",
        "notebook",
        "curl ",
        "wget ",
        "npm install",
        "pnpm add",
        "pip install",
        "git ",
    ];
    if medium_markers.iter().any(|marker| lower.contains(marker)) {
        return ApprovalRisk::Medium;
    }
    ApprovalRisk::Low
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn risk_detection_catches_destructive_commands() {
        assert_eq!(assess_risk("rm -rf ./dist"), ApprovalRisk::High);
        assert_eq!(assess_risk("npm install lodash"), ApprovalRisk::Medium);
        assert_eq!(assess_risk("ls -la"), ApprovalRisk::Low);
    }

    #[test]
    fn status_parser_supports_common_aliases() {
        assert_eq!(status_from_str("busy"), Some(AgentStatus::Working));
        assert_eq!(status_from_str("done"), Some(AgentStatus::Idle));
        assert_eq!(status_from_str("failed"), Some(AgentStatus::Error));
        assert_eq!(status_from_str("nonsense"), None);
    }

    #[test]
    fn normalizes_parent_session_ids_to_agent_ids() {
        let mut child = Agent {
            id: "claude:child".to_string(),
            provider: ProviderId::Claude,
            session_id: "child".to_string(),
            name: "child".to_string(),
            status: AgentStatus::Working,
            activity: String::new(),
            project: "demo".to_string(),
            project_path: String::new(),
            model: String::new(),
            started_at: util::iso_now(),
            updated_at: util::iso_now(),
            tokens: TokenUsage::default(),
            context: ContextUsage::default(),
            cost_usd: None,
            quota: Vec::new(),
            todos: Vec::new(),
            progress_pct: 0,
            tool_calls: 0,
            last_tool: None,
            last_result: None,
            pid: None,
            source: AgentSource::Live,
            capabilities: AgentCapabilities::default(),
            muted: false,
            error: None,
            transcript_path: None,
            resume_command: None,
            parent_id: Some("parent".to_string()),
            is_subagent: true,
        };
        normalize_parent_id(&mut child);
        assert_eq!(child.parent_id.as_deref(), Some("claude:parent"));
        assert!(child.is_subagent);
        child.parent_id = Some("claude:parent".to_string());
        normalize_parent_id(&mut child);
        assert_eq!(child.parent_id.as_deref(), Some("claude:parent"));
    }

    fn notify_agent(id: &str, name: &str, status: AgentStatus, parent: Option<&str>) -> Agent {
        Agent {
            id: id.to_string(),
            provider: ProviderId::Claude,
            session_id: id.to_string(),
            name: name.to_string(),
            status,
            activity: "执行任务".to_string(),
            project: "demo".to_string(),
            project_path: String::new(),
            model: "claude-sonnet-5".to_string(),
            started_at: util::iso_now(),
            updated_at: util::iso_now(),
            tokens: TokenUsage::default(),
            context: ContextUsage::default(),
            cost_usd: None,
            quota: Vec::new(),
            todos: Vec::new(),
            progress_pct: 0,
            tool_calls: 0,
            last_tool: None,
            last_result: None,
            pid: None,
            source: AgentSource::Live,
            capabilities: AgentCapabilities::default(),
            muted: false,
            error: None,
            transcript_path: None,
            resume_command: None,
            parent_id: parent.map(str::to_string),
            is_subagent: parent.is_some(),
        }
    }

    #[test]
    fn completion_notifications_name_main_subagent_and_remaining_siblings() {
        let settings = Settings::default();
        let parent = notify_agent("parent", "主任务", AgentStatus::Idle, None);
        let child = notify_agent("child", "子任务", AgentStatus::Idle, Some("parent"));
        let sibling = notify_agent(
            "sibling",
            "另一个子任务",
            AgentStatus::Working,
            Some("parent"),
        );
        let old = HashMap::from([
            (
                "parent".to_string(),
                notify_agent("parent", "主任务", AgentStatus::Working, None),
            ),
            (
                "child".to_string(),
                notify_agent("child", "子任务", AgentStatus::Working, Some("parent")),
            ),
            (
                "sibling".to_string(),
                notify_agent(
                    "sibling",
                    "另一个子任务",
                    AgentStatus::Working,
                    Some("parent"),
                ),
            ),
        ]);
        let mut working_parent = parent.clone();
        working_parent.status = AgentStatus::Working;
        let notifications =
            completion_notifications(&old, &[working_parent, child, sibling], &settings);
        assert_eq!(notifications.len(), 1);
        assert!(notifications[0].0.contains("子 Agent 完成"));
        assert!(notifications[0].1.contains("还有 1 个子 Agent"));

        let notifications = completion_notifications(&old, &[parent], &settings);
        assert_eq!(notifications.len(), 1);
        assert!(notifications[0].0.contains("主 Agent 完成"));
        assert!(notifications[0].1.contains("没有待完成子 Agent"));
    }

    #[test]
    fn generic_ingest_creates_agent_and_event() {
        let temp = std::env::temp_dir().join(format!("agentdeck-test-{}", uuid::Uuid::now_v7()));
        let mut state = AppState::new(util::home_dir(), temp.clone());
        let (id, provider) = state.ingest_generic(IngestEvent {
            provider: Some(ProviderId::Generic),
            session_id: Some("job-1".to_string()),
            title: Some("运行测试".to_string()),
            status: Some("working".to_string()),
            project: Some("demo".to_string()),
            ..Default::default()
        });
        assert_eq!(provider, ProviderId::Generic);
        assert!(state.generic_agents.contains_key(&id));
        assert_eq!(state.events.len(), 1);
        let _ = std::fs::remove_dir_all(temp);
    }

    fn test_state() -> (AppState, PathBuf) {
        let temp = std::env::temp_dir().join(format!("agentdeck-test-{}", uuid::Uuid::now_v7()));
        (AppState::new(util::home_dir(), temp.clone()), temp)
    }

    fn ingest_working_agent(state: &mut AppState, provider: ProviderId, session: &str) -> String {
        let (id, _) = state.ingest_generic(IngestEvent {
            provider: Some(provider),
            session_id: Some(session.to_string()),
            title: Some("等待审批".to_string()),
            status: Some("working".to_string()),
            ..Default::default()
        });
        id
    }

    #[test]
    fn guard_write_uses_the_shared_read_only_message() {
        assert!(guard_write(false).is_none());
        let blocked = guard_write(true).expect("read-only must block writes");
        assert!(!blocked.ok);
        assert_eq!(blocked.message, READ_ONLY_MESSAGE);
        assert_eq!(blocked.message, "只读模式已开启，请先在设置中关闭只读模式");
    }

    #[test]
    fn read_only_blocks_approval_writes_at_the_shared_state_guard() {
        let (mut state, temp) = test_state();
        let (approval, _receiver) = state.create_approval(
            ProviderId::Claude,
            "s1",
            "Bash".to_string(),
            "rm -rf /".to_string(),
            None,
            String::new(),
        );
        state.settings.read_only = true;

        match state.resolve_approval_guarded(&approval.id, ApprovalDecisionKind::Approved) {
            ApprovalWrite::ReadOnly => {}
            other => panic!("read-only approval write must be refused, got {other:?}"),
        }
        assert_eq!(state.approvals[0].status, ApprovalStatus::Pending);
        assert!(state
            .hook_overlays
            .get(&overlay_key(ProviderId::Claude, "s1"))
            .is_some_and(|overlay| overlay.status == Some(AgentStatus::Approval)));

        // Turning read-only off restores the normal behaviour.
        state.settings.read_only = false;
        match state.resolve_approval_guarded(&approval.id, ApprovalDecisionKind::Approved) {
            ApprovalWrite::Resolved(resolved) => {
                assert_eq!(resolved.status, ApprovalStatus::Approved)
            }
            other => panic!("approval write should resolve once read-only is off, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn expiring_an_approval_clears_the_agent_status_in_the_same_snapshot() {
        let (mut state, temp) = test_state();
        ingest_working_agent(&mut state, ProviderId::Claude, "waiting-session");
        let (approval, _receiver) = state.create_approval(
            ProviderId::Claude,
            "waiting-session",
            "Bash".to_string(),
            "rm -rf /".to_string(),
            None,
            String::new(),
        );

        // First scan: the pending approval is what the agent card shows.
        let merged = state.generic_agents.clone();
        state.apply_scan_results(merged, Vec::new());
        assert_eq!(state.snapshot(0).agents[0].status, AgentStatus::Approval);

        // Force the approval past its expiry, then publish the next scan.
        state
            .approvals
            .iter_mut()
            .find(|item| item.id == approval.id)
            .expect("approval exists")
            .expires_at = Some(util::iso_from(Utc::now() - ChronoDuration::seconds(1)));
        let merged = state.generic_agents.clone();
        state.apply_scan_results(merged, Vec::new());

        let snapshot = state.snapshot(0);
        assert_eq!(snapshot.approvals[0].status, ApprovalStatus::Expired);
        assert_ne!(snapshot.agents[0].status, AgentStatus::Approval);
        assert_eq!(snapshot.agents[0].status, AgentStatus::Idle);
        assert_eq!(
            state
                .hook_overlays
                .get(&overlay_key(ProviderId::Claude, "waiting-session"))
                .and_then(|overlay| overlay.status),
            Some(AgentStatus::Idle)
        );
        assert!(state
            .events
            .iter()
            .any(|event| event.title == "审批请求已过期"));
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn snapshot_clamps_out_of_range_percentages() {
        let (mut state, temp) = test_state();
        ingest_working_agent(&mut state, ProviderId::Generic, "clamp-session");
        // A hook overlay that reported 250% context and a negative quota.
        state.update_overlay(ProviderId::Generic, "clamp-session", |overlay| {
            overlay.context = Some(ContextUsage {
                used_pct: 250.0,
                used_tokens: 250,
                window: 100,
            });
            overlay.quota = vec![QuotaWindow {
                id: "5h".to_string(),
                label: "5 小时窗口".to_string(),
                used_pct: -20.0,
                resets_at: None,
                detail: None,
                kind: QuotaKind::Session,
            }];
        });
        let merged = state.generic_agents.clone();
        state.apply_scan_results(merged, Vec::new());

        let snapshot = state.snapshot(0);
        let agent = &snapshot.agents[0];
        assert_eq!(agent.context.used_pct, 100.0);
        assert_eq!(agent.quota[0].used_pct, 0.0);

        // The snapshot boundary also clamps state written directly.
        let mut forged = snapshot.agents[0].clone();
        forged.context.used_pct = 250.0;
        forged.quota[0].used_pct = 250.0;
        state.agents = vec![forged];
        let snapshot = state.snapshot(0);
        assert!(snapshot.agents[0].context.used_pct <= 100.0);
        assert!(snapshot.agents[0].quota[0].used_pct <= 100.0);
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn snapshot_redacts_display_tokens_but_the_settings_file_keeps_them() {
        let (mut state, temp) = test_state();
        state.settings.display.devices.push(DisplayDevice::new(
            "dev-1".to_string(),
            "状态屏".to_string(),
            "192.168.1.9".to_string(),
            "secret-screen-token".to_string(),
        ));
        state.save_settings().expect("settings must be saved");

        let snapshot = state.snapshot(0);
        let value = serde_json::to_value(&snapshot).expect("snapshot serializes");
        let device = &value["settings"]["display"]["devices"][0];
        assert!(
            device.get("token").is_none(),
            "snapshots must not expose display bearer tokens: {device}"
        );

        let disk = std::fs::read_to_string(temp.join("settings.json")).expect("settings file");
        assert!(disk.contains("secret-screen-token"));

        // A webview sending the redacted device list back still deserializes;
        // `commands::save_settings` replaces it with the live record.
        let parsed: Settings =
            serde_json::from_value(value["settings"].clone()).expect("redacted settings parse");
        assert_eq!(parsed.display.devices.len(), 1);
        assert!(parsed.display.devices[0].token.is_empty());
        let _ = std::fs::remove_dir_all(temp);
    }
}
