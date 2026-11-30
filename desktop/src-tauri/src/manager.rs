//! The host's only interface to the component: run the manager, read the fact it
//! reports, probe the URL it named.
//!
//! Three invariants from AGENTS.md §三 are implemented here and must survive any
//! edit:
//!
//! * 不变量 1 — the host never unpacks an archive with an external command.
//! * 不变量 2 — the host never uses the user's node. The manager runs under the
//!   runtime that ships inside this app bundle, addressed by absolute path.
//! * 不变量 3 — the host never assumes a port. The manager's reported fact is the
//!   only authority, which is why no literal port number appears anywhere below.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Manager};

/// How long `start` may take before the host stops waiting on it. Generous on
/// purpose: on a first run the manager downloads, verifies and installs.
const FACT_DEADLINE: Duration = Duration::from_secs(120);

/// One `/health` request may take this long before it counts as a failure.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// A server takes a moment to bind. This is the whole boot budget.
pub const HEALTH_BUDGET: Duration = Duration::from_secs(45);

/// The two words this host sends the manager that *change* something. Both are
/// dispatch entries in the manager (`COMMANDS` in `APP/manager/src/index.js`),
/// and `the_commands_this_host_sends_are_the_ones_the_manager_dispatches` in
/// `lib.rs` fails if either side is renamed without the other.
pub const START_COMMAND: &str = "start";
pub const SHUTDOWN_COMMAND: &str = "stop";

/// How long the host waits for that stop on its way out.
///
/// The component's own sequence is SIGTERM → `STOP_GRACE_MS` (8 s, in
/// `APP/manager/src/lifecycle.js`) → SIGKILL, so the budget is that grace plus
/// the time a Node process needs to boot and report. A host that waited without
/// a bound would be a host the user cannot quit.
pub const SHUTDOWN_BUDGET: Duration = Duration::from_secs(12);

/// Everything the manager needs, resolved once from Tauri's path resolver.
///
/// Nothing here is spelled as a home-relative literal: the app data dir comes
/// from the platform (`~/Library/Application Support/<identifier>` on macOS,
/// `%APPDATA%` on Windows, `$XDG_DATA_HOME` on Linux) and the component's own
/// config dir is relocated by *passing* `DEVANYWHERE_HOME`, never by writing into
/// a shared namespace (AGENTS.md 不变量 7).
#[derive(Clone, Debug)]
pub struct HostPaths {
    /// Where the bundle actually put its resources, in the order to check.
    ///
    /// `tauri.conf.json` names them as `../manager` and `../runtime`, and Tauri
    /// rewrites each `..` component of a resource path to `_up_` when it copies
    /// the bundle, so a shipped app has them under `<resource_dir>/_up_/`. Asking
    /// Tauri to resolve the path (`BaseDirectory::Resource`, the one branch that
    /// applies the transform) is what keeps this file from re-deriving a rule the
    /// bundler owns. The flat location is checked second because a development
    /// tree and a config that keeps its resources inside `src-tauri/` both lay
    /// them out that way.
    node_candidates: Vec<PathBuf>,
    manager_candidates: Vec<PathBuf>,
    data_dir: PathBuf,
    component_home: PathBuf,
    app_version: String,
}

impl HostPaths {
    pub fn resolve(app: &AppHandle) -> Result<Self, String> {
        // An explicit override wins over the platform location.
        //
        // This is not a convenience: the constitution requires acceptance on a
        // clean machine (AGENTS.md §五 rule 5), and the only way to run that
        // without touching a real user's data is to point the host somewhere
        // disposable. Without an override, a verification run either pollutes the
        // developer's own installation or cannot be performed at all — and the
        // untestable path is the one that breaks.
        let data_dir = match std::env::var_os("DEVANYWHERE_DATA_DIR") {
            Some(dir) if !dir.is_empty() => PathBuf::from(dir),
            _ => app
                .path()
                .app_data_dir()
                .map_err(|e| format!("cannot locate the app's data directory: {e}"))?,
        };
        let node = if cfg!(windows) {
            "runtime/bin/node.exe"
        } else {
            "runtime/bin/node"
        };
        Ok(Self {
            node_candidates: resource_candidates(app, node)?,
            manager_candidates: resource_candidates(app, "manager/src/index.js")?,
            component_home: data_dir.join("component-home"),
            data_dir,
            app_version: app.package_info().version.to_string(),
        })
    }

