# Troubleshooting

Entry page: symptom → what to look at → what to run. Everything here uses only
what the products themselves write to disk and print — no project-internal
tooling.

## Before you start: where the facts live

The desktop host keeps its state, and writes everything a human needs after
the fact, under its data directory:

| Platform | Host data directory |
|---|---|
| macOS | `~/Library/Application Support/DevAnyWhere Desktop/` |
| Windows | `%APPDATA%\DevAnyWhere Desktop\` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/DevAnyWhere Desktop/` |

Inside it:

- `logs/host.log` (plus `host.1.log`, the previous generation) — the host's
  append-only log; also openable from the host's settings window.
- `runtime-state.json` — the host's own record of what it is running, for the
  default workbench component; other components get
  `<name>-runtime-state.json`.
- `components/` — installed component versions, one directory per version
  (the host keeps the last 3).
- `auto-login-ticket` — the passwordless ticket. **It is a credential: never
  paste it into an issue or a chat.**

## 1. The desktop host won't start (or won't appear)

1. **Look at** `logs/host.log`. A GUI launch has no terminal, so the log file
   is the record — the host writes every fact it would have printed there.
   Launching the app once from a terminal also shows early startup output on
   stderr.
2. **Windows, with an older DevAnyWhere install on the same machine?** The
   installer deliberately keeps its install directory and uninstall registry
   keys isolated from legacy same-name installs. What it does and what to
   check: [`desktop/docs/windows-install-isolation.md`](../desktop/docs/windows-install-isolation.md).
3. **Launch at login not working?** Registration is per platform — macOS
   SMAppService login items, Linux XDG autostart entries, Windows HKCU-Run.
   Check whether the platform's login-items / autostart UI lists the host.

## 2. A component is unhealthy or never becomes ready

1. **Look at** `logs/host.log` — supervision verdicts (not-ready, restart,
   rollback) land there.
2. **Look at** `runtime-state.json` (or the component's
   `<name>-runtime-state.json`) — the host's authoritative view: version,
   port, install mode.
3. **Run**: `curl http://127.0.0.1:<port>/health` with the port from the
   state file. A healthy component answers `{"status":"ok",...}` **and**
   reports `installMode: "component"`. A component that cannot report the
   injected install mode is not claimed by the host even if it answers — that
   is the read-back rule, and it protects you from a stranger on the port.
4. **Errors naming an update source** (`UPDATE_SOURCE_NOT_CONFIGURED`,
   `NO_MANIFEST_URL`): component manifest and update channels are injected per
   environment; the repository never carries download addresses. For OSS
   desktop builds the values come from the release build; if you drive the
   manager yourself, inject the variables documented in
   [`desktop/manager/README.md`](../desktop/manager/README.md).

## 3. Port problems

- **Ports are discovered, never assumed**: injected value → contract value →
  offset → the component's self-reported fact wins. Find the real port in the
  runtime-state file or the settings panel — not in a config file.
- **Engine ports are pinned** (`19727` / `19728`) by contract with the CLI
  install. If something else holds them, the engine fails to bind: find the
  other process (`lsof -iTCP:19727 -sTCP:LISTEN` on macOS/Linux,
  `netstat -ano | findstr :19727` on Windows).
- **GUI and CLI installs coexisting is normal.** The host detects an
  already-running CLI-installed engine and adopts it read-only instead of
  starting a second one — two supervisors over one component is the bug this
  avoids.
- **A standalone (npm-installed) workbench shows a white screen with a blank
  log?** Without injection it binds to `SERVER_PORT=3001` / `HOST=0.0.0.0`
  defaults, which collide easily. Set `SERVER_PORT` and `HOST=127.0.0.1`
  explicitly when you run a component yourself.

## 4. Update failures

- **Host update and component updates are independent** — two channels, two
  manifests, two version numbers. Check which side actually failed in
  `logs/host.log` before concluding "updates are broken".
- **A failed component upgrade rolls back.** Versions live under
  `components/`, the host keeps the last 3, and a failed upgrade hands the
  previously installed version back instead of leaving you broken.
- **Downloads fail or hang?** First establish you can reach the release feed
  at all — proxy/VPN environments differ. Downloads are sha256-verified, so a
  corrupted mirror fails loudly instead of installing garbage.
- **Verify an installer manually** against its release `SHA256SUMS`:
  [oss-install-and-update.md](oss-install-and-update.md).

## 5. Passwordless login acts up

The ticket mechanism is deliberately narrow; when it fails, fall back to
normal login — nothing is lost.

- The ticket lives for exactly one component instance. After a component
  reinstall or rollback, the host navigates the new instance once, and only if
  the component accepts the ticket check; if the component says no, the host
  does not send the browser anywhere.
- The navigation origin is byte-identical to the component's self-reported
  URL. If you open the workbench yourself, note that `localhost` and
  `127.0.0.1` are **two different origins** (separate browser storage) — use
  the same host form your entry uses if you want the session to be there.
- **403** = the component does not recognize the ticket (stale instance);
  **409** = recognized but no account exists yet. Both resolve to logging in
  normally once.

## 6. Install CLI problems

1. **Run the built-in checks:**

   ```bash
   devanywhere status      # what is installed and running (local probes)
   devanywhere self-test   # the CLI's own self-check
   devanywhere doctor      # engine-side checks (passed through to the engine)
   ```

2. **A loud error naming an environment variable** (`DVA_MANIFEST_URL`,
   `DEVANYWHERE_ENGINE_PKG`, …) is the designed failure mode: the release
   environment did not inject its channel configuration. The exact variable
   table: [`cli/README.md`](../cli/README.md).
3. **`devanywhere: command not found` after install?** The npm global bin
   directory (`npm prefix -g`) is probably not on your `PATH`.
4. **Engine missing** (the CLI prints a hint saying so): run
   `devanywhere install` first.

## Still stuck

Open an issue in the repository that owns the layer — host and CLI here;
engine and workbench in their own repositories (the split is described in
[SECURITY.md](../SECURITY.md)). Attach: OS and platform, the desktop host
version, the relevant excerpt of `logs/host.log`, and what you expected vs
what you saw. The log does not contain tickets or tokens by design — keep it
that way when you trim it.
