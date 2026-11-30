// Lifecycle tests: what happens to versions that are already on disk, and which
// server the host is willing to call its own.
//
// Most of these are policy tests, not integration tests — they exercise the
// decisions (which version to keep, which to fall back to, which to retire)
// without starting a component, because those decisions are the part that can
// silently do the wrong thing. The recognition tests at the end are the
// exception: the last one starts a real server on a real port, because "the host
// stops reusing a component it can no longer recognize, and starts the
// replacement instead" is a decision that only means anything against a live
// process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { collect, listInstalled, rollbackCandidate, sweep } from '../src/gc.js';
import { resolvePaths, versionDir } from '../src/paths.js';
import { installedEntryPath, isInstalled } from '../src/install.js';
import { findRunning, isOurComponent, readState, startComponent, stopComponent, writeState } from '../src/lifecycle.js';
import { rollbackTargetFor } from '../src/update.js';

const ENTRY = 'dist-server/server/index.js';

function fakeInstall(paths, version, { entry = ENTRY } = {}) {
  const dir = versionDir(paths, version);
  fs.mkdirSync(path.join(dir, path.dirname(entry)), { recursive: true });
  fs.writeFileSync(path.join(dir, entry), '// component');
  fs.writeFileSync(path.join(dir, '.installed.json'), JSON.stringify({ version, entry }));
  return dir;
}

function tempPaths() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-gc-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });
  fs.mkdirSync(paths.componentsDir, { recursive: true });
  fs.mkdirSync(paths.downloadsDir, { recursive: true });
  return paths;
}

test('lists installed versions newest first', () => {
  const paths = tempPaths();
  fakeInstall(paths, '3.0.0');
  fakeInstall(paths, '3.10.0');
  fakeInstall(paths, '3.2.0');

  assert.deepEqual(
    listInstalled(paths).map((item) => item.version),
    ['3.10.0', '3.2.0', '3.0.0'],
    '3.10 must sort above 3.2, which string ordering would get wrong',
  );
});

test('a directory without an install marker is not treated as installed', () => {
  const paths = tempPaths();
  fs.mkdirSync(versionDir(paths, '9.9.9'), { recursive: true });

  assert.deepEqual(listInstalled(paths), []);
  assert.equal(isInstalled(paths, '9.9.9', ENTRY), false);
});

test('a marker whose entry is missing is not treated as installed', () => {
  const paths = tempPaths();
  const dir = versionDir(paths, '3.0.0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.installed.json'), JSON.stringify({ version: '3.0.0', entry: ENTRY }));

  assert.equal(isInstalled(paths, '3.0.0', ENTRY), false, 'health must not be inferred from a marker alone');
});

test('collect keeps the running version plus (keepCount - 1) newest', () => {
  const paths = tempPaths();
  for (const v of ['2.8.0', '2.8.5', '2.9.0', '2.9.5', '3.0.0']) fakeInstall(paths, v);

  const result = collect(paths, { keepVersions: ['2.8.0'], keepCount: 3 });

  assert.ok(result.kept.includes('2.8.0'), 'the explicitly-kept version survives even though it is old');
  assert.equal(result.kept.length, 3);
  assert.equal(result.retired.length, 2);
  assert.deepEqual(
    listInstalled(paths).map((i) => i.version).sort(),
    result.kept.slice().sort(),
    'what the function says it kept matches what is on disk',
  );
});

test('the rollback target is the newest OTHER installed version', () => {
  const paths = tempPaths();
  fakeInstall(paths, '3.0.0');
  fakeInstall(paths, '3.1.0');

  const target = rollbackTargetFor(paths, '3.1.0', ENTRY);

  assert.equal(target.version, '3.0.0');
  assert.ok(fs.existsSync(target.entry), 'the fallback must point at a runnable entry');
  assert.notEqual(target.version, '3.1.0', 'never fall back to the version that just failed');
});

test('rollback targets skip versions whose entry is missing', () => {
  const paths = tempPaths();
  fakeInstall(paths, '2.0.0');
  fakeInstall(paths, '3.0.0');
  // A half-written newer version that would fail if chosen.
  const broken = versionDir(paths, '3.5.0');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, '.installed.json'), JSON.stringify({ version: '3.5.0', entry: ENTRY }));

  const target = rollbackTargetFor(paths, '3.1.0', ENTRY);

  assert.equal(target.version, '3.0.0', 'a version that cannot start is not a fallback');
});