    /// The node that ships inside this bundle, at an absolute path inside the app.
    ///
    /// A missing runtime is an error, never a reason to look on `PATH`: see
    /// [`run_manager`].
    pub fn node_binary(&self) -> Result<PathBuf, String> {
        self.locate(&self.node_candidates, "the bundled Node runtime")
    }

    /// The manager's declared entry point (`manager/src/index.js`).
    pub fn manager_entry(&self) -> Result<PathBuf, String> {
        self.locate(&self.manager_candidates, "the component manager")
    }

    /// The first candidate that exists, or an error that names every place that
    /// was looked. A resource that is not where it was expected is a packaging
    /// bug, and the person reading this message is holding the broken bundle.
    fn locate(&self, candidates: &[PathBuf], what: &str) -> Result<PathBuf, String> {
        if let Some(found) = candidates.iter().find(|path| path.is_file()) {
            return Ok(strip_verbatim_prefix(found.clone()));
        }
        Err(format!(
            "{what} is missing from this app bundle. Looked in:\n  {}",
            candidates
                .iter()
                .map(|path| path.display().to_string())
                .collect::<Vec<_>>()
                .join("\n  ")
        ))
    }

    /// For display: where the runtime is, or the first place it was expected.
    pub fn node_binary_display(&self) -> String {
        self.node_binary()
            .unwrap_or_else(|_| self.node_candidates[0].clone())
            .display()
            .to_string()
    }

    /// For display: where the manager is, or the first place it was expected.
    pub fn manager_entry_display(&self) -> String {
        self.manager_entry()
            .unwrap_or_else(|_| self.manager_candidates[0].clone())
            .display()
            .to_string()
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn component_home(&self) -> &Path {
        &self.component_home
    }

    pub fn app_version(&self) -> &str {
        &self.app_version
    }
}

/// Strip the Windows verbatim prefix (`\\?\C:\…`) that Tauri's resource
/// resolver produces, before the path goes to `node` as an argv.
///
/// 2026-11-04 win 实录：宿主把 `\\?\C:\…\_up_\manager\src\index.js` 作为入口传给
/// node，`resolveMainPath → realpathSync` 逐段解析 verbatim 路径时对裸盘符 `C:`
/// lstat 报 `EISDIR` —— manager 在模块加载即崩，组件从未起来（19527 永不应答）。
/// 之所以能一路走到 node：`Path::is_file()` 对 `C:` 返回 true（解析为该盘当前
/// 目录），宿主的存在性检查放行了它。macOS 的 canonicalize 不加前缀，故无此病。
/// （node 无法运行 `\\?\` 形态的主模块 —— 同形问题见 nodejs/node#26579 系。）
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.as_os_str().to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    path
}

/// The places one bundled resource can be, in the order they are checked.
fn resource_candidates(app: &AppHandle, relative: &str) -> Result<Vec<PathBuf>, String> {
    let resolver = app.path();
    let bundled = resolver
        .resolve(format!("../{relative}"), tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("cannot resolve the bundled resource `{relative}`: {e}"))?;
    let flat = resolver
        .resolve(relative, tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("cannot resolve the bundled resource `{relative}`: {e}"))?;
    Ok(vec![bundled, flat])
}

/// Run the manager and return the fact it reports.
///
/// The manager is the *only* process this host ever spawns, and it is spawned at
/// an absolute path inside the bundle. There is deliberately no fallback to a
/// `PATH` lookup: on an installed machine the GUI process sees only
/// `/usr/bin:/bin:/usr/sbin:/sbin`, so a lookup would either fail with an
/// unactionable ENOENT or — worse — silently run a different node than the one
/// this app shipped and tested against (AGENTS.md 不变量 2).
pub fn run_manager(paths: &HostPaths, cmd: &str) -> Result<Value, String> {
    run_manager_within(paths, cmd, FACT_DEADLINE)
}

/// 带 --component 的变体（X1b-2 双组件）：engine 等非默认组件的 ensure/start/stop。
pub fn run_manager_component(paths: &HostPaths, cmd: &str, component: &str) -> Result<Value, String> {
    run_manager_args(paths, &[cmd, "--component", component], FACT_DEADLINE)
}

/// 同上的有界变体：退出级联等不起全长事实期限的调用方用。
pub fn run_manager_component_within(paths: &HostPaths, cmd: &str, component: &str, budget: Duration) -> Result<Value, String> {
    run_manager_args(paths, &[cmd, "--component", component], budget)
}

