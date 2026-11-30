//! DevAnyWhere Desktop — the desktop host shell.
//!
//! What this process owns (AGENTS.md §三): the bundled Node runtime, the
//! component's install/start/health lifecycle, launch-at-login, and residency in
//! the menu bar. What it deliberately does not own: anything about the workbench
//! itself, which arrives as a URL the component reports.
//!
//! The host has exactly one window of its own plus a settings panel, both local
//! pages. The workbench is a *remote origin* loaded into that window, and it gets
//! no IPC surface at all — see `capabilities/default.json`.

mod autostart;
mod hostlog;
mod manager;
mod settings;
mod update;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

const TRAY_ID: &str = "main";
const MAIN_WINDOW: &str = "main";
const SETTINGS_WINDOW: &str = "settings";
const PAIRING_WINDOW: &str = "pairing";
const STATUS_EVENT: &str = "host://status";

/// How often the watchdog re-probes the component and refreshes the tray.
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(5);

/// How many consecutive failed probes make a component dead rather than busy.
/// Three of them are 3 × `WATCHDOG_INTERVAL` = 15 s of not answering `/health`,
/// which a live server does not do — the probe itself gives up after 2 s.
const FAILURES_BEFORE_RESTART: u32 = 3;

/// The wait after a restart that did not work, doubled on each further failure
/// and capped. Without it, a component that cannot start would be restarted
/// every 15 s for as long as the host runs — a storm that burns CPU, ports and
/// log volume, and that buries the real failure under its own retries.
const RESTART_BACKOFF_BASE: Duration = Duration::from_secs(15);
const RESTART_BACKOFF_CAP: Duration = Duration::from_secs(120);

/// Set once the host has begun to leave, and read by the watchdog.
///
/// The cascade and the watchdog are two threads that both want to decide the
/// component's fate; this is the flag that decides *who*. Without it a restart
/// chosen a moment before the user quit would land after the stop and leave a
/// component nobody owns — the defect the cascade exists to close.
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

/// Facts the host holds about the component it supervises. Every one of them is
/// either read back from the component or produced by the OS — none is assumed.
#[derive(Default)]
struct Facts {
    /// Read back from the manager's fact; the only authority for the address.
    workbench_url: Option<String>,
    /// The one navigation that carries the passwordless ticket, if the component
    /// answered 200 to it (`manager::first_open`). Taken out — not cloned — by the
    /// first open after boot, so the ticket appears in exactly one navigation and
    /// never in the address the user returns to (issue #35 §1).
    pending_auto_login: Option<String>,
    /// What became of the passwordless login, in words a user can act on. Kept
    /// apart from `last_error`: a workbench that opened logged out is not the same
    /// failure as a workbench that did not open, and merging them would make the
    /// launcher page claim the component is down.
    auto_login_detail: Option<String>,
    healthy: bool,
    health_detail: Option<String>,
    /// True from setup until the first boot attempt has finished deciding. The
    /// panel reads it as "仍在启动"，which is not a failure and must not be
    /// dressed as one: a login launch spends ~30 s here by design.
    booting: bool,
    /// When the current run of failed probes started. `None` while the component
    /// is answering. Kept as an `Instant` (monotonic) and published as a duration,
    /// because "how long has it been down" must not jump when the wall clock does.
    unhealthy_since: Option<Instant>,
    /// Epoch milliseconds of the last successful probe. The panel needs it to say
    /// "上次应答于 HH:MM:SS" instead of presenting the last payload as current —
    /// 2026-11-04 实拍：健康检查显示一个 ok 的时间戳，而组件其实已经死了。
    health_ok_at_ms: Option<u64>,
    /// One sentence about what the component is doing, when it is not up and that
    /// is not yet a defect (starting, or being brought back).
    status_note: Option<String>,
    /// Why the workbench is not up, in words a user can act on. Only set once the
    /// grace window has passed — the raw transport error is a log line, not a
    /// verdict, while a restart is still plausible.
    last_error: Option<String>,
    autostart_detail: String,
    /// True when the *system* will launch this app at login — a different fact
    /// from the stored intent, and the one that actually decides behaviour.
    autostart_registered: bool,
    autostart_needs_approval: bool,
    /// How many times the watchdog has *started a new process* to bring the
    /// component back. A restart is a fact the user is entitled to see: a
    /// component that comes back on a new port, or comes back logged out, is
    /// otherwise indistinguishable from one that never went down.
    ///
    /// Only a run that spawned something counts. A `manager start` that found
    /// the component already running adopted it instead (`started: false`), and
    /// adoption is not a rescue: counting it would put a number in `/status`
    /// claiming the host brought back a component that had brought itself back.
    restarts: u32,
    /// Why the last restart happened (and, when it did not work, that it did not).
    /// Never merged into `last_error`: that one answers "why is the workbench not
    /// up", and this one answers "why did the host try to bring it back".
    ///
    /// Written only by a restart — a run that started a process, or one that
    /// tried and failed. A run that merely adopted a running component leaves it
    /// alone: "连续 3 次探活失败" under this name would read as a rescue that
    /// never happened. That event is real, and it goes to the log line the
    /// watchdog prints, not into a field whose name asserts a restart.
    last_restart_reason: Option<String>,
    /// True when the system launched this app at login — `--autostart`, written
    /// by every launcher this host installs (`autostart.rs`).
    ///
    /// Recorded, not acted on: since the 2026-09-16 ruling the window is shown on
    /// every launch, autostart included. The flag still has exactly one reader
    /// (this fact, published in `/status`) instead of deciding whether the user
    /// sees anything.
    launched_at_login: bool,
}

struct HostState {
    paths: manager::HostPaths,
    config_dir: PathBuf,
    settings: Mutex<settings::Settings>,
    facts: Mutex<Facts>,
}

/// A poisoned lock is not a reason to take the whole host down: the guarded data
/// is plain facts about a child process, and stale facts beat no app.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What the UI and the tray render. Serialised into the `host://status` event.
#[derive(Clone, Serialize)]
struct HostStatus {
    app_version: String,
    data_dir: String,
    component_home: String,
    node_binary: String,
    manager_entry: String,
    workbench_url: Option<String>,
    auto_login_detail: Option<String>,
    healthy: bool,
    health_detail: Option<String>,
    /// Epoch ms of the last successful probe — what "上次应答于" is built from.
    health_ok_at_ms: Option<u64>,
    /// One of `starting` / `recovering` / `down` / `up`; see `ComponentPhase`.
    component_phase: String,
    /// A sentence for the not-yet-a-defect states, empty when there is none.
    status_note: Option<String>,
    /// Where this host writes its log; empty only if the directory could not be
    /// created, which is itself worth showing.
    log_dir: String,
    autostart_enabled: bool,
    autostart_detail: String,
    autostart_registered: bool,
    autostart_needs_approval: bool,
    last_error: Option<String>,
    restarts: u32,
    last_restart_reason: Option<String>,
    launched_at_login: bool,
    engine: EngineStatus,
}

/// engine 组件状态（X1b-2，终审 I3）：认养态必须是可见事实——「由命令行安装托管」
/// 讲给用户，而不是埋在 engine-runtime-state.json 里。
#[derive(serde::Serialize, Clone, Debug, Default)]
struct EngineStatus {
    adopted: bool,
    managed_by: Option<String>,
    version: Option<String>,
    url: Option<String>,
}

fn status_of(app: &AppHandle) -> HostStatus {
    let version = app.package_info().version.to_string();
    let Some(state) = app.try_state::<HostState>() else {
        return HostStatus {
            app_version: version,
            data_dir: String::new(),
            component_home: String::new(),
            node_binary: String::new(),
            manager_entry: String::new(),
            workbench_url: None,
            auto_login_detail: None,
            healthy: false,
            health_detail: None,
            health_ok_at_ms: None,
            component_phase: ComponentPhase::Starting.as_str().to_string(),
            status_note: Some("宿主尚未完成初始化".to_string()),
            log_dir: hostlog::dir()
                .map(|dir| dir.display().to_string())
                .unwrap_or_default(),
            autostart_enabled: false,
            autostart_detail: "宿主尚未完成初始化".to_string(),
            autostart_registered: false,
            autostart_needs_approval: false,
            last_error: Some("宿主尚未完成初始化".to_string()),
            restarts: 0,
            last_restart_reason: None,
            launched_at_login: false,
            engine: EngineStatus::default(),
        };
    };

    // Both guards are bound to locals before the struct is built: a guard created
    // inside the tail expression outlives the borrow of `state` and does not compile.
    let autostart_enabled = lock(&state.settings).autostart;
    let facts = lock(&state.facts);
    let phase = component_phase(
        facts.healthy,
        facts.booting,
        facts.unhealthy_since.map(|since| since.elapsed()),
    );
    HostStatus {
        app_version: version,
        data_dir: state.paths.data_dir().display().to_string(),
        component_home: state.paths.component_home().display().to_string(),
        node_binary: state.paths.node_binary_display(),
        manager_entry: state.paths.manager_entry_display(),
        workbench_url: facts.workbench_url.clone(),
        auto_login_detail: facts.auto_login_detail.clone(),
        healthy: facts.healthy,
        health_detail: facts.health_detail.clone(),
        health_ok_at_ms: facts.health_ok_at_ms,
        component_phase: phase.as_str().to_string(),
        status_note: facts.status_note.clone(),
        log_dir: hostlog::dir()
            .map(|dir| dir.display().to_string())
            .unwrap_or_default(),
        autostart_enabled,
        autostart_detail: facts.autostart_detail.clone(),
        autostart_registered: facts.autostart_registered,
        autostart_needs_approval: facts.autostart_needs_approval,
        last_error: facts.last_error.clone(),
        restarts: facts.restarts,
        last_restart_reason: facts.last_restart_reason.clone(),
        launched_at_login: facts.launched_at_login,
        engine: engine_status_of(&state.paths),
    }
}

