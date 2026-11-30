//! Launch at login.
//!
//! Three platform mechanisms, one intent. The intent lives in the host's own
//! settings file; this module makes the OS agree with it, and reports back what
//! the OS actually did — because "the checkbox is ticked" and "the system will
//! launch this app" are different facts, and only the second one matters.
//!
//! * macOS 13+ — `SMAppService`, the supported replacement for hand-written
//!   LaunchAgents plists. This is the only route that appears in System Settings
//!   → General → Login Items, which is where a user turns it back on after
//!   denying it.
//! * macOS 12 — `~/Library/LaunchAgents/<identifier>.plist`, written directly.
//! * Windows — `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, through the
//!   registry API. Never `reg.exe`: an installed host has no command available
//!   to it (AGENTS.md §三 不变量 1).
//! * Linux — an XDG autostart `.desktop` file in `$XDG_CONFIG_HOME/autostart`.

use std::path::{Path, PathBuf};

/// Everything the platform branches need, resolved by the caller from Tauri's
/// path resolver so no directory is ever spelled as a home-relative literal.
pub struct AutostartContext {
    pub identifier: String,
    pub exe: PathBuf,
    /// The user's home directory (macOS LaunchAgents live at a fixed spot here).
    pub home_dir: PathBuf,
    /// The platform config dir (`$XDG_CONFIG_HOME` on Linux). The XDG branch is
    /// its only consumer — macOS and Windows write to a fixed location instead —
    /// so on those targets the field is carried but unread.
    #[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
    pub config_dir: PathBuf,
}

/// What the OS now says, in terms a settings panel can print without translating.
pub struct AutostartReport {
    /// True when the system will actually launch this app at login.
    pub registered: bool,
    /// True when the user still has to approve the login item.
    pub needs_approval: bool,
    /// Human-readable fact: which mechanism, which path or key.
    pub detail: String,
    /// Present when the OS refused; the intent stays in settings so it applies
    /// once the cause (usually an unsigned dev build) is gone.
    pub error: Option<String>,
}

impl AutostartReport {
    fn ok(registered: bool, detail: impl Into<String>) -> Self {
        Self {
            registered,
            needs_approval: false,
            detail: detail.into(),
            error: None,
        }
    }

    fn failed(detail: impl Into<String>, error: impl Into<String>) -> Self {
        Self {
            registered: false,
            needs_approval: false,
            detail: detail.into(),
            error: Some(error.into()),
        }
    }
}

/// The argument that tells the next launch the *system* started it. Written into
/// every launcher this module installs, and read once at startup.
///
/// Its reader is the host's `launched_at_login` fact (`lib.rs`): since the
/// 2026-09-16 ruling a login launch shows the window like any other, so the flag
/// no longer silences anything — it records how this launch began. The name is
/// kept because it is the string the installed launchers already pass; changing
/// it would orphan every entry written by an older version of this app.
pub const SILENT_FLAG: &str = "--autostart";

// ---------------------------------------------------------------------------
// Platform-neutral launcher descriptions.
//
// These are compiled on every target — so the macOS `cargo check` type-checks
// the Linux and Windows text as well — even though only one platform calls each.
// ---------------------------------------------------------------------------

/// A launchd plist for the macOS 12 fallback.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn launch_agent_plist(identifier: &str, exe: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>{label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>{exe}</string>
		<string>{flag}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>ProcessType</key>
	<string>Interactive</string>
</dict>
</plist>
"#,
        label = xml_escape(identifier),
        exe = xml_escape(&exe.to_string_lossy()),
        flag = SILENT_FLAG,
    )
}

/// The value stored under the Windows `Run` key: a quoted absolute path, since
/// an installed path routinely contains spaces.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn windows_run_value(exe: &Path) -> String {
    format!("\"{}\" {}", exe.to_string_lossy(), SILENT_FLAG)
}

/// An XDG autostart entry.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
pub fn desktop_entry(exe: &Path) -> String {
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=DevAnyWhere Desktop\n\
         Comment=DevAnyWhere Desktop host\n\
         Exec={exec}\n\
         Terminal=false\n\
         X-GNOME-Autostart-enabled=true\n",
        exec = desktop_exec(exe),
    )
}

