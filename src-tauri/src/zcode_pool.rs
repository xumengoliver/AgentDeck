//! ZCode Coding Plan account pool.
//!
//! ZCode itself only keeps one login identity at a time. To use several
//! subscriptions without logging out, AgentDeck exposes one local
//! Anthropic-compatible endpoint and routes each request to an API-key
//! account. Quota data comes from the official BigModel/Z.ai endpoint
//! `/api/monitor/usage/quota/limit`.

use crate::util;
use chrono::{DateTime, Local, NaiveDate, Utc};
use futures_util::future::join_all;
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const POOL_CONFIG_FILE: &str = "zcode-pool.json";
const QUOTA_REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const IDLE_RESELECT_MS: i64 = 5 * 60 * 1000;
const QUOTA_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const QUOTA_PATH: &str = "/api/monitor/usage/quota/limit";
const SUBSCRIPTION_PATH: &str = "/api/biz/subscription/list?pageSize=9999&pageNum=1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ZcodePoolHost {
    Bigmodel,
    Zai,
}

impl Default for ZcodePoolHost {
    fn default() -> Self {
        Self::Bigmodel
    }
}

impl ZcodePoolHost {
    pub fn base_url(self) -> &'static str {
        match self {
            Self::Bigmodel => "https://open.bigmodel.cn",
            Self::Zai => "https://api.z.ai",
        }
    }

    pub fn anthropic_base_url(self) -> &'static str {
        match self {
            Self::Bigmodel => "https://open.bigmodel.cn/api/anthropic",
            Self::Zai => "https://api.z.ai/api/anthropic",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ZcodePoolStrategy {
    /// Sticky while healthy, then drain the account whose 5h window resets
    /// soonest among accounts with enough headroom. This avoids unnecessary
    /// switching while reducing quota that would otherwise expire unused.
    Smart,
    /// Keep using the current account until it is exhausted.
    Sticky,
    /// Prefer accounts whose 5h quota resets soonest, maximizing use of
    /// expiring quota (more switches; useful when all accounts are active).
    Drain,
}

impl Default for ZcodePoolStrategy {
    fn default() -> Self {
        Self::Smart
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodePoolAccount {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub host: ZcodePoolHost,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub subscription_expires_at: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodePoolConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub strategy: ZcodePoolStrategy,
    #[serde(default)]
    pub accounts: Vec<ZcodePoolAccount>,
    #[serde(default)]
    pub proxy_key: String,
}

impl Default for ZcodePoolConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            strategy: ZcodePoolStrategy::Smart,
            accounts: Vec::new(),
            proxy_key: Uuid::now_v7().to_string(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodeAccountInput {
    #[serde(default)]
    pub id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub host: ZcodePoolHost,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub subscription_expires_at: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodeQuota {
    pub five_hour_used_pct: Option<f32>,
    pub five_hour_resets_at: Option<String>,
    pub five_hour_remaining_pct: Option<f32>,
    pub weekly_used_pct: Option<f32>,
    pub weekly_resets_at: Option<String>,
    pub weekly_remaining_pct: Option<f32>,
    pub tool_used_pct: Option<f32>,
    pub tool_remaining: Option<f32>,
    pub plan_level: Option<String>,
    pub updated_at: Option<String>,
    pub error: Option<String>,
}

impl ZcodeQuota {
    fn five_remaining(&self) -> f32 {
        self.five_hour_remaining_pct.unwrap_or(100.0)
    }

    fn weekly_remaining(&self) -> f32 {
        self.weekly_remaining_pct.unwrap_or(100.0)
    }

    fn min_remaining(&self) -> f32 {
        self.five_remaining().min(self.weekly_remaining())
    }

    fn exhausted(&self) -> bool {
        self.five_hour_used_pct.map(|v| v >= 100.0).unwrap_or(false)
            || self.weekly_used_pct.map(|v| v >= 100.0).unwrap_or(false)
    }

    fn five_reset_ms(&self) -> Option<i64> {
        self.five_hour_resets_at.as_deref().and_then(parse_iso_ms)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodeResetCard {
    pub record_id: i64,
    #[serde(default)]
    pub grant_type: String,
    #[serde(default)]
    pub expire_time: Option<String>,
    #[serde(default)]
    pub available: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodeResetCards {
    #[serde(default)]
    pub week: Vec<ZcodeResetCard>,
    #[serde(default)]
    pub five_hour: Vec<ZcodeResetCard>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodeAccountView {
    pub id: String,
    pub label: String,
    pub host: ZcodePoolHost,
    pub enabled: bool,
    pub has_key: bool,
    pub subscription_expires_at: Option<String>,
    pub status: String,
    pub last_used_at: Option<String>,
    pub cooldown_until: Option<String>,
    pub quota: ZcodeQuota,
    #[serde(default)]
    pub reset_cards: ZcodeResetCards,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodePoolSnapshot {
    pub enabled: bool,
    pub strategy: ZcodePoolStrategy,
    pub proxy_url: String,
    pub proxy_key: String,
    pub current_account_id: Option<String>,
    pub accounts: Vec<ZcodeAccountView>,
    pub updated_at: String,
}

/// What the upstream said when it refused an account. Decides whether a
/// clean quota poll may lift the cooldown and whether waiting can help.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZcodeCooldown {
    /// Rate limit or upstream hiccup: lapses within a client's retry budget.
    Transient,
    /// 401/403: the key itself was refused.
    Unauthorized,
    /// BigModel 1113: no usable Coding Plan package.
    PackageUnavailable,
}

/// Why the pool could not serve a request once every account has been tried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ZcodePoolBlock {
    /// An account sits out a short cooldown and comes back on its own, so the
    /// client's own retry will ride it out.
    Transient,
    /// Nothing recovers without the user or a quota reset. Carries a
    /// per-account explanation for the client to show.
    Blocked(String),
}

pub struct ZcodePool {
    pub config: ZcodePoolConfig,
    quotas: HashMap<String, ZcodeQuota>,
    reset_cards: HashMap<String, ZcodeResetCards>,
    cooldowns: HashMap<String, i64>,
    /// What kind of refusal each cooldown is for. The quota endpoint still
    /// answers for a refused key, so a clean poll must not bring it back.
    cooldown_kinds: HashMap<String, ZcodeCooldown>,
    last_used: HashMap<String, i64>,
    last_request_ms: Option<i64>,
    current_id: Option<String>,
    last_refresh: Option<Instant>,
}

impl Default for ZcodePool {
    fn default() -> Self {
        Self {
            config: ZcodePoolConfig::default(),
            quotas: HashMap::new(),
            reset_cards: HashMap::new(),
            cooldowns: HashMap::new(),
            cooldown_kinds: HashMap::new(),
            last_used: HashMap::new(),
            last_request_ms: None,
            current_id: None,
            last_refresh: None,
        }
    }
}

impl ZcodePool {
    pub fn load(app_home: &Path) -> Self {
        let path = app_home.join(POOL_CONFIG_FILE);
        let mut pool = Self {
            config: util::read_json(&path).unwrap_or_default(),
            ..Self::default()
        };
        if pool.config.proxy_key.trim().is_empty() {
            pool.config.proxy_key = Uuid::now_v7().to_string();
            let _ = pool.save(app_home);
        }
        pool
    }

    pub fn save(&self, app_home: &Path) -> Result<(), String> {
        let path = app_home.join(POOL_CONFIG_FILE);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("无法创建账号池目录：{error}"))?;
        }
        let bytes = serde_json::to_vec_pretty(&self.config)
            .map_err(|error| format!("无法序列化账号池：{error}"))?;
        fs::write(&path, bytes).map_err(|error| format!("无法保存账号池：{error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn upsert(&mut self, input: ZcodeAccountInput) -> Result<(), String> {
        let label = input.label.trim();
        if label.is_empty() {
            return Err("账号名称不能为空".to_string());
        }
        let api_key = input.api_key.unwrap_or_default().trim().to_string();
        let key_present = !api_key.is_empty();
        if let Some(id) = input.id.as_deref() {
            let credential_changed = {
                let Some(account) = self.config.accounts.iter_mut().find(|item| item.id == id)
                else {
                    return Err("账号不存在".to_string());
                };
                let changed =
                    account.host != input.host || (key_present && account.api_key != api_key);
                account.label = label.to_string();
                account.host = input.host;
                if key_present {
                    account.api_key = api_key;
                }
                account.subscription_expires_at = input
                    .subscription_expires_at
                    .and_then(|value| empty_to_none(&value));
                if let Some(enabled) = input.enabled {
                    account.enabled = enabled;
                }
                changed
            };
            if credential_changed {
                self.forget_failure(id);
            }
            return Ok(());
        }
        if !key_present {
            return Err("新账号必须填写 API Key".to_string());
        }
        self.config.accounts.push(ZcodePoolAccount {
            id: Uuid::now_v7().to_string(),
            label: label.to_string(),
            host: input.host,
            api_key,
            subscription_expires_at: input
                .subscription_expires_at
                .and_then(|value| empty_to_none(&value)),
            enabled: input.enabled.unwrap_or(true),
        });
        Ok(())
    }

    pub fn delete(&mut self, id: &str) -> bool {
        let before = self.config.accounts.len();
        self.config.accounts.retain(|account| account.id != id);
        self.quotas.remove(id);
        self.cooldowns.remove(id);
        self.cooldown_kinds.remove(id);
        self.last_used.remove(id);
        if self.current_id.as_deref() == Some(id) {
            self.current_id = None;
        }
        self.config.accounts.len() != before
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.config.enabled = enabled;
        if enabled {
            self.last_refresh = None;
        }
    }

    pub fn set_strategy(&mut self, strategy: ZcodePoolStrategy) {
        self.config.strategy = strategy;
    }

    /// Quota polling is independent of the routing toggle: users may keep the
    /// pool disabled (not route new sessions through it) but still monitor the
    /// remaining 5h/weekly balance of every configured account.
    pub fn refresh_due(&self) -> bool {
        self.config
            .accounts
            .iter()
            .any(|account| account.enabled && !account.api_key.trim().is_empty())
            && self
                .last_refresh
                .map(|last| last.elapsed() >= QUOTA_REFRESH_INTERVAL)
                .unwrap_or(true)
    }

    /// Mark a refresh as started and return the accounts that need querying.
    pub fn begin_refresh(&mut self) -> Vec<ZcodePoolAccount> {
        self.last_refresh = Some(Instant::now());
        self.config
            .accounts
            .iter()
            .filter(|account| account.enabled && !account.api_key.trim().is_empty())
            .cloned()
            .collect()
    }

    pub fn apply_quota(&mut self, id: &str, mut quota: ZcodeQuota) {
        if let Some(five) = quota.five_hour_used_pct {
            quota.five_hour_used_pct = Some(five.clamp(0.0, 100.0));
            quota.five_hour_remaining_pct =
                Some((100.0 - five.clamp(0.0, 100.0)).clamp(0.0, 100.0));
        }
        if let Some(weekly) = quota.weekly_used_pct {
            quota.weekly_used_pct = Some(weekly.clamp(0.0, 100.0));
            quota.weekly_remaining_pct = Some((100.0 - weekly.clamp(0.0, 100.0)).clamp(0.0, 100.0));
        }
        // A clean poll only proves the quota endpoint accepts the key; the
        // model endpoint may still refuse it (BigModel 1113, a revoked key).
        // Only a transient cooldown lapses on that. A refused key keeps its
        // cooldown and verdict until they end or the user refreshes.
        let refused = self
            .cooldown_kinds
            .get(id)
            .is_some_and(|kind| *kind != ZcodeCooldown::Transient);
        if refused {
            if let Some(verdict) = self
                .quotas
                .get(id)
                .and_then(|previous| previous.error.clone())
            {
                quota.error = Some(verdict);
            }
        } else if quota.error.is_none() && !quota.exhausted() {
            self.cooldowns.remove(id);
        }
        self.quotas.insert(id.to_string(), quota);
    }

    pub fn apply_reset_cards(&mut self, id: &str, cards: ZcodeResetCards) {
        self.reset_cards.insert(id.to_string(), cards);
    }

    pub fn apply_subscription_expiry(&mut self, id: &str, expiry: Option<String>) -> bool {
        let Some(account) = self.config.accounts.iter_mut().find(|item| item.id == id) else {
            return false;
        };
        if expiry.is_some() && account.subscription_expires_at != expiry {
            account.subscription_expires_at = expiry;
            return true;
        }
        false
    }

    pub fn mark_failure(&mut self, id: &str, status: StatusCode, message: &str) {
        let now = Utc::now().timestamp_millis();
        // BigModel "1113" means the account has no usable Coding Plan package,
        // not a transient rate limit. Retrying it every minute just burns time.
        let package_unavailable = message.contains("1113")
            || message.contains("余额不足")
            || message.contains("无可用资源包");
        let cooldown = if package_unavailable {
            30 * 60 * 1000
        } else {
            match status.as_u16() {
                401 | 403 => 60 * 60 * 1000,
                429 => 60 * 1000,
                _ => 30 * 1000,
            }
        };
        let kind = if package_unavailable {
            ZcodeCooldown::PackageUnavailable
        } else if matches!(status.as_u16(), 401 | 403) {
            ZcodeCooldown::Unauthorized
        } else {
            ZcodeCooldown::Transient
        };
        self.cooldowns.insert(id.to_string(), now + cooldown);
        self.cooldown_kinds.insert(id.to_string(), kind);
        let quota = self.quotas.entry(id.to_string()).or_default();
        quota.error = Some(format!("{}：{}", status.as_u16(), message));
        quota.updated_at = Some(util::iso_now());
    }

    pub fn mark_success(&mut self, id: &str) {
        self.cooldowns.remove(id);
        self.cooldown_kinds.remove(id);
    }

    /// Manual refresh should give a topped-up/renewed account an immediate
    /// retry instead of waiting out the package-error cooldown.
    pub fn clear_failures(&mut self) {
        self.cooldowns.clear();
        self.cooldown_kinds.clear();
    }

    /// A replaced key or host is a different upstream identity. Without this
    /// a swapped-in Coding Plan key would sit out the old key's cooldown.
    fn forget_failure(&mut self, id: &str) {
        self.cooldowns.remove(id);
        self.cooldown_kinds.remove(id);
        if let Some(quota) = self.quotas.get_mut(id) {
            quota.error = None;
        }
    }

    pub fn pick(&mut self, now_ms: i64) -> Option<ZcodePoolAccount> {
        if !self.config.enabled {
            return None;
        }
        // A new gateway process or a long idle gap means prompt-cache locality
        // is gone; re-evaluate the best account instead of sticking to the old one.
        if self
            .last_request_ms
            .map(|last| now_ms.saturating_sub(last) >= IDLE_RESELECT_MS)
            .unwrap_or(false)
        {
            self.current_id = None;
        }
        self.last_request_ms = Some(now_ms);
        let candidates: Vec<ZcodePoolAccount> = self
            .config
            .accounts
            .iter()
            .filter(|account| {
                if !account.enabled || account.api_key.trim().is_empty() {
                    return false;
                }
                if subscription_expired(account, now_ms) {
                    return false;
                }
                if self
                    .cooldowns
                    .get(&account.id)
                    .map(|until| *until > now_ms)
                    .unwrap_or(false)
                {
                    return false;
                }
                let quota = self.quotas.get(&account.id).cloned().unwrap_or_default();
                !quota.exhausted()
            })
            .cloned()
            .collect();
        if candidates.is_empty() {
            return None;
        }

        let current = self
            .current_id
            .as_deref()
            .and_then(|id| candidates.iter().find(|account| account.id == id).cloned());
        let chosen = match self.config.strategy {
            ZcodePoolStrategy::Sticky => {
                current.or_else(|| max_remaining(&self.quotas, &candidates))
            }
            ZcodePoolStrategy::Smart => {
                if let Some(current) = current.as_ref() {
                    if self.min_remaining(&current.id) >= 20.0 {
                        Some(current.clone())
                    } else {
                        drain_or_max(&self.quotas, &candidates, 25.0)
                    }
                } else {
                    drain_or_max(&self.quotas, &candidates, 25.0)
                }
            }
            ZcodePoolStrategy::Drain => drain_or_max(&self.quotas, &candidates, 10.0),
        }?;

        self.current_id = Some(chosen.id.clone());
        self.last_used.insert(chosen.id.clone(), now_ms);
        Some(chosen)
    }

    fn min_remaining(&self, id: &str) -> f32 {
        self.quotas
            .get(id)
            .map(ZcodeQuota::min_remaining)
            .unwrap_or(100.0)
    }

    pub fn last_error(&self) -> Option<String> {
        self.config
            .accounts
            .iter()
            .filter_map(|account| self.quotas.get(&account.id)?.error.clone())
            .next()
    }

    /// The HTTP status `mark_failure` recorded for an account, e.g. "401".
    fn failure_status(&self, id: &str) -> String {
        self.quotas
            .get(id)
            .and_then(|quota| quota.error.as_deref())
            .and_then(|error| error.split('：').next())
            .map_or_else(
                || "错误".to_string(),
                |status| util::truncate_chars(status, 12),
            )
    }

    /// Why `pick` has nothing to offer, so the proxy can tell a shortfall the
    /// client can wait out from one that retrying only burns time on.
    pub fn block(&self, now_ms: i64) -> ZcodePoolBlock {
        if self.config.accounts.is_empty() {
            return ZcodePoolBlock::Blocked(
                "账号池里还没有账号。请在 AgentDeck 的 ZCode 账号池设置里添加 Coding Plan 专用 API Key"
                    .to_string(),
            );
        }
        let mut reasons: Vec<String> = Vec::new();
        for account in &self.config.accounts {
            if !account.enabled {
                reasons.push(format!("{} 已停用", account.label));
                continue;
            }
            if account.api_key.trim().is_empty() {
                reasons.push(format!("{} 未填写 API Key", account.label));
                continue;
            }
            if subscription_expired(account, now_ms) {
                reasons.push(format!("{} 订阅已到期", account.label));
                continue;
            }
            if let Some(until) = self
                .cooldowns
                .get(&account.id)
                .copied()
                .filter(|until| *until > now_ms)
            {
                let kind = self
                    .cooldown_kinds
                    .get(&account.id)
                    .copied()
                    .unwrap_or(ZcodeCooldown::Transient);
                let retry = local_clock(until);
                let reason = match kind {
                    ZcodeCooldown::Transient => return ZcodePoolBlock::Transient,
                    ZcodeCooldown::PackageUnavailable => format!(
                        "{} 返回 1113（Key 可能不是 Coding Plan 专用 Key），{retry} 重试",
                        account.label
                    ),
                    ZcodeCooldown::Unauthorized => format!(
                        "{} 被上游拒绝（{}），{retry} 重试",
                        account.label,
                        self.failure_status(&account.id)
                    ),
                };
                reasons.push(reason);
                continue;
            }
            if let Some(quota) = self
                .quotas
                .get(&account.id)
                .filter(|quota| quota.exhausted())
            {
                let (window, resets_at) = if quota.weekly_used_pct.is_some_and(|used| used >= 100.0)
                {
                    ("周额度已用尽", quota.weekly_resets_at.as_deref())
                } else {
                    ("5 小时额度已用尽", quota.five_hour_resets_at.as_deref())
                };
                reasons.push(format!(
                    "{} {window}{}",
                    account.label,
                    reset_clock(resets_at)
                ));
            }
        }
        if reasons.is_empty() {
            return ZcodePoolBlock::Transient;
        }
        ZcodePoolBlock::Blocked(format!(
            "账号池没有可用账号：{}。处理后可在 AgentDeck 点「刷新额度」立即重试",
            reasons.join("；")
        ))
    }

    pub fn snapshot(&self, proxy_url: impl Into<String>, now_ms: i64) -> ZcodePoolSnapshot {
        ZcodePoolSnapshot {
            enabled: self.config.enabled,
            strategy: self.config.strategy,
            proxy_url: proxy_url.into(),
            proxy_key: self.config.proxy_key.clone(),
            current_account_id: self.current_id.clone(),
            accounts: self
                .config
                .accounts
                .iter()
                .map(|account| self.account_view(account, now_ms))
                .collect(),
            updated_at: util::iso_now(),
        }
    }

    fn account_view(&self, account: &ZcodePoolAccount, now_ms: i64) -> ZcodeAccountView {
        let quota = self.quotas.get(&account.id).cloned().unwrap_or_default();
        let cooldown = self
            .cooldowns
            .get(&account.id)
            .copied()
            .filter(|until| *until > now_ms);
        let status = if !account.enabled {
            "disabled"
        } else if account.api_key.trim().is_empty() {
            "unconfigured"
        } else if subscription_expired(account, now_ms) {
            "expired"
        } else if cooldown.is_some() {
            "cooldown"
        } else if quota.exhausted() {
            "exhausted"
        } else if quota.error.is_some() {
            "error"
        } else if quota.updated_at.is_none() {
            "pending"
        } else {
            "ready"
        };
        ZcodeAccountView {
            id: account.id.clone(),
            label: account.label.clone(),
            host: account.host,
            enabled: account.enabled,
            has_key: !account.api_key.trim().is_empty(),
            subscription_expires_at: account.subscription_expires_at.clone(),
            status: status.to_string(),
            last_used_at: self
                .last_used
                .get(&account.id)
                .map(|ms| util::iso_from_millis(*ms)),
            cooldown_until: cooldown.map(util::iso_from_millis),
            quota,
            reset_cards: self
                .reset_cards
                .get(&account.id)
                .cloned()
                .unwrap_or_default(),
        }
    }
}

fn empty_to_none(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn max_remaining(
    quotas: &HashMap<String, ZcodeQuota>,
    candidates: &[ZcodePoolAccount],
) -> Option<ZcodePoolAccount> {
    candidates
        .iter()
        .max_by(|a, b| quota_remaining(quotas, a).total_cmp(&quota_remaining(quotas, b)))
        .cloned()
}

fn drain_or_max(
    quotas: &HashMap<String, ZcodeQuota>,
    candidates: &[ZcodePoolAccount],
    min_five_remaining: f32,
) -> Option<ZcodePoolAccount> {
    let mut drain: Vec<ZcodePoolAccount> = candidates
        .iter()
        .filter(|account| quota_five_remaining(quotas, account) >= min_five_remaining)
        .cloned()
        .collect();
    drain.sort_by(|a, b| {
        quota_reset_ms(quotas, a)
            .unwrap_or(i64::MAX)
            .cmp(&quota_reset_ms(quotas, b).unwrap_or(i64::MAX))
            .then_with(|| quota_remaining(quotas, b).total_cmp(&quota_remaining(quotas, a)))
    });
    drain
        .into_iter()
        .next()
        .or_else(|| max_remaining(quotas, candidates))
}

fn quota_remaining(quotas: &HashMap<String, ZcodeQuota>, account: &ZcodePoolAccount) -> f32 {
    quotas
        .get(&account.id)
        .map(ZcodeQuota::min_remaining)
        .unwrap_or(100.0)
}

fn quota_five_remaining(quotas: &HashMap<String, ZcodeQuota>, account: &ZcodePoolAccount) -> f32 {
    quotas
        .get(&account.id)
        .map(ZcodeQuota::five_remaining)
        .unwrap_or(100.0)
}

fn quota_reset_ms(quotas: &HashMap<String, ZcodeQuota>, account: &ZcodePoolAccount) -> Option<i64> {
    quotas.get(&account.id).and_then(ZcodeQuota::five_reset_ms)
}

fn subscription_expired(account: &ZcodePoolAccount, now_ms: i64) -> bool {
    account
        .subscription_expires_at
        .as_deref()
        .and_then(parse_expiry_ms)
        .map(|expires| now_ms > expires)
        .unwrap_or(false)
}

fn parse_expiry_ms(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    if let Ok(value) = DateTime::parse_from_rfc3339(raw) {
        return Some(value.timestamp_millis());
    }
    let date = NaiveDate::parse_from_str(raw, "%Y-%m-%d").ok()?;
    Some(date.and_hms_opt(23, 59, 59)?.and_utc().timestamp_millis())
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|value| value.timestamp_millis())
}

/// Local wall-clock for a message the user reads; storage stays in UTC.
fn local_clock(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|at| at.with_timezone(&Local).format("%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "-".to_string())
}

/// "，MM-DD HH:MM 重置" when the reset time is known, else empty.
fn reset_clock(resets_at: Option<&str>) -> String {
    resets_at
        .and_then(parse_iso_ms)
        .map(|ms| format!("，{} 重置", local_clock(ms)))
        .unwrap_or_default()
}

pub async fn refresh_quotas(
    client: &Client,
    accounts: &[ZcodePoolAccount],
) -> Vec<(String, ZcodeQuota)> {
    let requests = accounts
        .iter()
        .map(|account| async move { (account.id.clone(), fetch_quota(client, account).await) });
    join_all(requests).await
}

async fn fetch_quota(client: &Client, account: &ZcodePoolAccount) -> ZcodeQuota {
    let mut quota = ZcodeQuota {
        updated_at: Some(util::iso_now()),
        ..ZcodeQuota::default()
    };
    let url = format!("{}{}", account.host.base_url(), QUOTA_PATH);
    let response = client
        .get(url)
        .header("authorization", account.api_key.trim())
        .timeout(QUOTA_REQUEST_TIMEOUT)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            quota.error = Some(format!("额度请求失败：{error}"));
            return quota;
        }
    };
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        quota.error = Some(format!(
            "额度接口返回 {}：{}",
            status.as_u16(),
            util::truncate_chars(&text, 180)
        ));
        return quota;
    }
    let value: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(error) => {
            quota.error = Some(format!("额度响应不是 JSON：{error}"));
            return quota;
        }
    };
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        quota.error = Some(
            value
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("额度接口返回失败")
                .to_string(),
        );
        return quota;
    }
    let Some(data) = value.get("data") else {
        quota.error = Some("额度响应缺少 data".to_string());
        return quota;
    };
    let mut parsed = parse_quota_data(data);
    parsed.updated_at = quota.updated_at;
    parsed
}

pub async fn refresh_subscription_expiries(
    client: &Client,
    accounts: &[ZcodePoolAccount],
) -> Vec<(String, Option<String>)> {
    let requests = accounts.iter().map(|account| async move {
        (
            account.id.clone(),
            fetch_subscription_expiry(client, account).await,
        )
    });
    join_all(requests).await
}

async fn fetch_subscription_expiry(client: &Client, account: &ZcodePoolAccount) -> Option<String> {
    let response = client
        .get(format!("{}{}", account.host.base_url(), SUBSCRIPTION_PATH))
        .header("authorization", account.api_key.trim())
        .timeout(QUOTA_REQUEST_TIMEOUT)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let value: Value = response.json().await.ok()?;
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let subscriptions = value.get("data").and_then(Value::as_array)?;
    let mut best: Option<String> = None;
    for subscription in subscriptions {
        let status = subscription
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !matches!(status, "VALID" | "ACTIVE" | "SUCCESS") {
            continue;
        }
        let auto_renew = subscription
            .get("autoRenew")
            .map(auto_renew_enabled)
            .unwrap_or(false);
        // `valid` can describe the next unpaid billing period (for example
        // 2026-12-19 → 2027-01-19 while nextRenewTime is 2026-12-19). The
        // subscription term ends at nextRenewTime; only without auto-renew and
        // without nextRenewTime do we fall back to the end of `valid`.
        let raw = subscription
            .get("nextRenewTime")
            .and_then(Value::as_str)
            .or_else(|| {
                if auto_renew {
                    None
                } else {
                    subscription
                        .get("valid")
                        .and_then(Value::as_str)
                        .and_then(valid_range_end)
                }
            });
        let Some(expiry) = raw.and_then(parse_beijing_expiry) else {
            continue;
        };
        if best
            .as_ref()
            .map(|current| expiry > *current)
            .unwrap_or(true)
        {
            best = Some(expiry);
        }
    }
    best
}

fn auto_renew_enabled(value: &Value) -> bool {
    value.as_bool() == Some(true) || value.as_i64() == Some(1)
}

/// Subscription `valid` is `start-end` in Beijing local time; split at the
/// separator after the first 19-character datetime instead of on a hyphen.
fn valid_range_end(value: &str) -> Option<&str> {
    let value = value.trim();
    if value.len() > 20 && value.as_bytes().get(19) == Some(&b'-') {
        Some(value[20..].trim())
    } else {
        Some(value)
    }
}

fn parse_beijing_expiry(value: &str) -> Option<String> {
    use chrono::{FixedOffset, NaiveDateTime, TimeZone};
    let value = value.trim();
    let naive = NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S")
        .or_else(|_| {
            NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .map(|date| date.and_hms_opt(23, 59, 59).unwrap_or_default())
        })
        .ok()?;
    let offset = FixedOffset::east_opt(8 * 3600)?;
    let local = offset.from_local_datetime(&naive).single()?;
    Some(local.with_timezone(&Utc).to_rfc3339())
}

pub async fn refresh_reset_cards(
    client: &Client,
    accounts: &[ZcodePoolAccount],
) -> Vec<(String, ZcodeResetCards)> {
    let requests = accounts.iter().map(|account| async move {
        (account.id.clone(), fetch_reset_cards(client, account).await)
    });
    join_all(requests).await
}

async fn fetch_reset_cards(client: &Client, account: &ZcodePoolAccount) -> ZcodeResetCards {
    let url = format!(
        "{}/api/biz/customer-package-reset/list?targetType=PERSONAL",
        account.host.base_url()
    );
    let response = client
        .get(url)
        .header("authorization", account.api_key.trim())
        .timeout(QUOTA_REQUEST_TIMEOUT)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            return ZcodeResetCards {
                error: Some(format!("重置卡请求失败：{error}")),
                ..ZcodeResetCards::default()
            }
        }
    };
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return ZcodeResetCards {
            error: Some(format!("重置卡接口返回 {}", status.as_u16())),
            ..ZcodeResetCards::default()
        };
    }
    let value: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(error) => {
            return ZcodeResetCards {
                error: Some(format!("重置卡响应不是 JSON：{error}")),
                ..ZcodeResetCards::default()
            }
        }
    };
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        return ZcodeResetCards {
            error: Some(
                value
                    .get("msg")
                    .and_then(Value::as_str)
                    .unwrap_or("重置卡接口返回失败")
                    .to_string(),
            ),
            ..ZcodeResetCards::default()
        };
    }
    parse_reset_cards(value.get("data").unwrap_or(&Value::Null))
}