fn publish(app: &AppHandle) {
    if let Err(e) = app.emit(STATUS_EVENT, status_of(app)) {
        host_log!("host", "could not publish status: {e}");
    }
}

// ---------------------------------------------------------------------------
// Commands — the only things the host's own pages may ask of it.
// ---------------------------------------------------------------------------

#[tauri::command]
fn host_status(app: AppHandle) -> HostStatus {
    status_of(&app)
}

/// 配对票现状（X1b-2）：引擎运行态 + 票事实（有/无）。过期判定在页面（JS Date），
/// 本命令只忠实搬运事实，不替页面做决定。
#[tauri::command]
fn host_pairing_status(app: AppHandle) -> serde_json::Value {
    let paths = manager::HostPaths::resolve(&app).ok();
    let Some(paths) = paths else {
        return serde_json::json!({ "engine": "not-ready", "url": null, "expiresAt": null });
    };
    let adopted = manager::read_pairing_facts(&paths);
    let state_file = paths.data_dir().join("engine-runtime-state.json");
    let engine = if state_file.exists() { "running" } else { "not-ready" };
    let engine_status = engine_status_of(&paths);
    let mut base = serde_json::json!({
        "engine": engine,
        "adopted": engine_status.adopted,
        "managedBy": engine_status.managed_by,
        "engineVersion": engine_status.version,
    });
    let obj = base.as_object_mut().expect("base is an object");
    match adopted {
        manager::PairingRead::Facts(facts) => {
            obj.insert("url".to_string(), serde_json::Value::String(facts.url));
            obj.insert("expiresAt".to_string(), serde_json::Value::String(facts.expires_at));
        }
        manager::PairingRead::Missing => {
            obj.insert("url".to_string(), serde_json::Value::Null);
            obj.insert("expiresAt".to_string(), serde_json::Value::Null);
        }
        manager::PairingRead::Malformed(why) => {
            obj.insert("url".to_string(), serde_json::Value::Null);
            obj.insert("expiresAt".to_string(), serde_json::Value::Null);
            obj.insert("note".to_string(), serde_json::Value::String(why));
        }
    }
    base
}

/// 出一张新配对票（代理引擎 POST /pair/ticket；引擎未就绪 = 人话错误）。
#[tauri::command]
fn request_pairing_ticket() -> Result<serde_json::Value, String> {
    let facts = manager::request_pairing_ticket()?;
    Ok(serde_json::json!({ "url": facts.url, "expiresAt": facts.expires_at }))
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<HostStatus, String> {
    let state = app.state::<HostState>();
    let ctx = autostart::AutostartContext {
        identifier: app.config().identifier.clone(),
        exe: std::env::current_exe()
            .map_err(|e| format!("无法定位本应用的可执行文件：{e}"))?,
        home_dir: app
            .path()
            .home_dir()
            .map_err(|e| format!("无法定位用户主目录：{e}"))?,
        config_dir: app
            .path()
            .config_dir()
            .map_err(|e| format!("无法定位配置目录：{e}"))?,
    };

    let report = autostart::apply(enabled, &ctx);

    // The intent is stored even when the OS refused it: a refusal is usually an
    // unsigned development build, and the user's choice should survive that.
    {
        let mut current = lock(&state.settings);
        current.autostart = enabled;
        if let Err(e) = current.save(&state.config_dir) {
            return Err(format!("无法保存设置：{e}"));
        }
    }
    {
        let mut facts = lock(&state.facts);
        facts.autostart_detail = report.detail.clone();
        facts.autostart_registered = report.registered;
        facts.autostart_needs_approval = report.needs_approval;
        if let Some(error) = &report.error {
            facts.last_error = Some(error.clone());
        }
    }

    publish(&app);
    match report.error {
        Some(error) => Err(error),
        None => Ok(status_of(&app)),
    }
}

/// Reveal the host's data directory. Uses the opener plugin rather than a shell
/// command, because an installed host has no `open`/`explorer` it may rely on.
#[tauri::command]
fn open_data_dir(app: AppHandle) -> Result<(), String> {
    let state = app.state::<HostState>();
    tauri_plugin_opener::open_path(state.paths.data_dir(), None::<&str>)
        .map_err(|e| format!("无法打开 {}：{e}", state.paths.data_dir().display()))
}

/// Reveal the log directory. The path is created at setup, so this is a plain
/// open — and it exists as a button because the whole point of writing the file
/// is that a user (or whoever they ask) can reach it without a terminal.
#[tauri::command]
fn open_log_dir() -> Result<(), String> {
    let dir = hostlog::dir().ok_or_else(|| "日志目录尚未建立（宿主还在启动？）".to_string())?;
    tauri_plugin_opener::open_path(dir, None::<&str>)
        .map_err(|e| format!("无法打开 {}：{e}", dir.display()))
}

/// Ask the component channel whether a newer component exists. Changes nothing.
///
/// The manager reads the manifest, compares what is running with what is
/// published, and reports: no download, no install, no process started. That
/// separation is the point — "check now" must not be a euphemism for "upgrade
/// now" on a user's machine, and the answer has three states, including "could not
/// find out", which the panel shows rather than smoothing over.
///
/// Runs on a blocking thread because it waits on the network: a Tauri command that
/// blocked the webview's thread would freeze the panel for the duration.
#[tauri::command]
async fn check_component_update(app: AppHandle) -> Result<serde_json::Value, String> {
    let paths = app.state::<HostState>().paths.clone();
    tauri::async_runtime::spawn_blocking(move || manager::run_manager(&paths, "check"))
        .await
        .map_err(|e| format!("组件更新检查未能完成：{e}"))?
}

/// Install and activate the published component, then adopt its new address.
///
/// The component is the only thing that restarts here: the host is not reinstalled
/// (that is `install_update`), and the component's own state — database, plugins,
/// logins — lives in its configuration root, which this does not touch.
///
/// The host's facts are refreshed from the manager's fact for the same reason
/// `boot_component` reads them: the new component may come up on a different port,
/// and a host that kept pointing at the old address would report a healthy install
/// as unreachable.
#[tauri::command]
async fn update_component(app: AppHandle) -> Result<serde_json::Value, String> {
    let paths = app.state::<HostState>().paths.clone();
    let fact = tauri::async_runtime::spawn_blocking(move || manager::run_manager(&paths, "update"))
        .await
        .map_err(|e| format!("组件更新未能完成：{e}"))??;

    let url = manager::workbench_url(&fact)?;
    if let Some(state) = app.try_state::<HostState>() {
        let mut facts = lock(&state.facts);
        facts.workbench_url = Some(url);
        facts.last_error = None;
    }
    publish(&app);
    refresh_tray(&app);
    Ok(fact)
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let workbench = MenuItem::with_id(app, "open-workbench", "打开工作台", true, None::<&str>)?;
    let pairing_item = MenuItem::with_id(app, "open-pairing", "配对手机", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "open-settings", "打开设置", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&workbench, &pairing_item, &settings_item, &separator, &quit])?;

    // The menu bar shows the product icon itself, as in v2 (`getTrayImage`: the
    // window logo goes into the tray). It is deliberately *not* a template image
    // — that is what v2 renders — so the brand's own colours are what the user
    // sees, on a light or a dark menu bar alike.
    let builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(tauri::include_image!("icons/32x32.png"))
        .tooltip("DevAnyWhere Desktop")
        .menu(&menu)
        // The menu belongs to the right button; a left click is the "bring the
        // workbench forward" gesture.
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(on_tray_event);

    builder.build(app)?;
    Ok(())
}

