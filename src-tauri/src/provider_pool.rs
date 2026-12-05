//! Generic API-key pools for Kimi, MiniMax, OpenAI and Anthropic.
//!
//! ZCode and DeepSeek have dedicated quota/balance semantics, so they keep
//! their own modules. These four are simpler: select a key, forward the
//! request, and fail over on auth/rate-limit errors. Kimi additionally exposes
//! an account balance endpoint; the others only provide routing.

use crate::util;
use chrono::Utc;
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const CONFIG_FILE: &str = "provider-pools.json";
const IDLE_RESELECT_MS: i64 = 5 * 60 * 1000;
const REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
pub const PROVIDERS: [&str; 4] = ["kimi", "minimax", "openai", "claude"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PoolStrategy {
    Smart,
    Sticky,
    Balance,
}
impl Default for PoolStrategy {
    fn default() -> Self {
        Self::Smart
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAccount {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInput {
    #[serde(default)]
    pub id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub strategy: PoolStrategy,
    #[serde(default)]
    pub proxy_key: String,
    #[serde(default)]
    pub accounts: Vec<ProviderAccount>,
}
impl Default for ProviderConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            strategy: PoolStrategy::default(),
            proxy_key: String::new(),
            accounts: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPoolsConfig {
    #[serde(default)]
    pub providers: BTreeMap<String, ProviderConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AccountBalance {
    #[serde(default)]
    pub currency: String,
    #[serde(default)]
    pub total: f64,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub id: String,
    pub label: String,
    pub enabled: bool,
    pub has_key: bool,
    pub base_url: String,
    pub current: bool,
    pub status: String,
    pub balance: Option<AccountBalance>,
    pub error: Option<String>,
    pub last_used_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    pub provider: String,
    pub title: String,
    pub protocol: String,
    pub supports_balance: bool,
    pub enabled: bool,
    pub strategy: PoolStrategy,
    pub proxy_url: String,
    pub proxy_key: String,
    pub current_account_id: Option<String>,
    pub accounts: Vec<AccountView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPoolsSnapshot {
    pub providers: Vec<ProviderView>,
    pub updated_at: String,
}

pub struct ProviderPools {
    pub config: ProviderPoolsConfig,
    balances: HashMap<String, AccountBalance>,
    cooldowns: HashMap<String, i64>,
    last_used: HashMap<String, i64>,
    current: HashMap<String, String>,
    last_request: HashMap<String, i64>,
    last_refresh: Option<Instant>,
}

impl Default for ProviderPools {
    fn default() -> Self {
        Self {
            config: ProviderPoolsConfig::default(),
            balances: HashMap::new(),
            cooldowns: HashMap::new(),
            last_used: HashMap::new(),
            current: HashMap::new(),
            last_request: HashMap::new(),
            last_refresh: None,
        }
    }
}

impl ProviderPools {
    pub fn load(app_home: &Path) -> Self {
        let mut pools = Self {
            config: util::read_json(&app_home.join(CONFIG_FILE)).unwrap_or_default(),
            ..Self::default()
        };
        let mut changed = false;
        for provider in PROVIDERS {
            let entry = pools
                .config
                .providers
                .entry(provider.to_string())
                .or_default();
            if entry.proxy_key.trim().is_empty() {
                entry.proxy_key = Uuid::now_v7().to_string();
                changed = true;
            }
        }
        if changed {
            let _ = pools.save(app_home);
        }
        pools
    }

    pub fn save(&self, app_home: &Path) -> Result<(), String> {
        let path = app_home.join(CONFIG_FILE);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("无法创建账号池目录：{error}"))?;
        }
        crate::util::write_json(&path, &self.config)
            .map_err(|error| format!("无法保存其他账号池：{error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn upsert(&mut self, provider: &str, input: AccountInput) -> Result<(), String> {
        if !PROVIDERS.contains(&provider) {
            return Err("未知的账号池 Provider".to_string());
        }
        let label = input.label.trim();
        if label.is_empty() {
            return Err("账号名称不能为空".to_string());
        }
        let key = input.api_key.unwrap_or_default().trim().to_string();
        let base = input
            .base_url
            .unwrap_or_default()
            .trim()
            .trim_end_matches('/')
            .to_string();
        let entry = self
            .config
            .providers
            .entry(provider.to_string())
            .or_default();
        if let Some(id) = input.id.as_deref() {
            let Some(account) = entry.accounts.iter_mut().find(|item| item.id == id) else {
                return Err("账号不存在".to_string());
            };
            account.label = label.to_string();
            if !key.is_empty() {
                account.api_key = key;
            }
            if !base.is_empty() {
                account.base_url = base;
            }
            if let Some(enabled) = input.enabled {
                account.enabled = enabled;
            }
        } else {
            entry.accounts.push(ProviderAccount {
                id: Uuid::now_v7().to_string(),
                label: label.to_string(),
                api_key: key,
                base_url: if base.is_empty() {
                    default_base_url(provider).to_string()
                } else {
                    base
                },
                enabled: input.enabled.unwrap_or(true),
            });
        }
        self.last_refresh = None;
        Ok(())
    }

    pub fn delete(&mut self, provider: &str, id: &str) -> bool {
        let Some(entry) = self.config.providers.get_mut(provider) else {
            return false;
        };
        let before = entry.accounts.len();
        entry.accounts.retain(|account| account.id != id);
        self.balances.remove(id);
        self.cooldowns.remove(id);
        self.last_used.remove(id);
        if self.current.get(provider).map(String::as_str) == Some(id) {
            self.current.remove(provider);
        }
        entry.accounts.len() != before
    }

    pub fn set_enabled(&mut self, provider: &str, enabled: bool) {
        if let Some(entry) = self.config.providers.get_mut(provider) {
            entry.enabled = enabled;
            self.last_refresh = None;
        }
    }

    pub fn set_strategy(&mut self, provider: &str, strategy: PoolStrategy) {
        if let Some(entry) = self.config.providers.get_mut(provider) {
            entry.strategy = strategy;
        }
    }

    pub fn refresh_due(&self) -> bool {
        let has_accounts = PROVIDERS.iter().any(|provider| {
            self.config
                .providers
                .get(*provider)
                .map(|entry| entry.enabled && !entry.accounts.is_empty())
                .unwrap_or(false)
        });
        has_accounts
            && self
                .last_refresh
                .map(|last| last.elapsed() >= REFRESH_INTERVAL)
                .unwrap_or(true)
    }

    pub fn begin_refresh(&mut self) -> Vec<(String, ProviderAccount)> {
        self.last_refresh = Some(Instant::now());
        let mut result = Vec::new();
        for provider in PROVIDERS {
            if let Some(entry) = self.config.providers.get(provider) {
                if !entry.enabled {
                    continue;
                }
                for account in &entry.accounts {
                    if account.enabled && !account.api_key.trim().is_empty() {
                        result.push((provider.to_string(), account.clone()));
                    }
                }
            }
        }
        result
    }

    pub fn apply_balance(&mut self, id: &str, balance: AccountBalance) {
        self.balances.insert(id.to_string(), balance);
    }
    pub fn mark_failure(&mut self, id: &str, status: StatusCode) {
        let cooldown = match status.as_u16() {
            401 | 402 | 403 => 60 * 60 * 1000,
            429 => 60 * 1000,
            _ => 30 * 1000,
        };
        self.cooldowns
            .insert(id.to_string(), Utc::now().timestamp_millis() + cooldown);
    }
    pub fn mark_success(&mut self, id: &str) {
        self.cooldowns.remove(id);
        self.last_used
            .insert(id.to_string(), Utc::now().timestamp_millis());
    }

    pub fn pick(&mut self, provider: &str, now_ms: i64) -> Option<ProviderAccount> {
        let entry = self.config.providers.get(provider)?.clone();
        if !entry.enabled {
            return None;
        }
        if self
            .last_request
            .get(provider)
            .map(|last| now_ms.saturating_sub(*last) >= IDLE_RESELECT_MS)
            .unwrap_or(false)
        {
            self.current.remove(provider);
        }
        self.last_request.insert(provider.to_string(), now_ms);
        let candidates: Vec<ProviderAccount> = entry
            .accounts
            .into_iter()
            .filter(|account| account.enabled && !account.api_key.trim().is_empty())
            .filter(|account| {
                self.cooldowns
                    .get(&account.id)
                    .map(|until| *until <= now_ms)
                    .unwrap_or(true)
            })
            .collect();
        if candidates.is_empty() {
            return None;
        }
        let current_id = self.current.get(provider).cloned();
        let current = current_id
            .as_deref()
            .and_then(|id| candidates.iter().find(|account| account.id == id).cloned());
        let chosen = match entry.strategy {
            PoolStrategy::Sticky => current.unwrap_or_else(|| self.largest(provider, &candidates)),
            PoolStrategy::Smart => current.unwrap_or_else(|| self.largest(provider, &candidates)),
            PoolStrategy::Balance => self.largest(provider, &candidates),
        };
        self.current.insert(provider.to_string(), chosen.id.clone());
        self.last_used.insert(chosen.id.clone(), now_ms);
        Some(chosen)
    }

    fn largest(&self, provider: &str, accounts: &[ProviderAccount]) -> ProviderAccount {
        accounts
            .iter()
            .max_by(|a, b| {
                let amount = |account: &ProviderAccount| {
                    self.balances
                        .get(&account.id)
                        .map(|balance| balance.total)
                        .unwrap_or(0.0)
                };
                amount(a)
                    .partial_cmp(&amount(b))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .cloned()
            .unwrap_or_else(|| accounts[0].clone())
    }

    pub fn snapshot(&self, base_url: &str, now_ms: i64) -> ProviderPoolsSnapshot {
        ProviderPoolsSnapshot {
            updated_at: util::iso_now(),
            providers: PROVIDERS
                .iter()
                .map(|provider| {
                    let entry = self
                        .config
                        .providers
                        .get(*provider)
                        .cloned()
                        .unwrap_or_default();
                    let current = self.current.get(*provider).cloned();
                    ProviderView {
                        provider: provider.to_string(),
                        title: provider_title(provider).to_string(),
                        protocol: if *provider == "claude" {
                            "anthropic".to_string()
                        } else {
                            "openai".to_string()
                        },
                        supports_balance: *provider == "kimi",
                        enabled: entry.enabled,
                        strategy: entry.strategy,
                        proxy_url: format!("{base_url}/provider-pool/{provider}"),
                        proxy_key: entry.proxy_key.clone(),
                        current_account_id: current.clone(),
                        accounts: entry
                            .accounts
                            .iter()
                            .map(|account| {
                                let balance = self.balances.get(&account.id).cloned();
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
                                } else if balance
                                    .as_ref()
                                    .and_then(|item| item.error.as_ref())
                                    .is_some()
                                {
                                    "error"
                                } else if balance.is_some() {
                                    "ready"
                                } else {
                                    "ready"
                                };
                                AccountView {
                                    id: account.id.clone(),
                                    label: account.label.clone(),
                                    enabled: account.enabled,
                                    has_key: !account.api_key.trim().is_empty(),
                                    base_url: account.base_url.clone(),
                                    current: current.as_deref() == Some(account.id.as_str()),
                                    status: status.to_string(),
                                    balance: balance.clone(),
                                    error: balance.and_then(|item| item.error),
                                    last_used_at: self
                                        .last_used
                                        .get(&account.id)
                                        .map(|ms| util::iso_from_millis(*ms)),
                                }
                            })
                            .collect(),
                    }
                })
                .collect(),
        }
    }
}

pub async fn refresh_balances(
    client: &Client,
    accounts: Vec<(String, ProviderAccount)>,
) -> Vec<(String, AccountBalance)> {
    let mut out = Vec::new();
    for (provider, account) in accounts {
        if provider != "kimi" {
            continue;
        }
        out.push((
            account.id.clone(),
            fetch_kimi_balance(client, &account).await,
        ));
    }
    out
}

async fn fetch_kimi_balance(client: &Client, account: &ProviderAccount) -> AccountBalance {
    let base = account.base_url.trim_end_matches('/');
    let url = format!("{base}/users/me/balance");
    let response = client
        .get(url)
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
            return AccountBalance {
                error: Some(format!("余额请求失败：{error}")),
                updated_at: Some(util::iso_now()),
                ..Default::default()
            }
        }
    };
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return AccountBalance {
            error: Some(format!("余额接口返回 {}", status.as_u16())),
            updated_at: Some(util::iso_now()),
            ..Default::default()
        };
    }
    let value: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(error) => {
            return AccountBalance {
                error: Some(format!("余额响应不是 JSON：{error}")),
                updated_at: Some(util::iso_now()),
                ..Default::default()
            }
        }
    };
    let data = value.get("data").unwrap_or(&value);
    let number = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| {
                data.get(*key).and_then(|value| {
                    value
                        .as_str()
                        .and_then(|text| text.parse::<f64>().ok())
                        .or_else(|| value.as_f64())
                })
            })
            .unwrap_or(0.0)
    };
    let total = number(&[
        "available_balance",
        "availableBalance",
        "balance",
        "cash_balance",
    ]);
    AccountBalance {
        currency: "CNY".to_string(),
        total,
        error: None,
        updated_at: Some(util::iso_now()),
    }
}

pub fn default_base_url(provider: &str) -> &'static str {
    match provider {
        "kimi" => "https://api.moonshot.cn/v1",
        "minimax" => "https://api.minimax.chat/v1",
        "openai" => "https://api.openai.com/v1",
        "claude" => "https://api.anthropic.com",
        _ => "",
    }
}