fn parse_reset_cards(data: &Value) -> ZcodeResetCards {
    let parse = |key: &str| -> Vec<ZcodeResetCard> {
        data.get(key)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter(|item| item.get("available").and_then(Value::as_bool) == Some(true))
                    .filter_map(|item| {
                        Some(ZcodeResetCard {
                            record_id: item.get("recordId")?.as_i64()?,
                            grant_type: item
                                .get("grantType")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            expire_time: item
                                .get("expireTime")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            available: true,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    let mut cards = ZcodeResetCards {
        week: parse("weekResets"),
        five_hour: parse("fiveHourResets"),
        error: None,
    };
    cards.week.sort_by(|a, b| a.expire_time.cmp(&b.expire_time));
    cards
        .five_hour
        .sort_by(|a, b| a.expire_time.cmp(&b.expire_time));
    cards
}

/// Consume one available reset card. The call is destructive, so callers must
/// present an explicit confirmation in the UI first.
pub async fn use_reset_card(
    client: &Client,
    account: &ZcodePoolAccount,
    reset_type: &str,
    card: &ZcodeResetCard,
) -> Result<ZcodeResetCards, String> {
    let kind = if reset_type == "week" {
        "WEEK"
    } else if reset_type == "five_hour" {
        "FIVE_HOUR"
    } else {
        return Err("未知的重置卡类型".to_string());
    };
    let body = serde_json::json!({
        "targetType": "PERSONAL",
        "resetType": kind,
        "recordId": card.record_id,
        "grantType": card.grant_type,
        "requestId": Uuid::now_v7().to_string(),
    });
    let response = client
        .post(format!(
            "{}/api/biz/customer-package-reset/use",
            account.host.base_url()
        ))
        .header("authorization", account.api_key.trim())
        .json(&body)
        .timeout(QUOTA_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("使用重置卡失败：{error}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "重置卡接口返回 {}：{}",
            status.as_u16(),
            util::truncate_chars(&text, 180)
        ));
    }
    let value: Value =
        serde_json::from_str(&text).map_err(|error| format!("重置卡响应不是 JSON：{error}"))?;
    if value.get("success").and_then(Value::as_bool) == Some(false)
        || value.get("code").and_then(Value::as_i64) != Some(200)
    {
        return Err(value
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("使用重置卡失败")
            .to_string());
    }
    Ok(fetch_reset_cards(client, account).await)
}

fn parse_quota_data(data: &Value) -> ZcodeQuota {
    let mut quota = ZcodeQuota::default();
    let Some(limits) = data.get("limits").and_then(Value::as_array) else {
        quota.error = Some("额度响应缺少 limits".to_string());
        return quota;
    };
    quota.plan_level = data
        .get("level")
        .and_then(Value::as_str)
        .map(str::to_string);
    for limit in limits {
        let kind = limit
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let unit = limit
            .get("unit")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let number = limit
            .get("number")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let is_credit_or_token = matches!(kind, "TOKENS_LIMIT" | "CREDIT_LIMIT");
        if is_credit_or_token && unit == 3 && number == 5 {
            quota.five_hour_used_pct = percentage(limit).or_else(|| usage_percentage(limit));
            quota.five_hour_resets_at = next_reset(limit);
        } else if is_credit_or_token && unit == 6 && number == 1 {
            quota.weekly_used_pct = percentage(limit).or_else(|| usage_percentage(limit));
            quota.weekly_resets_at = next_reset(limit);
        } else if kind == "TIME_LIMIT" && unit == 5 && number == 1 {
            quota.tool_used_pct = percentage(limit);
            quota.tool_remaining = limit
                .get("remaining")
                .and_then(Value::as_f64)
                .map(|value| value as f32);
        }
    }
    if quota.five_hour_used_pct.is_none() && quota.weekly_used_pct.is_none() {
        quota.error = Some("额度响应中没有可识别的 5 小时/周额度项".to_string());
    }
    quota
}

fn percentage(value: &Value) -> Option<f32> {
    value
        .get("percentage")
        .and_then(Value::as_f64)
        .map(|value| (value.clamp(0.0, 100.0) as f32 * 10.0).round() / 10.0)
}

/// BigModel returns CREDIT_LIMIT entries whose percentage can be omitted in
/// some plans. Derive used percentage from the total/remaining credit instead.
fn usage_percentage(value: &Value) -> Option<f32> {
    let total = value.get("usage").and_then(Value::as_f64)?;
    let remaining = value.get("remaining").and_then(Value::as_f64)?;
    if total <= 0.0 {
        return None;
    }
    Some(
        (((total - remaining).max(0.0) / total * 100.0).clamp(0.0, 100.0) as f32 * 10.0).round()
            / 10.0,
    )
}

fn next_reset(value: &Value) -> Option<String> {
    value
        .get("nextResetTime")
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
        .map(util::iso_from_millis)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn account(id: &str, host: ZcodePoolHost) -> ZcodePoolAccount {
        ZcodePoolAccount {
            id: id.to_string(),
            label: id.to_string(),
            host,
            api_key: "test-key".to_string(),
            subscription_expires_at: None,
            enabled: true,
        }
    }

    fn pool_with(accounts: Vec<ZcodePoolAccount>) -> ZcodePool {
        ZcodePool {
            config: ZcodePoolConfig {
                enabled: true,
                accounts,
                ..ZcodePoolConfig::default()
            },
            ..ZcodePool::default()
        }
    }

    fn quota(five: f32, five_reset: i64, weekly: f32) -> ZcodeQuota {
        ZcodeQuota {
            five_hour_used_pct: Some(five),
            five_hour_remaining_pct: Some(100.0 - five),
            five_hour_resets_at: Some(util::iso_from_millis(five_reset)),
            weekly_used_pct: Some(weekly),
            weekly_remaining_pct: Some(100.0 - weekly),
            updated_at: Some(util::iso_now()),
            ..ZcodeQuota::default()
        }
    }

    #[test]
    fn polls_quotas_even_when_routing_is_disabled() {
        let mut pool = pool_with(vec![account("a", ZcodePoolHost::Bigmodel)]);
        pool.config.enabled = false;
        assert!(pool.refresh_due());
        assert_eq!(pool.begin_refresh().len(), 1);
    }

    #[test]
    fn parses_official_quota_payload() {
        let value = json!({
            "code": 200,
            "success": true,
            "data": {
                "level": "max",
                "limits": [
                    {"type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 42, "nextResetTime": 1778753640304_i64},
                    {"type": "TOKENS_LIMIT", "unit": 6, "number": 1, "percentage": 78, "nextResetTime": 1781345721976_i64},
                    {"type": "TIME_LIMIT", "unit": 5, "number": 1, "usage": 100, "remaining": 25, "percentage": 75}
                ]
            }
        });
        let quota = parse_quota_data(&value["data"]);
        assert_eq!(quota.five_hour_used_pct, Some(42.0));
        assert_eq!(quota.weekly_used_pct, Some(78.0));
        assert_eq!(quota.plan_level.as_deref(), Some("max"));
        assert_eq!(quota.tool_remaining, Some(25.0));
        assert!(quota.five_hour_resets_at.is_some());
    }

    #[test]
    fn parses_credit_limit_payload_used_by_coding_plan() {
        let value = json!({
            "code": 200,
            "success": true,
            "data": {
                "level": "max",
                "limits": [
                    {"type": "CREDIT_LIMIT", "unit": 3, "number": 5, "usage": 28000, "currentValue": 0, "remaining": 21000, "percentage": 25},
                    {"type": "CREDIT_LIMIT", "unit": 6, "number": 1, "usage": 140000, "currentValue": 0, "remaining": 140000, "percentage": 0, "nextResetTime": 1797039807998_i64}
                ]
            }
        });
        let quota = parse_quota_data(&value["data"]);
        assert_eq!(quota.five_hour_used_pct, Some(25.0));
        assert_eq!(quota.weekly_used_pct, Some(0.0));
        assert_eq!(quota.plan_level.as_deref(), Some("max"));
        assert!(quota.five_hour_resets_at.is_none());
        assert!(quota.weekly_resets_at.is_some());
        assert!(quota.error.is_none());
    }

    #[test]
    fn parses_subscription_valid_range() {
        assert_eq!(
            valid_range_end("2026-12-19 10:00:00-2027-01-19 10:00:00"),
            Some("2027-01-19 10:00:00")
        );
        assert_eq!(
            parse_beijing_expiry("2027-01-19 10:00:00").as_deref(),
            Some("2027-01-19T02:00:00+00:00")
        );
    }

    #[test]
    fn prefers_next_renew_over_future_valid_period() {
        let value = json!({
            "status": "VALID",
            "valid": "2026-12-19 10:00:00-2027-01-19 10:00:00",
            "autoRenew": 0,
            "nextRenewTime": "2026-12-19"
        });
        let expiry = value
            .get("nextRenewTime")
            .and_then(Value::as_str)
            .and_then(parse_beijing_expiry);
        assert_eq!(expiry.as_deref(), Some("2026-12-19T15:59:59+00:00"));
    }

    #[test]
    fn parses_available_reset_cards_only() {
        let data = json!({
            "weekResets": [
                {"recordId": 302, "grantType": "PACKAGE_GIFT", "expireTime": "2026-12-20 23:59:59", "available": true},
                {"recordId": 300, "grantType": "PACKAGE_GIFT", "expireTime": "2026-09-01 23:59:59", "available": false}
            ],
            "fiveHourResets": [
                {"recordId": 401, "grantType": "ACTIVITY", "expireTime": "2026-12-10 12:00:00", "available": true}
            ]
        });
        let cards = parse_reset_cards(&data);
        assert_eq!(cards.week.len(), 1);
        assert_eq!(cards.week[0].record_id, 302);
        assert_eq!(cards.five_hour.len(), 1);
        assert_eq!(cards.five_hour[0].record_id, 401);
    }

    #[test]
    fn smart_strategy_sticks_and_drains_near_reset() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![
            account("a", ZcodePoolHost::Bigmodel),
            account("b", ZcodePoolHost::Bigmodel),
        ]);
        pool.apply_quota("a", quota(10.0, now + 30 * 60_000, 20.0));
        pool.apply_quota("b", quota(50.0, now + 60 * 60_000, 30.0));
        let first = pool.pick(now).unwrap();
        assert_eq!(first.id, "a");
        // A is current and above the 20% safety floor, so keep using it.
        let second = pool.pick(now).unwrap();
        assert_eq!(second.id, "a");
    }

    #[test]
    fn drain_strategy_prefers_earliest_reset() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![
            account("slow", ZcodePoolHost::Bigmodel),
            account("soon", ZcodePoolHost::Bigmodel),
        ]);
        pool.apply_quota("slow", quota(20.0, now + 3 * 60 * 60_000, 20.0));
        pool.apply_quota("soon", quota(50.0, now + 15 * 60_000, 30.0));
        pool.set_strategy(ZcodePoolStrategy::Drain);
        assert_eq!(pool.pick(now).unwrap().id, "soon");
    }

    #[test]
    fn skips_exhausted_accounts() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![
            account("done", ZcodePoolHost::Bigmodel),
            account("ready", ZcodePoolHost::Bigmodel),
        ]);
        pool.apply_quota("done", quota(100.0, now + 60_000, 20.0));
        pool.apply_quota("ready", quota(45.0, now + 60 * 60_000, 10.0));
        assert_eq!(pool.pick(now).unwrap().id, "ready");
    }

    #[test]
    fn parses_subscription_expiry() {
        assert!(parse_expiry_ms("2027-01-31").is_some());
        assert!(parse_expiry_ms("2027-01-31T23:59:59+08:00").is_some());
        assert!(parse_expiry_ms("not-a-date").is_none());
    }

    #[test]
    fn package_1113_gets_a_long_cooldown() {
        let mut pool = ZcodePool::default();
        let now = Utc::now().timestamp_millis();
        pool.mark_failure(
            "a",
            StatusCode::TOO_MANY_REQUESTS,
            "[1113][余额不足或无可用资源包]",
        );
        let until = pool.cooldowns.get("a").copied().unwrap_or(0);
        assert!(until >= now + 29 * 60 * 1000);
        assert!(pool
            .quotas
            .get("a")
            .and_then(|q| q.error.as_deref())
            .unwrap_or("")
            .contains("1113"));
    }

    #[test]
    fn quota_poll_keeps_a_1113_cooldown() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![account("a", ZcodePoolHost::Bigmodel)]);
        pool.mark_failure(
            "a",
            StatusCode::TOO_MANY_REQUESTS,
            "[1113][余额不足或无可用资源包]",
        );
        // The quota endpoint accepts the same key the model endpoint refused.
        pool.apply_quota("a", quota(10.0, now + 60_000, 20.0));
        assert!(pool.pick(now + 1000).is_none());
        assert!(pool
            .quotas
            .get("a")
            .and_then(|q| q.error.as_deref())
            .unwrap_or("")
            .contains("1113"));
    }

    #[test]
    fn quota_poll_keeps_an_auth_cooldown() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![account("a", ZcodePoolHost::Bigmodel)]);
        pool.mark_failure("a", StatusCode::UNAUTHORIZED, "Authorization Token 非法");
        pool.apply_quota("a", quota(10.0, now + 60_000, 20.0));
        assert!(pool.pick(now + 1000).is_none());
    }

    #[test]
    fn quota_poll_still_clears_a_transient_cooldown() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![account("a", ZcodePoolHost::Bigmodel)]);
        pool.mark_failure("a", StatusCode::TOO_MANY_REQUESTS, "[1302][速率限制]");
        assert!(pool.pick(now + 1000).is_none());
        pool.apply_quota("a", quota(10.0, now + 60_000, 20.0));
        assert_eq!(pool.pick(now + 1000).unwrap().id, "a");
    }

    #[test]
    fn replacing_the_key_lifts_a_1113_cooldown() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![account("a", ZcodePoolHost::Bigmodel)]);
        pool.mark_failure("a", StatusCode::TOO_MANY_REQUESTS, "[1113][余额不足]");
        let edit = |key: Option<&str>| ZcodeAccountInput {
            id: Some("a".to_string()),
            label: "a".to_string(),
            host: ZcodePoolHost::Bigmodel,
            api_key: key.map(str::to_string),
            subscription_expires_at: None,
            enabled: None,
        };
        // Saving anything else must not lift the old key's cooldown.
        pool.upsert(edit(None)).unwrap();
        assert!(pool.pick(now + 1000).is_none());
        pool.upsert(edit(Some("new.secret"))).unwrap();
        assert_eq!(pool.pick(now + 1000).unwrap().id, "a");
        assert!(pool.quotas.get("a").unwrap().error.is_none());
    }

    #[test]
    fn manual_refresh_forgets_a_1113_failure() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![account("a", ZcodePoolHost::Bigmodel)]);
        pool.mark_failure("a", StatusCode::TOO_MANY_REQUESTS, "[1113][余额不足]");
        pool.clear_failures();
        // A later clean poll must not resurrect the cleared verdict either.
        pool.apply_quota("a", quota(10.0, now + 60_000, 20.0));
        assert_eq!(pool.pick(now + 1000).unwrap().id, "a");
        assert!(pool.quotas.get("a").unwrap().error.is_none());
    }

    #[test]
    fn block_explains_every_unusable_account() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![
            account("a", ZcodePoolHost::Bigmodel),
            account("b", ZcodePoolHost::Bigmodel),
            account("c", ZcodePoolHost::Bigmodel),
        ]);
        pool.mark_failure(
            "a",
            StatusCode::TOO_MANY_REQUESTS,
            "[1113][余额不足或无可用资源包]",
        );
        let mut drained = quota(10.0, now + 60_000, 100.0);
        drained.weekly_resets_at = Some(util::iso_from_millis(now + 3 * 60 * 60_000));
        pool.apply_quota("b", drained);
        pool.config.accounts[2].enabled = false;
        let ZcodePoolBlock::Blocked(message) = pool.block(now) else {
            panic!("expected a blocked pool");
        };
        assert!(message.contains("a 返回 1113"));
        assert!(message.contains("Coding Plan 专用 Key"));
        assert!(message.contains("b 周额度已用尽"));
        assert!(message.contains("c 已停用"));
        assert!(message.contains("刷新额度"));
    }

    #[test]
    fn block_waits_out_only_transient_cooldowns() {
        let now = Utc::now().timestamp_millis();
        let mut pool = pool_with(vec![
            account("a", ZcodePoolHost::Bigmodel),
            account("b", ZcodePoolHost::Bigmodel),
        ]);
        pool.mark_failure(
            "a",
            StatusCode::TOO_MANY_REQUESTS,
            "[1113][余额不足或无可用资源包]",
        );
        // A rate-limited sibling comes back on its own, so let the client wait.
        pool.mark_failure("b", StatusCode::TOO_MANY_REQUESTS, "[1302][速率限制]");
        assert_eq!(pool.block(now), ZcodePoolBlock::Transient);
        pool.mark_failure(
            "b",
            StatusCode::UNAUTHORIZED,
            "[1000]Authorization Token 非法",
        );
        let ZcodePoolBlock::Blocked(message) = pool.block(now) else {
            panic!("expected a blocked pool");
        };
        assert!(message.contains("b 被上游拒绝（401）"));
    }

    #[test]
    fn block_names_an_empty_pool() {
        let pool = pool_with(vec![]);
        let ZcodePoolBlock::Blocked(message) = pool.block(0) else {
            panic!("expected a blocked pool");
        };
        assert!(message.contains("还没有账号"));
    }
}