fn on_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id().as_ref() {
        "open-workbench" => open_workbench(app),
        "open-settings" => open_settings(app),
        "open-pairing" => open_pairing(app),
        // The tray's 退出 is deliberately nothing more than this call. `exit`
        // requests the exit, the runtime answers with `RunEvent::Exit`, and the
        // cascade in the event loop stops the component — one exit path, not two
        // (a second stop here would be a second definition of "we are done", and
        // the one that is not exercised is the one that rots).
        "quit" => app.exit(0),
        _ => {}
    }
}

fn on_tray_event(tray: &tauri::tray::TrayIcon, event: TrayIconEvent) {
    if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
    } = event
    {
        open_workbench(tray.app_handle());
    }
}

/// Repaint the menu bar text from the current facts.
fn refresh_tray(app: &AppHandle) {
    let (healthy, url, error) = {
        let Some(state) = app.try_state::<HostState>() else {
            return;
        };
        let facts = lock(&state.facts);
        (
            facts.healthy,
            facts.workbench_url.clone(),
            facts.last_error.clone(),
        )
    };

    let tooltip = if healthy {
        match url {
            Some(url) => format!("DevAnyWhere Desktop · 工作台运行中 · {url}"),
            None => "DevAnyWhere Desktop · 工作台运行中".to_string(),
        }
    } else {
        match error {
            Some(error) => format!("DevAnyWhere Desktop · 工作台未响应 · {error}"),
            None => "DevAnyWhere Desktop · 正在启动组件…".to_string(),
        }
    };

    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(tray) = handle.tray_by_id(TRAY_ID) else {
            return;
        };
        let _ = tray.set_tooltip(Some(&tooltip));
        // macOS renders a tray title as text beside the icon; a marker while the
        // component is down is the difference between "nothing to see" and
        // "something is wrong" for a window that is usually closed.
        #[cfg(target_os = "macos")]
        let _ = tray.set_title(if healthy { None } else { Some("!") });
    });
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

/// Whether navigate_workbench should skip the navigation. The same-URL guard
/// exists so 「打开工作台」 never reloads a workbench the user is already using;
/// a watchdog restart passes `force` because the page on that address is then
/// exactly the stale one — loaded from the previous component instance, whose
/// boot probe ran once against a dead server and never re-runs.
fn navigation_skipped(current: Option<&tauri::Url>, target: &tauri::Url, force: bool) -> bool {
    !force && current == Some(target)
}

fn navigate_workbench(app: &AppHandle, url: &str, force: bool) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    let parsed = match url.parse::<tauri::Url>() {
        Ok(parsed) => parsed,
        Err(e) => {
            host_log!("host", "the component reported an unusable address ({url}): {e}");
            return;
        }
    };
    // Only navigate when the window is somewhere else, so "打开工作台" does not
    // reload a workbench the user is already using — unless the caller is
    // recovering from a watchdog restart, which must reload exactly that page.
    if navigation_skipped(window.url().ok().as_ref(), &parsed, force) {
        return;
    }
    if let Err(e) = window.navigate(parsed) {
        host_log!("host", "cannot load the workbench at {url}: {e}");
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Which URL the next open of the workbench should load, and why.
///
/// This is the whole of design constraint #1 (issue #35) in one function: the
/// ticket is *taken*, not cloned, so it appears in exactly one navigation per
/// boot. Every later open — the tray menu, a left click on the icon, a Dock
/// reopen, a second launch — gets the plain address the component reported, which
/// is also the address the webview is left on (the endpoint's own page ends in
/// `location.replace("/")`).
///
/// Written as a free function over `Facts` rather than inline in `open_workbench`
/// so the property that matters — "once, then never again" — is a test rather
/// than a claim; the callers below are one line each.
fn next_workbench_navigation(facts: &mut Facts) -> Option<String> {
    match facts.pending_auto_login.take() {
        Some(ticket_url) => Some(ticket_url),
        None => facts.workbench_url.clone(),
    }
}

/// Open the workbench: the passwordless navigation first, the plain address after.
fn open_workbench(app: &AppHandle) {
    show_main_window(app);
    let target = app
        .try_state::<HostState>()
        .and_then(|state| next_workbench_navigation(&mut lock(&state.facts)));
    if let Some(url) = target {
        navigate_workbench(app, &url, false);
    }
}

fn open_settings(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW) {
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    match tauri::WebviewWindowBuilder::new(
        app,
        SETTINGS_WINDOW,
        tauri::WebviewUrl::App("settings.html".into()),
    )
    .title("DevAnyWhere Desktop 设置")
    .inner_size(760.0, 600.0)
    .build()
    {
        Ok(window) => {
            let target = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = target.hide();
                }
            });
            let _ = window.set_focus();
        }
        Err(e) => host_log!("host", "cannot open the settings panel: {e}"),
    }
}

/// 配对二维码页（X1b-2）：打开/聚焦 pairing 窗口；页面自管票据三态。
fn open_pairing(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(PAIRING_WINDOW) {
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }

    match tauri::WebviewWindowBuilder::new(
        app,
        PAIRING_WINDOW,
        tauri::WebviewUrl::App("pairing.html".into()),
    )
    .title("DevAnyWhere Desktop 配对手机")
    .inner_size(420.0, 560.0)
    .build()
    {
        Ok(window) => {
            let target = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = target.hide();
                }
            });
            let _ = window.set_focus();
        }
        Err(e) => host_log!("host", "cannot open the pairing panel: {e}"),
    }
}

/// A tray host whose close button quits is not a tray host. Closing puts the
/// workbench away; only the menu's 退出 leaves.
fn hide_on_close(app: &tauri::App) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    let target = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = target.hide();
        }
    });
}

// ---------------------------------------------------------------------------
// Component lifecycle
// ---------------------------------------------------------------------------

/// True when the OS launched us at login: every launcher this host installs
/// passes the flag (`autostart.rs`), so it is the one thing that distinguishes
/// "the user opened the app" from "the system did".
///
/// The name is historical. Until 2026-09-16 this decided whether the main window
/// was shown at all; the ruling then was that a window at login is the product
/// working rather than noise, so the flag became a *fact* — it is still read
/// (here) and still written by the launchers, and it is published as
/// `launched_at_login` instead of hiding anything. Keeping it means the argument
/// the host's own launchers pass does not rot into an unread string.
fn launched_silently() -> bool {
    std::env::args().skip(1).any(|arg| arg == autostart::SILENT_FLAG)
}

/// True once the exit cascade has claimed the component.
fn shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::SeqCst)
}

fn spawn_supervisor(app: AppHandle) {
    std::thread::spawn(move || {
        boot_component(&app);
        // The first boot attempt has finished deciding — success or failure. From
        // here on "no answer" is measured against the grace window instead of
        // being called "still starting".
        if let Some(state) = app.try_state::<HostState>() {
            lock(&state.facts).booting = false;
        }
        boot_engine(&app);
        watchdog(app);
    });
}

/// X1b-2 双组件：workbench 就绪后启动 engine 组件——adopted（CLI 装态认养）或
/// spawned（公读通道下载安装）由 manager 裁决；引擎失败不阻塞工作台（配对页
/// 如实报「引擎未就绪」，watchdog 只管默认组件）。
fn boot_engine(app: &AppHandle) {
    let Some(state) = app.try_state::<HostState>() else {
        return;
    };
    match manager::run_manager_component(&state.paths, manager::START_COMMAND, "engine") {
        Ok(fact) => host_log!("host", "engine component ready: {fact}"),
        Err(e) => host_log!("host", "engine component not ready (workbench unaffected): {e}"),
    }
}

