/** 2026-10-31 首两单用户事故钉案（bare 第二次运行必炸 + 装机清单单通道）：
 *  ① runBareCommand 唤醒流未透 configDir → startServicesAndAwaitPairing 里
 *     join(undefined,'pairing.json') 抛 ERR_INVALID_ARG_TYPE——每个已登录用户
 *     第二次裸运行 100% 复现（装机日走登录流传了 configDir，故此前全绿）。
 *  ② fetchManifest 只打单一通道、无重试——用户侧 Node fetch 与 curl 走不同
 *     网络栈（系统代理/IPv6），curl 装机成功而 Node fetch 失败 = 首单用户 1 的死法。
 *     根修（现参数化形态）：env 主通道（DVA_MANIFEST_URL 注入）失败自动回退官网通道
 *     （devanywhere.cn/latest.json，公开事实，该通道已被用户 bootstrap curl 实证可达）
 *     + 人话错误带全通道清单。 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runBareCommand } from '../lib/bare.js';
import { fetchManifest } from '../lib/manifest.js';

const PAIRING = { url: 'https://pwa.example.com/connect?t=t-2&d=dev-2', deviceId: 'dev-2', issuedAt: '2026-10-31T00:00:00Z', expiresAt: new Date(Date.now() + 86_400_000).toISOString() };

test('洞①：bare 唤醒流 deps 无 configDir 不得炸——透传后正常出二维码', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dva-bare-'));
  try {
    mkdirSync(join(dir, '.p2p-net'), { recursive: true });
    writeFileSync(join(dir, '.p2p-net', 'auth.json'), JSON.stringify({ email: 'user1@example.com' }));
    const execFn = async (cmd, args) => {
      if (args[0] === 'service' && args[1] === 'start') {
        writeFileSync(join(dir, '.p2p-net', 'pairing.json'), JSON.stringify(PAIRING));
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const r = await runBareCommand({
      execFn,
      out: () => {},
      home: dir,
      platform: process.platform,
      tty: false,
      promptFn: async () => '',
      qrGenerate: () => '',
      fetchFn: async () => { throw new Error('network'); },
      spawnFn: () => { throw new Error('must not spawn'); },
      // 关键形态：与 bin/devanywhere.js 裸动词一致——不传 configDir（回归钉）
    });
    assert.ok(r.pairingUrl, '唤醒流必须产出配对 URL');
    assert.ok(existsSync(join(dir, '.p2p-net', 'pairing.json')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('洞②：fetchManifest 主通道失败自动回退官网通道', async () => {
  const calls = [];
  const manifest = { cliVersion: '0.3.9', instance: { relays: [{ url: 'https://1.2.3.4' }], pwaUrls: ['https://1.2.3.4'], supabaseUrl: 'https://ref.supabase.co', publishableKey: 'sb_x' }, p2pNet: { version: '0.9.19', url: 'https://cos.example/x.tgz', sha256: 'a'.repeat(64) }, devui: { version: '3.38.2', url: 'https://cos.example/y.tgz', sha256: 'b'.repeat(64) } };
  const primary = 'https://manifest-source.example.invalid/latest.json'; // env 注入式主通道（假值）
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url) === primary) throw new Error('fetch failed'); // 用户侧 Node fetch 对主通道失败
    return new Response(JSON.stringify(manifest), { status: 200 });
  };
  const m = await fetchManifest(undefined, fetchImpl, { DVA_MANIFEST_URL: primary });
  assert.equal(m.cliVersion, '0.3.9');
  assert.ok(calls.some((u) => u.includes('devanywhere.cn/latest.json')), `必须回退官网通道：${calls.join(' | ')}`);
});

test('洞②：全通道皆败 → 人话错误列出所有已试通道', async () => {
  const fetchImpl = async (url) => { throw new Error(`fetch failed @${url}`); };
  await assert.rejects(
    () => fetchManifest(undefined, fetchImpl, { DVA_MANIFEST_URL: 'https://manifest-source.example.invalid/latest.json' }),
    (e) => /装机清单拉取失败/.test(e.message) && /manifest-source\.example\.invalid/.test(e.message) && /devanywhere\.cn\/latest\.json/.test(e.message),
  );
});
