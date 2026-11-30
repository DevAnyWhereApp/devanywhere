// Ensure-with-degradation tests: "先活后新" — a resident host whose network
// cannot fetch the newest component must still bring up the version already on
// disk instead of dying with a workbench-less desktop. The fresh version is the
// goal; the installed version is the floor.
//
// The property under test: a failed download of the resolved version degrades
// to the newest fully-installed version (and says so); when nothing is
// installed, failure stays loud.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { ensureComponent } from '../src/ensure.js';
import { installArtifact, isInstalled } from '../src/install.js';
import { resolvePaths } from '../src/paths.js';
import { buildTarGz } from './helpers/tar-builder.js';

const ENTRY = 'dist-server/server/index.js';
const CONF = {
  componentManifestUrl: 'https://example.invalid/manifest.json',
  componentName: 'workbench',
  entry: ENTRY,
};

function tempPaths() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-ensure-'));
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

function serve(buffer) {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': buffer.length });
    response.end(buffer);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/component.tar.gz` }));
  });
}

/** A port that refuses connections — a download that cannot start at all. */
async function deadUrl() {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/component.tar.gz`;
  await new Promise((resolve) => server.close(resolve));
  return url;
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

const fetchJson = (body) => async () => JSON.stringify(body);

test('installs the resolved version when the download works', async () => {
  const paths = tempPaths();
  const archive = componentArchive('3.0.0');
  const { server, url } = await serve(archive);

  try {
    const ensured = await ensureComponent({
      paths,
      conf: CONF,
      appVersion: '2.0.0',
      platform: 'darwin',
      arch: 'arm64',
      fetch: fetchJson(manifestFor('3.0.0', url, archive)),
    });
    assert.equal(ensured.version, '3.0.0');
    assert.equal(ensured.degraded ?? false, false);
    assert.ok(isInstalled(paths, '3.0.0', ENTRY));
  } finally {
    server.close();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  }
});

test('degrades to the installed version when the newer one cannot be downloaded', async () => {
  const paths = tempPaths();
  const archive = componentArchive('1.0.0');
  const { server, url } = await serve(archive);

  // A real installed 1.0.0 — the floor.
  await installArtifact({
    paths,
    artifact: { version: '1.0.0', platformKey: 'mac-arm64', url, sha256: createHash('sha256').update(archive).digest('hex'), size: archive.length },
    entryRelative: ENTRY,
    lockDir: path.join(paths.componentsDir, 'lock'),
  });
  server.close();

  const dead = await deadUrl();
  const ensured = await ensureComponent({
    paths,
    conf: CONF,
    appVersion: '2.0.0',
    platform: 'darwin',
    arch: 'arm64',
    fetch: fetchJson(manifestFor('2.0.0', dead, archive)),
  });

  assert.equal(ensured.degraded, true);
  assert.equal(ensured.version, '1.0.0');
  assert.equal(ensured.wanted, '2.0.0');
  assert.ok(fs.existsSync(ensured.entry), 'the degraded entry must exist on disk');
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
});

test('fails when nothing is installed and the download dies', async () => {
  const paths = tempPaths();
  const dead = await deadUrl();
  const archive = componentArchive('2.0.0');

  await assert.rejects(
    () => ensureComponent({
      paths,
      conf: CONF,
      appVersion: '2.0.0',
      platform: 'darwin',
      arch: 'arm64',
      fetch: fetchJson(manifestFor('2.0.0', dead, archive)),
    }),
    (error) => error.code === 'DOWNLOAD_FAILED',
  );
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
});
