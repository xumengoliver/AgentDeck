use chrono::{DateTime, SecondsFormat, TimeZone, Utc};
use serde::de::DeserializeOwned;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use sysinfo::{Pid, ProcessesToUpdate, System};

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// Root of AgentDeck's own state. Overridable for tests and portable setups.
pub fn app_home() -> PathBuf {
    if let Ok(value) = std::env::var("AGENTDECK_HOME") {
        if !value.trim().is_empty() {
            return PathBuf::from(value);
        }
    }
    home_dir().join(".agentdeck")
}

pub fn iso_now() -> String {
    iso_from(Utc::now())
}

pub fn iso_from(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn iso_from_millis(ms: i64) -> String {
    match Utc.timestamp_millis_opt(ms) {
        chrono::LocalResult::Single(dt) => iso_from(dt),
        _ => iso_now(),
    }
}

pub fn iso_from_seconds(secs: i64) -> String {
    match Utc.timestamp_opt(secs, 0) {
        chrono::LocalResult::Single(dt) => iso_from(dt),
        _ => iso_now(),
    }
}

pub fn iso_from_system_time(time: SystemTime) -> String {
    let dt: DateTime<Utc> = time.into();
    iso_from(dt)
}

pub fn file_mtime(path: &Path) -> Option<SystemTime> {
    fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
}

pub fn file_mtime_iso(path: &Path) -> Option<String> {
    file_mtime(path).map(iso_from_system_time)
}

pub fn file_age_secs(path: &Path) -> Option<i64> {
    let modified = file_mtime(path)?;
    SystemTime::now()
        .duration_since(modified)
        .ok()
        .map(|duration| duration.as_secs() as i64)
}

pub fn read_text(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = fs::read(path).ok()?;
    serde_json::from_slice::<T>(&raw).ok()
}

pub fn write_json<T: serde::Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(value)?;
    fs::write(path, bytes)
}

pub fn project_name(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "workspace".to_string();
    }
    trimmed
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or("workspace")
        .to_string()
}

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let clean = text.trim();
    if clean.chars().count() <= max_chars {
        return clean.to_string();
    }
    let mut out: String = clean.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn agent_id(provider: crate::model::ProviderId, session: &str) -> String {
    format!("{}:{}", provider.as_str(), session)
}

/// Returns true when the OS process is currently alive (EPERM also counts as alive).
pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let mut sys = System::new();
    let target = Pid::from_u32(pid);
    sys.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    sys.process(target).is_some()
}

pub fn process_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let mut sys = System::new();
    let target = Pid::from_u32(pid);
    sys.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    sys.process(target)
        .map(|process| process.name().to_string_lossy().to_string())
}

pub fn kill_process(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let mut sys = System::new();
    let target = Pid::from_u32(pid);
    sys.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    match sys.process(target) {
        Some(process) => process.kill(),
        None => false,
    }
}

pub fn is_probably_claude_process(pid: u32) -> bool {
    process_name(pid)
        .map(|name| {
            let lower = name.to_lowercase();
            lower.contains("claude") || lower.contains("node")
        })
        .unwrap_or(false)
}

pub fn ensure_dir(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)
}

pub fn json_string(value: Option<&serde_json::Value>) -> Option<String> {
    let value = value?;
    if let Some(text) = value.as_str() {
        return Some(text.to_string());
    }
    if value.is_null() {
        return None;
    }
    Some(value.to_string())
}

pub fn now_millis() -> i64 {
    Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_name_handles_trailing_slashes() {
        assert_eq!(project_name("/Users/me/app/"), "app");
        assert_eq!(project_name("C:\\work\\repo"), "repo");
        assert_eq!(project_name(""), "workspace");
    }

    #[test]
    fn truncate_handles_multibyte_chars() {
        assert_eq!(truncate_chars("你好世界", 10), "你好世界");
        assert!(truncate_chars("你好世界abcdef", 5).ends_with('…'));
    }

    #[test]
    fn iso_helpers_are_utc() {
        let iso = iso_from_millis(0);
        assert_eq!(iso, "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn process_alive_for_self() {
        assert!(process_alive(std::process::id()));
        assert!(!process_alive(0));
    }
}
