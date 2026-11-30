// lifecycle.js — start the component, find where it actually is, keep its facts.
//
// The port rule, which is the whole reason this file is careful:
//
//   A port is a RUNTIME FACT, not a convention. Any fixed number is a guess that
//   becomes wrong on the machine where something else already holds it, and the
//   symptom is a blank screen with nothing in the server log — the most expensive
//   kind of report to act on.
//
// So the host does not decide a port, it negotiates one and then asks:
//
//   1. offer the contract port, if free
//   2. otherwise offer the next free port above it
//   3. inject the offer into the component's environment
//   4. probe until the component answers
//   5. RECONCILE against the component's own reported fact, which is
//      authoritative — the component may have moved for its own reasons, and the
//      host must not be the side that is wrong about where the server is
//
// Every step that could disagree is reconciled rather than assumed, and the
// outcome is written to the host's own state file so a later start can be smart
// about reusing a running instance.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { InstallError } from './errors.js';
import { componentEnv, versionDir } from './paths.js';
import { EXIT_ADOPT_EXISTING, readLiveWinner } from './instance-registry.js';

const LOOPBACK = '127.0.0.1';
const HEALTH_TIMEOUT_MS = 1500;
const READY_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 400;
const STOP_GRACE_MS = 8000;

/** One loopback JSON request. Never throws — absence is a normal answer here. */
function probeJson(url, timeoutMs = HEALTH_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: timeoutMs }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        try {
          resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, json: JSON.parse(body) });
        } catch {
          resolve({ ok: false, json: null });
        }
      });
    });
    request.on('timeout', () => {
      request.destroy();
      resolve({ ok: false, json: null });
    });
    request.on('error', () => resolve({ ok: false, json: null }));
  });
}

/**
 * Recognize *our* component rather than any server that happens to answer.
 *
 * Three facts are required, and all three are things the component reports about
 * itself: it is a healthy server, it names a version, and it says a host
 * installed it (`installMode: 'component'`).
 *
 * The first two are what a stranger's server will not present by accident while
 * also being reachable on the port this host just offered. The third is the
 * read-back of the environment contract (docs/env-contract.md): the host starts
 * the component with `DEVANYWHERE_INSTALL_MODE=component`, and a component that
 * cannot report that back is one that did not receive the rest of the contract
 * either — notably `DEVANYWHERE_HOME`, the relocation that keeps this generation
 * out of the previous one's `~/.devanywhere/`. Requiring it is the difference
 * between "something is answering on that port" and "the server this host
 * configured is answering".
 *
 * This requirement was held back deliberately, not forgotten. Measured
 * 2026-09-15 against the six artifacts `manifest-beta.json` then pointed at
 * (component 3.0.0): mac-x64, mac-arm64 and win-x64 were built before the
 * component could accept the value and hardcoded `installMode: 'npm'` in
 * `dist-server/server/index.js` — the literal was introduced by component commit
 * 4b4618a and removed by 3a2eae0 (devanywhere-ui#19). Requiring `'component'`
 * then would have made the host refuse its own component on the two platforms it
 * mainly ships to, and the symptom would have been a 90-second readiness
 * timeout. Component 3.0.1 put all six platforms on the reading side — every
 * artifact of that manifest resolves the value at `index.js:43` and none
 * contains the literal — so the requirement is on as of this change. The
 * read-back was already recorded in the host's runtime state, which is how the
 * wrong value stayed visible while the requirement was pending.
 */
async function isOurComponent(baseUrl) {
  const { ok, json } = await probeJson(`${baseUrl}/health`);
  return (
    ok &&
    json?.status === 'ok' &&
    typeof json?.version === 'string' &&
    json?.installMode === 'component'
  );
}

async function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, LOOPBACK);
  });
}

/**
 * Offer a port: the contract value when it is free, otherwise the next free one.
 * Returns the port the component should bind.
 */
async function offerPort(preferred) {
  for (let candidate = preferred; candidate < preferred + 50; candidate += 1) {
    if (await isPortFree(candidate)) return candidate;
  }
  // Everything in the range is taken, which means something unusual is running on
  // this machine. Ask the OS for anything free rather than failing.
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : preferred;
      server.close(() => resolve(port));
    });
    server.listen(0, LOOPBACK);
  });
}

export function readState(paths) {
  try {
    return JSON.parse(fs.readFileSync(paths.runtimeStateFile, 'utf8'));
  } catch {
    return null;
  }
}

