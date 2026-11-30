/** 清单/下载源参数化钉测（公开主仓 Task 4，S17 缺省语义 + manager 同款回退规则表）：
 *  ① manifest 源未配置 → 人话错（指名 DVA_MANIFEST_URL 与注入方法），缺省无私有桶 URL、不静默；
 *  ② env 设了 → 通道表 = env 主通道 + 官网通道（devanywhere.cn/latest.json，公开事实）回退；
 *  ③ 显式 url 参数优先于 env（单通道——测试/灰度注入面）；
 *  ④ 下载回退规则表 DVA_COS_FALLBACK_RULES（与 desktop/manager 同名同形）：缺省空表=不回退，
 *     设了但形状坏 → 响亮人话错（静默丢回退会掩盖跨境故障）。
 *  全部注入（显式 env 对象 / fetchImpl / 规则表），零真实网络、零 process.env 污染。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  MANIFEST_URL_ENV,
  OFFICIAL_MANIFEST_URL,
  fetchManifest,
  manifestUrlLenient,
  manifestUrls,
  resolveManifestUrl,
  validateManifest,
} from '../lib/manifest.js';
import { COS_FALLBACK_RULES_ENV, cosFallbackUrl, downloadVerified, fallbackRulesFromEnv } from '../lib/install.js';

const ENV_URL = 'https://manifest.example.invalid/latest.json';
const ENV_SET = { [MANIFEST_URL_ENV]: ENV_URL };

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

test('③ manifest 源未配置 → 人话错指名 DVA_MANIFEST_URL 与注入方法，缺省无私有值', async () => {
  for (const env of [undefined, {}, { [MANIFEST_URL_ENV]: '   ' }]) {
    assert.throws(
      () => resolveManifestUrl(env),
      (e) => e.message.includes(MANIFEST_URL_ENV) && /latest\.json/.test(e.message),
      `env=${JSON.stringify(env)} 时必须响亮报错`,
    );
    assert.throws(() => manifestUrls(env), /DVA_MANIFEST_URL/, '通道表同样不得静默');
    await assert.rejects(
      () => fetchManifest(undefined, async () => { throw new Error('must not fetch'); }, env),
      /DVA_MANIFEST_URL/,
      'fetchManifest 缺 env 必须在 fetch 前响亮报错',
    );
  }
  // 人话错与缺省通道里绝无私面值：错误文案不携带任何具体 URL（私面桶域形态无孔可入）
  let msg = '';
  try { resolveManifestUrl({}); } catch (e) { msg = e.message; }
  assert.ok(!msg.includes('https://'), `错误文案不得携带具体 URL（私面桶域无孔可入）：${msg}`);
});

test('① env 设了 → 通道表 = env 主通道 + 官网通道回退（公开事实保留）', () => {
  assert.deepEqual(manifestUrls(ENV_SET), [ENV_URL, OFFICIAL_MANIFEST_URL]);
  assert.equal(resolveManifestUrl(ENV_SET), ENV_URL);
  assert.equal(OFFICIAL_MANIFEST_URL, 'https://devanywhere.cn/latest.json');
});

test('fetchManifest：env 主通道失败 → 自动回退官网通道（行为与旧 COS→官网回退同构）', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url) === ENV_URL) throw new Error('fetch failed'); // 主通道（env 注入值）不可达
    return new Response(JSON.stringify(GOOD), { status: 200 });
  };
  const m = await fetchManifest(undefined, fetchImpl, ENV_SET);
  assert.equal(m.cliVersion, GOOD.cliVersion);
  assert.ok(calls.some((u) => u === OFFICIAL_MANIFEST_URL), `必须回退官网通道：${calls.join(' | ')}`);
});

test('fetchManifest：全通道皆败 → 人话错误列出所有已试通道', async () => {
  const fetchImpl = async (url) => { throw new Error(`fetch failed @${url}`); };
  await assert.rejects(
    () => fetchManifest(undefined, fetchImpl, ENV_SET),
    (e) => /装机清单拉取失败/.test(e.message) && e.message.includes(ENV_URL) && e.message.includes('devanywhere.cn/latest.json'),
  );
});

test('fetchManifest：显式 url 参数优先于 env（单通道，测试/灰度注入面）', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return new Response(JSON.stringify(GOOD), { status: 200 }); };
  const m = await fetchManifest('https://explicit.example.invalid/latest.json', fetchImpl, ENV_SET);
  assert.equal(m.cliVersion, GOOD.cliVersion);
  assert.deepEqual(calls, ['https://explicit.example.invalid/latest.json'], `显式 url 必须单通道：${calls.join(' | ')}`);
});

test('manifestUrlLenient（best-effort 消费面）：env 未设 → 官网通道；设了 → env 值', () => {
  assert.equal(manifestUrlLenient({}), OFFICIAL_MANIFEST_URL);
  assert.equal(manifestUrlLenient(ENV_SET), ENV_URL);
});

test('validateManifest 语义不变（回归钉）', () => {
  assert.deepEqual(validateManifest(GOOD), GOOD);
  assert.throws(() => validateManifest({ ...GOOD, instance: { ...GOOD.instance, relays: [] } }), /relays/);
});

// ---- 下载回退规则表（DVA_COS_FALLBACK_RULES，与 desktop/manager 同名同形） ----

test('fallbackRulesFromEnv：未设/空白 → 空表（不回退）；坏 JSON / 形状坏 → 响亮人话错指名 env', () => {
  assert.deepEqual(fallbackRulesFromEnv({}), []);
  assert.deepEqual(fallbackRulesFromEnv({ [COS_FALLBACK_RULES_ENV]: '  ' }), []);
  assert.throws(
    () => fallbackRulesFromEnv({ [COS_FALLBACK_RULES_ENV]: '{not json' }),
    (e) => e.message.includes(COS_FALLBACK_RULES_ENV) && /JSON/.test(e.message),
  );
  assert.throws(
    () => fallbackRulesFromEnv({ [COS_FALLBACK_RULES_ENV]: '[{"hostSuffix":".x"}]' }),
    (e) => e.message.includes(COS_FALLBACK_RULES_ENV) && /hostSuffix|targetPrefix|形状/.test(e.message),
  );
});

test('cosFallbackUrl：hostname 以 hostSuffix 结尾 → targetPrefix+原路径；不匹配/非 URL → null；缺省空表不回退', () => {
  const rules = [{ hostSuffix: '.downloads.example.invalid', targetPrefix: 'https://mirror.example.invalid/mirror' }];
  assert.equal(
    cosFallbackUrl('https://a.downloads.example.invalid/devanywhere/x.tgz', rules),
    'https://mirror.example.invalid/mirror/devanywhere/x.tgz',
  );
  assert.equal(cosFallbackUrl('https://downloads.example.invalid-unrelated/x.tgz', rules), null, '后缀必须是标签边界内命中');
  assert.equal(cosFallbackUrl('https://registry.npmmirror.com/-/binary/node/x.tgz', rules), null);
  assert.equal(cosFallbackUrl('not a url', rules), null);
  assert.equal(cosFallbackUrl('https://a.downloads.example.invalid/x.tgz'), null, '缺省（无规则注入）= 不回退');
});

const SHA_OK = 'a'.repeat(64);

test('downloadVerified：主通道 fetch 抛错 → 按注入规则走回退通道并过 sha256', async () => {
  const buf = Buffer.from('payload-bytes');
  const sha = createHash('sha256').update(buf).digest('hex');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('downloads.example.invalid')) throw new Error('fetch failed');
    return new Response(buf, { status: 200 });
  };
  const out = await downloadVerified(
    'https://a.downloads.example.invalid/devanywhere/x.tgz',
    sha,
    fetchImpl,
    [{ hostSuffix: '.downloads.example.invalid', targetPrefix: 'https://mirror.example.invalid/mirror' }],
  );
  assert.equal(out.toString(), 'payload-bytes');
  assert.ok(calls.some((u) => u.startsWith('https://mirror.example.invalid/mirror/')), `必须走回退通道：${calls.join(' | ')}`);
});

test('downloadVerified：双通道全败 → 错误含两通道；sha256 不符仍中止', async () => {
  const fetchImpl = async (url) => { throw new Error(`down @${url}`); };
  const rules = [{ hostSuffix: '.downloads.example.invalid', targetPrefix: 'https://mirror.example.invalid/mirror' }];
  await assert.rejects(
    () => downloadVerified('https://a.downloads.example.invalid/devanywhere/x.tgz', SHA_OK, fetchImpl, rules),
    (e) => /构件下载失败/.test(e.message) && e.message.includes('mirror.example.invalid'),
  );
  const ok = async () => new Response(Buffer.from('tampered'), { status: 200 });
  await assert.rejects(
    () => downloadVerified('https://a.downloads.example.invalid/devanywhere/x.tgz', SHA_OK, ok, rules),
    /sha256/,
  );
});
