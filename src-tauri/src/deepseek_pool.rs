//! DeepSeek API-key pool: balance monitoring, low-balance alerts, and an
//! OpenAI-compatible local proxy that fails over between keys at request
//! boundaries. It is deliberately separate from the ZCode Coding Plan pool:
//! DeepSeek uses pay-as-you-go balances instead of 5h/weekly subscription
//! windows.

use crate::util;
use chrono::Utc;
use futures_util::future::join_all;
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const CONFIG_FILE: &str = "deepseek-pool.json";
const REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const IDLE_RESELECT_MS: i64 = 5 * 60 * 1000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_BASE_URL: &str = "https://api.deepseek.com";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeepseekStrategy {
    Smart,
    Sticky,
    Balance,
}

impl Default for DeepseekStrategy {
    fn default() -> Self {
        Self::Smart
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepseekAccount {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default = "default_threshold")]
    pub low_balance_threshold: f64,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_base_url() -> String {
    DEFAULT_BASE_URL.to_string()
}

fn default_threshold() -> f64 {
    20.0
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepseekPoolConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub strategy: DeepseekStrategy,
    #[serde(default)]
    pub proxy_key: String,
    #[serde(default)]
    pub accounts: Vec<DeepseekAccount>,
}

impl Default for DeepseekPoolConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            strategy: DeepseekStrategy::default(),
            proxy_key: String::new(),
            accounts: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepseekAccountInput {
    #[serde(default)]
    pub id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub low_balance_threshold: Option<f64>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepseekBalance {
    #[serde(default)]
    pub currency: String,
    #[serde(default)]
    pub total: f64,
    #[serde(default)]
    pub granted: f64,
    #[serde(default)]
    pub topped_up: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepseekBalanceState {
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub balances: Vec<DeepseekBalance>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

impl DeepseekBalanceState {
    fn primary_total(&self) -> f64 {
        self.balances
            .iter()
            .map(|balance| balance.total)
            .fold(0.0, f64::max)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepseekAccountView {
    pub id: String,
    pub label: String,
    pub enabled: bool,
    pub has_key: bool,
    pub base_url: String,
    pub low_balance_threshold: f64,
    pub status: String,
    pub current: bool,
    pub available: bool,
    pub balances: Vec<DeepseekBalance>,
    pub error: Option<String>,
    pub updated_at: Option<String>,
    pub last_used_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepseekPoolSnapshot {
    pub enabled: bool,
    pub strategy: DeepseekStrategy,
    pub proxy_url: String,
    pub proxy_key: String,
    pub current_account_id: Option<String>,
    pub accounts: Vec<DeepseekAccountView>,
    pub updated_at: String,
}

pub struct DeepseekPool {
    pub config: DeepseekPoolConfig,
    balances: HashMap<String, DeepseekBalanceState>,
    cooldowns: HashMap<String, i64>,
    last_used: HashMap<String, i64>,
    last_request_ms: Option<i64>,
    current_id: Option<String>,
    last_refresh: Option<Instant>,
    alerted: HashSet<String>,
}

impl Default for DeepseekPool {
    fn default() -> Self {
        Self {
            config: DeepseekPoolConfig::default(),
            balances: HashMap::new(),
            cooldowns: HashMap::new(),
            last_used: HashMap::new(),
            last_request_ms: None,
            current_id: None,
            last_refresh: None,
            alerted: HashSet::new(),
        }
    }
}

impl DeepseekPool {
    pub fn load(app_home: &Path) -> Self {
        let path = app_home.join(CONFIG_FILE);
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
        let path = app_home.join(CONFIG_FILE);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("无法创建账号池目录：{error}"))?;
        }
        let bytes = serde_json::to_vec_pretty(&self.config)
            .map_err(|error| format!("无法序列化 DeepSeek 账号池：{error}"))?;
        fs::write(&path, bytes).map_err(|error| format!("无法保存 DeepSeek 账号池：{error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn upsert(&mut self, input: DeepseekAccountInput) -> Result<(), String> {
        let label = input.label.trim();
        if label.is_empty() {
            return Err("账号名称不能为空".to_string());
        }
        let api_key = input.api_key.unwrap_or_default().trim().to_string();
        let threshold = input
            .low_balance_threshold
            .unwrap_or(20.0)
            .clamp(0.0, 100_000.0);
        let base_url = input
            .base_url
            .unwrap_or_default()
            .trim()
            .trim_end_matches('/')
            .to_string();
        if let Some(id) = input.id.as_deref() {
            let Some(account) = self.config.accounts.iter_mut().find(|item| item.id == id) else {
                return Err("账号不存在".to_string());
            };
            account.label = label.to_string();
            if !api_key.is_empty() {
                account.api_key = api_key;
            }
            if !base_url.is_empty() {
                account.base_url = base_url;
            }
            account.low_balance_threshold = threshold;
            if let Some(enabled) = input.enabled {
                account.enabled = enabled;
            }
        } else {
            let id = Uuid::now_v7().to_string();
            self.config.accounts.push(DeepseekAccount {
                id,
                label: label.to_string(),
                api_key,
                base_url: if base_url.is_empty() {
                    default_base_url()
                } else {
                    base_url
                },
                low_balance_threshold: threshold,
                enabled: input.enabled.unwrap_or(true),
            });
        }
        self.last_refresh = None;
        self.alerted.clear();
        Ok(())
    }

    pub fn delete(&mut self, id: &str) -> bool {
        let before = self.config.accounts.len();
        self.config.accounts.retain(|account| account.id != id);
        self.balances.remove(id);
        self.cooldowns.remove(id);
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

    pub fn set_strategy(&mut self, strategy: DeepseekStrategy) {
        self.config.strategy = strategy;
    }

    pub fn refresh_due(&self) -> bool {
        self.config
            .accounts
            .iter()
            .any(|account| account.enabled && !account.api_key.trim().is_empty())
            && self
                .last_refresh
                .map(|last| last.elapsed() >= REFRESH_INTERVAL)
                .unwrap_or(true)
    }

    pub fn begin_refresh(&mut self) -> Vec<DeepseekAccount> {
        self.last_refresh = Some(Instant::now());
        self.config
            .accounts
            .iter()
            .filter(|account| account.enabled && !account.api_key.trim().is_empty())
            .cloned()
            .collect()
    }

    pub fn apply_balance(&mut self, id: &str, balance: DeepseekBalanceState) {
        self.balances.insert(id.to_string(), balance);
    }

    pub fn mark_failure(&mut self, id: &str, status: StatusCode) {
        let cooldown_ms = match status.as_u16() {
            401 | 402 | 403 => 60 * 60 * 1000,
            429 => 60 * 1000,
            _ => 30 * 1000,
        };
        self.cooldowns
            .insert(id.to_string(), Utc::now().timestamp_millis() + cooldown_ms);
        self.alerted.remove(id);
    }

    pub fn mark_success(&mut self, id: &str) {
        self.cooldowns.remove(id);
        self.last_used
            .insert(id.to_string(), Utc::now().timestamp_millis());
        self.current_id = Some(id.to_string());
    }

    pub fn pick(&mut self, now_ms: i64) -> Option<DeepseekAccount> {
        if !self.config.enabled {
            return None;
        }
        // Re-evaluate after a long idle gap; prompt cache and provider affinity
        // are no longer useful, so the old "current" account should not stick.
        if self
            .last_request_ms
            .map(|last| now_ms.saturating_sub(last) >= IDLE_RESELECT_MS)
            .unwrap_or(false)
        {
            self.current_id = None;
        }
        self.last_request_ms = Some(now_ms);
        let candidates: Vec<DeepseekAccount> = self
            .config
            .accounts
            .iter()
            .filter(|account| {
                account.enabled
                    && !account.api_key.trim().is_empty()
                    && self
                        .cooldowns
                        .get(&account.id)
                        .map(|until| *until <= now_ms)
                        .unwrap_or(true)
            })
            .filter(|account| {
                self.balances
                    .get(&account.id)
                    .map(|balance| balance.available && balance.primary_total() > 0.0)
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        if candidates.is_empty() {
            return None;
        }
        let chosen = match self.config.strategy {
            DeepseekStrategy::Sticky => candidates
                .iter()
                .find(|account| self.current_id.as_deref() == Some(account.id.as_str()))
                .cloned()
                .unwrap_or_else(|| self.largest_balance(&candidates)),
            DeepseekStrategy::Smart => {
                let current = candidates
                    .iter()
                    .find(|account| self.current_id.as_deref() == Some(account.id.as_str()));
                match current {
                    Some(account)
                        if self
                            .balances
                            .get(&account.id)
                            .map(|balance| balance.primary_total() > account.low_balance_threshold)
                            .unwrap_or(false) =>
                    {
                        account.clone()
                    }
                    _ => self.largest_balance(&candidates),
                }
            }
            DeepseekStrategy::Balance => self.largest_balance(&candidates),
        };
        self.current_id = Some(chosen.id.clone());
        Some(chosen)
    }

    fn largest_balance(&self, accounts: &[DeepseekAccount]) -> DeepseekAccount {
        accounts
            .iter()
            .max_by(|a, b| {
                let balance_a = self
                    .balances
                    .get(&a.id)
                    .map(DeepseekBalanceState::primary_total)
                    .unwrap_or(0.0);
                let balance_b = self
                    .balances
                    .get(&b.id)
                    .map(DeepseekBalanceState::primary_total)
                    .unwrap_or(0.0);
                balance_a
                    .partial_cmp(&balance_b)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .cloned()
            .unwrap_or_else(|| accounts[0].clone())
    }

    pub fn snapshot(&self, proxy_url: impl Into<String>, now_ms: i64) -> DeepseekPoolSnapshot {
        DeepseekPoolSnapshot {
            enabled: self.config.enabled,
            strategy: self.config.strategy,
            proxy_url: proxy_url.into(),
            proxy_key: self.config.proxy_key.clone(),
            current_account_id: self.current_id.clone(),
            accounts: self
                .config
                .accounts
                .iter()
                .map(|account| {
                    let balance = self.balances.get(&account.id).cloned().unwrap_or_default();
                    let cooling = self
                        .cooldowns
                        .get(&account.id)
                        .map(|until| *until > now_ms)
                        .unwrap_or(false);
                    let status = if !account.enabled {
                        "disabled"
                    } else if account.api_key.trim().is_empty() {
                        "unconfigured"
                    } else if cooling {
                        "cooldown"
                    } else if balance.error.is_some() {
                        "error"
                    } else if balance.updated_at.is_none() {
                        "pending"
                    } else if !balance.available || balance.primary_total() <= 0.0 {
                        "empty"
                    } else if balance.primary_total() <= account.low_balance_threshold {
                        "low"
                    } else {
                        "ready"
                    };
                    DeepseekAccountView {
                        id: account.id.clone(),
                        label: account.label.clone(),
                        enabled: account.enabled,
                        has_key: !account.api_key.trim().is_empty(),
                        base_url: account.base_url.clone(),
                        low_balance_threshold: account.low_balance_threshold,
                        status: status.to_string(),
                        current: self.current_id.as_deref() == Some(account.id.as_str()),
                        available: balance.available,
                        balances: balance.balances.clone(),
                        error: balance.error.clone(),
                        updated_at: balance.updated_at.clone(),
                        last_used_at: self
                            .last_used
                            .get(&account.id)
                            .map(|ms| util::iso_from_millis(*ms)),
                    }
                })
                .collect(),
            updated_at: util::iso_now(),
        }
    }

    /// Accounts that crossed below threshold since the last alert. Clears the
    /// alert only after the account recovers above the threshold.
    pub fn low_balance_alerts(&mut self) -> Vec<(String, f64, String)> {
        let mut result = Vec::new();
        for account in &self.config.accounts {
            let Some(balance) = self.balances.get(&account.id) else {
                continue;
            };
            let total = balance.primary_total();
            let is_low = account.enabled
                && balance.available
                && balance.updated_at.is_some()
                && total <= account.low_balance_threshold;
            if is_low && !self.alerted.contains(&account.id) {
                self.alerted.insert(account.id.clone());
                let currency = balance
                    .balances
                    .first()
                    .map(|item| item.currency.as_str())
                    .unwrap_or("");
                result.push((account.label.clone(), total, currency.to_string()));
            } else if !is_low && self.alerted.contains(&account.id) {
                self.alerted.remove(&account.id);
            }
        }
        result
    }
}

pub async fn refresh_balances(
    client: &Client,
    accounts: &[DeepseekAccount],
) -> Vec<(String, DeepseekBalanceState)> {
    let requests = accounts
        .iter()
        .map(|account| async move { (account.id.clone(), fetch_balance(client, account).await) });
    join_all(requests).await
}

async fn fetch_balance(client: &Client, account: &DeepseekAccount) -> DeepseekBalanceState {
    let response = client
        .get(format!(
            "{}/user/balance",
            account.base_url.trim_end_matches('/')
        ))
        .header(
            "authorization",
            format!("Bearer {}", account.api_key.trim()),
        )
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            return DeepseekBalanceState {
                error: Some(format!("余额请求失败：{error}")),
                updated_at: Some(util::iso_now()),
                ..DeepseekBalanceState::default()
            }
        }
    };
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return DeepseekBalanceState {
            available: false,
            error: Some(format!(
                "余额接口返回 {}：{}",
                status.as_u16(),
                util::truncate_chars(&text, 160)
            )),
            updated_at: Some(util::iso_now()),
            ..DeepseekBalanceState::default()
        };
    }
    let value: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(error) => {
            return DeepseekBalanceState {
                error: Some(format!("余额响应不是 JSON：{error}")),
                updated_at: Some(util::iso_now()),
                ..DeepseekBalanceState::default()
            }
        }
    };
    let available = value
        .get("is_available")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let balances = value
        .get("balance_infos")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| DeepseekBalance {
                    currency: item
                        .get("currency")
                        .and_then(Value::as_str)
                        .unwrap_or("CNY")
                        .to_string(),
                    total: parse_amount(item.get("total_balance")),
                    granted: parse_amount(item.get("granted_balance")),
                    topped_up: parse_amount(item.get("topped_up_balance")),
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    DeepseekBalanceState {
        available,
        balances,
        error: None,
        updated_at: Some(util::iso_now()),
    }
}

fn parse_amount(value: Option<&Value>) -> f64 {
    value
        .and_then(|value| {
            value
                .as_str()
                .and_then(|text| text.parse::<f64>().ok())
                .or_else(|| value.as_f64())
        })
        .unwrap_or(0.0)
}

/// Background balance polling. Polling is independent of proxy routing so
/// configured keys still report their balance while the proxy is disabled.
pub async fn run(shared: crate::state::SharedState) {
    tokio::time::sleep(Duration::from_secs(5)).await;
    loop {
        let due = {
            let inner = shared.inner.lock().await;
            inner.deepseek_pool.refresh_due()
        };
        if due {
            shared.refresh_deepseek_pool().await;
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn account(id: &str) -> DeepseekAccount {
        DeepseekAccount {
            id: id.to_string(),
            label: id.to_string(),
            api_key: "sk-test".to_string(),
            base_url: DEFAULT_BASE_URL.to_string(),
            low_balance_threshold: 20.0,
            enabled: true,
        }
    }

    #[test]
    fn idle_gap_reevaluates_instead_of_sticking_to_current() {
        let mut pool = DeepseekPool {
            config: DeepseekPoolConfig {
                enabled: true,
                accounts: vec![account("a"), account("b")],
                ..DeepseekPoolConfig::default()
            },
            ..DeepseekPool::default()
        };
        let balance = |total| DeepseekBalanceState {
            available: true,
            balances: vec![DeepseekBalance {
                currency: "CNY".into(),
                total,
                ..Default::default()
            }],
            updated_at: Some(util::iso_now()),
            ..Default::default()
        };
        pool.apply_balance("a", balance(100.0));
        pool.apply_balance("b", balance(200.0));
        let first = pool.pick(1_000).expect("first pick");
        assert_eq!(first.id, "b");
        pool.mark_success("b");
        pool.apply_balance("a", balance(300.0));
        // Without an idle gap smart sticks to the current b account.
        assert_eq!(pool.pick(2_000).expect("sticky pick").id, "b");
        // After the idle threshold the pool re-evaluates and picks the best.
        let later = 2_000 + IDLE_RESELECT_MS + 1;
        assert_eq!(pool.pick(later).expect("idle pick").id, "a");
    }

    #[test]
    fn parses_balance_payload() {
        let value = json!({
            "is_available": true,
            "balance_infos": [{"currency":"CNY","total_balance":"416.88","granted_balance":"0.00","topped_up_balance":"416.88"}]
        });
        let available = value
            .get("is_available")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let total = parse_amount(value.pointer("/balance_infos/0/total_balance"));
        assert!(available);
        assert!((total - 416.88).abs() < 0.001);
    }

    #[test]
    fn smart_picks_current_above_threshold_then_largest() {
        let mut pool = DeepseekPool {
            config: DeepseekPoolConfig {
                enabled: true,
                accounts: vec![account("a"), account("b")],
                ..DeepseekPoolConfig::default()
            },
            ..DeepseekPool::default()
        };
        let low = DeepseekBalanceState {
            available: true,
            balances: vec![DeepseekBalance {
                currency: "CNY".into(),
                total: 10.0,
                ..Default::default()
            }],
            updated_at: Some(util::iso_now()),
            ..Default::default()
        };
        let high = DeepseekBalanceState {
            available: true,
            balances: vec![DeepseekBalance {
                currency: "CNY".into(),
                total: 100.0,
                ..Default::default()
            }],
            updated_at: Some(util::iso_now()),
            ..Default::default()
        };
        pool.apply_balance("a", high.clone());
        pool.apply_balance("b", high.clone());
        let first = pool.pick(0).unwrap();
        assert_eq!(first.id, "b");
        pool.mark_success("b");
        pool.apply_balance("b", low);
        let second = pool.pick(0).unwrap();
        assert_eq!(second.id, "a");
    }
}
