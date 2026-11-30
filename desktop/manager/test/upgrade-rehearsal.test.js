// Upgrade rehearsal — a real cross-version upgrade, against live processes.
//
// The GC/rollback policy has unit tests, but a policy test never spawns a
// server, never downloads a byte, and never watches a release die on boot. This
// file is the rehearsal of the one operation that must never destroy a working
// install: install 3.0.0, start it, upgrade to 3.1.0, then hand 3.2.0 — built to
// crash before it listens — the wheel and watch the host put 3.1.0 back in
// service and leave it answering.
//
// Everything here is real: the artifact comes over loopback HTTP (the only
// cleartext transport install.js permits), is checksum-verified and extracted by
// the manager's own in-process tar reader, and is started as a real child
// process that answers /health on a real port.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';

import { collect, listInstalled, sweep } from '../src/gc.js';
import { installArtifact, isInstalled, installedEntryPath } from '../src/install.js';
import { findRunning, startComponent, stopComponent } from '../src/lifecycle.js';
import { resolvePaths } from '../src/paths.js';
import { withInstallLock } from '../src/lock.js';
import { applyUpdate } from '../src/update.js';
import { buildTarGz } from './helpers/tar-builder.js';

const ENTRY = 'dist-server/server/index.js';
const KEEP_COUNT = 3; // runtime-profile.json keepVersions
const LOCK_DIR_NAME = 'update.lock';

/**
 * The component under rehearsal: a real HTTP server bound to SERVER_PORT that
 * answers /health in the shape `isOurComponent()` requires, and records its
 * runtime fact the way the real component does. The broken build exits before
 * it ever listens — the classic broken release.
 *
 * The install mode is read back from the environment rather than written as a
 * literal, because that is what the published component does (`resolveInstallMode()`
 * in `dist-server/server/shared/utils.js`) and because the host recognises its own
 * component by that read-back. A stub that answered `{status, version}` alone
 * would be rehearsing a component the host is right to refuse.
 */
function componentEntry(version, { crash = false } = {}) {
  if (crash) {
    return [
      "'use strict';",
      '// A broken release: dies before it ever binds a port.',
      'process.exit(1);',
      '',
    ].join('\n');
  }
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

function componentArchive(version, { crash = false } = {}) {
  return buildTarGz([
    { name: 'package.json', body: JSON.stringify({ name: 'workbench', version, type: 'commonjs' }) },
    { name: ENTRY, body: componentEntry(version, { crash }) },
    { name: 'dist-server/README', body: `component ${version}\n` },
  ]);
}

/** Serve the artifacts over loopback HTTP — the only cleartext host install.js allows. */
function startArtifactServer(artifacts) {
  const server = http.createServer((request, response) => {
    const body = artifacts.get(request.url);
    if (!body) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-length': body.length, 'content-type': 'application/gzip' });
    response.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function artifactFor(baseUrl, pathname, archive, version) {
  return {
    version,
    platformKey: 'mac-arm64',
    url: `${baseUrl}${pathname}`,
    sha256: createHash('sha256').update(archive).digest('hex'),
    size: archive.length,
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.listen(0, '127.0.0.1');
  });
}

async function getHealth(url) {
  const response = await fetch(`${url}/health`);
  assert.equal(response.status, 200, `/health must answer at ${url}`);
  return response.json();
}

// --- shared rehearsal state ----------------------------------------------------

const context = { stops: [] };

function tempPaths() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-rehearsal-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });
  fs.mkdirSync(paths.componentsDir, { recursive: true });
  fs.mkdirSync(paths.downloadsDir, { recursive: true });
  return paths;
}

/** Install one artifact the way `ensure` does: under the install lock. */
async function ensureArtifact(paths, artifact) {
  const lockDir = path.join(paths.componentsDir, `${artifact.version}.install-lock`);
  return withInstallLock(lockDir, () =>
    installArtifact({ paths, artifact, entryRelative: ENTRY, lockDir }),
  );
}

/** The update command's own wiring of applyUpdate (mirrors src/index.js). */
function rehearseUpdate(paths, artifact, logs) {
  return findRunning(paths).then(async (running) => {
    const lockDir = path.join(paths.componentsDir, LOCK_DIR_NAME);
    return withInstallLock(lockDir, () =>
      applyUpdate({
        paths,
        artifact,
        entryRelative: ENTRY,
        runningVersion: running?.version ?? null,
        lockDir,
        installArtifact,
        startComponent: (options) => startComponent({ ...options, paths, onLog: (line) => logs.push(line) }),
        stopComponent: () => stopComponent(paths),
        onLog: (line) => logs.push(line),
      }),
    );
  });
}

