// Manifest tests: the manifest is the contract between the publisher and every
// installed app, so the failure modes worth testing are the ones where a bad
// manifest could silently produce a broken install rather than a clear refusal.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareVersions, platformKey, resolveArtifact } from '../src/manifest.js';

const MANIFEST_URL = 'https://example.invalid/manifest-beta.json';

function manifest(overrides = {}) {
  return {
    schema: 1,
    components: {
      workbench: {
        version: '3.0.0',
        artifacts: {
          'mac-arm64': {
            key: 'https://cdn.invalid/wb/3.0.0/mac-arm64.tar.gz',
            sha256: 'a'.repeat(64),
            size: 1234,
            minAppVersion: '3.0.0',
          },
        },
        ...overrides,
      },
    },
  };
}

const fetchOk = (body) => async () => JSON.stringify(body);

test('resolves the artifact for the requested platform', async () => {
  const artifact = await resolveArtifact({
    manifestUrl: MANIFEST_URL,
    appVersion: '3.1.0',
    platform: 'darwin',
    arch: 'arm64',
    fetch: fetchOk(manifest()),
  });

  assert.equal(artifact.version, '3.0.0');
  assert.equal(artifact.platformKey, 'mac-arm64');
  assert.equal(artifact.url, 'https://cdn.invalid/wb/3.0.0/mac-arm64.tar.gz');
  assert.equal(artifact.size, 1234);
});

test('maps process platform names to manifest platform keys', () => {
  assert.equal(platformKey('darwin', 'arm64'), 'mac-arm64');
  assert.equal(platformKey('darwin', 'x64'), 'mac-x64');
  assert.equal(platformKey('win32', 'x64'), 'win-x64');
  assert.equal(platformKey('win32', 'arm64'), 'win-arm64');
  assert.equal(platformKey('linux', 'x64'), 'linux-x64');
  assert.equal(platformKey('linux', 'arm64'), 'linux-arm64');
});

test('treats an artifact without a digest as ABSENT, not as installable', async () => {
  const body = manifest();
  delete body.components.workbench.artifacts['mac-arm64'].sha256;

  await assert.rejects(
    () =>
      resolveArtifact({
        manifestUrl: MANIFEST_URL,
        appVersion: '3.1.0',
        platform: 'darwin',
        arch: 'arm64',
        fetch: fetchOk(body),
      }),
    (error) => error.code === 'NO_ARTIFACT_FOR_PLATFORM',
    'installing unverified bytes would defeat publishing a digest at all',
  );
});

test('treats an artifact without a key as absent', async () => {
  const body = manifest();
  delete body.components.workbench.artifacts['mac-arm64'].key;

  await assert.rejects(
    () =>
      resolveArtifact({
        manifestUrl: MANIFEST_URL,
        appVersion: '3.1.0',
        platform: 'darwin',
        arch: 'arm64',
        fetch: fetchOk(body),
      }),
    (error) => error.code === 'NO_ARTIFACT_FOR_PLATFORM',
  );
});

test('refuses an artifact whose minAppVersion exceeds this app', async () => {
  const body = manifest();
  body.components.workbench.artifacts['mac-arm64'].minAppVersion = '4.0.0';

  await assert.rejects(
    () =>
      resolveArtifact({
        manifestUrl: MANIFEST_URL,
        appVersion: '3.1.0',
        platform: 'darwin',
        arch: 'arm64',
        fetch: fetchOk(body),
      }),
    (error) => error.code === 'COMPONENT_REQUIRES_NEWER_APP',
  );
});

test('allows an artifact whose minAppVersion this app meets exactly', async () => {
  const body = manifest();
  body.components.workbench.artifacts['mac-arm64'].minAppVersion = '3.1.0';

  const artifact = await resolveArtifact({
    manifestUrl: MANIFEST_URL,
    appVersion: '3.1.0',
    platform: 'darwin',
    arch: 'arm64',
    fetch: fetchOk(body),
  });

  assert.equal(artifact.version, '3.0.0');
});

test('reports a platform with no published build as a named state, not a crash', async () => {
  await assert.rejects(
    () =>
      resolveArtifact({
        manifestUrl: MANIFEST_URL,
        appVersion: '3.1.0',
        platform: 'linux',
        arch: 'arm64',
        fetch: fetchOk(manifest()),
      }),
    (error) => error.code === 'NO_ARTIFACT_FOR_PLATFORM',
    'the six-platform matrix is not complete yet; this must be a clear message',
  );
});

