//! Launch AgentDeck at login.
//!
//! macOS 13 and newer register the app itself with `SMAppService.mainApp`: the
//! system then lists "AgentDeck" (bundle name and icon) under
//! 系统设置 → 通用 → 登录项 → 登录时打开. The LaunchAgent older versions wrote ran
//! the bare executable, so macOS listed a lowercase "agentdeck" with a generic
//! icon under 后台 App 活动 instead; every apply removes that agent on the way.
//!
//! Everything else keeps using the autostart plugin, which is the right
//! mechanism on Windows and Linux.

use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt as _;

/// The result of applying the setting: `Ok(None)` when it is fully in place,
/// `Ok(Some(text))` when it is applied but the user still has to confirm
/// something in the system settings.
pub type Applied = Result<Option<String>, String>;

/// Bring the system login item in line with the "launch at login" setting.
pub fn apply(app: &AppHandle, enabled: bool) -> Applied {
    #[cfg(target_os = "macos")]
    {
        macos::apply(app, enabled)
    }
    #[cfg(not(target_os = "macos"))]
    {
        set_plugin(app, enabled).map(|()| None)
    }
}

/// Called once at startup: drop the LaunchAgent older versions wrote and bring
/// the login item back in line when the saved setting disagrees with the
/// system, for example right after an upgrade.
pub fn reconcile(app: &AppHandle, enabled: bool) {
    #[cfg(target_os = "macos")]
    macos::reconcile(app, enabled);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = set_plugin(app, enabled);
    }
}

fn set_plugin(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let autolaunch = app.autolaunch();
    let result = if enabled {
        autolaunch.enable()
    } else {
        autolaunch.disable()
    };
    result.map_err(|error| format!("开机自启更新失败：{error}"))
}

#[cfg(target_os = "macos")]
mod macos {
    use super::set_plugin;
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    use std::ffi::CStr;
    use std::os::raw::c_char;
    use tauri::AppHandle;
    use tauri_plugin_autostart::ManagerExt as _;

    // Loading the framework is what puts the SMAppService class in the process.
    #[link(name = "ServiceManagement", kind = "framework")]
    extern "C" {}

    /// `SMAppServiceStatus`: 0 not registered, 1 enabled, 2 requires approval,
    /// 3 not found.
    const STATUS_ENABLED: isize = 1;
    const STATUS_REQUIRES_APPROVAL: isize = 2;

    const APPROVAL_HINT: &str =
        "已加入「系统设置 → 通用 → 登录项 → 登录时打开」，还需要你在那里允许一次";

    pub fn apply(app: &AppHandle, enabled: bool) -> super::Applied {
        // The old LaunchAgent is a different kind of item; leaving it behind
        // would keep the lowercase "agentdeck" row in 后台 App 活动.
        let _ = app.autolaunch().disable();
        remove_legacy_agent(app);

        if main_service().is_none() {
            // macOS 12 and older have no SMAppService.
            return set_plugin(app, enabled).map(|()| None);
        }
        let status = set_registered(enabled)?;
        if !enabled {
            return Ok(None);
        }
        match status {
            Some(STATUS_ENABLED) => Ok(None),
            Some(STATUS_REQUIRES_APPROVAL) => Ok(Some(APPROVAL_HINT.to_string())),
            Some(other) => Err(format!("登录项没有生效（系统状态 {other}）")),
            None => Ok(None),
        }
    }

    pub fn reconcile(app: &AppHandle, enabled: bool) {
        remove_legacy_agent(app);
        let Ok(status) = service_status() else {
            return;
        };
        let Some(status) = status else {
            // No SMAppService: the plugin's own state is what it is.
            let _ = set_plugin(app, enabled);
            return;
        };
        if enabled && status == 0 {
            // The setting says on but the system has nothing registered: the
            // item was only ever a LaunchAgent, so register the app now.
            let _ = set_registered(true);
        } else if !enabled && status == STATUS_ENABLED {
            let _ = set_registered(false);
        }
    }

    /// The app's own `SMAppService`, when the system has one.
    fn main_service() -> Option<*mut AnyObject> {
        let class = AnyClass::get(c"SMAppService")?;
        // The Objective-C property is `mainAppService`; `mainApp` is only the
        // Swift name, and an unknown selector would abort the process.
        let service: *mut AnyObject = unsafe { msg_send![class, mainAppService] };
        (!service.is_null()).then_some(service)
    }

    fn service_status() -> Result<Option<isize>, String> {
        let Some(service) = main_service() else {
            return Ok(None);
        };
        let status: isize = unsafe { msg_send![service, status] };
        Ok(Some(status))
    }

    fn set_registered(enabled: bool) -> Result<Option<isize>, String> {
        let Some(service) = main_service() else {
            return Ok(None);
        };
        unsafe {
            let mut error: *mut AnyObject = std::ptr::null_mut();
            let error_ptr: *mut *mut AnyObject = &mut error;
            let applied: bool = if enabled {
                msg_send![service, registerAndReturnError: error_ptr]
            } else {
                msg_send![service, unregisterAndReturnError: error_ptr]
            };
            if !applied {
                return Err(format!("登录项注册失败：{}", error_text(error)));
            }
            let status: isize = msg_send![service, status];
            Ok(Some(status))
        }
    }

    /// Delete the LaunchAgent the autostart plugin used to write
    /// (`~/Library/LaunchAgents/<name>.plist`) and unload it so it leaves the
    /// background list without waiting for a logout.
    fn remove_legacy_agent(app: &AppHandle) {
        let Some(home) = dirs::home_dir() else {
            return;
        };
        let mut names: Vec<String> = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(stem) = exe.file_stem().and_then(|stem| stem.to_str()) {
                names.push(stem.to_string());
            }
        }
        let package = app.package_info().name.clone();
        if !package.is_empty() && !names.contains(&package) {
            names.push(package);
        }
        for name in names {
            let path = home
                .join("Library")
                .join("LaunchAgents")
                .join(format!("{name}.plist"));
            if !path.exists() {
                continue;
            }
            if let Err(error) = std::fs::remove_file(&path) {
                tracing::warn!(
                    "could not remove the old login agent {}: {error}",
                    path.display()
                );
                continue;
            }
            let _ = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(format!(
                    "launchctl bootout \"gui/$(id -u)/{name}\" >/dev/null 2>&1 || true"
                ))
                .status();
            tracing::info!("removed the old LaunchAgent {name}");
        }
    }

    unsafe fn error_text(error: *mut AnyObject) -> String {
        const FALLBACK: &str = "系统没有给出原因";
        if error.is_null() {
            return FALLBACK.to_string();
        }
        let description: *mut AnyObject = msg_send![error, localizedDescription];
        if description.is_null() {
            return FALLBACK.to_string();
        }
        let utf8: *const c_char = msg_send![description, UTF8String];
        if utf8.is_null() {
            return FALLBACK.to_string();
        }
        CStr::from_ptr(utf8).to_string_lossy().into_owned()
    }
}
