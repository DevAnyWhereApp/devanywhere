// Host-side reader for the machine-level instance registry
// (devanywhere-ui docs/instance-registry.md, treaty C1).
//
// When the component this host spawned exits with EXIT_ADOPT_EXISTING, the
// manager adopts the registry's live winner instead of rolling back a release
// that is not broken. Liveness is identity-based — pid alive AND /health
// echoing the registry entry's instanceId AND installMode 'component' — so
// pid reuse and port squatters both read as "no winner".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { EXIT_ADOPT_EXISTING, readLiveWinner } from '../src/instance-registry.js';

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function startHealthServer({ instanceId, installMode = 'component' } = {}) {
  const server = http.createServer((request, response) => {
    if (request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', instanceId, installMode }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function registryFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-host-registry-'));
  return path.join(dir, 'instance-registry.json');
}

const cleanup = [];
after(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

function entry(overrides = {}) {
  return {
    instanceId: 'winner-id',
    pid: process.pid, // this test process is definitely alive
    host: '127.0.0.1',
    port: 1,
    installMode: 'component',
    supervisor: 'host',
    configDir: '/tmp/nowhere',
    version: '3.38.2',
    claimedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('EXIT_ADOPT_EXISTING stays in step with the component side', () => {
  assert.equal(EXIT_ADOPT_EXISTING, 3);
});

test('a live identity match is adopted', async () => {
  const { server, port } = await startHealthServer({ instanceId: 'winner-id' });
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  const registryPath = registryFile();
  fs.writeFileSync(registryPath, JSON.stringify([entry({ port })]));

  const winner = await readLiveWinner({ registryPath });
  assert.equal(winner?.instanceId, 'winner-id');
  assert.equal(winner?.port, port);
});

test('an instanceId mismatch reads as no winner (pid reuse cannot fake aliveness)', async () => {
  const { server, port } = await startHealthServer({ instanceId: 'someone-else' });
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  const registryPath = registryFile();
  fs.writeFileSync(registryPath, JSON.stringify([entry({ port })]));

  assert.equal(await readLiveWinner({ registryPath }), null);
});

test('a non-component install mode is not adopted', async () => {
  const { server, port } = await startHealthServer({ instanceId: 'winner-id', installMode: 'npm' });
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  const registryPath = registryFile();
  fs.writeFileSync(registryPath, JSON.stringify([entry({ port })]));

  assert.equal(await readLiveWinner({ registryPath }), null);
});

test('a dead pid reads as no winner', async () => {
  const registryPath = registryFile();
  fs.writeFileSync(registryPath, JSON.stringify([entry({ pid: 999999, port: 1 })]));

  assert.equal(await readLiveWinner({ registryPath }), null);
});

test('a missing or corrupted registry reads as no winner', async () => {
  assert.equal(await readLiveWinner({ registryPath: registryFile() }), null);
  const corrupted = registryFile();
  fs.writeFileSync(corrupted, '{{{not-json');
  assert.equal(await readLiveWinner({ registryPath: corrupted }), null);
});

test('only the live identity survives a multi-entry sweep', async () => {
  const { server, port } = await startHealthServer({ instanceId: 'winner-id' });
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  const registryPath = registryFile();
  fs.writeFileSync(
    registryPath,
    JSON.stringify([
      entry({ instanceId: 'dead', pid: 999999, port: 1 }),
      entry({ instanceId: 'winner-id', port }),
    ]),
  );

  const winner = await readLiveWinner({ registryPath });
  assert.equal(winner?.instanceId, 'winner-id');
});