/// Background quota polling. The first refresh is intentionally delayed so a
/// cold app start is not blocked, and network work runs off the widget loop.
pub async fn run(shared: crate::state::SharedState) {
    tokio::time::sleep(Duration::from_secs(5)).await;
    loop {
        let due = {
            let inner = shared.inner.lock().await;
            inner.zcode_pool.refresh_due()
        };
        if due {
            shared.refresh_zcode_pool().await;
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

#[test]
fn upserts_edits_and_deletes_accounts_without_losing_keys() {
    let mut pool = ZcodePool::default();
    pool.upsert(ZcodeAccountInput {
        id: None,
        label: "Max 1".to_string(),
        host: ZcodePoolHost::Bigmodel,
        api_key: Some("id.secret".to_string()),
        subscription_expires_at: Some("2027-06-30".to_string()),
        enabled: Some(true),
    })
    .unwrap();
    let id = pool.config.accounts[0].id.clone();
    pool.upsert(ZcodeAccountInput {
        id: Some(id.clone()),
        label: "Max 1 edited".to_string(),
        host: ZcodePoolHost::Bigmodel,
        api_key: None,
        subscription_expires_at: Some("2027-07-01".to_string()),
        enabled: Some(false),
    })
    .unwrap();
    assert_eq!(pool.config.accounts[0].label, "Max 1 edited");
    assert_eq!(pool.config.accounts[0].api_key, "id.secret");
    assert!(!pool.config.accounts[0].enabled);
    assert!(pool.delete(&id));
    assert!(pool.config.accounts.is_empty());
}
