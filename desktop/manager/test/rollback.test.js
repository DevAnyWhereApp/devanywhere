// Rollback, driven through the manager's own command line.
//
// The rehearsal next door (`upgrade-rehearsal.test.js`) drives `applyUpdate()` —
// the *update* path that runs when the host notices a newer component. This file
// drives the other one: `<node> manager/src/index.js start`, which is what the
// Rust shell actually executes on every launch, and the only path a user with a
// freshly-broken release ever goes through. The distinction matters because the
// two paths were wired differently, and the difference was invisible: the update
// path returned a `fallback` fact that nothing in production consumed, and the
// start path threw. Both left the previous version on disk and nothing running.
//
// So nothing here calls the manager's functions directly. Every case is one real
// child process, one real manifest over HTTPS, one real download, and one real
// component started from the tree the manager installed — then a probe of the URL
// the manager *printed*, which is the only evidence that counts: the fact says the
// old version is back, so the old version must answer on it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';

import { platformKey } from '../src/manifest.js';
import { loopbackTlsFixture } from './helpers/loopback-tls.js';
import { buildTarGz } from './helpers/tar-builder.js';

const ENTRY = 'dist-server/server/index.js';
const MANAGER_DIR = path.resolve(import.meta.dirname, '..');
const APP_VERSION = '3.0.2'; // stand-in for the shell's DEVANYWHERE_APP_VERSION

/**
 * The component under test: a real HTTP server that answers /health in the shape
 * `isOurComponent()` requires, recording its runtime fact the way the published
 * component does. The broken build exits before it ever listens.
 *
 * The install mode is read back from the environment rather than written as a
 * literal, because that is what the component does (`resolveInstallMode()`) and
 * because the host recognises its own component by that read-back — a stub that
 * answered `installMode: 'npm'` would be rehearsing a component the host is right
 * to refuse, and this file needs the restored version to be accepted.
 */