export function writeState(paths, state) {
  fs.writeFileSync(paths.runtimeStateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function clearState(paths) {
  fs.rmSync(paths.runtimeStateFile, { force: true });
}

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * The component's own account of itself, if it has written one.
 *
 * Treated as authoritative for the port because the component knows where it
 * actually bound; the host only knows where it asked. Read from the relocated
 * configuration directory, never from another product's namespace.
 */
export async function readComponentFact(paths) {
  for (const name of ['local-server.json', 'server.json']) {
    const file = path.join(paths.componentHome, name);
    try {
      const fact = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (fact?.url && (await isOurComponent(String(fact.url).replace(/\/+$/, '')))) {
        return { url: String(fact.url).replace(/\/+$/, ''), raw: fact, source: name };
      }
    } catch {
      // Absent or stale: fall through to the next candidate.
    }
  }
  return null;
}

/**
 * Is a working component already running? Returns its facts or null.
 *
 * Reuse is deliberate: starting a second server would fight the first one for the
 * same database, and the user would see two of everything.
 */
export async function findRunning(paths) {
  const state = readState(paths);
  if (state?.url && processAlive(state.pid) && (await isOurComponent(state.url))) {
    return { ...state, reused: true };
  }

  const fact = await readComponentFact(paths);
  if (fact) {
    return { url: fact.url, port: fact.raw?.port ?? null, pid: fact.raw?.pid ?? null, version: fact.raw?.version ?? null, reused: true };
  }

  return null;
}

/**
 * Spawn the component and wait until it answers.
 *
 * Returns the reconciled facts: the URL the host will use, the port, and the
 * version the component reports about itself (which can differ from the version
 * directory when an in-place update has replaced files under a running process —
 * the component reports the version of the code actually loaded).
 */
export async function startComponent({ paths, version, entryRelative, preferredPort, ticket, extraEnv = {}, onLog, args = [], pinnedPorts = null, homeEnv = null }) {
  const running = await findRunning(paths);
  if (running) return { ...running, started: false };

  const entry = path.join(versionDir(paths, version), entryRelative);
  if (!fs.existsSync(entry)) {
    throw new InstallError({
      code: 'ENTRY_POINT_MISSING',
      message: `Component entry point is missing: ${entryRelative}`,
      hint: 'The installation is incomplete. Restart the app to repair it.',
    });
  }

  // schema v2（X1b-2）：pinnedPorts 组件的端口是契约钉死的（如引擎 19727/19728）——
  // 跳过协商/偏移、不注入 SERVER_PORT/HOST，直接探测钉死端口的 /health。
  const pinned = Array.isArray(pinnedPorts) && pinnedPorts.length > 0;
  const port = pinned ? pinnedPorts[0] : await offerPort(preferredPort);
  const env = {
    ...componentEnv(paths, process.env, homeEnv ? { homeEnv } : {}),
    ...extraEnv,
  };
  if (!pinned) {
    env.SERVER_PORT = String(port);
    env.HOST = LOOPBACK;
  }
  // The ticket is only present when the caller minted one; an empty string would
  // be a value the component might treat as a ticket.
  if (ticket) env.DVA_AUTO_LOGIN_TOKEN = ticket;

  const child = spawn(process.execPath, [entry, ...args], {
    cwd: path.dirname(path.dirname(entry)),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  });

  child.stdout?.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) onLog?.(line);
  });
  child.stderr?.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) onLog?.(`stderr: ${line}`);
  });
  child.unref();

  let childError = null;
  // The exit code is kept raw, not pre-wrapped into an error: EXIT_ADOPT_EXISTING
  // is a successful refusal ("another instance already owns this machine"), not
  // a broken release, and conflating the two is what turns a healthy adoption
  // into a rollback of a working version.
  let childExit = null;
  child.once('error', (error) => {
    childError = error;
  });
  // A release that exits before answering is decided in milliseconds, and the
  // clock here is user-facing: the previous version was already stopped, so
  // polling the full readiness window for a process that is already dead is
  // downtime with no upside. Record the exit itself — the code is the fact a
  // broken-release report needs — and let the readiness loop raise it at once.
  child.once('exit', (code, signal) => {
    if (childError) return; // a spawn failure is the more precise diagnosis
    childExit = { code, signal };
  });

  const offered = `http://${LOOPBACK}:${port}`;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (childError) {
      if (childError instanceof InstallError) throw childError;
      throw new InstallError({
        code: 'COMPONENT_SPAWN_FAILED',
        message: `Could not start the component: ${String(childError.message).slice(0, 200)}`,
        hint: 'Reinstall the app; if it persists, report the code above.',
      });
    }
    if (childExit) {
      if (childExit.code === EXIT_ADOPT_EXISTING) {
        const winner = await readLiveWinner();
        if (winner) {
          onLog?.(`[ADOPT] the component deferred to the ${winner.supervisor} instance already serving this machine; adopting 127.0.0.1:${winner.port} (pid ${winner.pid})`);
          return {
            url: `http://${LOOPBACK}:${winner.port}`,
            port: winner.port,
            pid: winner.pid,
            version: winner.version ?? null,
            started: false,
            reused: true,
            adopted: true,
          };
        }
        // No live winner behind the refusal: the adopt claim cannot be shown,
        // so the honest report is the broken-release one, same as any exit.
      }
      throw new InstallError({
        code: 'COMPONENT_EXITED',
        message: `The component exited during startup (${childExit.signal ? `signal ${childExit.signal}` : `exit code ${childExit.code}`})`,
        hint: 'This component release is broken. The previous version remains installed and will be restored.',
      });
    }
    if (await isOurComponent(offered)) {
      return await reconcile({ paths, offeredPort: port, pid: child.pid, started: true });
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  throw new InstallError({
    code: 'COMPONENT_NOT_READY',
    message: `The component did not answer on ${offered} within ${Math.round(READY_TIMEOUT_MS / 1000)} s`,
    hint: 'It may still be starting. Try opening the workbench again in a moment.',
  });
}