test('no rollback target when nothing else is installed, rather than a wrong one', () => {
  const paths = tempPaths();
  fakeInstall(paths, '3.1.0');

  assert.equal(rollbackTargetFor(paths, '3.1.0', ENTRY), null);
  assert.equal(rollbackCandidate(paths, '3.1.0'), null);
});

test('sweep removes tombstones left by a previous run', () => {
  const paths = tempPaths();
  const trash = path.join(paths.componentsDir, `.trash-123-3.0.0`);
  fs.mkdirSync(trash, { recursive: true });
  fs.writeFileSync(path.join(trash, 'leftover'), 'x');

  const result = sweep(paths);

  assert.equal(result.removed, 1);
  assert.ok(!fs.existsSync(trash), 'tombstones must not accumulate across starts');
});

test('retire renames rather than deletes, so a locked directory cannot fail a start', () => {
  const paths = tempPaths();
  fakeInstall(paths, '2.0.0');
  fakeInstall(paths, '3.0.0');
  fakeInstall(paths, '3.1.0');

  const result = collect(paths, { keepVersions: ['3.1.0'], keepCount: 2 });

  assert.deepEqual(result.retired, ['2.0.0']);
  assert.ok(!fs.existsSync(versionDir(paths, '2.0.0')), 'the version is gone from its old name');
});

test('versionDir refuses a version string containing a path separator', () => {
  const paths = tempPaths();

  assert.throws(() => versionDir(paths, '../../etc'), (error) => error.code === 'BAD_VERSION');
  assert.throws(() => versionDir(paths, 'a/b'), (error) => error.code === 'BAD_VERSION');
});

test('the component config directory is relocated, never the shared namespace', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-paths-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });

  assert.equal(paths.componentHome, path.join(dataDir, 'component-home'));
  assert.ok(
    paths.componentHome.startsWith(dataDir),
    'the component must write inside the app data dir, not into another product namespace',
  );
});

