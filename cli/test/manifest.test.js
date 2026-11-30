import { test } from 'node:test';
import assert from 'node:assert/strict';

import { validateManifest } from '../lib/manifest.js';

const GOOD = {
  cliVersion: '0.1.0',
  p2pNet: { version: '0.5.3', url: 'https://cos.example/p2p-net-0.5.3.tgz', sha256: 'a'.repeat(64) },
  devui: { version: '3.37.4', url: 'https://cos.example/devui-3.37.4.tgz', sha256: 'b'.repeat(64) },
  instance: {
    supabaseUrl: 'https://ref.supabase.co',
    publishableKey: 'sb_publishable_x',
    relays: [{ url: 'https://1.2.3.4' }],
    pwaUrls: ['https://1.2.3.4'],
  },
};

test('validateManifest：合法样本通过', () => {
  assert.deepEqual(validateManifest(GOOD), GOOD);
});

test('validateManifest：缺 instance.relays / sha256 非 64hex / URL 非法 → 人话拒绝', () => {
  assert.throws(() => validateManifest(null), /manifest/);
  assert.throws(() => validateManifest({ ...GOOD, instance: { ...GOOD.instance, relays: [] } }), /relays/);
  assert.throws(() => validateManifest({ ...GOOD, p2pNet: { ...GOOD.p2pNet, sha256: 'xyz' } }), /sha256/);
  assert.throws(() => validateManifest({ ...GOOD, devui: { ...GOOD.devui, url: 'not a url' } }), /url/i);
  assert.throws(() => validateManifest({ ...GOOD, instance: { ...GOOD.instance, supabaseUrl: '' } }), /supabaseUrl/);
});

test('validateManifest：version 形态必须 x.y.z', () => {
  assert.throws(() => validateManifest({ ...GOOD, p2pNet: { ...GOOD.p2pNet, version: 'latest' } }), /version/);
});

// 通道缺省语义（env 必填 + 官网回退 + 注入式回退规则）钉测在 test/manifest-env.test.js。

// ---- 2026-11-01 首单事故收口（参数化形态）：构件下载失败按注入规则表走同源回退 ----
import { downloadVerified, cosFallbackUrl, fallbackRulesFromEnv } from '../lib/install.js';

const RULES = [{ hostSuffix: '.downloads.example.invalid', targetPrefix: 'https://mirror.example.invalid/mirror' }];
const ARTIFACT_URL = 'https://a.downloads.example.invalid/devanywhere/x.tgz';

test('cosFallbackUrl：规则命中 → targetPrefix+原路径；非命中 → null；缺省空表不回退', () => {
  assert.equal(cosFallbackUrl(ARTIFACT_URL, RULES), 'https://mirror.example.invalid/mirror/devanywhere/x.tgz');
  assert.equal(cosFallbackUrl('https://registry.npmmirror.com/-/binary/node/x.tgz', RULES), null);
  assert.equal(cosFallbackUrl('not a url', RULES), null);
  assert.equal(cosFallbackUrl(ARTIFACT_URL), null, '未注入规则（缺省空表）= 不回退');
});

test('fallbackRulesFromEnv：未设 → 空表；形状坏 → 响亮人话错（静默丢回退会掩盖跨境故障）', () => {
  assert.deepEqual(fallbackRulesFromEnv({}), []);
  assert.throws(
    () => fallbackRulesFromEnv({ DVA_COS_FALLBACK_RULES: '[{"hostSuffix":123}]' }),
    /DVA_COS_FALLBACK_RULES/,
  );
});

const SHA_OK = 'a'.repeat(64);

test('downloadVerified：主通道 fetch 抛错 → 按注入规则走回退通道并过 sha256', async () => {
  const buf = Buffer.from('payload-bytes');
  const { createHash } = await import('node:crypto');
  const sha = createHash('sha256').update(buf).digest('hex');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('downloads.example.invalid')) throw new Error('fetch failed');
    return new Response(buf, { status: 200 });
  };
  const out = await downloadVerified(ARTIFACT_URL, sha, fetchImpl, RULES);
  assert.equal(out.toString(), 'payload-bytes');
  assert.ok(calls.some((u) => u.startsWith('https://mirror.example.invalid/mirror/')), `必须走回退通道：${calls.join(' | ')}`);
});

test('downloadVerified：双通道全败 → 错误含两通道；sha256 不符仍中止', async () => {
  const fetchImpl = async (url) => { throw new Error(`down @${url}`); };
  await assert.rejects(
    () => downloadVerified(ARTIFACT_URL, SHA_OK, fetchImpl, RULES),
    (e) => /构件下载失败/.test(e.message) && e.message.includes('mirror.example.invalid'),
  );
  const ok = async () => new Response(Buffer.from('tampered'), { status: 200 });
  await assert.rejects(
    () => downloadVerified(ARTIFACT_URL, SHA_OK, ok, RULES),
    /sha256/,
  );
});
