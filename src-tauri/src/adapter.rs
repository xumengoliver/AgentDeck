use crate::model::{ControlResult, IntegrationStatus, ProviderId, Settings};
use crate::util;
use chrono::{DateTime, Utc};
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct ScanContext {
    pub now: DateTime<Utc>,
    pub home: PathBuf,
    pub app_home: PathBuf,
    pub settings: Settings,
}

impl ScanContext {
    pub fn new(settings: Settings) -> Self {
        Self {
            now: Utc::now(),
            home: util::home_dir(),
            app_home: util::app_home(),
            settings,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AdapterOutput {
    pub agents: Vec<crate::model::Agent>,
    pub status: IntegrationStatus,
    pub note: Option<String>,
}

impl AdapterOutput {
    pub fn new(status: IntegrationStatus) -> Self {
        Self {
            agents: Vec::new(),
            status,
            note: None,
        }
    }

    pub fn with_agents(agents: Vec<crate::model::Agent>) -> Self {
        let status = if agents.is_empty() {
            IntegrationStatus::Connected
        } else {
            IntegrationStatus::Connected
        };
        Self {
            agents,
            status,
            note: None,
        }
    }

    pub fn note(mut self, note: impl Into<String>) -> Self {
        self.note = Some(note.into());
        self
    }

    pub fn not_installed(note: impl Into<String>) -> Self {
        Self {
            agents: Vec::new(),
            status: IntegrationStatus::NotInstalled,
            note: Some(note.into()),
        }
    }

    pub fn unsupported(note: impl Into<String>) -> Self {
        Self {
            agents: Vec::new(),
            status: IntegrationStatus::Unsupported,
            note: Some(note.into()),
        }
    }
}

#[derive(Debug, Clone)]
pub struct InstallContext {
    pub home: PathBuf,
    pub app_home: PathBuf,
    pub port: u16,
    pub settings: Settings,
}

impl InstallContext {
    pub fn new(home: PathBuf, app_home: PathBuf, port: u16, settings: Settings) -> Self {
        Self {
            home,
            app_home,
            port,
            settings,
        }
    }
}

/// A local, read-only data source that turns one agent tool's on-disk state into
/// AgentDeck's unified `Agent` model.
pub trait Adapter: Send + Sync {
    fn provider(&self) -> ProviderId;

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput;

    /// Install optional hooks/plugins. Adapters that need no setup keep the
    /// default implementation and simply report that they are auto-detected.
    fn install(&self, _ctx: &InstallContext) -> ControlResult {
        ControlResult::ok("该适配器无需安装，已自动检测本地数据")
    }

    fn uninstall(&self, _ctx: &InstallContext) -> ControlResult {
        ControlResult::err("该适配器没有可移除的安装项")
    }
}
