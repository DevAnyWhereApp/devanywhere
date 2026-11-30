import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { runEngine } from '../lib/engine.js';

/** 假 spawn：返回 EventEmitter 伪 child，setImmediate 后按 plan 发事件（保证 runEngine 先挂好监听）。 */
function fakeSpawn(plan) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    calls.push({ cmd, args, opts });
    setImmediate(() => plan(child));
    return child;
  };
  return { calls, spawnFn };
}

test('dispatch：login 以 spawn stdio:inherit 调 p2p-net login，退出码透传', async () => {
  const { calls, spawnFn } = fakeSpawn((child) => child.emit('exit', 0, null));
  const errs = [];
  const code = await runEngine(['login'], { spawnFn, err: (l) => errs.push(l) });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'p2p-net');
  assert.deepEqual(calls[0].args, ['login']);
  assert.equal(calls[0].opts.stdio, 'inherit', 'login 有交互提示——必须 stdio:inherit，不能捕获式 exec');
  assert.deepEqual(errs, []);
});

test('dispatch：start/service/doctor 及参数原样透传给 p2p-net', async () => {
  for (const argv of [['start'], ['service', 'install'], ['service', 'uninstall'], ['doctor'], ['login', '--email', 'a@b.c']]) {
    const { calls, spawnFn } = fakeSpawn((child) => child.emit('exit', 0, null));
    const code = await runEngine(argv, { spawnFn, err: () => {} });
    assert.equal(code, 0);
    assert.deepEqual(calls[0].args, argv, `参数未原样透传：${argv.join(' ')}`);
    assert.equal(calls[0].opts.stdio, 'inherit');
  }
});

test('dispatch：引擎非零退出码原样透传（exit 7 → 7）', async () => {
  const { spawnFn } = fakeSpawn((child) => child.emit('exit', 7, null));
  assert.equal(await runEngine(['doctor'], { spawnFn, err: () => {} }), 7);
});

test('dispatch：p2p-net 未安装（ENOENT）→ 人话指引而非 ENOENT 堆栈，非零退出', async () => {
  const { spawnFn } = fakeSpawn((child) => {
    const e = new Error('spawn p2p-net ENOENT');
    e.code = 'ENOENT';
    child.emit('error', e);
  });
  const errs = [];
  const code = await runEngine(['login'], { spawnFn, err: (l) => errs.push(l) });
  assert.notEqual(code, 0);
  assert.ok(errs.some((l) => l.includes('未检测到引擎，请先运行 devanywhere install')), `缺人话提示：${errs.join(' | ')}`);
  assert.ok(!errs.some((l) => l.includes('ENOENT')), '不应把 ENOENT 错误码/堆栈甩给 C 端用户');
});

test('dispatch：win32 直指钉版 node + 引擎入口（绝无 shell:true——2026-10-24 中文用户名机根修）', async () => {
  const { calls, spawnFn } = fakeSpawn((child) => child.emit('exit', 0, null));
  const code = await runEngine(['login'], { spawnFn, err: () => {}, platform: 'win32', arch: 'x64', home: 'C:\\Users\\张三', existsImpl: () => true });
  assert.equal(code, 0);
  assert.equal(calls[0].opts.shell, undefined, 'win32 绝不再走 shell:true（DEP0190 + 中文路径代码页/分词面根除）');
  assert.ok(calls[0].cmd.endsWith('node.exe'), `win32 必须直指钉版 node.exe: ${calls[0].cmd}`);
  assert.ok(calls[0].args[0].endsWith(join('@devanywhere', 'p2p-net', 'dist', 'cli', 'bin.js')), `win32 首参必须是引擎入口绝对路径: ${calls[0].args[0]}`);
  assert.deepEqual(calls[0].args.slice(1), ['login']);
  assert.equal(calls[0].opts.stdio, 'inherit');
});

test('dispatch：posix 平台不带 shell 选项（原形态不变）', async () => {
  const { calls, spawnFn } = fakeSpawn((child) => child.emit('exit', 0, null));
  await runEngine(['login'], { spawnFn, err: () => {}, platform: 'linux' });
  assert.equal(calls[0].opts.shell, undefined, 'posix 不得引入 shell 面');
});

