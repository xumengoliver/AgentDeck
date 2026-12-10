//! Status feed for a hardware display on the LAN.
//!
//! The local gateway is loopback-only and unauthenticated, so the display gets
//! a listener of its own: one read-only endpoint, a bearer token, and no
//! socket at all until the feed is enabled in the settings.

use crate::model::*;
use crate::state::{AppState, SharedState};
use crate::util;
use crate::weather;
use axum::extract::State as AxumState;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use base64::Engine;
use chrono::{DateTime, Local, Utc};
use rand::RngCore;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use tokio::net::{TcpListener, UdpSocket};

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// UDP port a screen broadcasts its discovery probe to. Fixed, so changing the
/// feed port does not leave a screen that has not paired yet with nowhere to
/// ask.
pub const DISCOVERY_PORT: u16 = 47824;

/// What a screen broadcasts when it comes up, and what the app answers.
const DISCOVERY_REQUEST: &str = "AGD1 DISCOVER";
const DISCOVERY_OFFER: &str = "AGD1 OFFER";
const DISCOVERY_MAX: usize = 128;

/// Caps keep every poll small enough for an ESP8266 to parse in RAM.
const MAX_AGENTS: usize = 8;
const MAX_QUOTA_ITEMS: usize = 12;
const MAX_APPROVALS: usize = 3;
/// Share of a quota window already used that turns its bar amber, then red.
/// Mirrors the thresholds in `src/lib/quotaAlerts.ts`.
const QUOTA_WARN_PCT: f32 = 85.0;
const QUOTA_DANGER_PCT: f32 = 95.0;
/// Cash left in a pay-as-you-go account that turns its row amber, then red.
const LOW_BALANCE_CNY: f64 = 20.0;
const CRITICAL_BALANCE_CNY: f64 = 5.0;
const LOW_BALANCE_USD: f64 = 3.0;
const CRITICAL_BALANCE_USD: f64 = 1.0;
/// Row alert levels: nothing to flag, running low, about to run out.
const LEVEL_NORMAL: u8 = 0;
const LEVEL_WARN: u8 = 1;
const LEVEL_DANGER: u8 = 2;

/// Everything a display needs for one frame. Single-letter keys keep a poll
/// down to a few kilobytes.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplayState {
    /// Changes whenever the page configuration does.
    pub rev: u32,
    /// Server clock, seconds since the Unix epoch.
    pub now: i64,
    /// Local offset from UTC in minutes, daylight saving included.
    pub tz: i32,
    pub cfg: DisplayConfig,
    pub summary: DisplaySummary,
    /// Unfinished sessions, most urgent first.
    pub agents: Vec<DisplayAgent>,
    /// Balances and quota windows, most urgent first.
    pub quota: Vec<DisplayQuota>,
    /// Pending approvals, riskiest first.
    pub approvals: Vec<DisplayApproval>,
    /// Current weather, once the configured city has a cached reading.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weather: Option<DisplayWeather>,
}

/// The weather row a display can draw. Single-letter keys keep the frame small;
/// the whole object is omitted while nothing is known.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplayWeather {
    /// City display name, UTF-8, at most 24 characters.
    pub c: String,
    /// Current temperature in °C, rounded to `i16`.
    pub t: i16,
    /// WMO weather code.
    pub w: u8,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayConfig {
    pub pages: Vec<DisplayPage>,
    /// Seconds each screenful stays on screen (a paged list has several).
    pub interval: u32,
    /// Show only this page instead of rotating through `pages`.
    pub pinned: Option<DisplayPage>,
    /// Leave empty pages out of the rotation.
    pub skip_empty: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct DisplaySummary {
    pub working: u32,
    pub approval: u32,
    pub waiting: u32,
    pub error: u32,
    pub paused: u32,
    /// Completed share of every todo across all sessions, in percent.
    pub progress: u32,
    /// Total tokens, spelled the way the console spells them (e.g. `2.3M`).
    pub tokens_text: String,
    /// Total cost in USD, spelled the way the console spells it.
    pub cost_text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplayAgent {
    pub n: String,
    /// Project the session works in.
    pub p: String,
    pub s: AgentStatus,
    /// What the session is on right now: the in-progress todo, else the
    /// latest activity line.
    pub t: String,
    /// Progress in percent.
    pub g: u32,
    pub sub: bool,
}

/// One row of the quota page. A subscription that reports both its 5-hour and
/// weekly windows shares a single row: `v/u/r/level` carry the primary
/// (5-hour) window, the optional `v2/u2/r2/level2` carry the secondary
/// (weekly) one. One row instead of two means fewer pages on the tiny screen.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplayQuota {
    /// Label, e.g. `DeepSeek · 主账号`; a paired row is just the account or
    /// provider name.
    pub l: String,
    /// Value text, e.g. `¥12.34`, or the share of the window still left (`1%`).
    pub v: String,
    /// Remaining share in percent when the item can be drawn as a bar.
    pub u: Option<f32>,
    /// When the window resets, milliseconds since the Unix epoch.
    pub r: Option<i64>,
    /// 0 normal, 1 running low, 2 about to run out.
    pub level: u8,
    /// Secondary (weekly) window's value text, set only on a paired row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub v2: Option<String>,
    /// Secondary (weekly) window's remaining share in percent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub u2: Option<f32>,
    /// Secondary (weekly) window's reset time, milliseconds since the epoch.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r2: Option<i64>,
    /// Secondary (weekly) window's alert level.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level2: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplayApproval {
    /// Tool that is waiting, e.g. `Bash`.
    pub t: String,
    /// Project the request comes from.
    pub p: String,
    /// Command or arguments, flattened to one line.
    pub c: String,
    /// When the request arrived, seconds since the Unix epoch.
    pub a: i64,
    pub r: ApprovalRisk,
}

/// Answers one poll of the feed. The app projects its live state; a test can
/// hand back a fixed frame.
pub trait Feed: Send + Sync + 'static {
    /// The frame for a request that carried `token` from `peer`, or `None` when
    /// the request is not allowed to see one.
    fn frame_for<'a>(
        &'a self,
        token: Option<&'a str>,
        peer: Option<IpAddr>,
    ) -> BoxFuture<'a, Option<DisplayState>>;
}

pub struct SharedFeed(pub SharedState);

impl Feed for SharedFeed {
    fn frame_for<'a>(
        &'a self,
        token: Option<&'a str>,
        peer: Option<IpAddr>,
    ) -> BoxFuture<'a, Option<DisplayState>> {
        Box::pin(async move {
            let (mut state, city) = {
                let mut inner = self.0.inner.lock().await;
                let Some(token) = token else { return None };
                if !inner.settings.display.enabled {
                    return None;
                }
                let now = Utc::now();
                let device = inner
                    .settings
                    .display
                    .devices
                    .iter_mut()
                    .find(|device| token_matches(&device.token, token));
                let Some(device) = device else { return None };
                // Record which screen polled and from where, so the settings page
                // can list the paired screens and their last contact.
                device.last_poll_at = Some(now);
                if let Some(peer) = peer {
                    device.ip = peer.to_string();
                }
                // Polls piggyback on the scanner's own emits instead of pushing a
                // snapshot per request; the "last poll" the UI shows is at most
                // one scan old.
                inner.display_last_poll = Some(util::iso_now());
                let city = inner.settings.display.weather_city.clone();
                (build_state(&inner, now), city)
            };
            // The app state lock is released before the weather cache is read:
            // a poll must never wait on the network, and other commands must not
            // queue behind this one while a refresh is pending.
            state.weather = weather::current(&self.0, &city).await;
            Some(state)
        })
    }
}

