// "Is a newer component published?" has three answers, and the third one is the
// reason this command returns a value instead of a boolean: when the manifest
// cannot be read, nobody knows — and a check that reported "up to date" there would
// be telling the user something it never found out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { checkForUpdate } from '../src/check.js';
import { resolvePaths } from '../src/paths.js';

const ENTRY = 'dist-server/server/index.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dva-check-'));
}

function pathsWithInstalls(versions) {
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: tempDir() });
  fs.mkdirSync(paths.componentsDir, { recursive: true });
  for (const version of versions) {
    const dir = path.join(paths.componentsDir, version);
    fs.mkdirSync(path.join(dir, path.dirname(ENTRY)), { recursive: true });
    fs.writeFileSync(path.join(dir, ENTRY), '// component');
    fs.writeFileSync(path.join(dir, '.installed.json'), JSON.stringify({ version, entry: ENTRY }));
  }
  return paths;
}

const conf = {
  componentName: 'workbench',
  entry: ENTRY,
  componentManifestUrl: 'https://example.invalid/manifest.json',
};

const artifact = (version) => async () => ({
  version,
  platformKey: 'linux-x64',
  url: `https://example.invalid/${version}.tar.gz`,
  sha256: 'a'.repeat(64),
  size: 1,
});

test('reports an available version when the channel advertises something newer', async () => {
  const paths = pathsWithInstalls(['3.0.0']);

  const fact = await checkForUpdate({ paths, conf, appVersion: '3.0.0', resolveArtifactFn: artifact('3.0.1') });

  assert.equal(fact.ok, true);
  assert.equal(fact.command, 'check');
  assert.equal(fact.outcome, 'available');
  assert.equal(fact.currentVersion, '3.0.0');
  assert.equal(fact.availableVersion, '3.0.1');
  assert.equal(fact.alreadyInstalled, false);
  // A check changes nothing: no install, no process, no state file.
  assert.deepEqual(fs.readdirSync(paths.componentsDir), ['3.0.0']);
});

test('reports up to date when the channel advertises what is installed', async () => {
  const paths = pathsWithInstalls(['3.0.1']);

  const fact = await checkForUpdate({ paths, conf, appVersion: '3.0.0', resolveArtifactFn: artifact('3.0.1') });

  assert.equal(fact.outcome, 'up-to-date');
  assert.equal(fact.currentVersion, '3.0.1');
  assert.equal(fact.alreadyInstalled, true);
});

test('reports unknown when the manifest cannot be read, never "up to date"', async () => {
  const paths = pathsWithInstalls(['3.0.0']);

  const fact = await checkForUpdate({
    paths,
    conf,
    appVersion: '3.0.0',
    resolveArtifactFn: async () => {
      throw new Error('MANIFEST_UNREACHABLE: no route to host');
    },
  });

  assert.equal(fact.ok, true);
  assert.equal(fact.outcome, 'unknown');
  assert.equal(fact.availableVersion, null);
  // The reason is the host's usual error fact, so a caller shows a code and a
  // sentence rather than a raw exception string.
  assert.equal(fact.reason.code, 'CHECK_FAILED');
  assert.match(fact.reason.message, /MANIFEST_UNREACHABLE/);
});

test('answers "available" on a machine with nothing installed', async () => {
  const paths = pathsWithInstalls([]);

  const fact = await checkForUpdate({ paths, conf, appVersion: '3.0.0', resolveArtifactFn: artifact('3.0.1') });

  assert.equal(fact.outcome, 'available');
  assert.equal(fact.currentVersion, null);
});
