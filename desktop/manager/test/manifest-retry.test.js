// Boot-resilience tests: a login-item host starts before DNS is ready, so the
// manifest fetch can fail with ENOTFOUND on the very first attempt and the old
// manager died there (2026-11-03 重启实录：两机 MANIFEST_UNREACHABLE / 无 fact）。
//
// The property under test: transient resolve failures are retried, and a
// persistently unreachable manifest degrades to the newest installed version
// ("先活后新" covers the resolve phase too) — only a machine with nothing
// installed stays down, loudly.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { ensureComponent } from '../src/ensure.js';
import { installArtifact } from '../src/install.js';
import { resolvePaths } from '../src/paths.js';
import { buildTarGz } from './helpers/tar-builder.js';

const ENTRY = 'dist-server/server/index.js';
const CONF = {
  componentManifestUrl: 'https://example.invalid/manifest.json',
  componentName: 'workbench',
  entry: ENTRY,
};

function tempPaths() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-boot-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });
  fs.mkdirSync(paths.componentsDir, { recursive: true });
  fs.mkdirSync(paths.downloadsDir, { recursive: true });
  return paths;
}

function componentArchive(version) {
  return buildTarGz([
    { name: 'package.json', body: JSON.stringify({ name: 'workbench', version }) },
    { name: ENTRY, body: 'console.log("component");' },
  ]);
}

function manifestFor(version, url, buffer) {
  return {
    schema: 1,
    components: {
      workbench: {
        version,
        artifacts: {
          'mac-arm64': {
            key: url,
            sha256: createHash('sha256').update(buffer).digest('hex'),
            size: buffer.length,
            minAppVersion: '0.0.1',
          },
        },
      },
    },
  };
}

test('retries the manifest fetch when the network is not ready yet', async () => {
  const paths = tempPaths();
  const archive = componentArchive('3.0.0');
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': archive.length });
    response.end(archive);
  });
  const url = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/c.tar.gz`)));

  let calls = 0;
  const fetch = async () => {
    calls += 1;
    if (calls < 3) throw new Error('getaddrinfo ENOTFOUND updates.example.com');
    return JSON.stringify(manifestFor('3.0.0', url, archive));
  };

  const ensured = await ensureComponent({
    paths, conf: CONF, appVersion: '2.0.0',
    platform: 'darwin', arch: 'arm64', fetch,
    retryDelaysMs: [10, 10],
  });

  assert.equal(ensured.version, '3.0.0');
  assert.equal(ensured.degraded ?? false, false);
  assert.ok(calls >= 3, `expected retries, saw ${calls} call(s)`);
  server.close();
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
});

test('degrades to the installed version when the manifest stays unreachable', async () => {
  const paths = tempPaths();
  const archive = componentArchive('1.0.0');
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': archive.length });
    response.end(archive);
  });
  const url = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/c.tar.gz`)));

  // A real installed 1.0.0 — the floor.
  await installArtifact({
    paths,
    artifact: { version: '1.0.0', platformKey: 'mac-arm64', url, sha256: createHash('sha256').update(archive).digest('hex'), size: archive.length },
    entryRelative: ENTRY,
    lockDir: path.join(paths.componentsDir, 'lock'),
  });
  server.close();

  const fetch = async () => { throw new Error('getaddrinfo ENOTFOUND updates.example.com'); };
  const ensured = await ensureComponent({
    paths, conf: CONF, appVersion: '2.0.0',
    platform: 'darwin', arch: 'arm64', fetch,
    retryDelaysMs: [10, 10],
  });

  assert.equal(ensured.degraded, true);
  assert.equal(ensured.version, '1.0.0');
  assert.ok(fs.existsSync(ensured.entry), 'the degraded entry must exist on disk');
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
});

test('fails loudly when the manifest is unreachable and nothing is installed', async () => {
  const paths = tempPaths();
  const fetch = async () => { throw new Error('getaddrinfo ENOTFOUND updates.example.com'); };

  await assert.rejects(
    () => ensureComponent({
      paths, conf: CONF, appVersion: '2.0.0',
      platform: 'darwin', arch: 'arm64', fetch,
      retryDelaysMs: [10],
    }),
    (error) => error.code === 'MANIFEST_UNREACHABLE' || error.message.includes('ENOTFOUND'),
  );
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
});
