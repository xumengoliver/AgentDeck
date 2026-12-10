//! GitHub Device Flow + end-to-end encrypted config sync.
//!
//! The GitHub token and the PIN-derived vault key live in the macOS Keychain.
//! Only an Argon2id + XChaCha20-Poly1305 envelope is uploaded to a secret gist.

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use chrono::Utc;
use rand::RngCore;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

const CLIENT_ID: &str = "Ov23lilztITcC4wAt4Rb";
const GIST_DESCRIPTION: &str = "AgentDeck Sync";
const GIST_FILE: &str = "agentdeck-config.enc";
const KEYCHAIN_SERVICE: &str = "com.agentdeck.sync";
const TOKEN_ACCOUNT: &str = "github-token";
const KEY_ACCOUNT: &str = "vault-key";
const SYNC_META: &str = "sync.json";
const ARGON_MEMORY_KIB: u32 = 64 * 1024;
const ARGON_ITERATIONS: u32 = 3;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncMeta {
    #[serde(default)]
    pub login: Option<String>,
    #[serde(default)]
    pub gist_id: Option<String>,
    #[serde(default)]
    pub salt: Option<String>,
    #[serde(default)]
    pub last_sync: Option<String>,
    #[serde(default)]
    pub remote_updated_at: Option<String>,
    #[serde(default)]
    pub local_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDevice {
    pub user_code: String,
    pub verification_uri: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSnapshot {
    pub authenticated: bool,
    pub login: Option<String>,
    pub gist_id: Option<String>,
    pub has_key: bool,
    pub status: String,
    pub error: Option<String>,
    pub device: Option<SyncDevice>,
    pub last_sync: Option<String>,
    pub auto_sync: bool,
}

impl Default for SyncSnapshot {
    fn default() -> Self {
        Self {
            authenticated: false,
            login: None,
            gist_id: None,
            has_key: false,
            status: "signed_out".to_string(),
            error: None,
            device: None,
            last_sync: None,
            auto_sync: true,
        }
    }
}

struct PendingDevice {
    device_code: String,
    user_code: String,
    verification_uri: String,
    interval: u64,
    expires_at: i64,
    last_poll: Option<Instant>,
}

pub struct SyncManager {
    app_home: PathBuf,
    http: Client,
    token: Option<String>,
    key: Option<[u8; 32]>,
    meta: SyncMeta,
    device: Option<PendingDevice>,
    status: String,
    error: Option<String>,
    last_attempt: Option<Instant>,
    last_pull: Option<Instant>,
    login: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    version: u8,
    kdf: String,
    salt: String,
    nonce: String,
    ciphertext: String,
    updated_at: String,
}

impl PendingDevice {
    fn snapshot(&self) -> SyncDevice {
        SyncDevice {
            user_code: self.user_code.clone(),
            verification_uri: self.verification_uri.clone(),
            expires_at: chrono::DateTime::from_timestamp(self.expires_at, 0)
                .map(|value| value.to_rfc3339())
                .unwrap_or_default(),
        }
    }
}

impl SyncManager {
    pub fn load(app_home: PathBuf, http: Client) -> Self {
        let meta = read_meta(&app_home).unwrap_or_default();
        let token = keychain_get(TOKEN_ACCOUNT);
        let key = keychain_get(KEY_ACCOUNT).and_then(|value| {
            let bytes = B64.decode(value).ok()?;
            bytes.try_into().ok()
        });
        let login = meta.login.clone();
        let mut manager = Self {
            app_home,
            http,
            token,
            key,
            meta,
            device: None,
            status: "signed_out".to_string(),
            error: None,
            last_attempt: None,
            last_pull: None,
            login,
        };
        if manager.token.is_some() {
            manager.status = if manager.key.is_some() {
                "synced".to_string()
            } else {
                "needs_pin".to_string()
            };
        }
        manager
    }

    pub fn snapshot(&self) -> SyncSnapshot {
        let status = if self.token.is_none() {
            "signed_out"
        } else if self.device.is_some() {
            "awaiting_authorization"
        } else if self.key.is_none() {
            "needs_pin"
        } else {
            self.status.as_str()
        };
        SyncSnapshot {
            authenticated: self.token.is_some(),
            login: self.login.clone(),
            gist_id: self.meta.gist_id.clone(),
            has_key: self.key.is_some(),
            status: status.to_string(),
            error: self.error.clone(),
            device: self.device.as_ref().map(PendingDevice::snapshot),
            last_sync: self.meta.last_sync.clone(),
            auto_sync: self.token.is_some() && self.key.is_some(),
        }
    }

    pub async fn start_login(&mut self) -> Result<SyncSnapshot, String> {
        if self.token.is_some() {
            return Err("已经登录 GitHub".to_string());
        }
        let response = self
            .http
            .post("https://github.com/login/device/code")
            .header("Accept", "application/json")
            .form(&[("client_id", CLIENT_ID), ("scope", "gist")])
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|error| format!("无法连接 GitHub：{error}"))?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let value: Value = serde_json::from_str(&text)
            .map_err(|error| format!("GitHub 登录响应不是 JSON：{error}"))?;
        if !status.is_success() || value.get("error").is_some() {
            return Err(value
                .get("error_description")
                .and_then(Value::as_str)
                .or_else(|| value.get("error").and_then(Value::as_str))
                .unwrap_or("GitHub Device Flow 启动失败")
                .to_string());
        }
        let device_code = value
            .get("device_code")
            .and_then(Value::as_str)
            .ok_or_else(|| "GitHub 没有返回 device_code".to_string())?
            .to_string();
        let user_code = value
            .get("user_code")
            .and_then(Value::as_str)
            .ok_or_else(|| "GitHub 没有返回 user_code".to_string())?
            .to_string();
        let verification_uri = value
            .get("verification_uri")
            .and_then(Value::as_str)
            .unwrap_or("https://github.com/login/device")
            .to_string();
        let expires_in = value
            .get("expires_in")
            .and_then(Value::as_i64)
            .unwrap_or(900);
        let interval = value.get("interval").and_then(Value::as_u64).unwrap_or(5);
        self.device = Some(PendingDevice {
            device_code,
            user_code,
            verification_uri,
            interval,
            expires_at: Utc::now().timestamp() + expires_in,
            last_poll: None,
        });
        self.status = "awaiting_authorization".to_string();
        self.error = None;
        Ok(self.snapshot())
    }

    pub async fn poll_login(&mut self) -> Result<SyncSnapshot, String> {
        let Some(device) = self.device.as_ref() else {
            return Err("没有正在进行的 GitHub 登录".to_string());
        };
        if Utc::now().timestamp() >= device.expires_at {
            self.device = None;
            self.status = "signed_out".to_string();
            self.error = Some("GitHub 登录码已过期，请重新发起".to_string());
            return Ok(self.snapshot());
        }
        if let Some(last) = device.last_poll {
            if last.elapsed() < Duration::from_secs(device.interval) {
                return Ok(self.snapshot());
            }
        }
        let device_code = device.device_code.clone();
        let response = self
            .http
            .post("https://github.com/login/oauth/access_token")
            .header("Accept", "application/json")
            .form(&[
                ("client_id", CLIENT_ID),
                ("device_code", device_code.as_str()),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ])
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|error| format!("无法轮询 GitHub 登录：{error}"))?;
        let text = response.text().await.unwrap_or_default();
        let value: Value = serde_json::from_str(&text)
            .map_err(|error| format!("GitHub 登录响应不是 JSON：{error}"))?;
        if let Some(token) = value.get("access_token").and_then(Value::as_str) {
            let token = token.to_string();
            keychain_set(TOKEN_ACCOUNT, &token)?;
            self.token = Some(token.clone());
            self.device = None;
            self.status = if self.key.is_some() {
                "synced"
            } else {
                "needs_pin"
            }
            .to_string();
            self.error = None;
            if let Ok(login) = github_login(&self.http, &token).await {
                self.login = Some(login.clone());
                self.meta.login = Some(login);
                save_meta(&self.app_home, &self.meta)?;
            }
            return Ok(self.snapshot());
        }
        let error = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("authorization_pending");
        match error {
            "authorization_pending" => {}
            "slow_down" => {
                if let Some(device) = self.device.as_mut() {
                    device.interval = device.interval.saturating_add(5);
                }
            }
            "expired_token" | "access_denied" => {
                self.device = None;
                self.status = "signed_out".to_string();
                self.error = Some(if error == "access_denied" {
                    "GitHub 授权被拒绝".to_string()
                } else {
                    "GitHub 登录码已过期".to_string()
                });
            }
            other => {
                self.error = Some(format!("GitHub 登录失败：{other}"));
            }
        }
        if let Some(device) = self.device.as_mut() {
            device.last_poll = Some(Instant::now());
        }
        Ok(self.snapshot())
    }

    pub async fn setup_pin(&mut self, pin: &str) -> Result<SyncSnapshot, String> {
        if !(pin.len() == 6 && pin.chars().all(|ch| ch.is_ascii_digit())) {
            return Err("请输入 6 位数字 PIN".to_string());
        }
        let token = self
            .token
            .clone()
            .ok_or_else(|| "请先登录 GitHub".to_string())?;
        if self.key.is_some() {
            return Ok(self.snapshot());
        }
        let existing = find_gist(&self.http, &token).await?;
        if let Some(gist_id) = existing {
            let content = fetch_gist_content(&self.http, &token, &gist_id).await?;
            let envelope: Envelope = serde_json::from_str(&content)
                .map_err(|_| "远端配置不是有效的 AgentDeck 数据".to_string())?;
            let salt = B64
                .decode(&envelope.salt)
                .map_err(|_| "远端盐值损坏".to_string())?;
            let key = derive_key(pin, &salt)?;
            let plaintext = decrypt_envelope(&envelope, &key)
                .map_err(|_| "PIN 不正确，或远端配置损坏".to_string())?;
            apply_payload(&self.app_home, &plaintext)?;
            self.key = Some(key);
            self.meta.gist_id = Some(gist_id);
            self.meta.salt = Some(envelope.salt.clone());
            self.meta.remote_updated_at = Some(envelope.updated_at.clone());
            self.meta.last_sync = Some(envelope.updated_at.clone());
            self.meta.local_hash = Some(file_hash(&self.app_home));
            self.status = "synced".to_string();
            self.error = None;
            keychain_set(KEY_ACCOUNT, &B64.encode(key))?;
            save_meta(&self.app_home, &self.meta)?;
            return Ok(self.snapshot());
        }

        let salt = random_bytes(16);
        let key = derive_key(pin, &salt)?;
        self.key = Some(key);
        self.meta.salt = Some(B64.encode(&salt));
        self.status = "synced".to_string();
        self.error = None;
        keychain_set(KEY_ACCOUNT, &B64.encode(key))?;
        save_meta(&self.app_home, &self.meta)?;
        self.upload().await?;
        Ok(self.snapshot())
    }

    pub async fn sync_now(&mut self) -> Result<SyncSnapshot, String> {
        self.ensure_ready()?;
        self.pull_or_upload(true).await?;
        Ok(self.snapshot())
    }

    /// Called by the background loop. Uploads local edits; periodically pulls
    /// remote changes when the local files have not changed.
    pub async fn auto_sync(&mut self) -> Result<Option<&'static str>, String> {
        if self.token.is_none() || self.key.is_none() || self.device.is_some() {
            return Ok(None);
        }
        let hash = file_hash(&self.app_home);
        let changed = self.meta.local_hash.as_deref() != Some(hash.as_str());
        if changed {
            let debounce = self
                .last_attempt
                .map(|last| last.elapsed() >= Duration::from_secs(2))
                .unwrap_or(true);
            if debounce {
                self.last_attempt = Some(Instant::now());
                self.upload().await?;
                return Ok(Some("uploaded"));
            }
            return Ok(None);
        }
        let pull_due = self
            .last_pull
            .map(|last| last.elapsed() >= Duration::from_secs(90))
            .unwrap_or(true);
        if pull_due {
            self.last_pull = Some(Instant::now());
            if self.pull_if_newer().await? {
                return Ok(Some("downloaded"));
            }
        }
        Ok(None)
    }

    pub fn logout(&mut self) -> Result<SyncSnapshot, String> {
        keychain_delete(TOKEN_ACCOUNT);
        keychain_delete(KEY_ACCOUNT);
        self.token = None;
        self.key = None;
        self.device = None;
        self.login = None;
        self.status = "signed_out".to_string();
        self.error = None;
        Ok(self.snapshot())
    }

    fn ensure_ready(&self) -> Result<(), String> {
        if self.token.is_none() {
            return Err("请先登录 GitHub".to_string());
        }
        if self.key.is_none() {
            return Err("请先设置 6 位 PIN".to_string());
        }
        Ok(())
    }

    async fn pull_or_upload(&mut self, force_pull: bool) -> Result<(), String> {
        if force_pull && self.pull_if_newer().await? {
            return Ok(());
        }
        self.upload().await
    }

    async fn pull_if_newer(&mut self) -> Result<bool, String> {
        let token = self
            .token
            .clone()
            .ok_or_else(|| "请先登录 GitHub".to_string())?;
        let key = self.key.ok_or_else(|| "请先设置 6 位 PIN".to_string())?;
        let gist_id = if let Some(id) = self.meta.gist_id.clone() {
            id
        } else if let Some(found) = find_gist(&self.http, &token).await? {
            self.meta.gist_id = Some(found.clone());
            save_meta(&self.app_home, &self.meta)?;
            found
        } else {
            return Ok(false);
        };
        let Some(content) = fetch_gist_content_optional(&self.http, &token, &gist_id).await? else {
            return Ok(false);
        };
        let envelope: Envelope =
            serde_json::from_str(&content).map_err(|_| "远端配置损坏".to_string())?;
        let newer = self
            .meta
            .remote_updated_at
            .as_deref()
            .map(|current| envelope.updated_at.as_str() > current)
            .unwrap_or(true);
        if !newer {
            return Ok(false);
        }
        let plaintext = decrypt_envelope(&envelope, &key)
            .map_err(|_| "远端配置无法用当前 PIN 解密".to_string())?;
        apply_payload(&self.app_home, &plaintext)?;
        self.meta.remote_updated_at = Some(envelope.updated_at.clone());
        self.meta.last_sync = Some(envelope.updated_at.clone());
        self.meta.local_hash = Some(file_hash(&self.app_home));
        self.status = "synced".to_string();
        self.error = None;
        save_meta(&self.app_home, &self.meta)?;
        Ok(true)
    }

    async fn upload(&mut self) -> Result<(), String> {
        let token = self
            .token
            .clone()
            .ok_or_else(|| "请先登录 GitHub".to_string())?;
        let key = self.key.ok_or_else(|| "请先设置 6 位 PIN".to_string())?;
        let salt = self
            .meta
            .salt
            .as_deref()
            .and_then(|value| B64.decode(value).ok())
            .ok_or_else(|| "缺少加密盐值，请重新设置 PIN".to_string())?;
        let payload = collect_payload(&self.app_home)?;
        let envelope = encrypt_envelope(&payload, &key, &salt)?;
        let content = serde_json::to_string_pretty(&envelope)
            .map_err(|error| format!("无法生成加密配置：{error}"))?;
        let gist_id = match self.meta.gist_id.clone() {
            Some(id) => id,
            None => {
                let id = create_gist(&self.http, &token, &content).await?;
                self.meta.gist_id = Some(id.clone());
                id
            }
        };
        update_gist(&self.http, &token, &gist_id, &content).await?;
        self.meta.remote_updated_at = Some(envelope.updated_at.clone());
        self.meta.last_sync = Some(envelope.updated_at.clone());
        self.meta.local_hash = Some(file_hash(&self.app_home));
        self.status = "synced".to_string();
        self.error = None;
        save_meta(&self.app_home, &self.meta)?;
        Ok(())
    }
}