// ── P2 Task 6：裸动词一动词语义 + C 端帮助面收敛 ──

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { helpText, runBareCommand } from '../lib/bare.js';

test('裸命令 + 未登录（无 auth.json）→ 进入登录流', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dva-bare-'));
  const calls = { login: 0 };
  try {
    await runBareCommand({
      home: dir, configDir: dir, out: () => {},
      loginFlowFn: async () => { calls.login++; return { deviceId: 'd', pairingUrl: 'u', expiresAt: '' }; },
    });
    assert.equal(calls.login, 1, '未登录必须进登录流');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('裸命令 + 已登录 + 配对票有效 → 状态摘要 + 重打 QR/URL，不重登不重启', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dva-bare-'));
  try {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ email: 'lisa@example.com', accessToken: 'x' }));
    writeFileSync(join(dir, 'pairing.json'), JSON.stringify({ url: 'https://pwa.example.com/connect?t=t-9&d=dev-9', deviceId: 'dev-9', issuedAt: '', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
    const lines = [];
    const calls = { login: 0, qr: [], exec: [] };
    await runBareCommand({
      home: dir, configDir: dir,
      out: (l) => lines.push(l),
      fetchFn: async () => { throw new Error('offline-probe-ok'); }, // 本机探测失败不影响 QR 重打
      execFn: async (cmd, args) => { calls.exec.push([cmd, ...args].join(' ')); return { code: 0, stdout: '', stderr: '' }; },
      loginFlowFn: async () => { calls.login++; },
      qrGenerate: async (t) => { calls.qr.push(t); return ''; },
    });
    assert.equal(calls.login, 0, '已登录不得重跑登录流');
    assert.ok(!calls.exec.some((c) => c.includes('service start')), '票有效不得重启服务');
    assert.deepEqual(calls.qr, ['https://pwa.example.com/connect?t=t-9&d=dev-9']);
    assert.ok(lines.some((l) => l.includes('lisa@example.com')), '状态摘要须含账号');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('裸命令 + 已登录 + 配对票过期 → 重启服务并等新票（不重登）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dva-bare-'));
  try {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ email: 'lisa@example.com' }));
    writeFileSync(join(dir, 'pairing.json'), JSON.stringify({ url: 'https://old', deviceId: 'dev-9', issuedAt: '', expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const calls = { exec: [], qr: [] };
    const deps = {
      home: dir, configDir: dir, out: () => {}, pollMs: 2, factsTimeoutMs: 3_000,
      fetchFn: async () => { throw new Error('offline'); },
      execFn: async (cmd, args) => {
        calls.exec.push([cmd, ...args].join(' '));
        if (args[0] === 'service' && args[1] === 'start' && !args.includes('--role')) {
          writeFileSync(join(dir, 'pairing.json'), JSON.stringify({ url: 'https://fresh', deviceId: 'dev-9', issuedAt: '', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      loginFlowFn: async () => { throw new Error('不得重登'); },
      qrGenerate: async (t) => { calls.qr.push(t); return ''; },
    };
    await runBareCommand(deps);
    assert.ok(calls.exec.some((c) => c === 'p2p-net service start'), '票过期须重启服务出新票');
    assert.deepEqual(calls.qr, ['https://fresh']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('help：默认 C 端帮助不含 start/service/doctor 字样；--ops 才含', () => {
  const c = helpText({ ops: false });
  assert.ok(!/\bstart\b/.test(c), 'C 端帮助不得出现 start');
  assert.ok(!/\bservice\b/.test(c), 'C 端帮助不得出现 service');
  assert.ok(!/\bdoctor\b/.test(c), 'C 端帮助不得出现 doctor');
  assert.ok(c.includes('install') && c.includes('login'), 'C 端帮助必含 install/login');
  const ops = helpText({ ops: true });
  assert.ok(ops.includes('start') && ops.includes('service') && ops.includes('doctor'), '--ops 必须见全量命令');
});