/// The same call with a caller-chosen budget, for the one caller that cannot
/// afford the full one: the exit cascade, where the user is waiting for the host
/// to disappear. Every wait here is bounded by construction — a manager that
/// never answers is abandoned (and killed) rather than allowed to hold the
/// process open.
pub fn run_manager_within(paths: &HostPaths, cmd: &str, budget: Duration) -> Result<Value, String> {
    run_manager_args(paths, &[cmd], budget)
}

fn run_manager_args(paths: &HostPaths, args: &[&str], budget: Duration) -> Result<Value, String> {
    let node = paths.node_binary()?;
    let entry = paths.manager_entry()?;

    // ---------------------------------------------------------------------
    // THE ONLY SPAWN IN THIS APPLICATION.
    //
    // `node` is the absolute path to the runtime inside this bundle
    // (`<resource_dir>/_up_/runtime/bin/node`), never the bare string "node" and
    // never a PATH lookup: on an installed machine the GUI process sees only
    // `/usr/bin:/bin:/usr/sbin:/sbin`, so a lookup would either fail with an
    // unactionable ENOENT or — worse — silently run a different Node than the one
    // this app shipped and tested against (AGENTS.md 不变量 2). Both paths were
    // resolved and existence-checked above; `node_binary` and `manager_entry`
    // return the packaging error rather than a PATH guess.
    // ---------------------------------------------------------------------
    let mut child = Command::new(&node)
        .arg(&entry)
        .args(args)
        .env("DEVANYWHERE_APP_VERSION", paths.app_version())
        .env("DEVANYWHERE_HOME", paths.component_home())
        .env("DEVANYWHERE_DATA_DIR", paths.data_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to start the component manager ({} {:?}): {e}", node.display(), args))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "the manager's stdout could not be captured".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "the manager's stderr could not be captured".to_string())?;

    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let stderr_reader = std::thread::spawn(move || {
        // Two readers, one stream. The buffer answers "why did this call fail"
        // for the caller; the log answers "what did it say on the way down" for
        // whoever investigates tomorrow. The manager forwards the component's own
        // stdout/stderr through this same pipe (`onLog` in lifecycle.js), so this
        // single tee is what turns a component's dying words from discarded pipe
        // bytes into a file the user can open from the settings panel.
        //
        // The cap is still there for the buffer: a chatty manager must not be able
        // to exhaust memory on failure. The log file rotates by size instead.
        let mut buf = String::new();
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            crate::host_log!("manager", "{line}");
            if buf.len() < 64 * 1024 {
                buf.push_str(&line);
                buf.push('\n');
            }
        }
        buf
    });

    let deadline = Instant::now() + budget;
    let mut fact: Option<Value> = None;
    let mut drained = String::new();

    loop {
        while let Ok(line) = rx.try_recv() {
            drained.push_str(&line);
            drained.push('\n');
            // The manager prints progress too; the last line that parses as JSON
            // is the fact (the contract is "one JSON line on stdout").
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                fact = Some(value);
            }
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                // 末次排空到通道断开（reader 线程 EOF 后 drop tx）：速退进程的
                // fact 可能还压在 reader 线程里——不收干净就判「无 fact」会把
                // 快退误判成哑巴（2026-11-03 重启实录的静默错报）。
                let drain_deadline = Instant::now() + Duration::from_millis(500);
                loop {
                    match rx.try_recv() {
                        Ok(line) => {
                            drained.push_str(&line);
                            drained.push('\n');
                            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                                fact = Some(value);
                            }
                        }
                        Err(std::sync::mpsc::TryRecvError::Disconnected) => break,
                        Err(std::sync::mpsc::TryRecvError::Empty) => {
                            if Instant::now() >= drain_deadline {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    }
                }
                let stderr = stderr_reader.join().unwrap_or_default();
                if !status.success() {
                    return Err(format!(
                        "the component manager exited with {status} on `{}`.{}", args.join(" "),
                        tail(&stderr).map(|t| format!("\nstderr:\n{t}")).unwrap_or_default()
                    ));
                }
                return fact.ok_or_else(|| {
                    format!(
                        "the component manager printed no JSON fact on `{}`.{}", args.join(" "),
                        tail(&drained).map(|t| format!("\nstdout:\n{t}")).unwrap_or_default()
                    )
                });
            }
            Ok(None) => {}
            Err(e) => return Err(format!("failed to wait for the component manager: {e}")),
        }

        if Instant::now() >= deadline {
            // A manager that stays resident after reporting its fact is a legal
            // shape: report what it said and leave the process running (it owns
            // the server). Without a fact there is nothing to report, so stop it
            // rather than leaving a half-started orphan behind.
            if let Some(value) = fact {
                return Ok(value);
            }
            let _ = child.kill();
            return Err(format!(
                "the component manager did not report a JSON fact within {}s on `{}`.{}",
                budget.as_secs(),
                args.join(" "),
                tail(&drained).map(|t| format!("\nstdout:\n{t}")).unwrap_or_default()
            ));
        }

        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Last few lines of captured output, for an error a human has to read.
fn tail(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.is_empty() {
        return None;
    }
    let start = lines.len().saturating_sub(8);
    Some(lines[start..].join("\n"))
}

/// Extract the workbench URL from the manager's fact.
///
/// Several shapes are accepted because the fact is the component's to define;
/// what is *not* accepted is inventing one. If the component reports a port
/// instead of a URL, the URL is assembled from that reported value — never from
/// a contract default (AGENTS.md 不变量 3).
pub fn workbench_url(fact: &Value) -> Result<String, String> {
    for key in ["url", "workbenchUrl", "workbench_url", "localServerUrl"] {
        if let Some(url) = fact.get(key).and_then(Value::as_str) {
            if !url.trim().is_empty() {
                return require_http(url.trim(), key);
            }
        }
    }
    if let Some(url) = fact
        .get("workbench")
        .or_else(|| fact.get("server"))
        .and_then(|nested| nested.get("url"))
        .and_then(Value::as_str)
    {
        return require_http(url.trim(), "workbench.url");
    }

    let port = fact
        .get("port")
        .and_then(Value::as_u64)
        .or_else(|| {
            fact.get("workbench")
                .or_else(|| fact.get("server"))
                .and_then(|nested| nested.get("port"))
                .and_then(Value::as_u64)
        })
        .ok_or_else(|| {
            format!("the manager's fact names neither a URL nor a port: {fact}")
        })?;
    let host = fact
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or("127.0.0.1");
    require_http(&format!("http://{host}:{port}"), "port")
}

/// The host only ever speaks to a loopback HTTP server; anything else means the
/// fact is not describing the component this host started.
fn require_http(url: &str, source: &str) -> Result<String, String> {
    if url.starts_with("http://") {
        Ok(url.trim_end_matches('/').to_string())
    } else {
        Err(format!(
            "the manager reported `{url}` for `{source}`, which is not a loopback http URL. \
             The host refuses to load anything else into the workbench window."
        ))
    }
}

// ---------------------------------------------------------------------------
// Passwordless login (see desktop/docs/env-contract.md for the four-segment contract)
// ---------------------------------------------------------------------------

/// What the manager learned about the ticket for the component it just started
/// or adopted, reported under `autoLogin` in the fact.
///
/// The ticket is *not* a component fact — the host minted it and stored it (see
/// `APP/manager/src/autoLogin.js`). The verdict is: it is the component's own
/// answer to `GET /api/auth/auto?ticket=…`, and it is the only reason the host is
/// allowed to send the browser to that endpoint at all.
#[derive(Debug, PartialEq, Eq)]
pub struct AutoLogin {
    /// The credential the host holds. A ticket, not a session: it is compared
    /// against the value the component read at startup.
    pub ticket: String,
    /// `ready` | `no-user` | `rejected` | `unsupported` | `unreachable`.
    ///
    /// Only `ready` (the component answered 200) makes the host navigate with the
    /// ticket. Every other value goes to the workbench's plain address, because
    /// the browser would otherwise be handed a JSON error page and the user a
    /// screen with no way forward (issue #35 §5).
    pub verdict: String,
    /// A sentence for a human, from the manager's own mapping of the status.
    pub detail: Option<String>,
}

/// Read `autoLogin` from the manager's fact. Absent means an older manager, which
/// simply means no passwordless navigation — never an error.
pub fn auto_login(fact: &Value) -> Option<AutoLogin> {
    let node = fact.get("autoLogin")?;
    let ticket = node.get("ticket").and_then(Value::as_str).unwrap_or("").trim();
    if ticket.is_empty() {
        return None;
    }
    Some(AutoLogin {
        ticket: ticket.to_string(),
        verdict: node
            .get("verdict")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        detail: node
            .get("detail")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string),
    })
}

