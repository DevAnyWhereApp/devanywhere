/** instance-config：latest.json instance 块 → 引擎配置根 config.json 的投影纪律（X1b-2 Task 4）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ensureEngineConfig, INSTANCE_WHITELIST } from '../src/instance-config.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dva-instance-'));
}

// 装机清单通道是注入面（公开形态缺省无值）：投影/幂等等基线测试显式传入，
// 只在 env 契约测试里走环境变量路径。
const LATEST_URL = 'https://updates.example.com/latest.json';

/** 保存/恢复一个环境变量的 try/finally 形态。 */
function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return Promise.resolve().then(fn).finally(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

const INSTANCE = {
  supabaseUrl: 'https://example.supabase.co',
  publishableKey: 'anon-key-abc',
  relays: [{ url: 'https://1.2.3.4' }, { url: 'https://5.6.7.8' }],
  pwaUrl: 'https://pwa.example.dev/',
  brand: { productName: 'DevAnyWhere', cliName: 'devanywhere' },
};

function fakeFetch(instance, status = 200) {
  return async () => ({ ok: status === 200, status, json: async () => ({ instance }) });
}

test('instance 块 → config.json 投影：字段恰好白名单集、0600、落引擎配置根', async () => {
  const home = tempDir();
  await ensureEngineConfig({ componentHome: home, fetchImpl: fakeFetch(INSTANCE), manifestUrl: LATEST_URL });
  const conf = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(Object.keys(conf).sort(), [...INSTANCE_WHITELIST].sort());
  assert.equal(conf.supabaseUrl, INSTANCE.supabaseUrl);
  assert.equal(conf.publishableKey, INSTANCE.publishableKey);
  assert.deepEqual(conf.relays, INSTANCE.relays);
  const mode = fs.statSync(path.join(home, 'config.json')).mode & 0o777;
  assert.equal(mode, 0o600, 'config.json 必须 0600');
});

test('幂等：已存在同值 config → 不重写（mtime 不变）', async () => {
  const home = tempDir();
  await ensureEngineConfig({ componentHome: home, fetchImpl: fakeFetch(INSTANCE), manifestUrl: LATEST_URL });
  const before = fs.statSync(path.join(home, 'config.json')).mtimeMs;
  await new Promise((r) => setTimeout(r, 20));
  await ensureEngineConfig({ componentHome: home, fetchImpl: fakeFetch(INSTANCE), manifestUrl: LATEST_URL });
  const after = fs.statSync(path.join(home, 'config.json')).mtimeMs;
  assert.equal(after, before);
});

test('既有 config 含 deviceId/auth 等字段：只更新投影字段，其余字节不动', async () => {
  const home = tempDir();
  const existing = {
    deviceId: 'dev-123',
    deviceUid: 'uid-456',
    supabaseUrl: 'https://old.supabase.co',
    publishableKey: 'old-key',
    relays: [],
    brand: { productName: 'DevAnyWhere', cliName: 'devanywhere' },
    tunnelToken: 'secret-token-stays',
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(existing), { mode: 0o600 });
  await ensureEngineConfig({ componentHome: home, fetchImpl: fakeFetch(INSTANCE), manifestUrl: LATEST_URL });
  const conf = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(conf.deviceId, 'dev-123', 'deviceId 是引擎/CLI 的，宿主不许动');
  assert.equal(conf.deviceUid, 'uid-456');
  assert.equal(conf.tunnelToken, 'secret-token-stays', '秘密字段原样保留');
  assert.equal(conf.supabaseUrl, INSTANCE.supabaseUrl, '投影字段随通道更新');
  assert.equal(conf.publishableKey, INSTANCE.publishableKey);
});

test('认养态（adopted）：一字节不写，也不拉取', async () => {
  const home = tempDir();
  let fetched = false;
  const trackingFetch = async () => { fetched = true; return fakeFetch(INSTANCE)(); };
  await ensureEngineConfig({ componentHome: home, fetchImpl: trackingFetch, adopted: true });
  assert.equal(fetched, false, 'adopted 态不拉通道');
  assert.equal(fs.existsSync(path.join(home, 'config.json')), false, 'adopted 态零写');
});

test('通道失败：InstallError 人话、不写残文件', async () => {
  const home = tempDir();
  await assert.rejects(
    ensureEngineConfig({ componentHome: home, fetchImpl: fakeFetch(null, 500), manifestUrl: LATEST_URL }),
    (error) => error.code === 'INSTANCE_MANIFEST_UNREACHABLE',
  );
  assert.equal(fs.existsSync(path.join(home, 'config.json')), false);
});

test('instance 缺 pwaUrl 等可缺键：不写该键（以通道实供为准）', async () => {
  const home = tempDir();
  const sparse = { supabaseUrl: INSTANCE.supabaseUrl, publishableKey: INSTANCE.publishableKey, relays: INSTANCE.relays };
  await ensureEngineConfig({ componentHome: home, fetchImpl: fakeFetch(sparse), manifestUrl: LATEST_URL });
  const conf = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal('pwaUrl' in conf, false);
  assert.equal('brand' in conf, false);
});

// --- env 契约（公开形态）：更新源唯一入口是 DVA_LATEST_MANIFEST_URL 注入 -------

test('更新源未配置（env 与 manifestUrl 皆缺）→ 响亮人话错：指名 DVA_LATEST_MANIFEST_URL 与注入方法', async () => {
  const home = tempDir();
  const sentinelFetch = async () => {
    throw new Error('fetch must not run before the update source is resolved');
  };
  await withEnv('DVA_LATEST_MANIFEST_URL', undefined, () =>
    assert.rejects(
      ensureEngineConfig({ componentHome: home, fetchImpl: sentinelFetch }),
      (error) => error.code === 'UPDATE_SOURCE_NOT_CONFIGURED'
        && error.message.includes('DVA_LATEST_MANIFEST_URL')
        && error.hint.includes('DVA_LATEST_MANIFEST_URL'),
    ));
  assert.equal(fs.existsSync(path.join(home, 'config.json')), false, '未配置更新源 = 零写');
});

test('env 注入 DVA_LATEST_MANIFEST_URL → 值生效（fetch 收到注入的 URL）', async () => {
  const home = tempDir();
  const injected = 'https://updates.example.com/injected/latest.json';
  const seen = [];
  await withEnv('DVA_LATEST_MANIFEST_URL', injected, () =>
    ensureEngineConfig({
      componentHome: home,
      fetchImpl: async (url) => {
        seen.push(url);
        return { ok: true, status: 200, json: async () => ({ instance: INSTANCE }) };
      },
    }));
  assert.deepEqual(seen, [injected], 'fetch 必须收到 env 注入的 URL，而不是任何缺省值');
});

test('显式 manifestUrl 参数优先于 env 注入', async () => {
  const home = tempDir();
  const seen = [];
  await withEnv('DVA_LATEST_MANIFEST_URL', 'https://updates.example.com/from-env/latest.json', () =>
    ensureEngineConfig({
      componentHome: home,
      manifestUrl: LATEST_URL,
      fetchImpl: async (url) => {
        seen.push(url);
        return { ok: true, status: 200, json: async () => ({ instance: INSTANCE }) };
      },
    }));
  assert.deepEqual(seen, [LATEST_URL], '显式参数是最高优先级的注入面');
});

test('env 值为空白（空串/全空格）视同未配置 → 同款响亮人话错', async () => {
  const home = tempDir();
  const sentinelFetch = async () => {
    throw new Error('fetch must not run before the update source is resolved');
  };
  await withEnv('DVA_LATEST_MANIFEST_URL', '   ', () =>
    assert.rejects(
      ensureEngineConfig({ componentHome: home, fetchImpl: sentinelFetch }),
      (error) => error.code === 'UPDATE_SOURCE_NOT_CONFIGURED'
        && error.message.includes('DVA_LATEST_MANIFEST_URL'),
    ));
});
