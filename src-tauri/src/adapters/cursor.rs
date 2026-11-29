//! Cursor 适配器：只做「安装检测 + 状态映射」，不读取 IDE 本地数据库。
//!
//! 调研结论（见 `research/others.md` §4）：Cursor 官方提供 hooks（用户级
//! `~/.cursor/hooks.json`）与 CLI transcripts，但 IDE 的 `state.vscdb` 属于未公开
//! 实现，跨版本易变，不能作为产品承诺的数据源。因此本适配器：
//!
//! - 不打开、不解析任何 Cursor 数据库/文件内容；
//! - 探测用户数据目录（`~/.cursor`、`~/Library/Application Support/Cursor`）
//!   与应用安装目录（`/Applications/Cursor.app`）；
//! - 检测到安装 → [`IntegrationStatus::NeedsSetup`]（可通过 hooks 桥接，实验性）；
//!   仅检测到应用、没有用户数据 → [`IntegrationStatus::Unsupported`]；
//!   完全未检测到 → [`IntegrationStatus::NotInstalled`]；
//! - 永远不产出 `Agent`（当前版本仅展示检测状态）。

use crate::adapter::{Adapter, AdapterOutput, ScanContext};
use crate::model::{IntegrationStatus, ProviderId};
use std::path::PathBuf;

pub struct CursorAdapter {
    /// 自定义用户数据目录（测试/便携环境）。
    user_roots: Option<Vec<PathBuf>>,
    /// 自定义应用安装目录（测试/便携环境）。
    app_roots: Option<Vec<PathBuf>>,
}

impl CursorAdapter {
    pub fn new() -> Self {
        Self {
            user_roots: None,
            app_roots: None,
        }
    }

    /// 显式指定探测路径，便于测试与非常规安装位置；优先于默认探测逻辑。
    pub fn with_roots(user_roots: Vec<PathBuf>, app_roots: Vec<PathBuf>) -> Self {
        Self {
            user_roots: Some(user_roots),
            app_roots: Some(app_roots),
        }
    }

    fn user_roots(&self, ctx: &ScanContext) -> Vec<PathBuf> {
        self.user_roots.clone().unwrap_or_else(|| {
            vec![
                ctx.home.join(".cursor"),
                ctx.home.join("Library/Application Support/Cursor"),
            ]
        })
    }

    fn app_roots(&self, ctx: &ScanContext) -> Vec<PathBuf> {
        self.app_roots.clone().unwrap_or_else(|| {
            vec![
                PathBuf::from("/Applications/Cursor.app"),
                ctx.home.join("Applications/Cursor.app"),
            ]
        })
    }
}

impl Adapter for CursorAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Cursor
    }

    fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput {
        // 1) 用户数据目录：说明 IDE/CLI 至少启动过，可用 hooks 桥接（实验性）。
        if let Some(root) = self.user_roots(ctx).iter().find(|path| path.exists()) {
            let has_hooks = root.join("hooks.json").is_file();
            let detail = if has_hooks {
                "检测到 hooks 配置"
            } else {
                "尚未安装 hooks"
            };
            return AdapterOutput::new(IntegrationStatus::NeedsSetup).note(format!(
                "已检测到 Cursor（{}，{}），可通过 hooks 桥接（实验性）；当前版本仅展示检测状态，不读取 IDE 本地数据库",
                root.display(),
                detail
            ));
        }

        // 2) 只找到应用本体：已安装但无用户数据，实验性接入暂不支持。
        if let Some(root) = self.app_roots(ctx).iter().find(|path| path.exists()) {
            return AdapterOutput::new(IntegrationStatus::Unsupported).note(format!(
                "已检测到 Cursor 应用（{}），但未发现用户数据目录（~/.cursor 或 ~/Library/Application Support/Cursor）；实验性接入暂不读取 IDE 本地数据",
                root.display()
            ));
        }

        // 3) 完全未安装：优雅降级，不报错。
        AdapterOutput::not_installed(
            "未检测到 Cursor（~/.cursor 或 ~/Library/Application Support/Cursor）",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Settings;
    use chrono::Utc;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentdeck-cursor-{tag}-{}", uuid::Uuid::now_v7()));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    fn context(home: PathBuf) -> ScanContext {
        ScanContext {
            now: Utc::now(),
            home: home.clone(),
            app_home: home,
            settings: Settings::default(),
        }
    }

    #[test]
    fn scan_reports_not_installed_when_nothing_exists() {
        let home = temp_dir("missing");
        let mut adapter = CursorAdapter::new();
        let output = adapter.scan(&context(home.clone()));
        assert_eq!(output.status, IntegrationStatus::NotInstalled);
        assert!(output.agents.is_empty());
        assert!(output.note.is_some());
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn scan_maps_installed_user_data_to_needs_setup() {
        let home = temp_dir("installed");
        let user_root = home.join(".cursor");
        let _ = std::fs::create_dir_all(&user_root);
        let mut adapter = CursorAdapter::new();
        let output = adapter.scan(&context(home.clone()));
        assert_eq!(output.status, IntegrationStatus::NeedsSetup);
        assert!(output.agents.is_empty(), "Cursor 适配器不得产出 Agent");
        let note = output.note.unwrap_or_default();
        assert!(note.contains("已检测到 Cursor"), "note: {note}");
        assert!(note.contains("hooks"), "note: {note}");
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn scan_maps_application_only_to_unsupported() {
        let home = temp_dir("app-only");
        let app_root = home.join("Applications/Cursor.app");
        let _ = std::fs::create_dir_all(&app_root);
        let mut adapter = CursorAdapter::new();
        let output = adapter.scan(&context(home.clone()));
        assert_eq!(output.status, IntegrationStatus::Unsupported);
        assert!(output.agents.is_empty());
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn scan_detects_application_support_directory() {
        let home = temp_dir("support-dir");
        let support = home.join("Library/Application Support/Cursor");
        let _ = std::fs::create_dir_all(&support);
        let mut adapter = CursorAdapter::new();
        let output = adapter.scan(&context(home.clone()));
        assert_eq!(output.status, IntegrationStatus::NeedsSetup);
        let _ = std::fs::remove_dir_all(home);
    }
}