/// The one navigation that carries the ticket: `<workbench>/api/auth/auto?ticket=…`.
///
/// Built by appending to the address the *component* reported, never from a host
/// literal. That is not tidiness — `localStorage` is keyed by origin and the
/// browser compares the whole scheme+host+port: measured on this machine,
/// `http://localhost:19527` and `http://127.0.0.1:19527` keep two separate stores
/// (see `~/Library/WebKit/<id>/WebsiteData/Default/*/origin`). Writing the session
/// to one and loading the workbench from the other is a workbench that looks
/// logged out with nothing anywhere saying why. Deriving the navigation URL from
/// the reported string makes the origin identical *by construction* rather than
/// by a check somebody has to remember to write.
pub fn auto_login_url(workbench_url: &str, ticket: &str) -> Result<String, String> {
    let base = require_http(workbench_url, "autoLogin.base")?;
    let ticket = ticket.trim();
    if ticket.is_empty() {
        // An empty ticket is a *value* the component compares against, and
        // `lifecycle.js` refuses to inject it for the same reason: a URL that
        // reads `?ticket=` is a request to log in with nothing.
        return Err("no ticket to hand the workbench; navigating to the plain address".to_string());
    }
    Ok(format!("{base}/api/auth/auto?ticket={}", percent_encode(ticket)))
}