function componentEntry(version, { crash = false, exit3 = false } = {}) {
  if (crash) {
    return [
      "'use strict';",
      '// A broken release: dies before it ever binds a port.',
      'process.exit(1);',
      '',
    ].join('\n');
  }
  if (exit3) {
    return [
      "'use strict';",
      '// A component that defers: another instance already owns this machine.',
      '// It must read as adoption, not as a broken release.',
      'process.exit(3);',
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

function componentArchive(version, { crash = false, exit3 = false } = {}) {
  return buildTarGz([
    { name: 'package.json', body: JSON.stringify({ name: 'workbench', version, type: 'commonjs' }) },
    { name: ENTRY, body: componentEntry(version, { crash, exit3 }) },
  ]);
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

// --- the release channel, served the way the real one is -----------------------

/**
 * A manifest over HTTPS, artifacts over the same origin.
 *
 * HTTPS is not decoration: `manifest.js` uses `node:https` unconditionally, so a
 * loopback manifest server has to speak TLS for the child to get past the first
 * request. The certificate is generated at test time (`helpers/loopback-tls.js`)
 * — no static key ships in this repository — and the child is handed it through
 * `NODE_EXTRA_CA_CERTS`, which means the verification is the ordinary one — the
 * same request without that file fails with DEPTH_ZERO_SELF_SIGNED_CERT.
 *
 * `state.offer` is the version this "release channel" is publishing right now, so
 * one test can watch the manifest change under a machine that is already running.
 */
async function startReleaseChannel(state) {
  const fixture = await loopbackTlsFixture();
  const certFile = path.join(state.dir, 'loopback-ca.pem');
  fs.writeFileSync(certFile, fixture.cert, 'utf8');

  const server = https.createServer({ key: fixture.key, cert: fixture.cert }, (request, response) => {
    if (request.url === '/manifest.json') {
      const version = state.offer;
      const body = state.archives.get(version);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        schema: 1,
        components: {
          workbench: {
            version,
            artifacts: {
              [platformKey()]: {
                key: `/component-${version}.tar.gz`,
                sha256: createHash('sha256').update(body).digest('hex'),
                size: body.length,
              },
            },
          },
        },
      }));
      return;
    }
    const wanted = /^\/component-(.+)\.tar\.gz$/.exec(request.url ?? '');
    const body = wanted ? state.archives.get(wanted[1]) : null;
    if (!body) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-length': body.length, 'content-type': 'application/gzip' });
    response.end(body);
  });

  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { server, url: `https://127.0.0.1:${port}`, certFile };
}

/**
 * One invocation of the manager, exactly as the shell makes it: the bundled node,
 * the entry point, one command, `DEVANYWHERE_DATA_DIR` pointing at the machine's
 * data directory, and a fact on the last stdout line.
 */
async function runManager({ managerRoot, dataDir, certFile, command, extraEnv = {} }) {
  // HOME is pointed at a per-run temp dir: the manager's standalone→component
  // migration probe resolves ~/.devanywhere through it, and a test must never
  // see (still less unload agents from) the developer's real home.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-mgr-home-'));
  const child = spawn(process.execPath, [path.join(managerRoot, 'src', 'index.js'), command], {
    env: {
      ...process.env,
      HOME: home,
      DEVANYWHERE_APP_VERSION: APP_VERSION,
      DEVANYWHERE_DATA_DIR: dataDir,
      NODE_EXTRA_CA_CERTS: certFile,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on('exit', (status) => resolve(status)));

  const fact = stdout
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .pop();

  return { code, fact, stdout, stderr };
}

/**
 * A machine: its own data directory, and its own copy of the manager so the
 * runtime profile (the manifest URL) can point at this test's release channel
 * instead of the published one. The copy is of `src/` as it stands, so the code
 * under test is the code in the tree.
 */
function newMachine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-rollback-'));
  const managerRoot = path.join(dir, 'manager');
  fs.cpSync(path.join(MANAGER_DIR, 'src'), path.join(managerRoot, 'src'), { recursive: true });
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { dir, managerRoot, dataDir, entryFor: (version) => path.join(dataDir, 'components', version, ENTRY) };
}

function writeProfile(managerRoot, { manifestUrl, preferredPort }) {
  fs.writeFileSync(
    path.join(managerRoot, 'runtime-profile.json'),
    `${JSON.stringify({
      schema: 1,
      // The component list the manager reads (`src/components.js`). This fixture
      // keeps one component and marks it default, which is also what a real profile
      // ships — a second component is a product decision, not a test detail.
      components: [
        {
          name: 'workbench',
          default: true,
          manifestUrl,
          entry: ENTRY,
          preferredPort,
          keepVersions: 3,
        },
      ],
    }, null, 2)}\n`,
    'utf8',
  );
}

const context = { cleanup: [] };

// Steps are recorded in the order they must run: stop what is running, close the
// channel, then delete the machine. Stopping last would leave a component bound to
// a port after its files are gone.
after(async () => {
  for (const step of context.cleanup.splice(0)) {
    try {
      await step();
    } catch {
      // Cleanup is best effort: a leaked pid would outlive the test run, but a
      // swallowed error here must not turn a passing test red.
    }
  }
});

test('start: a release that dies on boot is replaced by the previous version, which answers /health', async () => {
  const machine = newMachine();
  const preferredPort = await freePort();
  const state = {
    dir: machine.dir,
    offer: '3.0.0',
    archives: new Map([
      ['3.0.0', componentArchive('3.0.0')],
      ['3.1.0', componentArchive('3.1.0', { crash: true })],
    ]),
  };
  const channel = await startReleaseChannel(state);
  writeProfile(machine.managerRoot, { manifestUrl: `${channel.url}/manifest.json`, preferredPort });

  context.cleanup.push(
    () => runManager({ ...machine, certFile: channel.certFile, command: 'stop' }),
    () => new Promise((resolve) => channel.server.close(resolve)),
    () => fs.rmSync(machine.dir, { recursive: true, force: true, maxRetries: 5 }),
  );
  const run = (command) => runManager({ managerRoot: machine.managerRoot, dataDir: machine.dataDir, certFile: channel.certFile, command });

  // A machine that is already in use: 3.0.0 was installed by the host, ran, and
  // was stopped when the user quit — which is the state every real upgrade starts
  // from, and the state in which the previous version has to be startable.
  const first = await run('start');
  assert.equal(first.code, 0, `the first launch must succeed; stderr was:\n${first.stderr}`);
  assert.equal(first.fact?.ok, true);
  assert.equal((await getHealth(first.fact.url)).version, '3.0.0');
  const stopped = await run('stop');
  assert.equal(stopped.fact?.stopped, true, `the component must be stopped before the upgrade; stderr was:\n${stopped.stderr}`);

  // The channel now publishes a release that dies before it listens.
  state.offer = '3.1.0';
  const second = await run('start');

  assert.equal(second.code, 0, `a restored launch is a successful launch; stderr was:\n${second.stderr}`);
  assert.equal(second.fact?.outcome, 'rolled-back', `the fact was: ${second.stdout.trim()}`);
  assert.equal(second.fact?.rollback?.version, '3.0.0', 'the previous version must be the one restored');
  assert.equal(second.fact?.version, '3.0.0', 'the top-level version must be what is running now');
  assert.equal(second.fact?.rollback?.failedVersion, '3.1.0');
  assert.equal(second.fact?.rollback?.url, second.fact?.url, 'the rollback URL must be the URL the shell will open');
  assert.equal(second.fact?.error?.code, 'COMPONENT_EXITED', `the root cause must survive the recovery; was: ${JSON.stringify(second.fact?.error)}`);
  assert.match(second.fact?.error?.message ?? '', /exited during startup/, 'the reason must travel with the fact, not only to stderr');
  assert.equal(second.fact?.autoLogin?.verdict, 'unsupported', 'the restored component must be asked about the ticket too');

  // The evidence that matters: the URL the manager printed answers, and it is the
  // version that works — not the one that just failed.
  const health = await getHealth(second.fact.url);
  assert.equal(health.status, 'ok');
  assert.equal(health.version, '3.0.0', 'the workbench the user gets must be the working release');

  // Nothing was retired on the way through: the running version cannot be the
  // victim of a rollback, and the broken tree is left for diagnosis.
  assert.ok(fs.existsSync(machine.entryFor('3.0.0')), 'the version in use must still be installed');
  assert.ok(fs.existsSync(machine.entryFor('3.1.0')), 'the broken release must still be on disk to be looked at');
});

test('start: a component that defers (exit 3) adopts the registry winner instead of rolling back', async () => {
  const machine = newMachine();
  const winnerPort = await freePort();
  const winnerId = 'registry-winner-0001';
  // The winner: a live server answering /health with the identity the
  // registry records — exactly what the component-side claim would have left.
  const winner = http.createServer((request, response) => {
    if (request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', instanceId: winnerId, installMode: 'component', version: '3.0.0' }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => winner.listen(winnerPort, '127.0.0.1', resolve));
  const registryPath = path.join(machine.dir, 'instance-registry.json');
  fs.writeFileSync(
    registryPath,
    JSON.stringify([{
      instanceId: winnerId,
      pid: process.pid,
      host: '127.0.0.1',
      port: winnerPort,
      installMode: 'component',
      supervisor: 'host',
      configDir: '/tmp/elsewhere',
      version: '3.0.0',
      claimedAt: new Date().toISOString(),
    }]),
  );
  const state = {
    dir: machine.dir,
    offer: '3.1.0',
    archives: new Map([['3.1.0', componentArchive('3.1.0', { exit3: true })]]),
  };
  const channel = await startReleaseChannel(state);
  writeProfile(machine.managerRoot, { manifestUrl: `${channel.url}/manifest.json`, preferredPort: await freePort() });

  context.cleanup.push(
    () => new Promise((resolve) => channel.server.close(resolve)),
    () => new Promise((resolve) => winner.close(resolve)),
    () => fs.rmSync(machine.dir, { recursive: true, force: true, maxRetries: 5 }),
  );

  const result = await runManager({
    managerRoot: machine.managerRoot,
    dataDir: machine.dataDir,
    certFile: channel.certFile,
    command: 'start',
    extraEnv: { DEVANYWHERE_INSTANCE_REGISTRY: registryPath },
  });

  assert.equal(result.code, 0, `adopting a live winner is a successful start; stderr was:\n${result.stderr}`);
  assert.equal(result.fact?.ok, true, `the fact was: ${result.stdout.trim()}`);
  assert.equal(result.fact?.adopted, true, 'the adopt must be marked, not silently read as reuse');
  assert.equal(result.fact?.started, false);
  assert.equal(result.fact?.reused, true, 'the watchdog reads reuse:true as "this host did not bring it back"');
  assert.equal(result.fact?.port, winnerPort);
  assert.equal(result.fact?.error, undefined, 'a healthy adopt must not carry a broken-release error');
  const health = await getHealth(result.fact.url);
  assert.equal(health.status, 'ok');
  assert.equal(health.instanceId, winnerId, 'the URL the host hands out must be the winner itself');
});

test('start: with no earlier version installed, the broken release is reported as itself', async () => {
  const machine = newMachine();
  const state = {
    dir: machine.dir,
    offer: '3.1.0',
    archives: new Map([['3.1.0', componentArchive('3.1.0', { crash: true })]]),
  };
  const channel = await startReleaseChannel(state);
  writeProfile(machine.managerRoot, { manifestUrl: `${channel.url}/manifest.json`, preferredPort: await freePort() });

  context.cleanup.push(
    () => new Promise((resolve) => channel.server.close(resolve)),
    () => fs.rmSync(machine.dir, { recursive: true, force: true, maxRetries: 5 }),
  );

  // A first install that is broken: there is nothing to roll back to, and the
  // honest answer is the failure itself. Inventing a generic error here would be
  // the same defect the recovery path exists to prevent, one level up.
  const result = await runManager({ managerRoot: machine.managerRoot, dataDir: machine.dataDir, certFile: channel.certFile, command: 'start' });

  assert.equal(result.code, 1, `a start with nothing to fall back to must fail; stdout was:\n${result.stdout}`);
  assert.equal(result.fact?.ok, false);
  assert.equal(result.fact?.error?.code, 'COMPONENT_EXITED', `the fact was: ${result.stdout.trim()}`);
  assert.match(result.fact?.error?.message ?? '', /exited during startup/);
  assert.ok(result.fact?.error?.hint, 'every failure the shell shows must carry a sentence a user can act on');

  // It was installed and it is on disk — the failure is activation, not download —
  // and nothing was left running or recorded.
  assert.ok(fs.existsSync(machine.entryFor('3.1.0')));
  assert.ok(!fs.existsSync(path.join(machine.dataDir, 'runtime-state.json')), 'no component is running, so nothing may be recorded as running');
});

test('update: with no earlier version installed, the broken release is reported as itself', async () => {
  // The other path into the same decision. `update` is the command the host calls
  // when a newer component is published; the branch it takes here — activation
  // failed, nothing to fall back to — has to answer exactly the way `start` does,
  // because a caller that receives a *different* shape of failure from the two
  // paths will handle one of them wrongly.
  const machine = newMachine();
  const state = {
    dir: machine.dir,
    offer: '3.1.0',
    archives: new Map([['3.1.0', componentArchive('3.1.0', { crash: true })]]),
  };
  const channel = await startReleaseChannel(state);
  writeProfile(machine.managerRoot, { manifestUrl: `${channel.url}/manifest.json`, preferredPort: await freePort() });

  context.cleanup.push(
    () => new Promise((resolve) => channel.server.close(resolve)),
    () => fs.rmSync(machine.dir, { recursive: true, force: true, maxRetries: 5 }),
  );

  const result = await runManager({ managerRoot: machine.managerRoot, dataDir: machine.dataDir, certFile: channel.certFile, command: 'update' });

  assert.equal(result.code, 0, `a failed update is a fact, not a crash; stderr was:\n${result.stderr}`);
  assert.equal(result.fact?.outcome, 'activation-failed', `the fact was: ${result.stdout.trim()}`);
  assert.equal(result.fact?.fallback, null, 'there is no fallback, and the fact must say so rather than offering one');
  assert.equal(result.fact?.error?.code, 'COMPONENT_EXITED', 'the cause must survive intact');
  assert.ok(fs.existsSync(machine.entryFor('3.1.0')), 'the tree stays on disk for diagnosis, as with start');
});

test('start: when the previous version cannot be started either, both failures are reported', async () => {
  // The worst case, and the one a "roll back and it will be fine" story hides: the
  // newest release is broken *and* the version on disk behind it does not start.
  // There is nothing the host can do, so what it must not do is report only one of
  // the two failures — the second one is the reason the user has no workbench.
  const machine = newMachine();
  const state = {
    dir: machine.dir,
    offer: '3.0.0',
    archives: new Map([
      ['3.0.0', componentArchive('3.0.0')],
      ['3.1.0', componentArchive('3.1.0', { crash: true })],
    ]),
  };
  const channel = await startReleaseChannel(state);
  writeProfile(machine.managerRoot, { manifestUrl: `${channel.url}/manifest.json`, preferredPort: await freePort() });

  context.cleanup.push(
    () => runManager({ ...machine, certFile: channel.certFile, command: 'stop' }),
    () => new Promise((resolve) => channel.server.close(resolve)),
    () => fs.rmSync(machine.dir, { recursive: true, force: true, maxRetries: 5 }),
  );
  const run = (command) => runManager({ managerRoot: machine.managerRoot, dataDir: machine.dataDir, certFile: channel.certFile, command });

  const first = await run('start');
  assert.equal((await getHealth(first.fact.url)).version, '3.0.0');
  await run('stop');

  // The installed 3.0.0 stops being runnable — a corrupt tree, a half-restored
  // backup, the things that happen to machines. It is still *installed* (marker
  // and entry are both there), which is exactly what makes this the interesting
  // case: the rollback target is found, and then refuses to start.
  fs.writeFileSync(machine.entryFor('3.0.0'), 'process.exit(1);\n');

  state.offer = '3.1.0';
  const result = await run('start');

  assert.equal(result.code, 1, `with no working version there is nothing to report but failure; stdout was:\n${result.stdout}`);
  assert.equal(result.fact?.ok, false);
  assert.equal(result.fact?.error?.code, 'COMPONENT_EXITED', 'the root cause keeps its code');
  assert.match(result.fact?.error?.message ?? '', /exited during startup/);
  assert.match(
    result.fact?.error?.hint ?? '',
    /3\.0\.0 could not be started either/,
    'the hint must name the second failure too — otherwise the report points at a release that is not the reason the user is stuck',
  );
  assert.ok(!fs.existsSync(path.join(machine.dataDir, 'runtime-state.json')), 'nothing is running, so nothing may be recorded as running');
});