fn boot_component(app: &AppHandle) {
    let Some(state) = app.try_state::<HostState>() else {
        return;
    };

    let fact = match manager::run_manager(&state.paths, manager::START_COMMAND) {
        Ok(fact) => fact,
        Err(e) => return fail(app, e),
    };

    let url = match manager::workbench_url(&fact) {
        Ok(url) => url,
        Err(e) => return fail(app, e),
    };

    // The passwordless login is decided from facts, before any window exists:
    //
    //   * the manager asked the component whether it accepts this ticket
    //     (`GET /api/auth/auto?ticket=…`, answering 200/403/409/404 — see
    //     `APP/manager/src/autoLogin.js`), and
    //   * only a 200 becomes a navigation, built on the address the component
    //     reported so the browser origin matches the one the workbench loads from.
    //
    // A component that refuses the ticket opens the workbench plainly (logged out,
    // with the reason on the launcher page and in `/status`). That is the answer to
    // "how do we avoid a white screen when the ticket is wrong": the host never
    // sends the browser anywhere whose answer it has not already read.
    let auto = manager::auto_login(&fact);
    let first_open = manager::first_open(&url, auto.as_ref());
    let (pending, auto_login_detail) = match first_open {
        manager::FirstOpen::WithTicket(target) => {
            host_log!("host", "passwordless login: the component accepts this ticket; opening the workbench with it once");
            (Some(target), Some("免密登录已就绪".to_string()))
        }
        manager::FirstOpen::Plain(detail) => {
            if let Some(detail) = &detail {
                host_log!("host", "passwordless login unavailable: {detail} — opening the workbench without a ticket");
            }
            (None, detail)
        }
    };

    {
        let mut facts = lock(&state.facts);
        facts.workbench_url = Some(url.clone());
        facts.pending_auto_login = pending;
        facts.auto_login_detail = auto_login_detail;
        facts.last_error = None;
    }
    publish(app);
    refresh_tray(app);

    match manager::wait_for_health(&url, manager::HEALTH_BUDGET) {
        Ok(detail) => {
            {
                let mut facts = lock(&state.facts);
                facts.healthy = true;
                facts.health_detail = Some(detail);
                facts.last_error = None;
            }
            // The one navigation that may carry the ticket. `open_workbench` takes
            // it, so every later open — tray, Dock, a second launch — is the plain
            // address (issue #35 §1).
            open_workbench(app);
            publish(app);
            refresh_tray(app);
        }
        Err(e) => fail(app, e),
    }
}

fn fail(app: &AppHandle, error: String) {
    host_log!("host", "{error}");
    if let Some(state) = app.try_state::<HostState>() {
        let mut facts = lock(&state.facts);
        facts.healthy = false;
        facts.last_error = Some(error);
    }
    publish(app);
    refresh_tray(app);
}

/// What the watchdog should do about the component right now.
///
/// Kept as a value rather than written inline in the loop so the policy — how
/// many failures are enough, and how long a failed attempt is allowed to wait
/// before the next one — is something a test can hold, not a claim about a loop
/// nobody can run.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum RestartDecision {
    /// Healthy, or not yet failed often enough to be called dead.
    Wait,
    /// Due for an attempt now.
    Restart,
    /// An earlier attempt did not work; this much of its backoff is left.
    BackOff(Duration),
}

/// The wait before attempt `failed_attempts + 1`: 15 s, 30 s, 60 s, 120 s, then
/// 120 s for as long as it keeps failing.
fn restart_backoff(failed_attempts: u32) -> Duration {
    let doublings = failed_attempts.saturating_sub(1).min(16);
    RESTART_BACKOFF_BASE
        .saturating_mul(1u32 << doublings)
        .min(RESTART_BACKOFF_CAP)
}

/// The whole policy. `since_last_attempt` is how long ago the most recent
/// attempt was made; `None` means none was made since the component was last
/// answering.
fn restart_decision(
    consecutive_failures: u32,
    failed_attempts: u32,
    since_last_attempt: Option<Duration>,
) -> RestartDecision {
    if consecutive_failures < FAILURES_BEFORE_RESTART {
        return RestartDecision::Wait;
    }
    match since_last_attempt {
        None => RestartDecision::Restart,
        Some(elapsed) => {
            let wait = restart_backoff(failed_attempts);
            if elapsed >= wait {
                RestartDecision::Restart
            } else {
                RestartDecision::BackOff(wait - elapsed)
            }
        }
    }
}

/// What the settings panel should say about the component right now.
///
/// The four states exist because one boolean could not tell them apart, and the
/// panel picked the wrong story: 2026-11-04 用户截图里「健康检查 ok」与「未就绪 +
/// io: Connection refused」同屏——前者是上一次成功的快照，后者是此刻的探活失败，
/// 中间那段时间组件正在被拉回来。四种状态各自说自己的话，就没有一句话在撒谎。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ComponentPhase {
    /// No answer yet, and that is expected: the first boot attempt is deciding.
    Starting,
    /// No answer, but inside the grace window — a restart is still plausible.
    Recovering,
    /// No answer past the grace window: a defect, worth the raw error.
    Down,
    /// Answering.
    Up,
}

impl ComponentPhase {
    fn as_str(self) -> &'static str {
        match self {
            ComponentPhase::Starting => "starting",
            ComponentPhase::Recovering => "recovering",
            ComponentPhase::Down => "down",
            ComponentPhase::Up => "up",
        }
    }
}

/// How long "it is not answering" stays a status instead of an error.
///
/// Same number as `manager::HEALTH_BUDGET`: that is how long the manager itself
/// is willing to wait for a freshly spawned component, so anything shorter would
/// call a legitimately-starting component broken, and anything longer would hide
/// a real failure behind a spinner.
const COMPONENT_GRACE: Duration = manager::HEALTH_BUDGET;

/// Wall-clock milliseconds, for a fact the panel formats itself (it has a real
/// date library; the host deliberately does not).
fn unix_ms_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// The one place that decides which of the four states applies.
///
/// Pure on purpose: the watchdog runs on a 5 s timer against real processes, and
/// a policy that can only be exercised by waiting 45 s is a policy nobody tests.
fn component_phase(healthy: bool, booting: bool, down_for: Option<Duration>) -> ComponentPhase {
    if healthy {
        return ComponentPhase::Up;
    }
    if booting {
        return ComponentPhase::Starting;
    }
    match down_for {
        Some(elapsed) if elapsed >= COMPONENT_GRACE => ComponentPhase::Down,
        _ => ComponentPhase::Recovering,
    }
}

/// What the manager's `start` fact says that run did to the component.
///
/// `manager start` reports two shapes (`APP/manager/src/index.js`): a run that
/// spawned the component answers `started: true, reused: false`, and one that
/// found a component already running and adopted it answers `started: false,
/// reused: true`. The watchdog is the caller that cares, because "we started a
/// process" and "we adopted one that was already there" are two different events
/// that must not share a counter.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum StartOutcome {
    /// A process exists because this host asked for one.
    Started,
    /// The component was already running. It came back on its own, or it was
    /// never really gone — either way the host did not bring it back.
    Reused,
    /// The manager reported neither field. Unproven is not the same as started:
    /// the host does not claim a rescue it cannot read back (不变量 3).
    Unknown,
}

/// Read the outcome from the manager's fact. Pure, so the reading is a test and
/// not a claim about a loop nobody can run.
fn start_outcome(fact: &Value) -> StartOutcome {
    match fact.get("started").and_then(Value::as_bool) {
        Some(true) => StartOutcome::Started,
        Some(false) => StartOutcome::Reused,
        None => match fact.get("reused").and_then(Value::as_bool) {
            Some(true) => StartOutcome::Reused,
            _ => StartOutcome::Unknown,
        },
    }
}

/// Apply one `manager start` outcome to the facts.
///
/// Only a restart counts as one. Three failed probes mean the host *believed*
/// the component was dead; a component that answers again under the same process
/// was never rescued, so neither number moves:
///
/// * `restarts` stays where it was — "how many times has the host brought the
///   component back" is a question an adoption does not answer.
/// * `last_restart_reason` stays where it was — the reason of the last *restart*,
///   which under that name has to be true. Writing "连续 3 次探活失败" for a run
///   that started nothing would read as a rescue that never happened.
///
/// The adoption is still recorded, one line up in the log the watchdog prints: a
/// real event that the two restart fields cannot carry without lying.
fn record_restart_outcome(facts: &mut Facts, outcome: StartOutcome, reason: &str) {
    if outcome != StartOutcome::Started {
        return;
    }
    facts.restarts = facts.restarts.saturating_add(1);
    facts.last_restart_reason = Some(reason.to_string());
}

/// Bring the component back, and leave behind *why* it had to be brought back.
///
/// `manager start` is the same call the boot path makes, and for the same
/// reason: it decides from facts whether a component is already running
/// (`findRunning`) and adopts that one instead of starting a second, so a
/// component that came back by itself — or one that only looked dead — is not
/// duplicated. Only the address it reports is written back into `facts`: a
/// component that returned on a different port is one this host would otherwise
/// probe at the old one forever (AGENTS.md 不变量 3).
///
/// What the run *did* decides what it may claim; [`record_restart_outcome`] is
/// where that is decided. The outcome is returned so the caller can say in the
/// log which of the two happened instead of reporting every run as a rescue.
///
/// `last_error` is deliberately left alone. The user is entitled to see why the
/// host restarted the component, and the single thing allowed to clear that
/// error is a component that actually answers (`probe_health`).
fn restart_component(app: &AppHandle, reason: &str) -> Result<StartOutcome, String> {
    let Some(state) = app.try_state::<HostState>() else {
        return Err("宿主尚未完成初始化".to_string());
    };
    let fact = manager::run_manager(&state.paths, manager::START_COMMAND)?;
    let url = manager::workbench_url(&fact)?;
    let outcome = start_outcome(&fact);

    let mut facts = lock(&state.facts);
    facts.workbench_url = Some(url);
    record_restart_outcome(&mut facts, outcome, reason);
    Ok(outcome)
}