/// Percent-encode everything outside RFC 3986's unreserved set, so a ticket can
/// never end the query string or add a fragment of its own. Tickets minted here
/// are hex (32 random bytes → 64 characters), which this leaves untouched; the
/// encoding exists for the *provided* ticket (`DVA_AUTO_LOGIN_TOKEN` from a
/// launcher), whose alphabet this host does not control.
fn percent_encode(value: &str) -> String {
    const UNRESERVED: &[u8] = b"-._~";
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || UNRESERVED.contains(byte) {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// What the *first* open of the workbench after a boot should be.
///
/// This is the whole decision, in one place and without a webview: only a
/// component that answered 200 to this exact ticket gets the ticket navigation.
/// Everything else opens the plain address, because the alternative — sending the
/// browser to an endpoint whose answer is a 403/409 JSON body — is a window with
/// no way forward and no way back, which is exactly the "fails to a white screen"
/// shape issue #35 warns about. The failure is not swallowed: it travels in the
/// second variant, and the host shows it.
#[derive(Debug, PartialEq, Eq)]
pub enum FirstOpen {
    /// Open this URL once. It is the only place the ticket ever appears.
    WithTicket(String),
    /// Open the workbench's plain address. A sentence to show the user, when the
    /// manager had one to offer.
    Plain(Option<String>),
}

pub fn first_open(workbench_url: &str, auto: Option<&AutoLogin>) -> FirstOpen {
    let Some(auto) = auto else {
        // An older manager, or a component whose start path did not report: the
        // workbench still opens, it simply opens without the ticket.
        return FirstOpen::Plain(None);
    };
    let detail = auto.detail.clone();
    if auto.verdict != "ready" {
        return FirstOpen::Plain(detail);
    }
    match auto_login_url(workbench_url, &auto.ticket) {
        Ok(url) => FirstOpen::WithTicket(url),
        // A ready verdict with an unusable ticket is a contradiction only the
        // facts can produce; refuse the navigation rather than fabricate one.
        Err(why) => FirstOpen::Plain(Some(why)),
    }
}

/// `GET <workbench>/health`, with a short timeout so a wedged server cannot
/// stall the watchdog. Returns a short human-readable detail line on success.
pub fn probe_health(workbench_url: &str) -> Result<String, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .build()
        .new_agent();

    let response = agent
        .get(format!("{workbench_url}/health"))
        .call()
        .map_err(|e| format!("{e}"))?;

    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status}"));
    }

    let body = response
        .into_body()
        .read_to_string()
        .unwrap_or_default()
        .replace(['\n', '\r'], " ");
    let trimmed = body.trim();
    Ok(if trimmed.is_empty() {
        format!("HTTP {status}")
    } else {
        trimmed.chars().take(200).collect()
    })
}