/// Keep the LAN listener in step with the display settings. Waking on every
/// reload lets enabling, disabling and re-porting the feed apply without an
/// app restart.
pub async fn run(shared: SharedState) {
    let mut reload = shared.display_reload.subscribe();
    loop {
        let (enabled, port) = {
            let inner = shared.inner.lock().await;
            (inner.settings.display.enabled, inner.settings.display.port)
        };
        if !enabled {
            set_running(&shared, false, None).await;
            if reload.changed().await.is_err() {
                return;
            }
            continue;
        }
        let discovery_socket = match UdpSocket::bind(("0.0.0.0", DISCOVERY_PORT)).await {
            Ok(socket) => Some(socket),
            Err(error) => {
                tracing::warn!("display discovery port {DISCOVERY_PORT} unavailable: {error}");
                None
            }
        };
        match TcpListener::bind(("0.0.0.0", port)).await {
            Ok(listener) => {
                tracing::info!("AgentDeck display feed listening on 0.0.0.0:{port}");
                set_running(&shared, true, None).await;
                let feed: Arc<dyn Feed> = Arc::new(SharedFeed(shared.clone()));
                let discovery_state = shared.clone();
                let discovery = async move {
                    let Some(socket) = discovery_socket else {
                        std::future::pending::<()>().await;
                        return;
                    };
                    if let Err(error) = serve_discovery(socket, discovery_state).await {
                        tracing::warn!("display discovery stopped: {error}");
                    }
                    // The feed keeps running on TCP; a second failure should not
                    // take the status endpoint down with it.
                    std::future::pending::<()>().await;
                };
                tokio::select! {
                    result = serve(listener, feed) => {
                        let error = result
                            .err()
                            .map(|error| format!("监视屏状态端点停止：{error}"));
                        set_running(&shared, false, error).await;
                        // The socket is gone; wait for the next settings change
                        // before trying again so a broken bind cannot spin.
                        if reload.changed().await.is_err() {
                            return;
                        }
                    }
                    _ = discovery => {}
                    // Settings changed; drop the listener and re-evaluate.
                    _ = reload.changed() => {}
                }
            }
            Err(error) => {
                tracing::error!("failed to bind display feed on 0.0.0.0:{port}: {error}");
                set_running(
                    &shared,
                    false,
                    Some(format!("监视屏端口 {port} 无法监听：{error}")),
                )
                .await;
                if reload.changed().await.is_err() {
                    return;
                }
            }
        }
    }
}

/// Serve the feed on `listener` until the listener is dropped.
pub async fn serve(listener: TcpListener, feed: Arc<dyn Feed>) -> std::io::Result<()> {
    let router = Router::new()
        .route("/device/state", get(device_state))
        .with_state(feed);
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
}

/// Answer a screen's broadcast while the feed is on. The reply is unicast, so
/// only the screen that asked learns the address, the port and a token: the one
/// its own device record holds, or a fresh one when the pairing rules allow a
/// screen that has never paired here.
async fn serve_discovery(socket: UdpSocket, shared: SharedState) -> std::io::Result<()> {
    let mut buffer = [0u8; DISCOVERY_MAX];
    loop {
        let (length, peer) = socket.recv_from(&mut buffer).await?;
        let probe = &buffer[..length];
        let Some(name) = discovery_device_name(probe) else {
            continue;
        };
        let mut paired_now = false;
        let reply = {
            let mut inner = shared.inner.lock().await;
            if !inner.settings.display.enabled {
                None
            } else {
                let port = inner.settings.display.port;
                let allowed = inner.settings.display.devices.is_empty()
                    || inner.settings.display.auto_pair
                    || inner
                        .display_pairing_until
                        .is_some_and(|until| until > std::time::Instant::now());
                match token_for_probe(&mut inner, &name, peer.ip(), allowed) {
                    Some((token, created)) => {
                        paired_now = created;
                        let reply = discovery_reply(
                            probe,
                            lan_ip().as_deref(),
                            port,
                            &token,
                            Some(&host_label()),
                        );
                        if let Some(reply) = &reply {
                            tracing::info!("display discovery answered {peer} as {name:?}");
                            Some(reply.clone())
                        } else {
                            None
                        }
                    }
                    None => None,
                }
            }
        };
        if paired_now {
            shared.emit_snapshot().await;
        }
        let Some(reply) = reply else { continue };
        if let Err(error) = socket.send_to(reply.as_bytes(), peer).await {
            tracing::warn!("display discovery reply to {peer} failed: {error}");
        }
    }
}

/// The token a probing screen should receive, pairing it first when `allowed`.
/// The second value is true when a device record was created, so the caller can
/// persist the settings and refresh the UI.
fn token_for_probe(
    inner: &mut AppState,
    name: &str,
    peer: IpAddr,
    allowed: bool,
) -> Option<(String, bool)> {
    // A screen that paired before probes carried its name: adopt it once, so
    // upgrading does not need the screen to be set up again.
    let adopted = {
        let display = &mut inner.settings.display;
        display
            .devices
            .iter_mut()
            .find(|device| device.name.is_empty())
            .map(|device| {
                device.name = name.to_string();
                device.ip = peer.to_string();
                device.token.clone()
            })
    };
    if let Some(token) = adopted {
        if let Err(error) = inner.save_settings() {
            tracing::warn!("could not save the adopted display device: {error}");
        }
        return Some((token, false));
    }

    let paired = inner
        .settings
        .display
        .devices
        .iter()
        .find(|device| device.name == name)
        .map(|device| device.token.clone());
    if let Some(token) = paired {
        return Some((token, false));
    }

    if !allowed {
        tracing::info!("display discovery from {peer} ignored: {name:?} is not paired");
        return None;
    }

    let device = DisplayDevice::new(new_token(), name.to_string(), peer.to_string(), new_token());
    let token = device.token.clone();
    inner.settings.display.devices.push(device);
    if let Err(error) = inner.save_settings() {
        tracing::warn!("could not save the newly paired display device: {error}");
    }
    tracing::info!("display {name:?} at {peer} paired");
    Some((token, true))
}

/// The computer name a screen can show in its picker, when several AgentDeck
/// copies answer its probe.
pub fn host_label() -> String {
    let name = sysinfo::System::host_name().unwrap_or_default();
    let cleaned: String = name
        .chars()
        .filter(|c| c.is_ascii_graphic())
        .take(40)
        .collect();
    if cleaned.is_empty() {
        "AgentDeck".to_string()
    } else {
        cleaned
    }
}

/// The name a screen sent with its discovery probe, empty when it sent none.
/// `None` means the packet is not a probe at all.
pub fn discovery_device_name(request: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(request).ok()?;
    let text = text.trim_end_matches(|c: char| c == '\r' || c == '\n' || c == '\0' || c == ' ');
    let rest = text.strip_prefix(DISCOVERY_REQUEST)?;
    if !rest.is_empty() && !rest.starts_with(' ') {
        return None;
    }
    let name = rest.trim();
    if name.len() > 32 || !name.chars().all(|c| c.is_ascii_graphic()) {
        return None;
    }
    Some(name.to_string())
}

