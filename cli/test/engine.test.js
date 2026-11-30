/** devanywhere → p2p-net 引擎透传（login/start/service/doctor 等交互/长驻命令）测试钉。
 *  win32 根修钉案（2026-10-24 中文用户名 Windows 机）：shell:true + .cmd shim 拼参数在中文用户名机上
 *  触发 DEP0190 且有代码页/空格分词风险——改为钉版运行环境 node + 引擎入口绝对路径直调。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { runEngine, ENGINE_MISSING_HINT } from '../lib/engine.js';
import { runtimeDir } from '../lib/wrappers.js';

const HOME = '/home/tester';

test('posix：原形态透传（p2p-net 经 PATH，无 shell 面）', async () => {
  const record = [];
  const spawnFn = (cmd, args, opts) => {
    record.push({ cmd, args, opts });
    const handlers = {};
    queueMicrotask(() => handlers.exit?.(0));
    return { on: (ev, fn) => { handlers[ev] = fn; } };
  };
  const code = await runEngine(['doctor'], { spawnFn, platform: 'linux', home: HOME });
  assert.equal(code, 0);
  assert.equal(record[0].cmd, 'p2p-net');
  assert.deepEqual(record[0].args, ['doctor']);
  assert.equal(record[0].opts.shell, undefined);
});

test('win32：钉版运行环境 node + 引擎入口绝对路径直调，绝无 shell', async () => {
  const record = [];
  const spawnFn = (cmd, args, opts) => {
    record.push({ cmd, args, opts });
    const handlers = {};
    queueMicrotask(() => handlers.exit?.(0));
    return { on: (ev, fn) => { handlers[ev] = fn; } };
  };
  const rtDir = runtimeDir(HOME, 'win32', 'x64');
  const code = await runEngine(['service', 'status'], {
    spawnFn,
    platform: 'win32',
    arch: 'x64',
    home: HOME,
    existsImpl: () => true,
  });
  assert.equal(code, 0);
  assert.equal(record[0].cmd, join(rtDir, 'node.exe'), 'win32 必须直指钉版 node.exe');
  assert.equal(record[0].args[0], join(rtDir, 'node_modules', '@devanywhere', 'p2p-net', 'dist', 'cli', 'bin.js'));
  assert.deepEqual(record[0].args.slice(1), ['service', 'status']);
  assert.equal(record[0].opts.shell, undefined, '绝不走 shell:true（DEP0190/代码页面根除）');
});

test('win32：引擎入口缺失 → 人话提示 + 127（不甩堆栈）', async () => {
  const errs = [];
  const spawnFn = () => { throw new Error('不应被调用'); };
  const code = await runEngine(['doctor'], {
    spawnFn,
    platform: 'win32',
    arch: 'x64',
    home: HOME,
    existsImpl: () => false,
    err: (l) => errs.push(l),
  });
  assert.equal(code, 127);
  assert.ok(errs.some((l) => l.includes(ENGINE_MISSING_HINT)), errs.join(' | '));
});