test('the component environment carries the relocation variable', async () => {
  const { componentEnv } = await import('../src/paths.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-env-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });

  const env = componentEnv(paths, { PATH: '/usr/bin' });

  assert.equal(env.DEVANYWHERE_HOME, paths.componentHome);
  assert.equal(env.PATH, '/usr/bin', 'the parent environment is preserved');
  assert.equal(env.DVA_AUTO_LOGIN_TOKEN, undefined, 'the ticket is added by its owner, not by this helper');
});

// The gate for the host↔component environment contract (docs/env-contract.md).
//
// The expectation is written out in full rather than derived from the
// implementation on purpose: this is the only place where renaming, adding or
// dropping an injected name is forced to be a deliberate act with a diff, which
// is exactly what the last dead variable was not. `deepEqual` is the assertion,
// not a per-key check, because "no extra names" is half of the contract — an
// injected variable nobody reads is indistinguishable from a promise to the
// component that was never kept.
test('the component environment is exactly the declared contract, no more and no less', async () => {
  const { componentEnv } = await import('../src/paths.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-env-contract-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });

  const env = componentEnv(paths, {});

  assert.deepEqual(env, {
    // Configuration root: the component must not fall back to the shared
    // namespace of the previous generation.
    DEVANYWHERE_HOME: paths.componentHome,
    // How this component was installed; the component reports this back in
    // /health and in its runtime fact file, so the host's record is true.
    DEVANYWHERE_INSTALL_MODE: 'component',
    // "Running inside the host" — read by the component's update fact.
    DVA_COMPONENT_HOST: '1',
    // The host owns updates; the component's registry probe must not run.
    DVA_NO_UPDATE_CHECK: '1',
    // Who supervises this process: read by the component's machine-level
    // instance registry (treaty C1) so a host component outranks a CLI
    // workbench and the two can never both serve one machine.
    DVA_SUPERVISOR: 'host',
  });
});

// --- which server the host is willing to call its own --------------------------
//
// `isOurComponent()` is the guard between "a server is answering on the port this
// host offered" and "the server this host started is answering". Its third
// requirement — the install mode the component reports back — is the *read-back*
// of the contract the test above pins the *write* side of, which is why the two
// live in the same file: an injected value nobody can read back is the belief the
// contract exists to prevent.

/** A stub answering /health the way a component does, with the fact it was given. */
function startHealthServer(fact) {
  const server = http.createServer((request, response) => {
    if (request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(fact));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not-found' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

/**
 * A component of the current generation, as a runnable entry: a real server that
 * reports the install mode it was handed in the environment, the way 3.0.1's
 * `resolveInstallMode()` does.
 *
 * That is what makes the assertions below real rather than notional: if the host
 * stopped injecting `DEVANYWHERE_INSTALL_MODE`, this stub would answer `npm` and
 * the tightened predicate would refuse the component the host itself just
 * started — a failure the injection test alone cannot see.
 */
function currentComponentEntry(version) {
  return [
    "'use strict';",
    'const http = require("node:http");',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    `const version = ${JSON.stringify(version)};`,
    'const installMode = (process.env.DEVANYWHERE_INSTALL_MODE || "").trim() || "npm";',
    'const port = Number(process.env.SERVER_PORT);',
    'const host = process.env.HOST || "127.0.0.1";',
    'http.createServer((req, res) => {',
    '  if (req.url === "/health") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ status: "ok", version, installMode }));',
    '    return;',
    '  }',
    '  res.writeHead(404, { "content-type": "application/json" });',
    '  res.end(JSON.stringify({ error: "not-found" }));',
    '}).listen(port, host);',
    'try {',
    '  const home = process.env.DEVANYWHERE_HOME;',
    '  if (home) {',
    '    fs.mkdirSync(home, { recursive: true });',
    '    fs.writeFileSync(path.join(home, "local-server.json"), JSON.stringify({',
    '      url: "http://" + host + ":" + port, port, pid: process.pid, version, installMode,',
    '    }));',
    '  }',
    '} catch {}',
    '',
  ].join('\n');
}

/** Install a runnable version the way the manager does: tree plus install marker. */
function installRunnable(paths, version, entry) {
  const dir = versionDir(paths, version);
  fs.mkdirSync(path.join(dir, path.dirname(ENTRY)), { recursive: true });
  fs.writeFileSync(path.join(dir, ENTRY), entry);
  fs.writeFileSync(path.join(dir, '.installed.json'), JSON.stringify({ version, entry: ENTRY }));
  return dir;
}

test('recognises a component only when it reports the mode the host declared', async () => {
  const cases = [
    [{ status: 'ok', version: '3.0.1', installMode: 'component' }, true, 'the contract read back intact'],
    [{ status: 'ok', version: '3.0.0', installMode: 'npm' }, false, 'the published 3.0.0 bundles, which hardcoded this'],
    [
      { status: 'ok', version: '3.0.1', installMode: 'npm' },
      false,
      'a current component that was started without the contract',
    ],
    [{ status: 'ok', version: '3.0.1' }, false, 'a server that answers /health but was never told anything'],
    [{ status: 'ok', version: '3.0.1', installMode: 'dev' }, false, 'another product running from a checkout'],
    [{ status: 'ok', version: '3.0.1', installMode: 'COMPONENT' }, false, 'the read-back is exact, not a guess'],
    [{ status: 'offline', version: '3.0.1', installMode: 'component' }, false, 'an unhealthy server is not a server'],
  ];

  for (const [fact, expected, why] of cases) {
    const { server, url } = await startHealthServer(fact);
    try {
      assert.equal(await isOurComponent(url), expected, `${JSON.stringify(fact)} — ${why}`);
    } finally {
      await closeServer(server);
    }
  }
});

test('a component reporting the old hardcoded mode is not reused, and the host starts the replacement', async () => {
  const paths = tempPaths();
  const stops = [];
  try {
    // The published 3.0.0 bundle, running: it answers with the literal baked into
    // `dist-server/server/index.js` and ignores DEVANYWHERE_HOME, so it never
    // leaves a fact file in this host's component home. Nothing below depends on
    // a fact file — the host has to reach the same decision without one.
    const legacy = await startHealthServer({ status: 'ok', version: '3.0.0', installMode: 'npm' });
    stops.push(() => closeServer(legacy.server));
    const legacyPort = Number(new URL(legacy.url).port);
    // The pid of the test process stands in for the live process the previous
    // host recorded; only liveness is read from it.
    writeState(paths, {
      url: legacy.url,
      port: legacyPort,
      pid: process.pid,
      version: '3.0.0',
      installMode: 'npm',
    });

    assert.equal(
      await findRunning(paths),
      null,
      'a running 3.0.0 must not be adopted: it did not receive the contract it was started with',
    );

    // What `ensure` has already put on disk by the time `startComponent` runs.
    installRunnable(paths, '3.0.1', currentComponentEntry('3.0.1'));

    // The port offered is the one the old component still holds, which is the
    // situation on a machine where it is alive while the replacement starts.
    const started = await startComponent({
      paths,
      version: '3.0.1',
      entryRelative: ENTRY,
      preferredPort: legacyPort,
    });
    assert.equal(started.started, true, 'the host must start the replacement rather than give up');
    assert.equal(started.installMode, 'component', 'the replacement reports what the host injected');
    assert.notEqual(
      Number(new URL(started.url).port),
      legacyPort,
      'the port the old component holds is not available, and the host does not force it',
    );

    // Cleanup may stop the component this test started, never the pid standing in
    // for the old one — which is this process.
    stops.push(async () => {
      if (readState(paths)?.pid !== process.pid) await stopComponent(paths);
    });

    const state = readState(paths);
    assert.equal(state.version, '3.0.1', "the host's record now names the component it started");
    assert.equal(state.pid, started.pid, 'the record names the process the host started, not the old one');
    assert.equal((await findRunning(paths))?.version, '3.0.1', 'the next start has something to reuse again');
  } finally {
    for (const stop of stops.reverse()) {
      try {
        await stop();
      } catch {
        // Cleanup is best effort; a leaked pid is worse than a swallowed error here.
      }
    }
    fs.rmSync(paths.dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// --- schema v2：engine 组件（args + pinnedPorts + 独立注入集） ------------------

test('engine 的注入环境恰好是钉死的两变量契约，不多不少', async () => {
  const { componentEnv } = await import('../src/paths.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-env-engine-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });

  const env = componentEnv(paths, {}, { homeEnv: 'P2P_NET_HOME' });

  assert.deepEqual(env, {
    // 引擎配置根：注入名按 profile.homeEnv 取（P2P_NET_HOME），不是 DEVANYWHERE_HOME。
    P2P_NET_HOME: paths.componentHome,
    // installMode 读回：引擎 /health 自报靠它（X1b-E 组件契约）。
    DEVANYWHERE_INSTALL_MODE: 'component',
  }, 'engine 今天只读这两个名字——多注入一个无人读的名字就是违反封闭集');
});

/** 假引擎：按 pinned 参数绑固定端口，不读 SERVER_PORT/HOST；把观测到的环境落事实文件。 */
function fakeEngineEntry(pinnedPort, factFile) {
  return [
    'import fs from "node:fs";',
    'import http from "node:http";',
    'const installMode = (process.env.DEVANYWHERE_INSTALL_MODE || "").trim() || "npm";',
    `fs.writeFileSync(${JSON.stringify(factFile)}, JSON.stringify({`,
    '  argv: process.argv.slice(2),',
    '  sawServerPort: process.env.SERVER_PORT !== undefined,',
    '  sawHost: process.env.HOST !== undefined,',
    '  p2pNetHome: process.env.P2P_NET_HOME || null,',
    '  devanywhereHome: process.env.DEVANYWHERE_HOME || null,',
    '}));',
    'http.createServer((req, res) => {',
    '  if (req.url === "/health") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ status: "ok", version: "0.9.20", installMode }));',
    '    return;',
    '  }',
    '  res.writeHead(404).end();',
    `}).listen(${pinnedPort}, "127.0.0.1");`,
    '',
  ].join('\n');
}

test('pinnedPorts 组件：args 进 spawn、无端口注入、直接探测钉死端口', async (t) => {
  // 端口动态取闲（RED 期曾验证：硬编码端口会被上一轮残留进程占用，探测会打在别人身上）
  const { offerPort } = await import('../src/lifecycle.js');
  const pinned = await offerPort(19800);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-pinned-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });
  const factFile = path.join(dataDir, 'engine-env-fact.json');
  const entry = fakeEngineEntry(pinned, factFile);
  installRunnable(paths, '0.9.20', entry);
  t.after(async () => { await stopComponent(paths); });

  const result = await startComponent({
    paths,
    version: '0.9.20',
    entryRelative: ENTRY,
    args: ['start'],
    pinnedPorts: [pinned],
    homeEnv: 'P2P_NET_HOME',
  });

  assert.equal(result.port ?? result.offeredPort, pinned, '钉死端口即所用端口，无协商无偏移');
  const fact = JSON.parse(fs.readFileSync(factFile, 'utf8'));
  assert.deepEqual(fact.argv, ['start'], 'args 必须进 spawn argv');
  assert.equal(fact.sawServerPort, false, 'pinnedPorts 组件不得注入 SERVER_PORT');
  assert.equal(fact.sawHost, false, 'pinnedPorts 组件不得注入 HOST');
  assert.ok(fact.p2pNetHome, 'engine 必须收到 P2P_NET_HOME');
  assert.equal(fact.devanywhereHome, null, 'engine 不收 DEVANYWHERE_HOME');
});