pub async fn run(shared: crate::state::SharedState) {
    tokio::time::sleep(Duration::from_secs(3)).await;
    loop {
        let read_only = {
            let inner = shared.inner.lock().await;
            inner.settings.read_only
        };
        if read_only {
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }
        let result = {
            let mut sync = shared.sync.lock().await;
            sync.auto_sync().await
        };
        match result {
            Ok(Some("downloaded")) => {
                shared.reload_from_disk().await;
                shared.emit_snapshot().await;
            }
            Ok(Some("uploaded")) => {
                shared.emit_snapshot().await;
            }
            Ok(_) => {}
            Err(error) => {
                {
                    let mut sync = shared.sync.lock().await;
                    sync.error = Some(error);
                }
                shared.emit_snapshot().await;
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

fn derive_key(pin: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let params = Params::new(ARGON_MEMORY_KIB, ARGON_ITERATIONS, 1, Some(32))
        .map_err(|error| format!("无法配置 PIN 派生参数：{error}"))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; 32];
    argon
        .hash_password_into(pin.as_bytes(), salt, &mut key)
        .map_err(|error| format!("无法派生同步密钥：{error}"))?;
    Ok(key)
}

fn encrypt_envelope(payload: &str, key: &[u8; 32], salt: &[u8]) -> Result<Envelope, String> {
    let cipher = XChaCha20Poly1305::new(key.into());
    let nonce = random_bytes(24);
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), payload.as_bytes())
        .map_err(|_| "无法加密同步配置".to_string())?;
    Ok(Envelope {
        version: 1,
        kdf: "argon2id".to_string(),
        salt: B64.encode(salt),
        nonce: B64.encode(nonce),
        ciphertext: B64.encode(ciphertext),
        updated_at: Utc::now().to_rfc3339(),
    })
}

fn decrypt_envelope(envelope: &Envelope, key: &[u8; 32]) -> Result<String, String> {
    if envelope.version != 1 {
        return Err("不支持的同步配置版本".to_string());
    }
    let nonce = B64
        .decode(&envelope.nonce)
        .map_err(|_| "同步 nonce 损坏".to_string())?;
    let ciphertext = B64
        .decode(&envelope.ciphertext)
        .map_err(|_| "同步密文损坏".to_string())?;
    if nonce.len() != 24 {
        return Err("同步 nonce 长度错误".to_string());
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let plaintext = cipher
        .decrypt(XNonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|_| "同步数据解密失败".to_string())?;
    String::from_utf8(plaintext).map_err(|_| "同步配置不是 UTF-8".to_string())
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes
}

fn collect_payload(app_home: &Path) -> Result<String, String> {
    let mut settings = read_json_value(&app_home.join("settings.json"));
    // The display token pairs devices on this machine's LAN and the weather city
    // is a local choice; the whole display section stays local.
    if let Some(object) = settings.as_object_mut() {
        object.remove("display");
    }
    let zcode = read_json_value(&app_home.join("zcode-pool.json"));
    let deepseek = read_json_value(&app_home.join("deepseek-pool.json"));
    let provider_pools = read_json_value(&app_home.join("provider-pools.json"));
    let payload = json!({
        "version": 1,
        "updatedAt": Utc::now().to_rfc3339(),
        "settings": settings,
        "zcodePool": zcode,
        "deepseekPool": deepseek,
        "providerPools": provider_pools,
    });
    serde_json::to_string(&payload).map_err(|error| format!("无法序列化同步配置：{error}"))
}

fn read_json_value(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(Value::Null)
}

fn apply_payload(app_home: &Path, plaintext: &str) -> Result<(), String> {
    let value: Value =
        serde_json::from_str(plaintext).map_err(|error| format!("同步配置不是 JSON：{error}"))?;
    if let Some(settings) = value.get("settings").filter(|value| !value.is_null()) {
        let mut parsed: crate::model::Settings = serde_json::from_value(settings.clone())
            .map_err(|error| format!("同步设置格式错误：{error}"))?;
        // A display is paired with this machine, so its bridge never follows
        // the settings that come down from another one.
        if let Ok(local) = serde_json::from_value::<crate::model::Settings>(read_json_value(
            &app_home.join("settings.json"),
        )) {
            parsed.display = local.display;
        }
        crate::util::write_json(&app_home.join("settings.json"), &parsed)
            .map_err(|error| format!("无法写入同步设置：{error}"))?;
    }
    for (field, file) in [
        ("zcodePool", "zcode-pool.json"),
        ("deepseekPool", "deepseek-pool.json"),
        ("providerPools", "provider-pools.json"),
    ] {
        if let Some(value) = value.get(field).filter(|value| !value.is_null()) {
            write_secret_json(&app_home.join(file), value)?;
        }
    }
    Ok(())
}

fn write_secret_json(path: &Path, value: &Value) -> Result<(), String> {
    crate::util::write_json(path, value)
        .map_err(|error| format!("无法写入同步的 {}：{error}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn file_hash(app_home: &Path) -> String {
    let mut hasher = Sha256::new();
    for file in [
        "settings.json",
        "zcode-pool.json",
        "deepseek-pool.json",
        "provider-pools.json",
    ] {
        hasher.update(file.as_bytes());
        hasher.update(fs::read(app_home.join(file)).unwrap_or_default());
    }
    format!("{:x}", hasher.finalize())
}

fn read_meta(app_home: &Path) -> Option<SyncMeta> {
    fs::read_to_string(app_home.join(SYNC_META))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
}

fn save_meta(app_home: &Path, meta: &SyncMeta) -> Result<(), String> {
    crate::util::write_json(&app_home.join(SYNC_META), meta)
        .map_err(|error| format!("无法保存同步状态：{error}"))
}

async fn github_login(http: &Client, token: &str) -> Result<String, String> {
    let value = github_json(http.get("https://api.github.com/user").bearer_auth(token)).await?;
    value
        .get("login")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "GitHub 没有返回用户名".to_string())
}

async fn find_gist(http: &Client, token: &str) -> Result<Option<String>, String> {
    let value = github_json(
        http.get("https://api.github.com/gists?per_page=100")
            .bearer_auth(token),
    )
    .await?;
    let Some(items) = value.as_array() else {
        return Ok(None);
    };
    for item in items {
        let description = item.get("description").and_then(Value::as_str);
        let has_file = item
            .get("files")
            .and_then(Value::as_object)
            .map(|files| files.contains_key(GIST_FILE))
            .unwrap_or(false);
        if description == Some(GIST_DESCRIPTION) && has_file {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                return Ok(Some(id.to_string()));
            }
        }
    }
    Ok(None)
}

async fn create_gist(http: &Client, token: &str, content: &str) -> Result<String, String> {
    let body = json!({
        "description": GIST_DESCRIPTION,
        "public": false,
        "files": { GIST_FILE: { "content": content } }
    });
    let value = github_json(
        http.post("https://api.github.com/gists")
            .bearer_auth(token)
            .json(&body),
    )
    .await?;
    value
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "GitHub 没有返回 Gist ID".to_string())
}

async fn update_gist(
    http: &Client,
    token: &str,
    gist_id: &str,
    content: &str,
) -> Result<(), String> {
    let body = json!({ "files": { GIST_FILE: { "content": content } } });
    github_json(
        http.patch(format!("https://api.github.com/gists/{gist_id}"))
            .bearer_auth(token)
            .json(&body),
    )
    .await?;
    Ok(())
}

async fn fetch_gist_content(http: &Client, token: &str, gist_id: &str) -> Result<String, String> {
    fetch_gist_content_optional(http, token, gist_id)
        .await?
        .ok_or_else(|| "远端没有 AgentDeck 配置文件".to_string())
}

async fn fetch_gist_content_optional(
    http: &Client,
    token: &str,
    gist_id: &str,
) -> Result<Option<String>, String> {
    let value = github_json(
        http.get(format!("https://api.github.com/gists/{gist_id}"))
            .bearer_auth(token),
    )
    .await?;
    let content = value
        .pointer(&format!("/files/{GIST_FILE}/content"))
        .and_then(Value::as_str)
        .map(str::to_string);
    if content.is_some() {
        return Ok(content);
    }
    if let Some(raw_url) = value
        .pointer(&format!("/files/{GIST_FILE}/raw_url"))
        .and_then(Value::as_str)
    {
        let response = http
            .get(raw_url)
            .bearer_auth(token)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|error| format!("无法读取 Gist 原始内容：{error}"))?;
        if response.status().is_success() {
            return Ok(Some(response.text().await.unwrap_or_default()));
        }
    }
    Ok(None)
}

