import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { selfTest } from '../lib/selftest.js';

function makeDeps(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dva-selftest-'));
  if (!overrides.noConfig) {
    const dir = join(home, '.p2p-net');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      supabaseUrl: 'https://ref.supabase.co', publishableKey: 'k', relays: [{ ip: '1.2.3.4' }],
    }));
  }
  const fetchImpl = overrides.fetchImpl ?? (async (url) => {
    if (String(url).includes('latest.json')) {
      return new Response(JSON.stringify({
        cliVersion: '0.1.0',
        p2pNet: { version: '0.5.3', url: 'https://cos.example/a.tgz', sha256: 'a'.repeat(64) },
        devui: { version: '3.37.4', url: 'https://cos.example/b.tgz', sha256: 'b'.repeat(64) },
        instance: { supabaseUrl: 'https://ref.supabase.co', publishableKey: 'k', relays: [{ url: 'https://1.2.3.4' }], pwaUrls: ['https://1.2.3.4'] },
      }), { status: 200 });
    }
    return new Response('ok', { status: 200 });
  });
  const execFn = overrides.execFn ?? (async () => ({ code: 0, stdout: '0.5.3\n', stderr: '' }));
  return {
    home,
    deps: {
      home, fetchImpl, execFn,
      // 清单主通道 env 注入（假值）：fetchImpl 按 latest.json 子串应答，宿主无关
      env: { DVA_MANIFEST_URL: 'https://manifest.example.invalid/latest.json' },
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

test('selfTest：全绿 → ok=true，四项检查逐项在列', async () => {
  const { deps, cleanup } = makeDeps();
  try {
    const r = await selfTest(deps);
    assert.equal(r.ok, true);
    for (const name of ['manifest', 'config', 'engine', 'workbench']) {
      assert.ok(r.checks.some((c) => c.name === name && c.ok), `缺检查项或未过：${name}`);
    }
  } finally { cleanup(); }
});

test('selfTest：config 缺失 → ok=false 且 config 项失败带指引', async () => {
  const { deps, cleanup } = makeDeps({ noConfig: true });
  try {
    const r = await selfTest(deps);
    assert.equal(r.ok, false);
    const c = r.checks.find((c) => c.name === 'config');
    assert.equal(c.ok, false);
    assert.match(c.detail, /devanywhere install/);
  } finally { cleanup(); }
});

test('selfTest：工作台不响应 → workbench 项失败但其余项不受影响', async () => {
  const { deps, cleanup } = makeDeps({
    fetchImpl: async (url) => {
      if (String(url).includes('latest.json')) {
        return new Response(JSON.stringify({
          cliVersion: '0.1.0',
          p2pNet: { version: '0.5.3', url: 'https://cos.example/a.tgz', sha256: 'a'.repeat(64) },
          devui: { version: '3.37.4', url: 'https://cos.example/b.tgz', sha256: 'b'.repeat(64) },
          instance: { supabaseUrl: 'https://ref.supabase.co', publishableKey: 'k', relays: [{ url: 'https://1.2.3.4' }], pwaUrls: ['https://1.2.3.4'] },
        }), { status: 200 });
      }
      throw new Error('connection refused');
    },
  });
  try {
    const r = await selfTest(deps);
    assert.equal(r.ok, false);
    assert.equal(r.checks.find((c) => c.name === 'workbench').ok, false);
    assert.equal(r.checks.find((c) => c.name === 'manifest').ok, true);
  } finally { cleanup(); }
});

test('selfTest：引擎 --version 退出码 0 但输出无 semver（旧版吐帮助全文）→ engine 项失败，防假绿', async () => {
  const { deps, cleanup } = makeDeps({
    execFn: async () => ({ code: 0, stdout: 'p2p-net —— 用法：p2p-net <命令>\n命令：login | start | service | doctor\n', stderr: '' }),
  });
  try {
    const r = await selfTest(deps);
    assert.equal(r.ok, false);
    const c = r.checks.find((c) => c.name === 'engine');
    assert.equal(c.ok, false, '输出无版本号不得判绿');
    assert.match(c.detail, /devanywhere install/);
    // C 端终审扫尾：check 名/报错文案品牌干净——终端可见处不透引擎名
    assert.ok(!c.detail.includes('p2p-net'), `报错文案不得出现 p2p-net：${c.detail}`);
  } finally { cleanup(); }
});

test('selfTest：--version 输出夹杂文本但含 semver → engine 项通过', async () => {
  const { deps, cleanup } = makeDeps({
    execFn: async () => ({ code: 0, stdout: 'p2p-net version 0.5.14\n', stderr: '' }),
  });
  try {
    const r = await selfTest(deps);
    assert.equal(r.checks.find((c) => c.name === 'engine').ok, true);
  } finally { cleanup(); }
});

test('selfTest：引擎 --version 非零退出 → engine 项失败，报错品牌干净（终审扫尾）', async () => {
  const { deps, cleanup } = makeDeps({
    execFn: async () => ({ code: 1, stdout: '', stderr: 'command failed' }),
  });
  try {
    const r = await selfTest(deps);
    const c = r.checks.find((c) => c.name === 'engine');
    assert.equal(c.ok, false);
    assert.match(c.detail, /devanywhere install/);
    assert.ok(!c.detail.includes('p2p-net'), `报错文案不得出现 p2p-net：${c.detail}`);
  } finally { cleanup(); }
});