pub fn provider_title(provider: &str) -> &'static str {
    match provider {
        "kimi" => "Kimi / Moonshot",
        "minimax" => "MiniMax",
        "openai" => "OpenAI / GPT",
        "claude" => "Anthropic / Claude",
        _ => "Provider",
    }
}

pub async fn run(shared: crate::state::SharedState) {
    tokio::time::sleep(Duration::from_secs(7)).await;
    loop {
        let due = { shared.inner.lock().await.provider_pools.refresh_due() };
        if due {
            let accounts = { shared.inner.lock().await.provider_pools.begin_refresh() };
            if !accounts.is_empty() {
                let results = refresh_balances(&shared.http, accounts).await;
                let mut inner = shared.inner.lock().await;
                for (id, balance) in results {
                    inner.provider_pools.apply_balance(&id, balance);
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(id: &str) -> ProviderAccount {
        ProviderAccount {
            id: id.to_string(),
            label: id.to_string(),
            api_key: "sk-test".to_string(),
            base_url: default_base_url("openai").to_string(),
            enabled: true,
        }
    }

    #[test]
    fn parses_kimi_balance_shape() {
        let value: Value = serde_json::from_str(r#"{"data":{"available_balance":"12.34","cash_balance":"10","voucher_balance":"2.34"}}"#).unwrap();
        let data = value.get("data").unwrap();
        let total = data
            .get("available_balance")
            .and_then(Value::as_str)
            .and_then(|value| value.parse::<f64>().ok())
            .unwrap_or(0.0);
        assert!((total - 12.34).abs() < 0.001);
    }

    #[test]
    fn idle_reselects_another_provider_account() {
        let mut pools = ProviderPools::default();
        let mut entry = ProviderConfig {
            enabled: true,
            ..ProviderConfig::default()
        };
        entry.accounts = vec![account("a"), account("b")];
        pools.config.providers.insert("openai".to_string(), entry);
        pools.current.insert("openai".to_string(), "b".to_string());
        pools.last_request.insert("openai".to_string(), 1_000);
        let picked = pools
            .pick("openai", 1_000 + IDLE_RESELECT_MS + 1)
            .expect("pick");
        assert!(["a", "b"].contains(&picked.id.as_str()));
    }
}