after(async () => {
  for (const stop of context.stops.splice(0)) {
    try {
      await stop();
    } catch {
      // Cleanup is best effort; a leaked pid is worse than a swallowed error here.
    }
  }
  if (context.paths) {
    fs.rmSync(context.paths.dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('phase 1 — a 3.0.0 component is served, installed, started and answers /health', async () => {
  const paths = tempPaths();
  context.stops.push(() => stopComponent(paths));

  const artifacts = new Map();
  const archives = {};
  for (const version of ['2.8.0', '2.9.0', '3.0.0', '3.1.0', '3.2.0']) {
    archives[version] = componentArchive(version, { crash: version === '3.2.0' });
    artifacts.set(`/rehearsal-${version}.tar.gz`, archives[version]);
  }
  const { server, port: servePort } = await startArtifactServer(artifacts);
  context.stops.push(() => new Promise((resolve) => server.close(resolve)));
  context.artifact = (version) =>
    artifactFor(`http://127.0.0.1:${servePort}`, `/rehearsal-${version}.tar.gz`, archives[version], version);

  context.paths = paths;
  context.logs = [];

  // An install that has already lived through two releases: its old versions are
  // on disk when the rehearsal begins, which gives GC something to retire later.
  await ensureArtifact(paths, context.artifact('2.8.0'));
  await ensureArtifact(paths, context.artifact('2.9.0'));
  await ensureArtifact(paths, context.artifact('3.0.0'));

  const started = await startComponent({
    paths,
    version: '3.0.0',
    entryRelative: ENTRY,
    preferredPort: await freePort(),
    onLog: (line) => context.logs.push(line),
  });
  context.stops.push(() => stopComponent(paths));

  assert.equal(started.started, true);
  assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const health = await getHealth(started.url);
  assert.equal(health.status, 'ok');
  assert.equal(health.version, '3.0.0', 'the running server must report the version that was installed');
  assert.equal((await findRunning(paths))?.version, '3.0.0', 'the host must find the component it just started');
});

test('phase 2 — applyUpdate to 3.1.0 activates the new server and GC retires down to keepCount', async () => {
  const { paths, logs } = context;

  const result = await rehearseUpdate(paths, context.artifact('3.1.0'), logs);

  assert.equal(result.outcome, 'activated', `logs were:\n${logs.join('\n')}`);
  assert.equal(result.version, '3.1.0');

  const health = await getHealth(result.url);
  assert.equal(health.version, '3.1.0', 'the server behind the activated URL must report the new version');
  const running = await findRunning(paths);
  assert.equal(running.version, '3.1.0', 'the host state must record the new version as the running one');
  assert.notEqual(running.url, null);

  // GC exactly as the start/gc commands run it: keep the running version, fill
  // the remaining slots with the newest, retire the rest — only after the new
  // version has answered.
  const gc = collect(paths, { keepVersions: [running.version], keepCount: KEEP_COUNT });
  const swept = sweep(paths);

  assert.deepEqual(gc.retired, ['2.8.0'], 'the oldest version is the one that must go');
  assert.equal(gc.kept.length, KEEP_COUNT, 'exactly keepCount versions remain');
  assert.deepEqual(
    listInstalled(paths).map((item) => item.version),
    ['3.1.0', '3.0.0', '2.9.0'],
    'the running version, the rollback target and one older version survive',
  );
  assert.equal(swept.removed, 1, 'the retired tombstone is swept in the same pass');
  assert.ok(
    fs.existsSync(installedEntryPath(paths, '3.0.0', ENTRY)),
    'GC must keep the rollback target runnable — the next phase depends on it',
  );
});

test('phase 3 — a 3.2.0 that crashes on boot is rolled back to 3.1.0, which answers /health again', async () => {
  const { paths, logs } = context;

  const startedAt = Date.now();
  const result = await rehearseUpdate(paths, context.artifact('3.2.0'), logs);
  const elapsed = Date.now() - startedAt;

  assert.equal(result.outcome, 'rolled-back', `logs were:\n${logs.join('\n')}`);
  assert.equal(result.failedVersion, '3.2.0', 'the fact must name the release that failed');
  assert.ok(
    isInstalled(paths, '3.2.0', ENTRY),
    'the failure must be an activation failure, not an install failure: the tree is on disk',
  );
  assert.ok(elapsed < 60_000, `a component that dies on boot must fail fast, not sit out the readiness window (took ${elapsed} ms)`);
  assert.equal(result.error?.code, 'COMPONENT_EXITED', `the fact must name the exit, not a generic timeout; was: ${JSON.stringify(result.error)}`);
  assert.match(result.error?.message ?? '', /exited during startup/, 'the reason a release failed to activate must be in the fact the shell receives');

  // The fallback must be the last GOOD version, never the one that just failed.
  assert.ok(result.fallback, 'a fallback must be offered while 3.1.0 is installed');
  assert.equal(result.fallback.version, '3.1.0');
  assert.notEqual(result.fallback.version, '3.2.0', 'never fall back to the version that just failed');
  assert.ok(fs.existsSync(result.fallback.entry), 'the fallback must point at a runnable entry');

  // ...and it must actually be running. Offering a fallback is not rolling back:
  // until this assertion existed, the old server was stopped, the new one was dead,
  // and the only thing that brought 3.1.0 back was the test itself starting it by
  // hand — which is precisely what a user's machine does not do.
  assert.equal(result.version, '3.1.0', 'the result must name the version that is running now');
  const health = await getHealth(result.url);
  assert.equal(health.status, 'ok');
  assert.equal(health.version, '3.1.0', 'after the failed upgrade the working install must be back');

  // The host's own record agrees, so the next launch reuses the restored server
  // instead of starting a second one.
  const running = await findRunning(paths);
  assert.equal(running?.version, '3.1.0', 'the host state must name the restored version as the running one');
  assert.equal(running?.url, result.url, 'the fact and the recorded state must name the same server');

  context.stops.push(() => stopComponent(paths));
});