/// The `Exec=` field is not a shell command line: it is a list, with its own
/// escaping rules. `%` introduces a field code, so a literal one is doubled.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn desktop_exec(exe: &Path) -> String {
    let escaped = exe
        .to_string_lossy()
        .replace('%', "%%")
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    format!("\"{escaped}\" {SILENT_FLAG}")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::runtime::AnyClass;
    use objc2_foundation::NSProcessInfo;
    use objc2_service_management::{SMAppService, SMAppServiceStatus};

    pub fn apply(enabled: bool, ctx: &AutostartContext) -> AutostartReport {
        let major = macos_major_version();
        // The version is the contract; the class lookup is the safety net. Both
        // must agree, because a fallback that writes a plist is a *different*
        // mechanism to the user, not a silent substitute.
        let has_smappservice = AnyClass::get(c"SMAppService").is_some();
        if major >= 13 && has_smappservice {
            smappservice(enabled, major)
        } else {
            launch_agent(enabled, ctx, major)
        }
    }

    fn macos_major_version() -> isize {
        // `NSProcessInfo::processInfo` and `operatingSystemVersion` are safe in
        // objc2 0.6 — no `unsafe` needed, and the version is what selects the
        // registration mechanism below.
        NSProcessInfo::processInfo()
            .operatingSystemVersion()
            .majorVersion
    }

    fn smappservice(enabled: bool, major: isize) -> AutostartReport {
        // The name is `mainAppService`: it configures the main app itself as a
        // login item. `loginItemServiceWithIdentifier` is for a helper bundle in
        // Contents/Library/LoginItems, which this app does not ship.
        let service = unsafe { SMAppService::mainAppService() };
        let status = unsafe { service.status() };

        if enabled {
            if let SMAppServiceStatus::Enabled = status {
                return AutostartReport::ok(true, format!("macOS {major}：登录项已启用（SMAppService）"));
            }
            if let SMAppServiceStatus::RequiresApproval = status {
                return AutostartReport {
                    registered: false,
                    needs_approval: true,
                    detail: "已登记，但等待你在「系统设置 → 通用 → 登录项」中允许".to_string(),
                    error: None,
                };
            }
            return match unsafe { service.registerAndReturnError() } {
                Ok(()) => AutostartReport::ok(
                    true,
                    format!("macOS {major}：已注册为登录项（SMAppService）"),
                ),
                Err(e) => AutostartReport::failed(
                    "注册登录项失败",
                    format!("{} — 未签名的开发构建会被系统拒绝", error_text(&e)),
                ),
            };
        }

        match status {
            SMAppServiceStatus::NotRegistered | SMAppServiceStatus::NotFound => {
                AutostartReport::ok(false, format!("macOS {major}：未注册登录项（SMAppService）"))
            }
            _ => match unsafe { service.unregisterAndReturnError() } {
                Ok(()) => AutostartReport::ok(
                    false,
                    format!("macOS {major}：已注销登录项（SMAppService）"),
                ),
                Err(e) => AutostartReport::failed("注销登录项失败", error_text(&e)),
            },
        }
    }

    fn launch_agent(enabled: bool, ctx: &AutostartContext, major: isize) -> AutostartReport {
        let dir = ctx.home_dir.join("Library").join("LaunchAgents");
        let path = dir.join(format!("{}.plist", ctx.identifier));

        if enabled {
            if let Err(e) = std::fs::create_dir_all(&dir) {
                return AutostartReport::failed(
                    format!("无法创建 {}", dir.display()),
                    e.to_string(),
                );
            }
            if let Err(e) = std::fs::write(&path, launch_agent_plist(&ctx.identifier, &ctx.exe)) {
                return AutostartReport::failed(format!("无法写入 {}", path.display()), e.to_string());
            }
            return AutostartReport::ok(
                true,
                format!("macOS {major}：已写入 LaunchAgent {}", path.display()),
            );
        }

        match std::fs::remove_file(&path) {
            Ok(()) => AutostartReport::ok(
                false,
                format!("macOS {major}：已移除 LaunchAgent {}", path.display()),
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => AutostartReport::ok(
                false,
                format!("macOS {major}：无 LaunchAgent（{}）", path.display()),
            ),
            Err(e) => AutostartReport::failed(format!("无法移除 {}", path.display()), e.to_string()),
        }
    }

    fn error_text(error: &objc2_foundation::NSError) -> String {
        error.localizedDescription().to_string()
    }
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod windows {
    use super::*;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE};
    use winreg::RegKey;

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

    pub fn apply(enabled: bool, ctx: &AutostartContext) -> AutostartReport {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let key = match hkcu.open_subkey_with_flags(RUN_KEY, KEY_QUERY_VALUE | KEY_SET_VALUE) {
            Ok(key) => key,
            Err(e) => return AutostartReport::failed(format!("无法打开 HKCU\\{RUN_KEY}"), e.to_string()),
        };

        if enabled {
            let value = windows_run_value(&ctx.exe);
            return match key.set_value(&ctx.identifier, &value) {
                Ok(()) => AutostartReport::ok(
                    true,
                    format!("已写入 HKCU\\{RUN_KEY}\\{} = {}", ctx.identifier, value),
                ),
                Err(e) => AutostartReport::failed("写入 Run 键失败", e.to_string()),
            };
        }

        match key.delete_value(&ctx.identifier) {
            Ok(()) => AutostartReport::ok(
                false,
                format!("已从 HKCU\\{RUN_KEY} 移除 {}", ctx.identifier),
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => AutostartReport::ok(
                false,
                format!("HKCU\\{RUN_KEY} 中没有 {}", ctx.identifier),
            ),
            Err(e) => AutostartReport::failed("移除 Run 键失败", e.to_string()),
        }
    }
}

// ---------------------------------------------------------------------------
// Linux (and other unixes)
// ---------------------------------------------------------------------------

#[cfg(all(unix, not(target_os = "macos")))]
mod linux {
    use super::*;

    pub fn apply(enabled: bool, ctx: &AutostartContext) -> AutostartReport {
        let dir = ctx.config_dir.join("autostart");
        let path = dir.join(format!("{}.desktop", ctx.identifier));

        if enabled {
            if let Err(e) = std::fs::create_dir_all(&dir) {
                return AutostartReport::failed(format!("无法创建 {}", dir.display()), e.to_string());
            }
            if let Err(e) = std::fs::write(&path, desktop_entry(&ctx.exe)) {
                return AutostartReport::failed(format!("无法写入 {}", path.display()), e.to_string());
            }
            return AutostartReport::ok(true, format!("已写入 XDG 自启 {}", path.display()));
        }

        match std::fs::remove_file(&path) {
            Ok(()) => AutostartReport::ok(false, format!("已移除 XDG 自启 {}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                AutostartReport::ok(false, format!("无 XDG 自启（{}）", path.display()))
            }
            Err(e) => AutostartReport::failed(format!("无法移除 {}", path.display()), e.to_string()),
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos::apply;

#[cfg(windows)]
pub use windows::apply;

#[cfg(all(unix, not(target_os = "macos")))]
pub use linux::apply;
