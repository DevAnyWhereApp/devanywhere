// Manifest dual-channel tests: the manifest fetch degrades to a fallback
// channel derived from an operator-injected rule table (DVA_COS_FALLBACK_RULES,
// `{hostSuffix, targetPrefix}`) — so a machine whose network cannot reach the
// primary manifest host still gets the document through the operator's proxy.
// The public form ships an empty table; these tests inject fake rules for a
// placeholder host, exactly the way an operator would.
//
// The property under test: a failed primary manifest fetch degrades to the
// configured fallback derived from the same URL; both channels serve the
// identical document contract.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cosFallbackUrl } from '../src/install.js';
import { resolveArtifact } from '../src/manifest.js';

const PRIMARY = 'https://downloads.example.com/desktop/components/manifest-beta.json';
const FALLBACK = 'https://mirror.example.com/mirror/desktop/components/manifest-beta.json';
const FAKE_RULES = JSON.stringify([
  { hostSuffix: 'downloads.example.com', targetPrefix: 'https://mirror.example.com/mirror' },
]);

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return Promise.resolve().then(fn).finally(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

function manifest() {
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
      },
    },
  };
}

test('derives the fallback channel from the injected rule table', async () => {
  await withEnv('DVA_COS_FALLBACK_RULES', undefined, () => {
    assert.equal(cosFallbackUrl(PRIMARY), null, 'no rules → no fallback: the public form ships no private channel');
  });
  await withEnv('DVA_COS_FALLBACK_RULES', FAKE_RULES, () => {
    assert.equal(cosFallbackUrl(PRIMARY), FALLBACK);
  });
});

test('resolves the manifest via the fallback channel when the primary fetch fails', async () => {
  await withEnv('DVA_COS_FALLBACK_RULES', FAKE_RULES, async () => {
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      if (calls.length === 1) throw new Error('read ECONNRESET');
      return JSON.stringify(manifest());
    };

    const artifact = await resolveArtifact({
      manifestUrl: PRIMARY,
      appVersion: '3.1.0',
      platform: 'darwin',
      arch: 'arm64',
      fetch,
    });

    assert.equal(artifact.version, '3.0.0');
    assert.deepEqual(calls, [PRIMARY, FALLBACK]);
  });
});

test('fails loudly when both manifest channels fail', async () => {
  await withEnv('DVA_COS_FALLBACK_RULES', FAKE_RULES, async () => {
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      throw new Error('read ECONNRESET');
    };

    await assert.rejects(
      () => resolveArtifact({
        manifestUrl: PRIMARY,
        appVersion: '3.1.0',
        platform: 'darwin',
        arch: 'arm64',
        fetch,
      }),
      (error) => error.code === 'MANIFEST_UNREACHABLE',
    );
    assert.equal(calls.length, 2);
  });
});