/// The reply to a screen's discovery probe, or `None` for anything else, a
/// feed with no token yet, or a machine with no LAN address. The token rides
/// along so a screen never has to be given it by hand; the optional label lets
/// a screen that hears several AgentDeck copies tell them apart.
pub fn discovery_reply(
    request: &[u8],
    lan_ip: Option<&str>,
    port: u16,
    token: &str,
    label: Option<&str>,
) -> Option<String> {
    discovery_device_name(request)?;
    let lan_ip = lan_ip?;
    if port == 0 || token.is_empty() || token.len() > 32 || token.chars().any(char::is_whitespace) {
        return None;
    }
    let mut reply = format!("{DISCOVERY_OFFER} {lan_ip} {port} {token}");
    if let Some(label) = label {
        let label = label.trim();
        if !label.is_empty() && label.len() <= 48 && !label.chars().any(char::is_whitespace) {
            reply.push(' ');
            reply.push_str(label);
        }
    }
    reply.push('\n');
    Some(reply)
}

async fn set_running(shared: &SharedState, running: bool, error: Option<String>) {
    {
        let mut inner = shared.inner.lock().await;
        inner.display_running = running;
        inner.display_error = error;
    }
    shared.emit_snapshot().await;
}

async fn device_state(
    AxumState(feed): AxumState<Arc<dyn Feed>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let token = bearer_token(&headers);
    match feed.frame_for(token.as_deref(), Some(peer.ip())).await {
        Some(state) => Json(state).into_response(),
        None => (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "ok": false, "error": "invalid token" })),
        )
            .into_response(),
    }
}

/// 16-character URL-safe token carrying 96 random bits.
pub fn new_token() -> String {
    let mut bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The token of an `Authorization: Bearer <token>` header. RFC 7235 makes the
/// scheme case-insensitive.
fn bearer_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .trim()
        .split_once(' ')
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        .map(|(_, token)| token.trim().to_string())
}

/// Both tokens are hashed before the comparison so the time taken does not
/// depend on where they differ.
fn token_matches(expected: &str, provided: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in Sha256::digest(expected.as_bytes())
        .iter()
        .zip(Sha256::digest(provided.as_bytes()))
    {
        difference |= left ^ right;
    }
    difference == 0
}

/// Address this machine reaches the LAN with. Connecting a UDP socket picks
/// the outbound route without sending a packet; machines without a default
/// route yield `None` and the UI asks for the address by hand.
pub fn lan_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    Some(socket.local_addr().ok()?.ip().to_string())
}

/// Project the in-memory state onto what a display draws.
pub fn build_state(inner: &AppState, now: DateTime<Utc>) -> DisplayState {
    let display = &inner.settings.display;
    DisplayState {
        rev: config_rev(display),
        now: now.timestamp(),
        tz: Local::now().offset().local_minus_utc() / 60,
        cfg: DisplayConfig {
            pages: display.pages.clone(),
            interval: display.interval_secs,
            pinned: display.pinned,
            skip_empty: display.skip_empty_pages,
        },
        summary: summarize(&inner.agents),
        agents: unfinished_agents(&inner.agents),
        quota: quota_items(inner, now.timestamp_millis()),
        approvals: pending_approvals(inner),
        // Only the live feed attaches a reading; a projected state never blocks
        // on the weather cache.
        weather: None,
    }
}

/// FNV-1a over the page configuration, so a display can tell whether the
/// layout it holds is still the one the client wants.
fn config_rev(display: &DisplaySettings) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    let mut feed = |text: &str| {
        for byte in text.as_bytes() {
            hash ^= *byte as u32;
            hash = hash.wrapping_mul(0x0100_0193);
        }
    };
    for page in &display.pages {
        feed(page.id());
    }
    feed(&display.interval_secs.to_string());
    feed(display.pinned.map(DisplayPage::id).unwrap_or("-"));
    feed(if display.skip_empty_pages {
        "skip"
    } else {
        "all"
    });
    hash
}

fn is_unfinished(status: AgentStatus) -> bool {
    !matches!(status, AgentStatus::Idle | AgentStatus::Offline)
}

fn summarize(agents: &[Agent]) -> DisplaySummary {
    let mut summary = DisplaySummary::default();
    let mut done = 0usize;
    let mut total = 0usize;
    let mut tokens = 0u64;
    let mut cost = 0.0;
    for agent in agents {
        match agent.status {
            AgentStatus::Working => summary.working += 1,
            AgentStatus::Approval => summary.approval += 1,
            AgentStatus::Waiting => summary.waiting += 1,
            AgentStatus::Error => summary.error += 1,
            AgentStatus::Paused => summary.paused += 1,
            _ => {}
        }
        done += agent
            .todos
            .iter()
            .filter(|todo| todo.status == TodoStatus::Completed)
            .count();
        total += agent.todos.len();
        tokens = tokens.saturating_add(agent.tokens.total);
        cost += agent.cost_usd.unwrap_or(0.0);
    }
    if total > 0 {
        summary.progress = ((done as f64 / total as f64) * 100.0).round() as u32;
    }
    summary.tokens_text = compact_number(tokens);
    summary.cost_text = money("USD", cost);
    summary
}

/// Mirrors `compactNumber` in `src/lib/format.ts`.
fn compact_number(value: u64) -> String {
    if value >= 10_000_000 {
        format!("{}M", value / 1_000_000)
    } else if value >= 1_000_000 {
        format!("{:.1}M", value as f64 / 1_000_000.0)
    } else if value >= 100_000 {
        format!("{}K", value / 1_000)
    } else if value >= 1_000 {
        format!("{:.1}K", value as f64 / 1_000.0)
    } else {
        value.to_string()
    }
}

/// Unfinished sessions in snapshot order (urgent statuses first). A subagent
/// is only listed on its own while no listed parent covers it.
fn unfinished_agents(agents: &[Agent]) -> Vec<DisplayAgent> {
    let unfinished: Vec<&Agent> = agents
        .iter()
        .filter(|agent| is_unfinished(agent.status))
        .collect();
    let roots: HashSet<&str> = unfinished
        .iter()
        .filter(|agent| !agent.is_subagent)
        .map(|agent| agent.id.as_str())
        .collect();
    unfinished
        .into_iter()
        .filter(|agent| {
            !agent.is_subagent
                || agent
                    .parent_id
                    .as_deref()
                    .is_none_or(|parent| !roots.contains(parent))
        })
        .take(MAX_AGENTS)
        .map(|agent| DisplayAgent {
            n: util::truncate_chars(&agent.name, 24),
            p: util::truncate_chars(&agent.project, 24),
            s: agent.status,
            t: current_task(agent),
            g: agent.progress_pct.min(100),
            sub: agent.is_subagent,
        })
        .collect()
}

fn current_task(agent: &Agent) -> String {
    let text = agent
        .todos
        .iter()
        .find(|todo| todo.status == TodoStatus::InProgress)
        .map(|todo| todo.text.as_str())
        .unwrap_or(agent.activity.as_str());
    util::one_line(&util::truncate_chars(text, 48))
}

/// Mirrors `src/lib/quotaAlerts.ts`.
fn percent_level(used_pct: f32) -> u8 {
    if used_pct >= QUOTA_DANGER_PCT {
        LEVEL_DANGER
    } else if used_pct >= QUOTA_WARN_PCT {
        LEVEL_WARN
    } else {
        LEVEL_NORMAL
    }
}

fn balance_level(currency: &str, total: f64) -> u8 {
    let (low, critical) = if currency == "USD" {
        (LOW_BALANCE_USD, CRITICAL_BALANCE_USD)
    } else {
        (LOW_BALANCE_CNY, CRITICAL_BALANCE_CNY)
    };
    if total <= critical {
        LEVEL_DANGER
    } else if total <= low {
        LEVEL_WARN
    } else {
        LEVEL_NORMAL
    }
}

