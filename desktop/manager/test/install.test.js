// Installation tests: the property under test is that a failure leaves the machine
// exactly as it was. An install that half-succeeds is worse than one that fails,
// because it presents as a working component that breaks at first use — the most
// expensive failure to diagnose from a user report.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { installArtifact, isInstalled, installedEntryPath, sha256File } from '../src/install.js';
import { resolvePaths } from '../src/paths.js';
import { buildTarGz } from './helpers/tar-builder.js';

const ENTRY = 'dist-server/server/index.js';

/** A component archive shaped like the real one. */
function componentArchive() {
  return buildTarGz([
    { name: 'package.json', body: JSON.stringify({ name: 'workbench', version: '3.0.0' }) },
    { name: ENTRY, body: 'console.log("component");' },
    { name: 'node_modules/dep/index.js', body: 'module.exports = 1;' },
  ]);
}

function tempPaths() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-install-'));
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.componentsDir, { recursive: true });
  fs.mkdirSync(paths.downloadsDir, { recursive: true });
  return paths;
}

/** Serve bytes over loopback so the download path is exercised for real. */
function serve(buffer, { failWith = null } = {}) {
  const server = http.createServer((request, response) => {
    if (failWith) {
      response.writeHead(failWith);
      response.end('nope');
      return;
    }
    response.writeHead(200, { 'content-length': buffer.length });
    response.end(buffer);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function artifactFor(port, buffer, overrides = {}) {
  return {
    version: '3.0.0',
    platformKey: 'mac-arm64',
    url: `http://127.0.0.1:${port}/component.tar.gz`,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    size: buffer.length,
    ...overrides,
  };
}

test('installs a component and records an install marker', async () => {
  const paths = tempPaths();
  const archive = componentArchive();
  const { server, port } = await serve(archive);

  try {
    const result = await installArtifact({
      paths,
      artifact: artifactFor(port, archive),
      entryRelative: ENTRY,
      lockDir: path.join(paths.componentsDir, 'lock'),
    });

    assert.equal(result.version, '3.0.0');
    assert.ok(fs.existsSync(result.entry));
    assert.ok(isInstalled(paths, '3.0.0', ENTRY));

    const marker = JSON.parse(fs.readFileSync(path.join(result.dir, '.installed.json'), 'utf8'));
    assert.equal(marker.version, '3.0.0');
    assert.equal(marker.entry, ENTRY);
  } finally {
    server.close();
  }
});

test('a checksum mismatch installs NOTHING', async () => {
  const paths = tempPaths();
  const archive = componentArchive();
  const { server, port } = await serve(archive);

  try {
    await assert.rejects(
      () =>
        installArtifact({
          paths,
          artifact: artifactFor(port, archive, { sha256: 'b'.repeat(64) }),
          entryRelative: ENTRY,
          lockDir: path.join(paths.componentsDir, 'lock'),
        }),
      (error) => error.code === 'CHECKSUM_MISMATCH',
    );

    assert.ok(!fs.existsSync(path.join(paths.componentsDir, '3.0.0')), 'no version directory should exist');
    assert.ok(!isInstalled(paths, '3.0.0', ENTRY));
  } finally {
    server.close();
  }
});

test('an archive missing its entry point installs NOTHING', async () => {
  const paths = tempPaths();
  const archive = buildTarGz([{ name: 'package.json', body: '{}' }]);
  const { server, port } = await serve(archive);

  try {
    await assert.rejects(
      () =>
        installArtifact({
          paths,
          artifact: artifactFor(port, archive),
          entryRelative: ENTRY,
          lockDir: path.join(paths.componentsDir, 'lock'),
        }),
      (error) => error.code === 'ENTRY_POINT_MISSING',
    );

    assert.ok(!fs.existsSync(path.join(paths.componentsDir, '3.0.0')));
  } finally {
    server.close();
  }
});

test('an HTTP error is reported as a named failure', async () => {
  const paths = tempPaths();
  const { server, port } = await serve(Buffer.alloc(0), { failWith: 503 });

  try {
    await assert.rejects(
      () =>
        installArtifact({
          paths,
          artifact: artifactFor(port, componentArchive()),
          entryRelative: ENTRY,
          lockDir: path.join(paths.componentsDir, 'lock'),
        }),
      (error) => error.code === 'DOWNLOAD_HTTP_ERROR',
    );
  } finally {
    server.close();
  }
});

test('leaves no scratch directories behind, on success or failure', async () => {
  const paths = tempPaths();
  const archive = componentArchive();
  const { server, port } = await serve(archive);

  try {
    await installArtifact({
      paths,
      artifact: artifactFor(port, archive),
      entryRelative: ENTRY,
      lockDir: path.join(paths.componentsDir, 'lock'),
    });
    await assert.rejects(() =>
      installArtifact({
        paths,
        artifact: artifactFor(port, archive, { sha256: 'c'.repeat(64) }),
        entryRelative: ENTRY,
        lockDir: path.join(paths.componentsDir, 'lock'),
      }),
    );

    assert.deepEqual(
      fs.readdirSync(paths.downloadsDir),
      [],
      'a failed run must not accumulate scratch space on a resident app',
    );
  } finally {
    server.close();
  }
});

test('reinstalling a version replaces it atomically rather than merging', async () => {
  const paths = tempPaths();
  const { server, port } = await serve(componentArchive());

  try {
    await installArtifact({
      paths,
      artifact: artifactFor(port, componentArchive()),
      entryRelative: ENTRY,
      lockDir: path.join(paths.componentsDir, 'lock'),
    });

    const target = path.join(paths.componentsDir, '3.0.0');
    fs.writeFileSync(path.join(target, 'leftover.txt'), 'from the old install');

    const second = buildTarGz([
      { name: ENTRY, body: 'console.log("v2");' },
      { name: 'package.json', body: '{}' },
    ]);
    const { server: server2, port: port2 } = await serve(second);
    try {
      await installArtifact({
        paths,
        artifact: artifactFor(port2, second),
        entryRelative: ENTRY,
        lockDir: path.join(paths.componentsDir, 'lock'),
      });

      assert.ok(!fs.existsSync(path.join(target, 'leftover.txt')), 'a stale file would shadow the new version');
      assert.match(fs.readFileSync(installedEntryPath(paths, '3.0.0', ENTRY), 'utf8'), /v2/);
    } finally {
      server2.close();
    }
  } finally {
    server.close();
  }
});

test('sha256File hashes the bytes on disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-hash-'));
  const file = path.join(dir, 'x.bin');
  fs.writeFileSync(file, 'hello');

  assert.equal(
    await sha256File(file),
    createHash('sha256').update('hello').digest('hex'),
  );
});