/// Re-probe on a slow cadence, keep the menu bar honest about it, and bring a
/// component that has stopped answering back up.
///
/// The probe decides what is *true*; `restart_decision` decides what to do about
/// it; every attempt that *did* something leaves a fact behind (`facts.restarts`
/// counts a spawned process, and the failed attempts keep their own reasons)
/// instead of quietly making the failure go away. An adoption is the one run
/// that leaves no restart fact, because there was no restart — it still reaches
/// the log, which is where "the component was already up" belongs. The wait
/// before the first attempt is deliberate — a component that is merely slow to
/// answer is not killed and respawned under a user who is watching the window —
/// and the backoff after a failed attempt is what keeps a component that cannot
/// start from being restarted forever every 15 s.
///
/// What this loop does *not* do: restart a component that never booted. With no
/// address there is nothing to probe and the boot error is the fact — retrying
/// the install is a different decision (`裁决 6` self-heal), not this one.
fn watchdog(app: AppHandle) {
    let mut consecutive_failures: u32 = 0;
    let mut failed_attempts: u32 = 0;
    let mut last_attempt: Option<Instant> = None;

    loop {
        std::thread::sleep(WATCHDOG_INTERVAL);

        // The exit cascade owns the component from here on: a start that landed
        // after it would leave a component nobody owns, which is the defect the
        // cascade exists to close.
        if shutting_down() {
            return;
        }

        let (url, has_state) = match app.try_state::<HostState>() {
            Some(state) => (lock(&state.facts).workbench_url.clone(), true),
            None => (None, false),
        };
        if !has_state {
            return;
        }

        let mut last_probe_error: Option<String> = None;
        match url {
            Some(url) => match manager::probe_health(&url) {
                Ok(detail) => {
                    // Answering is the only thing that resets the policy: the
                    // component is up, so there is nothing to back off from.
                    consecutive_failures = 0;
                    failed_attempts = 0;
                    last_attempt = None;
                    if let Some(state) = app.try_state::<HostState>() {
                        let mut facts = lock(&state.facts);
                        facts.healthy = true;
                        facts.health_detail = Some(detail);
                        facts.health_ok_at_ms = Some(unix_ms_now());
                        facts.unhealthy_since = None;
                        facts.status_note = None;
                        facts.last_error = None;
                    }
                }
                Err(e) => {
                    consecutive_failures = consecutive_failures.saturating_add(1);
                    last_probe_error = Some(e.clone());
                    let mut logged = None;
                    if let Some(state) = app.try_state::<HostState>() {
                        let mut facts = lock(&state.facts);
                        facts.healthy = false;
                        let since = *facts.unhealthy_since.get_or_insert_with(Instant::now);
                        let down_for = since.elapsed();
                        let phase = component_phase(false, facts.booting, Some(down_for));
                        // Inside the grace window a probe failure is a status, not
                        // a verdict: the host may be mid-start, or already bringing
                        // the component back. The raw transport error still goes to
                        // the log — quiet is not blind — but it does not get dressed
                        // up as a user-facing defect while a restart is plausible.
                        match phase {
                            ComponentPhase::Down => {
                                facts.last_error = Some(e.clone());
                                facts.status_note = None;
                            }
                            _ => {
                                facts.last_error = None;
                                facts.status_note = Some(match phase {
                                    ComponentPhase::Starting => "组件正在启动…".to_string(),
                                    _ => format!("组件正在恢复中（已等待 {} 秒）", down_for.as_secs()),
                                });
                                logged = Some((down_for.as_secs(), e.clone()));
                            }
                        }
                    }
                    if let Some((secs, error)) = logged {
                        host_log!("host", "watchdog: component not answering yet ({secs}s): {error}");
                    }
                }
            },
            // No address yet: the boot error already explains why, and
            // overwriting it with "not started" would hide the cause.
            None => {
                if let Some(state) = app.try_state::<HostState>() {
                    lock(&state.facts).healthy = false;
                }
            }
        }

        if let RestartDecision::Restart = restart_decision(
            consecutive_failures,
            failed_attempts,
            last_attempt.map(|at| at.elapsed()),
        ) {
            let reason = format!(
                "连续 {} 次探活失败（最近一次：{}）",
                FAILURES_BEFORE_RESTART,
                last_probe_error.as_deref().unwrap_or("组件没有回答"),
            );
            host_log!("host", "watchdog: restarting the component — {reason}");
            last_attempt = Some(Instant::now());

            match restart_component(&app, &reason) {
                Ok(outcome) => {
                    // The component answers again, so the failure counters reset
                    // whatever the manager reported — but only a run that spawned
                    // a process is a restart, and the log says which one happened
                    // instead of calling every run a rescue.
                    match outcome {
                        StartOutcome::Started => {
                            host_log!("host", "watchdog: the component is up again ({reason})");
                            // The webview may still be showing the page it loaded
                            // from the previous component instance: its boot probe
                            // ran once against the dead one and nothing inside the
                            // page re-runs it. Reload the workbench in place so the
                            // recovery reaches the screen, not just the tray.
                            if let Some(state) = app.try_state::<HostState>() {
                                if let Some(url) = lock(&state.facts).workbench_url.clone() {
                                    navigate_workbench(&app, &url, true);
                                }
                            }
                        }
                        StartOutcome::Reused => host_log!(
                            "host",
                            "watchdog: a component was already running; adopted it — no restart to count"
                        ),
                        StartOutcome::Unknown => host_log!(
                            "host",
                            "watchdog: the component is up again, but the manager did not say whether it was started or adopted — no restart counted"
                        ),
                    }
                    consecutive_failures = 0;
                    failed_attempts = 0;
                    last_attempt = None;
                }
                Err(e) => {
                    // The attempt failed as a whole: back off, and record that it
                    // failed in the restart reason rather than in `last_error`,
                    // which still answers "why is the workbench not up".
                    failed_attempts = failed_attempts.saturating_add(1);
                    let wait = restart_backoff(failed_attempts);
                    host_log!(
                        "host",
                        "watchdog: could not restart the component ({e}); next attempt in {}s",
                        wait.as_secs()
                    );
                    if let Some(state) = app.try_state::<HostState>() {
                        lock(&state.facts).last_restart_reason =
                            Some(format!("{reason}（重启失败：{e}）"));
                    }
                }
            }
        }

        publish(&app);
        refresh_tray(&app);
    }
}

// ---------------------------------------------------------------------------
// Exit cascade
// ---------------------------------------------------------------------------

/// The call the host makes on its way out: the manager's own stop, inside a
/// budget the user does not have to wait out.
///
/// One definition on purpose. The tray's 退出 and the runtime's `Exit` are the
/// same exit, and a second place that stops the component is a second answer to
/// "was it stopped?" — of which only one would ever be exercised.
fn shutdown_call() -> (&'static str, Duration) {
    (manager::SHUTDOWN_COMMAND, manager::SHUTDOWN_BUDGET)
}

/// The manager's stop fact, as one line for the log.
///
/// Both shapes are success: `{stopped: true}` and `{stopped: false, reason: …}`
/// ("nothing was recorded", "already gone") all mean there is no component left
/// running, which is what the cascade is for.
fn stop_detail(fact: &Value) -> String {
    let stopped = fact
        .get("stopped")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let reason = fact.get("reason").and_then(Value::as_str).unwrap_or("");
    if stopped {
        "组件已停止".to_string()
    } else if reason.is_empty() {
        "没有记录到在跑的组件".to_string()
    } else {
        format!("没有在跑的组件（{reason}）")
    }
}