/// Mirrors `money` in `src/lib/format.ts` for the two currencies pools use.
fn money(currency: &str, value: f64) -> String {
    let symbol = match currency {
        "USD" => "$",
        "CNY" => "¥",
        other => return format!("{other} {value:.2}"),
    };
    if value == 0.0 {
        format!("{symbol}0.00")
    } else if value < 1.0 {
        format!("{symbol}{value:.3}")
    } else {
        format!("{symbol}{value:.2}")
    }
}

fn epoch_millis(iso: Option<&str>) -> Option<i64> {
    iso.and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|at| at.timestamp_millis())
}

/// Read one window into the value slots of a row: text, bar share, reset time
/// and alert level.
fn percent_slots(quota: &QuotaWindow) -> (String, f32, Option<i64>, u8) {
    let used = quota.used_pct.clamp(0.0, 100.0);
    // The console shows how much of the window is LEFT, not how much was used;
    // a weekly window at 1% must read 1% here too. The alert level still talks
    // about the used share (85/95), so a nearly empty window stays red.
    let remaining = 100.0 - used;
    (
        format!("{}%", remaining.round() as u32),
        remaining,
        epoch_millis(quota.resets_at.as_deref()),
        percent_level(used),
    )
}

fn push_percent(items: &mut Vec<DisplayQuota>, label: String, quota: &QuotaWindow) {
    let (v, u, r, level) = percent_slots(quota);
    items.push(DisplayQuota {
        l: label,
        v,
        u: Some(u),
        r,
        level,
        v2: None,
        u2: None,
        r2: None,
        level2: None,
    });
}

/// One row for a subscription that reports both windows: primary = 5-hour,
/// secondary = weekly. The label carries no window suffix, so the screen needs
/// one row instead of two.
fn push_percent_pair(
    items: &mut Vec<DisplayQuota>,
    label: String,
    primary: &QuotaWindow,
    secondary: &QuotaWindow,
) {
    let (v, u, r, level) = percent_slots(primary);
    let (v2, u2, r2, level2) = percent_slots(secondary);
    items.push(DisplayQuota {
        l: label,
        v,
        u: Some(u),
        r,
        level,
        v2: Some(v2),
        u2: Some(u2),
        r2,
        level2: Some(level2),
    });
}