test('rejects an unsupported manifest schema', async () => {
  const body = manifest();
  body.schema = 99;

  await assert.rejects(
    () =>
      resolveArtifact({
        manifestUrl: MANIFEST_URL,
        appVersion: '3.1.0',
        platform: 'darwin',
        arch: 'arm64',
        fetch: fetchOk(body),
      }),
    (error) => error.code === 'MANIFEST_SCHEMA_UNSUPPORTED',
  );
});

test('reports malformed JSON as a named error', async () => {
  await assert.rejects(
    () =>
      resolveArtifact({
        manifestUrl: MANIFEST_URL,
        appVersion: '3.1.0',
        platform: 'darwin',
        arch: 'arm64',
        fetch: async () => 'not json at all',
      }),
    (error) => error.code === 'MANIFEST_MALFORMED',
  );
});

test('resolves a relative key against the manifest URL', async () => {
  const body = manifest();
  body.components.workbench.artifacts['mac-arm64'].key = 'workbench/3.0.0/mac-arm64.tar.gz';

  const artifact = await resolveArtifact({
    manifestUrl: 'https://example.invalid/download/manifest-beta.json',
    appVersion: '3.1.0',
    platform: 'darwin',
    arch: 'arm64',
    fetch: fetchOk(body),
  });

  assert.equal(artifact.url, 'https://example.invalid/download/workbench/3.0.0/mac-arm64.tar.gz');
});

test('compares dotted versions numerically, not as strings', () => {
  assert.equal(compareVersions('3.10.0', '3.9.0'), 1, 'string compare would say 3.10 < 3.9');
  assert.equal(compareVersions('3.0.0', '3.0.0'), 0);
  assert.equal(compareVersions('3.0.0', '3.0.1'), -1);
  assert.equal(compareVersions('3.0', '3.0.0'), 0, 'a shorter version is not automatically older');
  assert.equal(compareVersions('4.0.0', '3.99.99'), 1);
});

test('engine 清单（通道对齐形状）解析出本机构件——与 workbench 同一份解析器', async () => {
  const engineManifest = {
    schema: 1,
    channel: 'stable',
    generatedAt: '2026-11-01T00:00:00Z',
    components: {
      engine: {
        version: '0.9.20',
        artifacts: {
          'mac-arm64': {
            key: 'https://updates.example.com/desktop/components/engine/0.9.20/mac-arm64.tar.gz',
            sha256: 'ab12cd34',
          },
        },
      },
    },
  };
  const artifact = await resolveArtifact({
    manifestUrl: 'https://example.invalid/desktop/components/engine/manifest.json',
    appVersion: '2.0.0-beta.1',
    platform: 'darwin',
    arch: 'arm64',
    componentName: 'engine',
    fetch: async () => JSON.stringify(engineManifest),
  });
  assert.equal(artifact.version, '0.9.20');
  assert.equal(artifact.url, 'https://updates.example.com/desktop/components/engine/0.9.20/mac-arm64.tar.gz');
  assert.equal(artifact.sha256, 'ab12cd34');
});

test('engine 清单缺本机平台腿 = 缺席不装（不得静默装错平台）', async () => {
  const engineManifest = { schema: 1, components: { engine: { version: '0.9.20', artifacts: {} } } };
  await assert.rejects(
    resolveArtifact({
      manifestUrl: 'https://example.invalid/engine.json',
      appVersion: '2.0.0-beta.1',
      platform: 'win32',
      arch: 'x64',
      componentName: 'engine',
      fetch: async () => JSON.stringify(engineManifest),
    }),
    (error) => error.code === 'NO_ARTIFACT_FOR_PLATFORM',
  );
});

test('manifestUrl 缺失（公开形态占位空串）→ NO_MANIFEST_URL 人话错：指名该组件的环境注入变量', async () => {
  await assert.rejects(
    resolveArtifact({
      manifestUrl: '',
      appVersion: '2.0.0-beta.1',
      componentName: 'workbench',
      fetch: async () => { throw new Error('fetch must not run without a manifest URL'); },
    }),
    (error) => error.code === 'NO_MANIFEST_URL'
      && error.message.includes('DVA_COMPONENT_MANIFEST_URL_WORKBENCH')
      && error.hint.includes('DVA_COMPONENT_MANIFEST_URL_WORKBENCH'),
  );
});