/// Stop the component as the host leaves.
///
/// Reached from exactly one place — `RunEvent::Exit` — so every way of quitting
/// (the tray menu, the window's close, a Dock quit, the system logging out)
/// ends in the same call. The component is a detached process by construction
/// (the manager starts it, not this host), so this is the only thing that keeps
/// "quitting the app" from meaning "leaving a server behind".
///
/// Everything here is bounded and every failure is only logged: the user asked
/// to quit, so an unanswered stop must not become a host that will not exit.
fn stop_component_on_exit(app: &AppHandle) {
    let (command, budget) = shutdown_call();

    // Claim the component before doing anything else, so the watchdog cannot
    // start one while this is running. The claim is one-way: the host is leaving.
    if SHUTTING_DOWN.swap(true, Ordering::SeqCst) {
        return;
    }

    let Some(state) = app.try_state::<HostState>() else {
        // The window was closed before setup finished; there is no manager to
        // reach, and nothing was started either.
        host_log!(
            "host",
            "exit: the host never finished starting, so there is no component to stop"
        );
        return;
    };

    match manager::run_manager_within(&state.paths, command, budget) {
        Ok(fact) => host_log!("host", "exit: {}", stop_detail(&fact)),
        Err(e) => host_log!(
            "host",
            "exit: the component did not stop within {}s — leaving it running: {e}",
            budget.as_secs()
        ),
    }

    // X1b-2：级联必须覆盖 engine 组件（终审 C1）——宿主 spawn 的引擎被遗弃会成孤儿：
    // 下次启动若 state 丢失还会被误判成 CLI 托管（永远失去停止途径）。adopted 态
    // 无 pid，stop 只清标记（现成安全语义）；spawned 态杀掉记录的 pid。
    match manager::run_manager_component_within(&state.paths, command, "engine", budget) {
        Ok(fact) => host_log!("host", "exit: engine — {}", stop_detail(&fact)),
        Err(e) => host_log!("host", "exit: engine did not stop — leaving it running: {e}"),
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

pub fn run() {
    let builder = tauri::Builder::default()
        // First, so a second launch exits before touching anything else and hands
        // the user to the window that is already open.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            open_workbench(app);
        }))
        .plugin(tauri_plugin_opener::init())
        // The host updates itself from the same COS bucket the component's
        // installers come from. The endpoint and the public key live in
        // tauri.conf.json, so there is one place to read them from — the plugin
        // loads them here, and `update::endpoint` reads the same config back so
        // the settings panel can show which URL is being checked.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            host_status,
            set_autostart,
            open_data_dir,
            open_log_dir,
            check_component_update,
            update_component,
            update::update_status,
            update::check_for_update,
            update::install_update,
            host_pairing_status,
            request_pairing_ticket
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            handle.manage(update::UpdateState::default());

            // macOS: Dock icon + Cmd-Tab + menu bar, i.e. Regular. Never
            // Accessory/LSUIElement — a resident host the user cannot find is a
            // support burden (AGENTS.md §七 裁决 7).
            //
            // `set_activation_policy` returns `()` on this platform, so there is
            // nothing to report here; it cannot fail without panicking inside tao.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular);
            let paths = match manager::HostPaths::resolve(&handle) {
                Ok(paths) => paths,
                Err(e) => return Err(e.into()),
            };

            // Before anything can fail: a failure between here and the first
            // window is exactly the kind nobody can see from the outside.
            hostlog::init(paths.data_dir());
            host_log!("host", "start — version {}", handle.package_info().version);
            let config_dir = handle
                .path()
                .app_config_dir()
                .map_err(|e| format!("无法定位应用配置目录：{e}"))?;
            let current = settings::Settings::load(&config_dir);

            // Make the OS agree with the stored intent from the first launch, and
            // report what it actually did.
            let ctx = autostart::AutostartContext {
                identifier: handle.config().identifier.clone(),
                exe: std::env::current_exe()
                    .map_err(|e| format!("无法定位本应用的可执行文件：{e}"))?,
                home_dir: handle
                    .path()
                    .home_dir()
                    .map_err(|e| format!("无法定位用户主目录：{e}"))?,
                config_dir: handle
                    .path()
                    .config_dir()
                    .map_err(|e| format!("无法定位配置目录：{e}"))?,
            };
            let report = autostart::apply(current.autostart, &ctx);
            if let Some(error) = &report.error {
                host_log!("host", "autostart: {error}");
            }

            handle.manage(HostState {
                paths,
                config_dir,
                settings: Mutex::new(current),
                facts: Mutex::new(Facts {
                    // A launch begins in "still starting": the panel should say so
                    // rather than render an empty failure before the first probe.
                    booting: true,
                    autostart_detail: report.detail,
                    autostart_registered: report.registered,
                    autostart_needs_approval: report.needs_approval,
                    // How this launch began, recorded before anyone can act on
                    // it. Nothing branches on it any more (2026-09-16 ruling):
                    // a login launch shows the launcher like any other.
                    launched_at_login: launched_silently(),
                    ..Facts::default()
                }),
            });

            build_tray(&handle)?;
            hide_on_close(app);
            refresh_tray(&handle);
            spawn_supervisor(handle.clone());

            // The window is shown on every launch, autostart included. That is
            // the 2026-09-16 ruling: the launcher at login is the product
            // working, and it is also the only state a user can check when the
            // workbench is not where they expected it. Whether this launch came
            // from the system is a fact (`launched_at_login`), not a branch.
            show_main_window(&handle);

            Ok(())
        });

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(e) => {
            host_log!("host", "DevAnyWhere Desktop cannot start: {e}");
            std::process::exit(1);
        }
    };

    // One handler for every platform. Only the `Reopen` arm needs a gate — the
    // variant does not exist in Tauri's API off macOS (measured: `no variant
    // named 'Reopen' found for enum 'RunEvent'` on the win-arm64 runner), which
    // is why the attribute is on the arm rather than on the whole closure. The
    // exit cascade is *not* platform-gated: leaving a component running because
    // the host was quit on Windows is the same defect as on macOS.
    app.run(|handle, event| match event {
        // Clicking the Dock icon on macOS asks for the workbench, the same as a
        // left click on the tray.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => open_workbench(handle),
        // The runtime's last event, and the only exit path in this app: the
        // tray's 退出, a window close that the OS forces, a logout, or an
        // update's relaunch all arrive here.
        RunEvent::Exit => stop_component_on_exit(handle),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn armed() -> Facts {
        Facts {
            workbench_url: Some("http://localhost:19527".into()),
            pending_auto_login: Some("http://localhost:19527/api/auth/auto?ticket=abc123".into()),
            ..Facts::default()
        }
    }

    // -----------------------------------------------------------------------
    // Component phase: the four states the panel renders.
    //
    // The bug these pin (2026-11-04): a restart stops the component before the
    // new one can answer, and the panel showed `io: Connection refused (os error
    // 61)` as a defect for the whole 15–30 s window — every single restart. The
    // rule is that "no answer" is only a defect after the manager's own readiness
    // budget has expired; before that it is a status the user can read.
    // -----------------------------------------------------------------------

    #[test]
    fn an_answering_component_is_up_whatever_the_clock_says() {
        assert_eq!(component_phase(true, false, None), ComponentPhase::Up);
        assert_eq!(component_phase(true, true, None), ComponentPhase::Up);
        assert_eq!(
            component_phase(true, false, Some(Duration::from_secs(600))),
            ComponentPhase::Up,
            "a stale down-timer must not survive a successful probe"
        );
    }

    #[test]
    fn the_first_boot_is_starting_not_down() {
        // booting wins over every elapsed time: the manager is still deciding.
        assert_eq!(component_phase(false, true, None), ComponentPhase::Starting);
        assert_eq!(
            component_phase(false, true, Some(Duration::from_secs(600))),
            ComponentPhase::Starting
        );
    }

    #[test]
    fn silence_inside_the_grace_window_is_recovery_not_a_defect() {
        for elapsed in [0, 1, 15, 44] {
            assert_eq!(
                component_phase(false, false, Some(Duration::from_secs(elapsed))),
                ComponentPhase::Recovering,
                "{elapsed}s is inside the {COMPONENT_GRACE:?} grace window"
            );
        }
        // No timer yet = the first failure of a fresh run; still not a verdict.
        assert_eq!(component_phase(false, false, None), ComponentPhase::Recovering);
    }

    #[test]
    fn silence_past_the_grace_window_is_down() {
        assert_eq!(
            component_phase(false, false, Some(COMPONENT_GRACE)),
            ComponentPhase::Down,
            "the boundary itself is already a defect"
        );
        assert_eq!(
            component_phase(false, false, Some(COMPONENT_GRACE + Duration::from_secs(1))),
            ComponentPhase::Down
        );
    }

    #[test]
    fn the_grace_window_matches_the_managers_own_readiness_budget() {
        // If these two drift apart, either a starting component is called broken
        // or a broken one is left behind a spinner. They are one number on purpose.
        assert_eq!(COMPONENT_GRACE, manager::HEALTH_BUDGET);
    }

    #[test]
    fn phases_have_the_names_the_panel_switches_on() {
        assert_eq!(ComponentPhase::Starting.as_str(), "starting");
        assert_eq!(ComponentPhase::Recovering.as_str(), "recovering");
        assert_eq!(ComponentPhase::Down.as_str(), "down");
        assert_eq!(ComponentPhase::Up.as_str(), "up");
    }

    #[test]
    fn the_ticket_is_navigated_to_exactly_once_and_the_plain_address_after_that() {
        let mut facts = armed();

        // The first open after a boot is the one that writes the session.
        assert_eq!(
            next_workbench_navigation(&mut facts).as_deref(),
            Some("http://localhost:19527/api/auth/auto?ticket=abc123")
        );
        assert_eq!(facts.pending_auto_login, None, "the ticket is taken, not copied");

        // Every later open — tray, Dock, a second launch — is the plain address,
        // which is also where the endpoint's own page leaves the window. The
        // ticket can therefore not appear twice in the webview's history, and
        // nothing the user clicks later can replay it (issue #35 §1).
        for _ in 0..3 {
            assert_eq!(
                next_workbench_navigation(&mut facts).as_deref(),
                Some("http://localhost:19527"),
                "only the first navigation may carry the ticket"
            );
        }
    }

    #[test]
    fn a_boot_without_passwordless_login_never_produces_a_ticket_navigation() {
        // The shape a rejected/absent ticket leaves behind: the workbench opens,
        // at its own address, with nothing to carry.
        let mut facts = Facts {
            workbench_url: Some("http://localhost:19527".into()),
            ..Facts::default()
        };

        assert_eq!(next_workbench_navigation(&mut facts).as_deref(), Some("http://localhost:19527"));
        assert_eq!(next_workbench_navigation(&mut facts).as_deref(), Some("http://localhost:19527"));
    }

    #[test]
    fn before_the_component_reports_an_address_there_is_nothing_to_open() {
        let mut facts = Facts::default();

        assert_eq!(next_workbench_navigation(&mut facts), None);
    }

    #[test]
    fn the_same_address_guard_never_blocks_a_forced_restart_reload() {
        let target = tauri::Url::parse("http://localhost:19527").expect("test url");
        let same = Some(tauri::Url::parse("http://localhost:19527").expect("test url"));
        let other = Some(tauri::Url::parse("http://localhost:19527/settings").expect("test url"));

        // 打开工作台的本意：窗口已经停在工作台地址上时不重复导航。
        assert!(navigation_skipped(same.as_ref(), &target, false));
        // watchdog 重启后的重导航恰恰要刷新那枚旧页面——force 必须越过守卫，
        // 否则组件重启后 webview 里的旧 boot（其探测只跑过一次且已失败）永远
        // 不会被刷新，屏幕与托盘事实就此分叉。
        assert!(!navigation_skipped(same.as_ref(), &target, true));
        // 地址不同（比如窗口还在启动器页）时本来就不该跳过。
        assert!(!navigation_skipped(other.as_ref(), &target, false));
        // 读不出当前地址（刚创建的窗口）时不跳过。
        assert!(!navigation_skipped(None, &target, false));
    }

    // --- restart policy ----------------------------------------------------

    #[test]
    fn a_component_is_only_restarted_after_three_consecutive_failures() {
        // Two failures are not enough: 10 s of not answering can be a machine
        // busy with something else, and restarting into that is how a slow
        // component becomes a dead one.
        assert_eq!(restart_decision(0, 0, None), RestartDecision::Wait);
        assert_eq!(restart_decision(1, 0, None), RestartDecision::Wait);
        assert_eq!(restart_decision(2, 0, None), RestartDecision::Wait);
        assert_eq!(restart_decision(3, 0, None), RestartDecision::Restart);
    }

    #[test]
    fn a_failed_restart_backs_off_progressively_and_then_stops_growing() {
        assert_eq!(restart_backoff(1), Duration::from_secs(15));
        assert_eq!(restart_backoff(2), Duration::from_secs(30));
        assert_eq!(restart_backoff(3), Duration::from_secs(60));
        assert_eq!(restart_backoff(4), Duration::from_secs(120));
        // Capped, and without an overflow however long the component stays dead.
        assert_eq!(restart_backoff(5), RESTART_BACKOFF_CAP);
        assert_eq!(restart_backoff(u32::MAX), RESTART_BACKOFF_CAP);
    }

    #[test]
    fn the_next_attempt_waits_out_the_backoff_of_the_previous_one() {
        // The attempt just failed, so the wait for the next one is in force.
        assert_eq!(
            restart_decision(3, 1, Some(Duration::from_secs(5))),
            RestartDecision::BackOff(Duration::from_secs(10)),
            "10 s of the 15 s backoff are left"
        );
        assert_eq!(
            restart_decision(3, 1, Some(Duration::from_secs(15))),
            RestartDecision::Restart,
            "the backoff is over, so the next attempt is due"
        );
        // After a second failure the wait doubles with it.
        assert_eq!(
            restart_decision(4, 2, Some(Duration::from_secs(20))),
            RestartDecision::BackOff(Duration::from_secs(10))
        );
        // A component that is answering again has no backoff to wait out: the
        // watchdog resets the counters, which this models as `None`.
        assert_eq!(restart_decision(3, 0, None), RestartDecision::Restart);
    }

    // --- what one `manager start` run may claim ----------------------------

    #[test]
    fn only_a_run_that_spawned_a_process_counts_as_a_restart() {
        // The two shapes `manager start` reports (`APP/manager/src/index.js`):
        // the spawned one and the adopted one.
        let spawned = serde_json::json!({
            "ok": true,
            "command": "start",
            "started": true,
            "reused": false,
            "url": "http://localhost:19527",
        });
        let adopted = serde_json::json!({
            "ok": true,
            "command": "start",
            "started": false,
            "reused": true,
            "url": "http://localhost:19527",
        });

        assert_eq!(start_outcome(&spawned), StartOutcome::Started);
        assert_eq!(start_outcome(&adopted), StartOutcome::Reused);

        let mut facts = Facts::default();
        record_restart_outcome(&mut facts, StartOutcome::Started, "连续 3 次探活失败");
        assert_eq!(facts.restarts, 1, "a spawned process is the restart");
        assert_eq!(
            facts.last_restart_reason.as_deref(),
            Some("连续 3 次探活失败")
        );

        // The adoption, right after: the component was already running. It came
        // back on its own — or it was never really gone — so the host did not
        // bring it back, and neither the counter nor the reason may move. This is
        // the defect the split exists for: on `started` alone, a component that
        // only *looked* dead would be reported as rescued under a reason
        // ("连续 3 次探活失败") that describes a restart that never happened.
        record_restart_outcome(&mut facts, StartOutcome::Reused, "连续 3 次探活失败");
        assert_eq!(facts.restarts, 1, "an adoption is not a second restart");
        assert_eq!(
            facts.last_restart_reason.as_deref(),
            Some("连续 3 次探活失败"),
            "the reason still describes the last real restart, not this adoption"
        );
    }

    #[test]
    fn an_adoption_never_writes_a_restart_reason_where_there_was_none() {
        // The other order, which is the one `/status` shows on a fresh boot: the
        // host has never restarted anything, three probes fail, and the component
        // turns out to be alive under a process the host did not start.
        let mut facts = Facts::default();

        record_restart_outcome(&mut facts, StartOutcome::Reused, "连续 3 次探活失败");

        assert_eq!(facts.restarts, 0, "nothing was brought back");
        assert_eq!(
            facts.last_restart_reason, None,
            "a field named `last_restart_reason` must not claim a restart that did not happen"
        );
    }

    #[test]
    fn a_manager_that_reports_neither_field_is_not_counted_either() {
        // An older manager, or one whose fact grew a different shape: the host
        // does not claim a rescue it cannot read back (不变量 3 — read the fact,
        // never assume the value).
        let fact = serde_json::json!({ "ok": true, "url": "http://localhost:19527" });
        assert_eq!(start_outcome(&fact), StartOutcome::Unknown);

        let mut facts = Facts::default();
        record_restart_outcome(&mut facts, StartOutcome::Unknown, "连续 3 次探活失败");
        assert_eq!(facts.restarts, 0);
        assert_eq!(facts.last_restart_reason, None);

        // `reused` alone is still readable as an adoption: that is the one field
        // of the pair whose presence cannot be read as a start.
        assert_eq!(
            start_outcome(&serde_json::json!({ "reused": true })),
            StartOutcome::Reused
        );
        assert_eq!(
            start_outcome(&serde_json::json!({ "started": true, "reused": false })),
            StartOutcome::Started
        );
    }

    #[test]
    fn the_field_names_this_reading_depends_on_still_exist_in_the_manager() {
        // The cross-side contract (AGENTS.md 不变量 5), in the same spirit as
        // `the_commands_this_host_sends_are_the_ones_the_manager_dispatches`: a
        // rename on the manager's side would not break anything loudly — it would
        // turn every restart into `Unknown`, and the counter would quietly stop
        // counting. Parsed from source because there is no seam to call the
        // manager's dispatch through without a live component.
        let entry =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../manager/src/index.js");
        let source = std::fs::read_to_string(&entry)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", entry.display()));
        let compact: String = source.chars().filter(|c| !c.is_whitespace()).collect();

        for needle in ["started:true", "started:false", "reused:true", "reused:false"] {
            assert!(
                compact.contains(needle),
                "the manager no longer reports `{needle}` in its start fact; \
                 the host's restart counter would stop counting silently"
            );
        }
    }

    // -----------------------------------------------------------------------
    // The panel contract for the two new readings (2026-11-04).
    // -----------------------------------------------------------------------

    #[test]
    fn the_panel_renders_every_phase_the_host_can_report() {
        // Same static-contract spirit as the manager-fact test above: the page
        // switches on strings it never sees at compile time, so a rename here
        // would present a raw `recovering` to the user instead of 恢复中…
        let page = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("ui/settings.html");
        let source = std::fs::read_to_string(&page)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", page.display()));

        for phase in [
            ComponentPhase::Starting,
            ComponentPhase::Recovering,
            ComponentPhase::Down,
            ComponentPhase::Up,
        ] {
            assert!(
                source.contains(&format!("{}:", phase.as_str())),
                "settings.html has no label for the `{}` phase — the user would see the raw word",
                phase.as_str()
            );
        }
    }

    #[test]
    fn the_component_error_line_no_longer_lives_in_the_autostart_card() {
        // The mis-filing itself was the bug: a component failure rendered inside
        // 「开机自启」 reads as "launch at login failed" on every single restart.
        let page = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("ui/settings.html");
        let source = std::fs::read_to_string(&page)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", page.display()));

        let error_at = source.find("id=\"error\"").expect("the error line exists");
        let component_card_at = source
            .find("<h2>组件</h2>")
            .expect("the component card exists");
        let host_card_at = source.find("<h2>宿主</h2>").expect("the host card exists");

        assert!(
            error_at > component_card_at && error_at < host_card_at,
            "the component error line must sit inside the component card              (found at byte {error_at}, component card at {component_card_at}, host card at {host_card_at})"
        );
    }

    #[test]
    fn the_panel_shows_when_the_health_snapshot_was_taken() {
        // 「健康检查 {"status":"ok",…}」 next to 「未就绪」 is what made the
        // screenshot contradictory: the payload was real, but it was old. The
        // stamp is what makes the two readings agree out loud.
        let page = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("ui/settings.html");
        let source = std::fs::read_to_string(&page)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", page.display()));
        assert!(
            source.contains("health_ok_at_ms"),
            "settings.html must render health_ok_at_ms — without it a stale ok payload is presented as current"
        );
    }

    // --- exit cascade ------------------------------------------------------

    #[test]
    fn the_cascade_stops_the_component_inside_a_budget_below_the_users_patience() {
        let (command, budget) = shutdown_call();
        assert_eq!(command, "stop");
        // The component's stop is SIGTERM → 8 s → SIGKILL (`lifecycle.js`
        // `STOP_GRACE_MS`), so the host's budget has to cover that grace; and it
        // has to be bounded, because the user is waiting to quit.
        //
        // Measured with the real manager and the bundled node (a stand-in
        // component reparented to launchd, the shape the real one has): a
        // component that honours SIGTERM costs 0.61 s, one that ignores it costs
        // 8.48 s — the escalation, not the grace, is the worst case.
        assert!(
            budget > Duration::from_secs(9),
            "the budget must outlast the component's own SIGTERM grace plus node's boot"
        );
        assert!(
            budget <= Duration::from_secs(15),
            "a stop the user waits for is not allowed to become a hang"
        );
    }

    #[test]
    fn every_shape_of_the_stop_fact_reads_as_nothing_left_running() {
        // "stopped" and "there was nothing to stop" are both success for the
        // cascade, and the log line has to say which one happened.
        assert_eq!(
            stop_detail(&serde_json::json!({ "stopped": true })),
            "组件已停止"
        );
        assert_eq!(
            stop_detail(&serde_json::json!({ "stopped": false, "reason": "already-gone" })),
            "没有在跑的组件（already-gone）"
        );
        assert_eq!(
            stop_detail(&serde_json::json!({ "stopped": false, "reason": "nothing-recorded" })),
            "没有在跑的组件（nothing-recorded）"
        );
        // An older manager that reports neither: the cascade still says something
        // a support report can be read from, rather than an empty line.
        assert_eq!(stop_detail(&serde_json::json!({})), "没有记录到在跑的组件");
    }

    #[test]
    fn the_commands_this_host_sends_are_the_ones_the_manager_dispatches() {
        // The cross-side contract (AGENTS.md 不变量 5): a rename on either side
        // would otherwise show up as "the host quit and left the component
        // running", or as a watchdog that can never bring anything back.
        let entry =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../manager/src/index.js");
        let source = std::fs::read_to_string(&entry)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", entry.display()));
        let commands: Vec<&str> = source
            .lines()
            .find(|line| line.contains("const COMMANDS = new Set("))
            .unwrap_or_else(|| panic!("no COMMANDS set in {}", entry.display()))
            .split('\'')
            .skip(1)
            .step_by(2)
            .collect();

        for command in [manager::START_COMMAND, manager::SHUTDOWN_COMMAND] {
            assert!(
                commands.contains(&command),
                "the host sends `{command}` but the manager dispatches {commands:?}"
            );
        }
    }

    // --- launch-at-login, as a fact ----------------------------------------

    #[test]
    fn the_status_carries_the_launch_fact_and_the_restart_facts() {
        // Serialisation is the contract the pages read (`APP/src-tauri/ui/*.html`
        // reads `status.<field>`), so the names are asserted rather than assumed.
        let facts = Facts {
            launched_at_login: true,
            restarts: 2,
            last_restart_reason: Some("连续 3 次探活失败".into()),
            ..Facts::default()
        };
        let status = serde_json::to_value(HostStatus {
            app_version: "0.0.0".into(),
            data_dir: String::new(),
            component_home: String::new(),
            node_binary: String::new(),
            manager_entry: String::new(),
            workbench_url: None,
            auto_login_detail: None,
            healthy: false,
            health_detail: None,
            health_ok_at_ms: None,
            component_phase: ComponentPhase::Recovering.as_str().to_string(),
            status_note: None,
            log_dir: String::new(),
            autostart_enabled: false,
            autostart_detail: String::new(),
            autostart_registered: false,
            autostart_needs_approval: false,
            last_error: None,
            restarts: facts.restarts,
            last_restart_reason: facts.last_restart_reason.clone(),
            launched_at_login: facts.launched_at_login,
            engine: EngineStatus::default(),
        })
        .expect("the status serialises");

        assert_eq!(status["launched_at_login"], serde_json::json!(true));
        assert_eq!(status["restarts"], serde_json::json!(2));
        assert_eq!(
            status["last_restart_reason"],
            serde_json::json!("连续 3 次探活失败")
        );
        // The panel switches on these names; renaming one silently blanks a row.
        assert_eq!(status["component_phase"], serde_json::json!("recovering"));
        assert!(status.get("health_ok_at_ms").is_some());
        assert!(status.get("log_dir").is_some());
        assert!(status.get("status_note").is_some());
    }
}

#[cfg(test)]
mod exit_cascade_tests {
    /// 终审 C1 钉案：退出级联必须覆盖两个组件——宿主 spawn 的 engine 被遗弃会成
    /// 孤儿（state 丢失还会被误判成 CLI 托管，永远失去停止途径）。
    #[test]
    fn the_exit_cascade_stops_the_engine_component_too() {
        let source = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"))
            .expect("lib.rs readable");
        let start = source.find("fn stop_component_on_exit").expect("cascade exists");
        let body = &source[start..start + 4000.min(source.len() - start)];
        assert!(
            body.contains("run_manager_component_within(&state.paths, command, \"engine\", budget)"),
            "the exit cascade must also stop the engine component (adopted 态只清标记，spawned 态杀记录 pid)"
        );
    }
}

/// 读 engine-runtime-state.json 的认养事实（终审 I3；文件不存在/畸形 = 默认未托管）。
fn engine_status_of(paths: &manager::HostPaths) -> EngineStatus {
    let file = paths.data_dir().join("engine-runtime-state.json");
    let Ok(text) = std::fs::read_to_string(file) else {
        return EngineStatus::default();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return EngineStatus::default();
    };
    EngineStatus {
        adopted: value.get("adopted").and_then(serde_json::Value::as_bool).unwrap_or(false),
        managed_by: value.get("managedBy").and_then(serde_json::Value::as_str).map(str::to_string),
        version: value.get("version").and_then(serde_json::Value::as_str).map(str::to_string),
        url: value.get("url").and_then(serde_json::Value::as_str).map(str::to_string),
    }
}