/// Sessions of one provider share a subscription, so only the most recently
/// updated session of each provider contributes its windows.
fn is_five_hour(quota: &QuotaWindow) -> bool {
    if quota.kind != QuotaKind::Session {
        return false;
    }
    let text = format!("{} {}", quota.id, quota.label).to_lowercase();
    [
        "5h",
        "5 小时",
        "5小时",
        "five_hour",
        "five hour",
        "fivehour",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

/// A window a pool reports as used percent plus a reset time; the label and id
/// come from the account row instead.
fn pool_window(used: Option<f32>, resets: Option<&str>) -> Option<QuotaWindow> {
    used.map(|used| QuotaWindow {
        id: String::new(),
        label: String::new(),
        used_pct: used,
        resets_at: resets.map(str::to_string),
        detail: None,
        kind: QuotaKind::Session,
    })
}

fn quota_items(inner: &AppState, now_ms: i64) -> Vec<DisplayQuota> {
    let mut items: Vec<DisplayQuota> = Vec::new();

    for account in inner.deepseek_pool.snapshot("", now_ms).accounts {
        let Some(balance) = account.balances.first() else {
            continue;
        };
        if !account.enabled || !account.has_key {
            continue;
        }
        items.push(DisplayQuota {
            l: format!("DeepSeek · {}", util::truncate_chars(&account.label, 16)),
            v: money(&balance.currency, balance.total),
            u: None,
            r: None,
            level: balance_level(&balance.currency, balance.total),
            v2: None,
            u2: None,
            r2: None,
            level2: None,
        });
    }

    for provider in inner.provider_pools.snapshot("", now_ms).providers {
        for account in provider.accounts {
            let Some(balance) = account.balance.filter(|_| account.has_key) else {
                continue;
            };
            items.push(DisplayQuota {
                l: format!(
                    "{} · {}",
                    provider.title,
                    util::truncate_chars(&account.label, 16)
                ),
                v: money(&balance.currency, balance.total),
                u: None,
                r: None,
                level: balance_level(&balance.currency, balance.total),
                v2: None,
                u2: None,
                r2: None,
                level2: None,
            });
        }
    }

    // Balances an adapter attaches to every session of an account, such as
    // the DeepSeek Harness one.
    let mut seen: HashSet<(ProviderId, String, String)> = HashSet::new();
    for agent in &inner.agents {
        for quota in &agent.quota {
            if quota.kind != QuotaKind::Balance {
                continue;
            }
            let detail = util::one_line(quota.detail.as_deref().unwrap_or(""));
            if !seen.insert((agent.provider, quota.id.clone(), detail.clone())) {
                continue;
            }
            items.push(DisplayQuota {
                l: format!("{} · {}", agent.provider.display_name(), quota.label),
                v: detail,
                u: None,
                r: None,
                level: LEVEL_NORMAL,
                v2: None,
                u2: None,
                r2: None,
                level2: None,
            });
        }
    }

    for account in inner.zcode_pool.snapshot("", now_ms).accounts {
        if !account.enabled || !account.has_key {
            continue;
        }
        let label = util::truncate_chars(&account.label, 16);
        let five_hour = pool_window(
            account.quota.five_hour_used_pct,
            account.quota.five_hour_resets_at.as_deref(),
        );
        let weekly = pool_window(
            account.quota.weekly_used_pct,
            account.quota.weekly_resets_at.as_deref(),
        );
        match (five_hour, weekly) {
            (Some(five_hour), Some(weekly)) => {
                push_percent_pair(&mut items, label, &five_hour, &weekly);
            }
            (Some(five_hour), None) => {
                push_percent(&mut items, format!("{label} · 5 小时"), &five_hour);
            }
            (None, Some(weekly)) => {
                push_percent(&mut items, format!("{label} · 本周"), &weekly);
            }
            (None, None) => {}
        }
    }

    let mut latest: Vec<(ProviderId, &Agent)> = Vec::new();
    for agent in &inner.agents {
        if !agent.quota.iter().any(is_five_hour) {
            continue;
        }
        match latest
            .iter_mut()
            .find(|(provider, _)| *provider == agent.provider)
        {
            Some(entry) => {
                if agent.updated_at > entry.1.updated_at {
                    entry.1 = agent;
                }
            }
            None => latest.push((agent.provider, agent)),
        }
    }
    for (provider, agent) in latest {
        let five_hour = agent.quota.iter().find(|quota| is_five_hour(quota));
        let weekly = agent
            .quota
            .iter()
            .find(|quota| quota.kind == QuotaKind::Weekly);
        match (five_hour, weekly) {
            (Some(five_hour), Some(weekly)) => {
                push_percent_pair(
                    &mut items,
                    provider.display_name().to_string(),
                    five_hour,
                    weekly,
                );
            }
            // Only one window known: keep today's suffixed row so the screen
            // can still tell the 5-hour row from the weekly one.
            _ => {
                for quota in &agent.quota {
                    if is_five_hour(quota) {
                        push_percent(
                            &mut items,
                            format!("{} · 5 小时", provider.display_name()),
                            quota,
                        );
                    } else if quota.kind == QuotaKind::Weekly {
                        push_percent(
                            &mut items,
                            format!("{} · 本周", provider.display_name()),
                            quota,
                        );
                    }
                }
            }
        }
    }

    // Stable, so items keep their category order within the same worst alert
    // level: a merged row sorts by whichever of its windows is more urgent.
    items.sort_by_key(|item| u8::MAX - item.level.max(item.level2.unwrap_or(item.level)));
    items.truncate(MAX_QUOTA_ITEMS);
    items
}

fn pending_approvals(inner: &AppState) -> Vec<DisplayApproval> {
    let mut pending: Vec<&Approval> = inner
        .approvals
        .iter()
        .filter(|approval| approval.status == ApprovalStatus::Pending)
        .collect();
    let risk_weight = |risk: ApprovalRisk| match risk {
        ApprovalRisk::High => 0,
        ApprovalRisk::Medium => 1,
        ApprovalRisk::Low => 2,
    };
    pending.sort_by_key(|approval| {
        (
            risk_weight(approval.risk),
            DateTime::parse_from_rfc3339(&approval.created_at)
                .map(|at| at.timestamp())
                .unwrap_or(0),
        )
    });
    pending
        .into_iter()
        .take(MAX_APPROVALS)
        .map(|approval| {
            let project = inner
                .agents
                .iter()
                .find(|agent| agent.id == approval.agent_id)
                .map(|agent| agent.project.clone())
                .unwrap_or_else(|| util::project_name(&approval.cwd));
            DisplayApproval {
                t: util::truncate_chars(&approval.tool, 16),
                p: util::truncate_chars(&project, 16),
                c: util::one_line(&util::truncate_chars(&approval.command, 80)),
                a: DateTime::parse_from_rfc3339(&approval.created_at)
                    .map(|at| at.timestamp())
                    .unwrap_or(0),
                r: approval.risk,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deepseek_pool::{DeepseekBalance, DeepseekBalanceState, DeepseekPool};
    use crate::provider_pool::{AccountBalance, ProviderAccount, ProviderConfig, ProviderPools};
    use crate::zcode_pool::{ZcodePoolAccount, ZcodeQuota};
    use std::path::PathBuf;

    fn temp_app_home(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentdeck-display-{tag}-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn agent(id: &str, status: AgentStatus, updated_minutes_ago: i64) -> Agent {
        Agent {
            id: id.to_string(),
            provider: ProviderId::Claude,
            session_id: id.to_string(),
            name: id.to_string(),
            status,
            activity: String::new(),
            project: "demo".to_string(),
            project_path: "/tmp/demo".to_string(),
            model: String::new(),
            started_at: util::iso_from_seconds(1_700_000_000),
            updated_at: util::iso_from(Utc::now() - chrono::Duration::minutes(updated_minutes_ago)),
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
            parent_id: None,
            is_subagent: false,
        }
    }

    fn todo(id: &str, status: TodoStatus) -> Todo {
        Todo {
            id: id.to_string(),
            text: format!("任务 {id}"),
            status,
        }
    }

    fn five_hour(used: f32) -> QuotaWindow {
        let mut quota = QuotaWindow::new("5h", "5 小时窗口", used, QuotaKind::Session);
        quota.resets_at = Some(util::iso_from_millis(1_700_000_000_000));
        quota
    }

    fn zcode_account(id: &str, label: &str) -> ZcodePoolAccount {
        ZcodePoolAccount {
            id: id.to_string(),
            label: label.to_string(),
            host: Default::default(),
            api_key: "sk-test".to_string(),
            subscription_expires_at: None,
            enabled: true,
        }
    }

    fn bearer(token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        headers
    }

    #[test]
    fn token_is_sixteen_url_safe_characters() {
        let token = new_token();
        assert_eq!(token.len(), 16);
        assert!(token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_ne!(token, new_token());
    }

    #[test]
    fn discovery_answers_a_well_formed_probe_and_nothing_else() {
        let reply = |request: &[u8]| {
            discovery_reply(
                request,
                Some("192.168.1.20"),
                47824,
                "k3Jd9QzXm0PqLwVe",
                None,
            )
        };
        assert_eq!(
            reply(b"AGD1 DISCOVER AgentDeck-1A2B\n").as_deref(),
            Some("AGD1 OFFER 192.168.1.20 47824 k3Jd9QzXm0PqLwVe\n")
        );
        assert_eq!(
            reply(b"AGD1 DISCOVER\n").as_deref(),
            Some("AGD1 OFFER 192.168.1.20 47824 k3Jd9QzXm0PqLwVe\n")
        );
        // The computer's name rides along so a screen that hears several
        // AgentDeck copies can show a choice.
        assert_eq!(
            discovery_reply(
                b"AGD1 DISCOVER AgentDeck-1A2B\n",
                Some("192.168.1.20"),
                47824,
                "k3Jd9QzXm0PqLwVe",
                Some("olivers-mac"),
            )
            .as_deref(),
            Some("AGD1 OFFER 192.168.1.20 47824 k3Jd9QzXm0PqLwVe olivers-mac\n")
        );
        // A longer word is not the probe, and neither is anything else.
        assert!(reply(b"AGD1 DISCOVERY").is_none());
        assert!(reply(b"GET /device/state HTTP/1.1").is_none());
        // No LAN address, no port, or no token: a reply would be useless.
        assert!(discovery_reply(b"AGD1 DISCOVER x", None, 47824, "t", None).is_none());
        assert!(discovery_reply(b"AGD1 DISCOVER x", Some("192.168.1.20"), 0, "t", None).is_none());
        assert!(
            discovery_reply(b"AGD1 DISCOVER x", Some("192.168.1.20"), 47824, "", None).is_none()
        );
        assert!(discovery_reply(
            b"AGD1 DISCOVER x",
            Some("192.168.1.20"),
            47824,
            "two words",
            None
        )
        .is_none());
    }

    #[test]
    fn reads_the_screen_name_out_of_a_probe() {
        assert_eq!(
            discovery_device_name(b"AGD1 DISCOVER AgentDeck-1A2B\n").as_deref(),
            Some("AgentDeck-1A2B")
        );
        assert_eq!(
            discovery_device_name(b"AGD1 DISCOVER\n").as_deref(),
            Some("")
        );
        assert_eq!(discovery_device_name(b"AGD1 DISCOVERY"), None);
        assert_eq!(discovery_device_name(b"GET / HTTP/1.1"), None);
        // A name that would break the one-line reply is not a name.
        assert_eq!(discovery_device_name(b"AGD1 DISCOVER two words"), None);
    }

    #[tokio::test]
    async fn discovery_protocol_round_trips_over_udp() {
        let server = UdpSocket::bind(("127.0.0.1", 0)).await.unwrap();
        let address = server.local_addr().unwrap();
        let answer = tokio::spawn(async move {
            let mut buffer = [0u8; DISCOVERY_MAX];
            let (length, peer) = server.recv_from(&mut buffer).await.unwrap();
            let reply = discovery_reply(
                &buffer[..length],
                Some("192.168.1.20"),
                47824,
                "k3Jd9QzXm0PqLwVe",
                None,
            )
            .unwrap();
            server.send_to(reply.as_bytes(), peer).await.unwrap();
        });

        let client = UdpSocket::bind(("127.0.0.1", 0)).await.unwrap();
        client
            .send_to(b"AGD1 DISCOVER AgentDeck-1A2B\n", address)
            .await
            .unwrap();
        let mut buffer = [0u8; DISCOVERY_MAX];
        let (length, _) = client.recv_from(&mut buffer).await.unwrap();
        assert_eq!(
            std::str::from_utf8(&buffer[..length]).unwrap(),
            "AGD1 OFFER 192.168.1.20 47824 k3Jd9QzXm0PqLwVe\n"
        );
        answer.await.unwrap();
    }

    #[test]
    fn token_check_requires_the_exact_bearer_token() {
        let expected = "k3Jd9QzXm0PqLwVe";
        let token = |headers: &HeaderMap| {
            token_matches(expected, bearer_token(headers).as_deref().unwrap_or(""))
        };
        assert!(token(&bearer(expected)));
        assert!(token(&bearer("  k3Jd9QzXm0PqLwVe  ")));
        // RFC 7235: the scheme is case-insensitive.
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            "bearer k3Jd9QzXm0PqLwVe".parse().unwrap(),
        );
        assert!(token(&headers));
        assert!(!token(&bearer("k3Jd9QzXm0PqLwVf")));
        assert!(!token(&HeaderMap::new()));
        headers.insert(header::AUTHORIZATION, "Basic a2V5".parse().unwrap());
        assert!(bearer_token(&headers).is_none());
        assert!(!token_matches("", ""));
    }

    /// A feed with one fixed frame, standing in for the app's live state.
    struct FixedFeed;

    impl Feed for FixedFeed {
        fn frame_for<'a>(
            &'a self,
            token: Option<&'a str>,
            _peer: Option<std::net::IpAddr>,
        ) -> BoxFuture<'a, Option<DisplayState>> {
            Box::pin(async move {
                (token == Some("k3Jd9QzXm0PqLwVe")).then(|| DisplayState {
                    rev: 7,
                    now: 1_700_000_000,
                    tz: 480,
                    cfg: DisplayConfig {
                        pages: vec![DisplayPage::Balance, DisplayPage::Clock],
                        interval: 5,
                        pinned: None,
                        skip_empty: false,
                    },
                    summary: DisplaySummary::default(),
                    agents: Vec::new(),
                    quota: Vec::new(),
                    approvals: Vec::new(),
                    weather: None,
                })
            })
        }
    }

    #[tokio::test]
    async fn the_listener_answers_real_requests_only_with_the_right_token() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(serve(listener, Arc::new(FixedFeed)));
        let http = reqwest::Client::new();
        let url = format!("http://{address}/device/state");

        let allowed = http
            .get(&url)
            .bearer_auth("k3Jd9QzXm0PqLwVe")
            .send()
            .await
            .unwrap();
        assert_eq!(allowed.status(), StatusCode::OK);
        let frame = allowed.json::<serde_json::Value>().await.unwrap();
        assert_eq!(frame["rev"], 7);
        assert_eq!(frame["cfg"]["pages"][1], "clock");

        let denied = http.get(&url).send().await.unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        let wrong = http.get(&url).bearer_auth("nope").send().await.unwrap();
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        // Nothing else is reachable: the feed is this one endpoint.
        let other = http
            .get(format!("http://{address}/api/v1/state"))
            .send()
            .await
            .unwrap();
        assert_eq!(other.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn summary_counts_statuses_and_completed_todos() {
        let mut a = agent("a", AgentStatus::Working, 0);
        a.todos = vec![
            todo("1", TodoStatus::Completed),
            todo("2", TodoStatus::Completed),
        ];
        a.tokens = TokenUsage::new(100, 50, 0);
        a.cost_usd = Some(0.25);
        let mut b = agent("b", AgentStatus::Approval, 0);
        b.todos = vec![todo("1", TodoStatus::Pending)];
        let c = agent("c", AgentStatus::Idle, 0);
        let summary = summarize(&[a, b, c]);
        assert_eq!((summary.working, summary.approval), (1, 1));
        assert_eq!(summary.progress, 67);
        assert_eq!(summary.tokens_text, "150");
        assert_eq!(summary.cost_text, "$0.250");
        assert_eq!(summarize(&[]).progress, 0);
        assert_eq!(compact_number(2_345_678), "2.3M");
        assert_eq!(compact_number(23_456_789), "23M");
        assert_eq!(compact_number(123_456), "123K");
        assert_eq!(compact_number(1_234), "1.2K");
        assert_eq!(compact_number(999), "999");
        assert_eq!(summarize(&[]).cost_text, "$0.00");
    }

    #[test]
    fn unfinished_sessions_collapse_subagents_under_listed_parents() {
        let mut parent = agent("parent", AgentStatus::Working, 0);
        parent.todos = vec![
            todo("1", TodoStatus::Completed),
            todo("2", TodoStatus::InProgress),
            todo("3", TodoStatus::Pending),
        ];
        parent.activity = "调用工具 Bash".to_string();
        // Real sessions reach the feed only after the scanner normalized them.
        parent.normalize();
        let mut child = agent("child", AgentStatus::Working, 0);
        child.parent_id = Some("parent".to_string());
        child.is_subagent = true;
        let mut orphan = agent("orphan", AgentStatus::Waiting, 0);
        orphan.parent_id = Some("gone".to_string());
        orphan.is_subagent = true;
        orphan.activity = "等待输入".to_string();
        let done = agent("done", AgentStatus::Idle, 0);

        let agents = unfinished_agents(&[parent, child, orphan, done]);
        assert_eq!(agents.len(), 2);
        assert_eq!(agents[0].n, "parent");
        assert_eq!(agents[0].t, "任务 2");
        assert_eq!(agents[0].g, 33);
        assert!(!agents[0].sub);
        assert_eq!(agents[1].n, "orphan");
        assert_eq!(agents[1].t, "等待输入");
        assert!(agents[1].sub);
    }

    #[test]
    fn config_revision_tracks_pages_interval_and_pinned_page() {
        let base = DisplaySettings::default();
        assert_eq!(config_rev(&base), config_rev(&DisplaySettings::default()));

        let mut rotated = base.clone();
        rotated.pages.rotate_left(1);
        assert_ne!(config_rev(&base), config_rev(&rotated));

        let mut slower = base.clone();
        slower.interval_secs += 1;
        assert_ne!(config_rev(&base), config_rev(&slower));

        let mut pinned = base.clone();
        pinned.pinned = Some(DisplayPage::Balance);
        assert_ne!(config_rev(&base), config_rev(&pinned));

        let mut skipping = base.clone();
        skipping.skip_empty_pages = true;
        assert_ne!(config_rev(&base), config_rev(&skipping));
    }

    #[test]
    fn weather_is_omitted_until_a_reading_is_attached() {
        let base = DisplayState {
            rev: 0,
            now: 1_700_000_000,
            tz: 480,
            cfg: DisplayConfig {
                pages: vec![DisplayPage::Clock],
                interval: 2,
                pinned: None,
                skip_empty: false,
            },
            summary: DisplaySummary::default(),
            agents: Vec::new(),
            quota: Vec::new(),
            approvals: Vec::new(),
            weather: None,
        };
        let json = serde_json::to_value(&base).unwrap();
        assert!(json.get("weather").is_none(), "{json}");

        let mut live = base.clone();
        live.weather = Some(DisplayWeather {
            c: "上海".to_string(),
            t: 24,
            w: 3,
        });
        let json = serde_json::to_value(&live).unwrap();
        assert_eq!(
            json["weather"],
            serde_json::json!({ "c": "上海", "t": 24, "w": 3 })
        );
    }

    #[test]
    fn payload_merges_balances_and_shared_subscription_quotas() {
        let temp = temp_app_home("payload");
        let mut state = AppState::new(util::home_dir(), temp.clone());

        let mut fresh = agent("fresh", AgentStatus::Working, 0);
        fresh.quota = vec![
            five_hour(40.0),
            QuotaWindow::new("7d", "本周额度", 96.0, QuotaKind::Weekly),
        ];
        let mut stale = agent("stale", AgentStatus::Working, 30);
        stale.quota = vec![five_hour(99.0)];
        let mut harness = agent("harness", AgentStatus::Working, 0);
        harness.provider = ProviderId::Dsh;
        harness.quota = vec![QuotaWindow {
            id: "dsh-balance".to_string(),
            label: "账户余额".to_string(),
            used_pct: 0.0,
            resets_at: None,
            detail: Some("¥12.34 · 赠金 ¥5.00".to_string()),
            kind: QuotaKind::Balance,
        }];
        state.agents = vec![fresh, stale, harness];

        let mut deepseek = DeepseekPool::default();
        deepseek.config = crate::deepseek_pool::DeepseekPoolConfig {
            enabled: true,
            accounts: vec![crate::deepseek_pool::DeepseekAccount {
                id: "low".to_string(),
                label: "主账号".to_string(),
                api_key: "sk-test".to_string(),
                base_url: String::new(),
                low_balance_threshold: 20.0,
                enabled: true,
            }],
            ..Default::default()
        };
        state.deepseek_pool = deepseek;
        state.deepseek_pool.apply_balance(
            "low",
            DeepseekBalanceState {
                available: true,
                balances: vec![DeepseekBalance {
                    currency: "CNY".into(),
                    total: 12.5,
                    ..Default::default()
                }],
                updated_at: Some(util::iso_now()),
                ..Default::default()
            },
        );
        let mut providers = ProviderPools::default();
        providers.config = crate::provider_pool::ProviderPoolsConfig {
            providers: [(
                "kimi".to_string(),
                ProviderConfig {
                    enabled: true,
                    accounts: vec![ProviderAccount {
                        id: "kimi-main".to_string(),
                        label: "Kimi 主号".to_string(),
                        api_key: "sk-test".to_string(),
                        base_url: String::new(),
                        enabled: true,
                    }],
                    ..Default::default()
                },
            )]
            .into_iter()
            .collect(),
        };
        state.provider_pools = providers;
        state.provider_pools.apply_balance(
            "kimi-main",
            AccountBalance {
                currency: "CNY".into(),
                total: 88.0,
                error: None,
                updated_at: Some(util::iso_now()),
            },
        );

        let mut approval = Approval {
            id: "ap-1".to_string(),
            agent_id: "fresh".to_string(),
            provider: ProviderId::Claude,
            session_id: "fresh".to_string(),
            tool: "Bash".to_string(),
            command: "rm -rf\n  ./build".to_string(),
            reason: None,
            risk: ApprovalRisk::High,
            cwd: "/tmp/demo".to_string(),
            created_at: util::iso_from_seconds(1_700_000_000),
            expires_at: None,
            status: ApprovalStatus::Pending,
        };
        state.approvals = vec![approval.clone(), {
            approval.id = "ap-2".to_string();
            approval.status = ApprovalStatus::Denied;
            approval
        }];

        let payload = build_state(&state, Utc::now());
        // Weather is attached by the live feed only, never by a projection.
        assert!(payload.weather.is_none());

        // The shared subscription pairs into one row; its exhausted weekly
        // window makes the whole row urgent, so it comes first. Then the low
        // balance, then the healthy rows in category order.
        let labels: Vec<&str> = payload.quota.iter().map(|item| item.l.as_str()).collect();
        assert_eq!(
            labels,
            vec![
                "Claude Code",
                "DeepSeek · 主账号",
                "Kimi / Moonshot · Kimi 主号",
                "DeepSeek Harness · 账户余额",
            ]
        );
        assert_eq!(payload.quota[0].level, LEVEL_NORMAL);
        assert_eq!(payload.quota[0].v, "60%");
        assert_eq!(payload.quota[0].u, Some(60.0));
        assert_eq!(payload.quota[0].r, Some(1_700_000_000_000));
        assert_eq!(payload.quota[0].v2.as_deref(), Some("4%"));
        assert_eq!(payload.quota[0].u2, Some(4.0));
        assert_eq!(payload.quota[0].level2, Some(LEVEL_DANGER));
        assert_eq!(payload.quota[1].level, LEVEL_WARN);
        assert_eq!(payload.quota[1].v, "¥12.50");
        assert_eq!(payload.quota[2].v, "¥88.00");
        assert_eq!(payload.quota[3].v, "¥12.34 · 赠金 ¥5.00");

        assert_eq!(payload.approvals.len(), 1);
        assert_eq!(payload.approvals[0].c, "rm -rf ./build");
        assert_eq!(payload.approvals[0].a, 1_700_000_000);

        // Serializing with the short keys is what the firmware depends on.
        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["agents"][0]["s"], "working");
        assert_eq!(json["cfg"]["pages"][0], "overview");
        assert_eq!(json["cfg"]["pinned"], serde_json::Value::Null);
        assert_eq!(json["cfg"]["skipEmpty"], false);
        // A paired row carries the weekly slots; a single row leaves them out
        // entirely instead of serializing nulls.
        assert_eq!(json["quota"][0]["v2"], "4%");
        assert_eq!(json["quota"][0]["u2"], 4.0);
        assert_eq!(json["quota"][0]["level2"], 2);
        for key in ["v2", "u2", "r2", "level2"] {
            assert!(json["quota"][1].get(key).is_none(), "quota[1] has {key}");
        }
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn percent_windows_report_the_remaining_share() {
        let mut items = Vec::new();
        push_percent(
            &mut items,
            "Claude Code · 本周".to_string(),
            &QuotaWindow::new("7d", "本周额度", 99.2, QuotaKind::Weekly),
        );
        assert_eq!(items[0].v, "1%");
        assert!((items[0].u.unwrap() - 0.8).abs() < 0.01);
        assert_eq!(items[0].level, LEVEL_DANGER);

        // 98.6% used leaves 1.4%, which rounds to 1%.
        push_percent(
            &mut items,
            "ZCode · 本周".to_string(),
            &QuotaWindow::new("7d", "本周额度", 98.6, QuotaKind::Weekly),
        );
        assert_eq!(items[1].v, "1%");
        assert!((items[1].u.unwrap() - 1.4).abs() < 0.01);
        assert_eq!(items[1].level, LEVEL_DANGER);

        push_percent(
            &mut items,
            "Claude Code · 5 小时".to_string(),
            &QuotaWindow::new("5h", "5 小时额度", 40.0, QuotaKind::Session),
        );
        assert_eq!(items[2].v, "60%");
        assert_eq!(items[2].level, LEVEL_NORMAL);
    }

    #[test]
    fn zcode_account_pair_merges_both_windows_into_one_row() {
        let temp = temp_app_home("zcode-pair");
        let mut state = AppState::new(util::home_dir(), temp.clone());
        state.zcode_pool.config.accounts = vec![zcode_account("main", "主号")];
        state.zcode_pool.apply_quota(
            "main",
            ZcodeQuota {
                five_hour_used_pct: Some(40.0),
                five_hour_resets_at: Some(util::iso_from_millis(1_700_000_000_000)),
                weekly_used_pct: Some(96.0),
                weekly_resets_at: Some(util::iso_from_millis(1_700_500_000_000)),
                ..Default::default()
            },
        );

        let rows = quota_items(&state, 0);
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        // The merged row belongs to the account itself: no window suffix.
        assert_eq!(row.l, "主号");
        // Primary = 5-hour window, drawn as the share LEFT.
        assert_eq!(row.v, "60%");
        assert_eq!(row.u, Some(60.0));
        assert_eq!(row.r, Some(1_700_000_000_000));
        assert_eq!(row.level, LEVEL_NORMAL);
        // Secondary = weekly window, also the share left.
        assert_eq!(row.v2.as_deref(), Some("4%"));
        assert_eq!(row.u2, Some(4.0));
        assert_eq!(row.r2, Some(1_700_500_000_000));
        assert_eq!(row.level2, Some(LEVEL_DANGER));
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn zcode_account_with_one_window_keeps_its_suffix() {
        let temp = temp_app_home("zcode-single");
        let mut state = AppState::new(util::home_dir(), temp.clone());
        state.zcode_pool.config.accounts = vec![
            zcode_account("five", "主号"),
            zcode_account("weekly", "副号"),
        ];
        state.zcode_pool.apply_quota(
            "five",
            ZcodeQuota {
                five_hour_used_pct: Some(25.0),
                ..Default::default()
            },
        );
        state.zcode_pool.apply_quota(
            "weekly",
            ZcodeQuota {
                weekly_used_pct: Some(50.0),
                weekly_resets_at: Some(util::iso_from_millis(1_700_500_000_000)),
                ..Default::default()
            },
        );

        let rows = quota_items(&state, 0);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].l, "主号 · 5 小时");
        assert_eq!(rows[0].v, "75%");
        assert_eq!(rows[0].v2, None);
        assert_eq!(rows[1].l, "副号 · 本周");
        assert_eq!(rows[1].v, "50%");
        assert_eq!(rows[1].r, Some(1_700_500_000_000));
        assert_eq!(rows[1].v2, None);
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn provider_subscription_pair_merges_windows_into_one_row() {
        let temp = temp_app_home("adapter-pair");
        let mut state = AppState::new(util::home_dir(), temp.clone());
        let mut subscription = agent("claude", AgentStatus::Working, 0);
        subscription.provider = ProviderId::Claude;
        subscription.quota = vec![
            five_hour(40.0),
            QuotaWindow::new("7d", "本周额度", 96.0, QuotaKind::Weekly),
        ];
        state.agents = vec![subscription];

        let rows = quota_items(&state, 0);
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.l, "Claude Code");
        assert_eq!(row.v, "60%");
        assert_eq!(row.u, Some(60.0));
        assert_eq!(row.r, Some(1_700_000_000_000));
        assert_eq!(row.level, LEVEL_NORMAL);
        assert_eq!(row.v2.as_deref(), Some("4%"));
        assert_eq!(row.u2, Some(4.0));
        assert_eq!(row.level2, Some(LEVEL_DANGER));
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn provider_with_one_subscription_window_keeps_its_suffix() {
        let temp = temp_app_home("adapter-single");
        let mut state = AppState::new(util::home_dir(), temp.clone());
        let mut subscription = agent("codex", AgentStatus::Working, 0);
        subscription.provider = ProviderId::Codex;
        subscription.quota = vec![five_hour(40.0)];
        state.agents = vec![subscription];

        let rows = quota_items(&state, 0);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].l, "Codex CLI · 5 小时");
        assert_eq!(rows[0].v, "60%");
        assert_eq!(rows[0].v2, None);
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn paired_rows_sort_by_their_most_urgent_window() {
        let temp = temp_app_home("sort-worst");
        let mut state = AppState::new(util::home_dir(), temp.clone());
        state.zcode_pool.config.accounts = vec![
            zcode_account("calm", "平稳号"),
            zcode_account("weekly", "周限号"),
        ];
        // Pushed first, but only its healthy 5-hour window is known.
        state.zcode_pool.apply_quota(
            "calm",
            ZcodeQuota {
                five_hour_used_pct: Some(10.0),
                ..Default::default()
            },
        );
        // Pushed second; its 5-hour window is healthy too, but the weekly one
        // is nearly used up, so the merged row must sort first.
        state.zcode_pool.apply_quota(
            "weekly",
            ZcodeQuota {
                five_hour_used_pct: Some(10.0),
                weekly_used_pct: Some(96.0),
                ..Default::default()
            },
        );

        let rows = quota_items(&state, 0);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].l, "周限号");
        assert_eq!(rows[0].level, LEVEL_NORMAL);
        assert_eq!(rows[0].level2, Some(LEVEL_DANGER));
        assert_eq!(rows[1].l, "平稳号 · 5 小时");
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn secondary_window_keys_serialize_only_on_paired_rows() {
        let mut weekly = QuotaWindow::new("7d", "本周额度", 96.0, QuotaKind::Weekly);
        weekly.resets_at = Some(util::iso_from_millis(1_700_500_000_000));
        let mut items = Vec::new();
        push_percent(&mut items, "单窗".to_string(), &five_hour(40.0));
        push_percent_pair(&mut items, "双窗".to_string(), &five_hour(40.0), &weekly);

        let json = serde_json::to_value(&items).unwrap();
        for key in ["v2", "u2", "r2", "level2"] {
            assert!(json[0].get(key).is_none(), "single row has {key}");
        }
        assert_eq!(json[1]["v2"], "4%");
        assert_eq!(json[1]["u2"], 4.0);
        assert_eq!(json[1]["r2"], 1_700_500_000_000_i64);
        assert_eq!(json[1]["level2"], 2);
        // A secondary window without a known reset time leaves r2 out too.
        let mut unknown_reset = Vec::new();
        push_percent_pair(
            &mut unknown_reset,
            "双窗".to_string(),
            &five_hour(40.0),
            &QuotaWindow::new("7d", "本周额度", 96.0, QuotaKind::Weekly),
        );
        let json = serde_json::to_value(&unknown_reset).unwrap();
        assert!(json[0].get("r2").is_none());
    }

    #[test]
    fn quota_items_are_capped() {
        let temp = temp_app_home("cap");
        let mut state = AppState::new(util::home_dir(), temp.clone());
        // Every account reports both windows, so each one is a single merged
        // row; more accounts than a frame can hold exercise the row cap.
        let accounts: Vec<ZcodePoolAccount> = (0..MAX_QUOTA_ITEMS + 4)
            .map(|index| zcode_account(&format!("zcode-{index}"), &format!("账号 {index}")))
            .collect();
        for account in &accounts {
            state.zcode_pool.apply_quota(
                &account.id,
                ZcodeQuota {
                    five_hour_used_pct: Some(10.0),
                    weekly_used_pct: Some(20.0),
                    ..Default::default()
                },
            );
        }
        state.zcode_pool.config.accounts = accounts;
        state.zcode_pool.config.enabled = true;

        let rows = quota_items(&state, 0);
        assert_eq!(rows.len(), MAX_QUOTA_ITEMS);
        // The cap counts rows, and every kept row still carries both windows.
        assert!(rows.iter().all(|row| row.v2.is_some()));
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn approvals_put_the_riskiest_request_first() {
        let temp = temp_app_home("approvals");
        let mut state = AppState::new(util::home_dir(), temp.clone());
        let mut approval = Approval {
            id: "low".to_string(),
            agent_id: String::new(),
            provider: ProviderId::Claude,
            session_id: String::new(),
            tool: "Read".to_string(),
            command: "cat .env".to_string(),
            reason: None,
            risk: ApprovalRisk::Low,
            cwd: "/tmp/demo".to_string(),
            created_at: util::iso_from_seconds(1_700_000_000),
            expires_at: None,
            status: ApprovalStatus::Pending,
        };
        state.approvals = vec![approval.clone(), {
            approval.id = "high".to_string();
            approval.risk = ApprovalRisk::High;
            approval
        }];
        let pending = pending_approvals(&state);
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].t, "Read");
        assert_eq!(pending[0].p, "demo");
        assert_eq!(pending[0].r, ApprovalRisk::High);
        let _ = std::fs::remove_dir_all(temp);
    }
}