/**
 * Ask the component where it really is, and adopt that answer.
 *
 * The offered port and the bound port can differ — the component has its own
 * fallback logic. When they disagree, the component is right, and the host
 * records the disagreement instead of quietly keeping a stale number.
 */
async function reconcile({ paths, offeredPort, pid, started }) {
  const fact = await readComponentFact(paths);
  const offered = `http://${LOOPBACK}:${offeredPort}`;
  const url = fact?.url ?? offered;
  const port = fact?.raw?.port ?? offeredPort;

  if (port !== offeredPort) {
    console.error(
      `[manager] the component bound ${port} although ${offeredPort} was offered; using the component's answer`,
    );
  }

  const health = await probeJson(`${url}/health`);
  const state = {
    url,
    port,
    pid: pid ?? fact?.raw?.pid ?? null,
    version: health.json?.version ?? null,
    installMode: health.json?.installMode ?? null,
    offeredPort,
    startedAt: new Date().toISOString(),
  };
  writeState(paths, state);
  return { ...state, started };
}

/** Probe a URL until the component answers, or give up. */
export async function waitUntilReady(url, timeoutMs = READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isOurComponent(url)) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return false;
}

/** Stop a component this host started. Never kills a pid it did not record. */
export async function stopComponent(paths) {
  const state = readState(paths);
  if (!state?.pid) {
    clearState(paths);
    return { stopped: false, reason: 'nothing-recorded' };
  }
  if (!processAlive(state.pid)) {
    clearState(paths);
    return { stopped: false, reason: 'already-gone' };
  }

  try {
    process.kill(state.pid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }

  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline && processAlive(state.pid)) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  if (processAlive(state.pid)) {
    // Escalation is deliberate and bounded: a component that ignores SIGTERM holds
    // the port and the database, and the user's next launch would fail.
    try {
      process.kill(state.pid, 'SIGKILL');
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error;
    }
  }

  clearState(paths);
  return { stopped: true };
}

export { LOOPBACK, probeJson, isOurComponent, offerPort };

// --- detect-and-adopt（X1b-2，spec §3.3）：pinnedPorts 组件的探测-裁决三态 ----------

/** 引擎形态判定锚：/status 应答带 deviceId 或 uptime 才算「本引擎的 daemon」。 */
export function ADOPT_ENGINE_SHAPE(body) {
  return Boolean(body && typeof body === 'object' && (body.deviceId !== undefined || body.uptime !== undefined));
}

const ADOPT_PROBE_TIMEOUT_MS = 3_000;

function rawProbeStatus(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { timeout: timeoutMs }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, json: JSON.parse(body) });
        } catch {
          resolve({ status: response.statusCode, json: null });
        }
      });
    });
    request.on('timeout', () => {
      request.destroy(new Error('PROBE_TIMEOUT'));
    });
    request.on('error', (error) => reject(error));
  });
}

/**
 * 探测钉死端口并裁决三态：
 *   adopted —— /status 应答且是引擎形态（CLI 的 daemon 在跑）：认养只读，不 spawn、不进级联；
 *   spawn   —— 连接被拒（端口闲）：正常组件路径；
 *   conflict—— 端口被非引擎占用：人话错误（绝不 spawn 第二个实例撞端口）。
 */
export async function probePinnedForAdoption(port) {
  const url = `http://${LOOPBACK}:${port}/status`;
  try {
    const res = await rawProbeStatus(url, ADOPT_PROBE_TIMEOUT_MS);
    if (res.status >= 200 && res.status < 300 && ADOPT_ENGINE_SHAPE(res.json)) {
      return { outcome: 'adopted', status: res.json };
    }
    return {
      outcome: 'conflict',
      message: `${port} 被占用：占用者不是本引擎的 daemon（/status 应答形态不符）。请确认该端口的进程后重试`,
    };
  } catch (error) {
    if (error?.code === 'ECONNREFUSED') return { outcome: 'spawn' };
    return {
      outcome: 'conflict',
      message: `${port} 被占用：占用者不是本引擎的 daemon（应答不可读：${String(error?.message ?? error).slice(0, 80)}）。请确认该端口的进程后重试`,
    };
  }
}