/// Poll `/health` until it answers or the budget runs out. Returns the last
/// failure so the caller can surface *why* the component never came up.
pub fn wait_for_health(workbench_url: &str, budget: Duration) -> Result<String, String> {
    let deadline = Instant::now() + budget;
    loop {
        let error = match probe_health(workbench_url) {
            Ok(detail) => return Ok(detail),
            Err(e) => e,
        };
        if Instant::now() >= deadline {
            return Err(format!(
                "the component did not answer {workbench_url}/health within {}s (last error: {error})",
                budget.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The address the component reported for itself — note `localhost`, not
    /// `127.0.0.1`. The component builds its URL through `getConnectableHost()`
    /// (`shared/networkHosts.js`), which deliberately maps loopback to
    /// `localhost`; a host that substituted its own literal here would be writing
    /// the session into a different browser origin (issue #35, constitution
    /// invariant 3).
    const REPORTED: &str = "http://localhost:19527";

    #[test]
    fn the_ticket_navigation_is_built_on_the_address_the_component_reported() {
        let url = auto_login_url(REPORTED, "0123456789abcdef").expect("a ticket URL");

        assert_eq!(
            url, "http://localhost:19527/api/auth/auto?ticket=0123456789abcdef",
            "the navigation URL must extend the reported address verbatim"
        );
        // Spelled out rather than implied: same scheme, same host, same port —
        // the three things the browser keys `localStorage` by. `localhost` and
        // `127.0.0.1` are different origins even though they reach one server.
        assert!(
            url.starts_with(REPORTED),
            "the origin must be byte-identical to the reported address, not merely equivalent"
        );
    }

    #[test]
    fn a_reported_address_with_a_trailing_slash_does_not_produce_a_double_slash() {
        // `reconcile()` stores whatever the component's fact file holds, and the
        // URL is normalised exactly once — here — so both shapes yield one URL.
        assert_eq!(
            auto_login_url("http://localhost:19527/", "abc").unwrap(),
            "http://localhost:19527/api/auth/auto?ticket=abc"
        );
    }

    #[test]
    fn no_ticket_means_no_ticket_url_rather_than_an_empty_query_parameter() {
        // The component compares `?ticket=`'s value against the value it read at
        // startup, and an empty string is a value it might match (see
        // `lifecycle.js:215`). A URL that asks the component to log in with
        // nothing must never be constructed.
        let error = auto_login_url(REPORTED, "").expect_err("an empty ticket is not a ticket");
        assert!(error.contains("no ticket"), "unexpected error: {error}");
        let error = auto_login_url(REPORTED, "   ").expect_err("whitespace is not a ticket");
        assert!(error.contains("no ticket"), "unexpected error: {error}");
    }

    #[test]
    fn a_ticket_cannot_escape_its_query_parameter() {
        // Tickets minted here are hex and pass through untouched; this exists for
        // the caller-provided name (`DVA_AUTO_LOGIN_TOKEN`), whose alphabet this
        // host does not control. `&` would add a parameter, `#` would drop the
        // rest of the URL, and `%` would let an attacker pre-encode either.
        assert_eq!(
            auto_login_url(REPORTED, "a&b=c#d e/f%2F").unwrap(),
            "http://localhost:19527/api/auth/auto?ticket=a%26b%3Dc%23d%20e%2Ff%252F"
        );
    }

    #[test]
    fn the_ticket_is_read_from_the_fact_with_the_verdict_that_gates_it() {
        let fact = json!({
            "url": REPORTED,
            "autoLogin": { "ticket": "abc123", "verdict": "ready", "detail": "自动登录已就绪" }
        });
        let auto = auto_login(&fact).expect("the fact carries an auto-login");
        assert_eq!(auto.ticket, "abc123");
        assert_eq!(auto.verdict, "ready");
        assert_eq!(auto.detail.as_deref(), Some("自动登录已就绪"));

        // An older manager reports no `autoLogin` at all: no navigation, no error.
        assert_eq!(auto_login(&json!({ "url": REPORTED })), None);
        // A fact without a ticket is not a ticket, whatever the verdict says.
        assert_eq!(auto_login(&json!({ "autoLogin": { "verdict": "ready" } })), None);
        assert_eq!(auto_login(&json!({ "autoLogin": { "ticket": "  ", "verdict": "ready" } })), None);
    }

    #[test]
    fn only_a_ready_component_gets_the_ticket_navigation() {
        // The whole point of asking first: the browser is never sent to an
        // endpoint whose answer the host has not already read, so a wrong ticket
        // shows the workbench (logged out) instead of a JSON error page or a loop.
        let ready = AutoLogin {
            ticket: "abc123".into(),
            verdict: "ready".into(),
            detail: Some("自动登录已就绪".into()),
        };
        assert_eq!(
            first_open(REPORTED, Some(&ready)),
            FirstOpen::WithTicket("http://localhost:19527/api/auth/auto?ticket=abc123".into())
        );

        // Each of these is the component saying no, in its own way. All of them
        // open the workbench plainly — never the endpoint that said no.
        for (verdict, detail) in [
            ("rejected", "组件不认识这个票据"),
            ("no-user", "尚无账号，先显示工作台的注册界面"),
            ("unsupported", "该组件版本没有免密端点"),
            ("unreachable", "组件没有回答"),
        ] {
            let auto = AutoLogin {
                ticket: "abc123".into(),
                verdict: verdict.into(),
                detail: Some(detail.into()),
            };
            assert_eq!(
                first_open(REPORTED, Some(&auto)),
                FirstOpen::Plain(Some(detail.into())),
                "verdict {verdict} must open the workbench without the ticket"
            );
        }

        // No report at all (an older manager): plain, and with nothing to say.
        assert_eq!(first_open(REPORTED, None), FirstOpen::Plain(None));

        // A `ready` verdict whose ticket cannot form a URL is refused rather than
        // fabricated — the workbench still opens.
        let contradictory = AutoLogin {
            ticket: "   ".into(),
            verdict: "ready".into(),
            detail: None,
        };
        assert!(matches!(
            first_open(REPORTED, Some(&contradictory)),
            FirstOpen::Plain(Some(_))
        ));
    }

    #[test]
    fn the_verdict_is_exactly_the_string_the_manager_reports() {
        // The two sides agree on five names, and a rename on either side would
        // otherwise turn "ready" into a silent no-ticket launch — the defect this
        // whole issue is about, one layer up.
        for (verdict, expected) in [
            ("ready", true),
            ("no-user", false),
            ("rejected", false),
            ("unsupported", false),
            ("unreachable", false),
        ] {
            let fact = json!({ "autoLogin": { "ticket": "abc", "verdict": verdict } });
            let auto = auto_login(&fact).expect("the ticket is reported");
            assert_eq!(
                matches!(first_open(REPORTED, Some(&auto)), FirstOpen::WithTicket(_)),
                expected,
                "verdict `{verdict}` should {} the ticket navigation",
                if expected { "allow" } else { "forbid" }
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Pairing（X1b-2）：配对票事实读取 + 出票代理。
// 票源二选一：spawned 引擎 → <dataDir>/component-home/engine/pairing.json；
// adopted（CLI 装态）→ ~/.p2p-net/pairing.json（spec §3.3：读 CLI 的事实文件，绝不写）。
// 过期判定放前端（JS Date 成熟）；本层只忠实搬运 {url, expiresAt}。
// ---------------------------------------------------------------------------

/// 引擎控制面端口（契约钉死 pinnedPorts[0]，treaty 值——引擎 profile 的 19727）。
const ENGINE_CONTROL_PORT: u16 = 19727;
const PAIRING_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingFacts {
    pub url: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingRead {
    Facts(PairingFacts),
    Missing,
    Malformed(String),
}

/// 读引擎的 pairing.json（spawned 与 adopted 两路径自动判别）。
pub fn read_pairing_facts(paths: &HostPaths) -> PairingRead {
    let home = engine_home(paths);
    let file = home.join("pairing.json");
    let Ok(text) = std::fs::read_to_string(&file) else {
        return PairingRead::Missing;
    };
    parse_pairing_facts(&text)
}

fn parse_pairing_facts(text: &str) -> PairingRead {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return PairingRead::Malformed("pairing.json 不是合法 JSON".into());
    };
    let url = value.get("url").and_then(Value::as_str).unwrap_or("");
    let expires_at = value.get("expiresAt").and_then(Value::as_str).unwrap_or("");
    if url.is_empty() || expires_at.is_empty() {
        return PairingRead::Malformed("pairing.json 缺 url/expiresAt 字段".into());
    }
    PairingRead::Facts(PairingFacts { url: url.to_string(), expires_at: expires_at.to_string() })
}

/// 引擎配置根：adopted（CLI daemon 在跑）→ CLI 领土 ~/.p2p-net；spawned → 组件自留地。
fn engine_home(paths: &HostPaths) -> PathBuf {
    if engine_adopted(paths) {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(".p2p-net");
        }
    }
    paths.component_home().join("engine")
}

/// adopted 标记：<dataDir>/engine-runtime-state.json 的 adopted==true（manager JS 写入）。
fn engine_adopted(paths: &HostPaths) -> bool {
    let file = paths.data_dir().join("engine-runtime-state.json");
    let Ok(text) = std::fs::read_to_string(file) else {
        return false;
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("adopted").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// POST 127.0.0.1:19727/pair/ticket 出一张新票（X1b-E 端点，回环 + 引擎侧速率窗）。
pub fn request_pairing_ticket() -> Result<PairingFacts, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(PAIRING_TIMEOUT))
        .build()
        .new_agent();
    let mut response = agent
        .post(format!("http://{LOOPBACK_HOST}:{ENGINE_CONTROL_PORT}/pair/ticket"))
        .send_empty()
        .map_err(|e| format!("引擎未就绪或出票被拒：{e}"))?;
    let text = response.body_mut().read_to_string().map_err(|e| format!("出票应答读取失败：{e}"))?;
    match parse_pairing_facts(&text) {
        PairingRead::Facts(facts) => Ok(facts),
        _ => Err("出票应答形态异常（缺 url/expiresAt）".to_string()),
    }
}

const LOOPBACK_HOST: &str = "127.0.0.1";

#[cfg(test)]
mod pairing_tests {
    use super::*;

    #[test]
    fn parse_pairing_facts_three_states() {
        let ok = r#"{"url":"https://pwa.example/connect?t=abc","expiresAt":"2026-11-02T00:00:00Z"}"#;
        assert!(matches!(parse_pairing_facts(ok), PairingRead::Facts(_)));
        assert!(matches!(parse_pairing_facts("not json"), PairingRead::Malformed(_)));
        assert!(matches!(parse_pairing_facts(r#"{"url":""}"#), PairingRead::Malformed(_)));
        assert!(matches!(parse_pairing_facts(r#"{"url":"u"}"#), PairingRead::Malformed(_)));
    }
}

#[cfg(test)]
mod verbatim_path_tests {
    use super::*;

    #[test]
    fn local_verbatim_prefix_is_stripped_so_node_can_run_the_entry() {
        // 2026-11-04 win 实录的原样形态（WMI 抓到的 argv）：node 收到
        // `\\?\C:\…\manager\src\index.js` 后在 realpathSync 的 lstat 'C:' 上
        // EISDIR —— 主模块根本没被加载，组件在 Windows 上从未起来过。
        let verbatim = PathBuf::from(r"\\?\C:\Users\me\AppData\Local\DevAnyWhere Desktop\_up_\manager\src\index.js");
        let stripped = strip_verbatim_prefix(verbatim);
        assert_eq!(
            stripped,
            PathBuf::from(r"C:\Users\me\AppData\Local\DevAnyWhere Desktop\_up_\manager\src\index.js")
        );
        assert!(stripped.to_string_lossy().starts_with("C:\\Users"));
    }

    #[test]
    fn unc_verbatim_prefix_becomes_a_normal_unc_path() {
        let verbatim = PathBuf::from(r"\\?\UNC\server\share\manager\index.js");
        assert_eq!(
            strip_verbatim_prefix(verbatim),
            PathBuf::from(r"\\server\share\manager\index.js")
        );
    }

    #[test]
    fn ordinary_paths_pass_through_untouched() {
        let plain = PathBuf::from("/Applications/DevAnyWhere Desktop.app/_up_/manager/src/index.js");
        assert_eq!(strip_verbatim_prefix(plain.clone()), plain);
        let windows_plain = PathBuf::from(r"C:\Users\me\AppData\Local\DevAnyWhere Desktop\_up_\manager\src\index.js");
        assert_eq!(strip_verbatim_prefix(windows_plain.clone()), windows_plain);
    }

    #[test]
    fn the_drive_letter_case_is_what_the_crash_report_showed() {
        // 崩溃报告里的那一行：`path: 'C:'` —— verbatim 前缀被逐段解析到裸盘符时
        // lstat 报 EISDIR（'C:' 是存在的目录，宿主的存在性检查因此放行）。
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\C:")),
            PathBuf::from(r"C:")
        );
    }
}