async fn github_json(request: reqwest::RequestBuilder) -> Result<Value, String> {
    let response = request
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", "AgentDeck")
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("GitHub 请求失败：{error}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let value: Value =
        serde_json::from_str(&text).map_err(|error| format!("GitHub 响应不是 JSON：{error}"))?;
    if !status.is_success() {
        let message = value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("GitHub 请求失败");
        return Err(format!("{} (HTTP {})", message, status.as_u16()));
    }
    Ok(value)
}

fn keychain_get(account: &str) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("security")
            .args([
                "find-generic-password",
                "-a",
                account,
                "-s",
                KEYCHAIN_SERVICE,
                "-w",
            ])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if value.is_empty() {
            None
        } else {
            Some(value)
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        None
    }
}

fn keychain_set(account: &str, value: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("security")
            .args([
                "add-generic-password",
                "-U",
                "-a",
                account,
                "-s",
                KEYCHAIN_SERVICE,
                "-w",
                value,
            ])
            .output()
            .map_err(|error| format!("无法调用钥匙串：{error}"))?;
        if !output.status.success() {
            return Err(format!(
                "无法写入钥匙串：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (account, value);
        Err("同步仅支持 macOS 钥匙串".to_string())
    }
}

fn keychain_delete(account: &str) {
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("security")
            .args([
                "delete-generic-password",
                "-a",
                account,
                "-s",
                KEYCHAIN_SERVICE,
            ])
            .output();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_roundtrip_encrypts_and_decrypts() {
        let salt = random_bytes(16);
        let key = derive_key("123456", &salt).expect("derive");
        let payload = r#"{"settings":{"notifications":true},"zcodePool":null}"#;
        let envelope = encrypt_envelope(payload, &key, &salt).expect("encrypt");
        assert!(!envelope.ciphertext.contains("notifications"));
        let decrypted = decrypt_envelope(&envelope, &key).expect("decrypt");
        assert_eq!(decrypted, payload);
        let wrong = derive_key("654321", &salt).expect("derive");
        assert!(decrypt_envelope(&envelope, &wrong).is_err());
    }

    #[test]
    fn payload_has_all_config_sections() {
        let temp =
            std::env::temp_dir().join(format!("agentdeck-sync-test-{}", uuid::Uuid::now_v7()));
        fs::create_dir_all(&temp).unwrap();
        fs::write(temp.join("settings.json"), r#"{"notifications":true}"#).unwrap();
        fs::write(temp.join("zcode-pool.json"), r#"{"accounts":[]}"#).unwrap();
        let payload = collect_payload(&temp).expect("payload");
        let value: Value = serde_json::from_str(&payload).unwrap();
        assert!(value.get("settings").is_some());
        assert!(value.get("zcodePool").is_some());
        assert!(value.get("deepseekPool").is_some());
        assert!(value.get("providerPools").is_some());
        let _ = fs::remove_dir_all(temp);
    }
}
