/** 平台感知 exec 原语测试（P2 终审 C1）：win32 的 .cmd shim 只有 shell 能解析
 *  （execFile 直接 ENOENT/EINVAL），posix 保持 execFile 原形态。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { makeExecFn } from '../lib/run-cmd.js';

function fakeSpawnFn(calls) {
  return (command, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    calls.push({ command, opts });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('out-ok'));
      child.emit('close', 0);
    });
    return child;
  };
}

test('run-cmd：win32 走 spawn shell:true + 命令串逐参数双引号转义（.cmd shim 可解析）', async () => {
  const calls = [];
  const execFn = makeExecFn('win32', { spawnFn: fakeSpawnFn(calls) });
  const r = await execFn('npm', ['root', '-g']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'out-ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.shell, true, 'win32 必须 shell:true');
  assert.equal(calls[0].command, '"npm" "root" "-g"', '逐参数双引号转义（路径含空格不被 cmd 切开）');
});

test('run-cmd：win32 spawn error（ENOENT）→ code 127 人话面（不抛异常栈）', async () => {
  const calls = [];
  const execFn = makeExecFn('win32', {
    spawnFn: (command, opts) => {
      calls.push({ command, opts });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => {
        const e = new Error('spawn ENOENT');
        e.code = 'ENOENT';
        child.emit('error', e);
      });
      return child;
    },
  });
  const r = await execFn('npm', ['x']);
  assert.equal(r.code, 127);
});

test('run-cmd：posix 保持 execFile（无 shell 面），退出码/stdout 原样', async () => {
  const execFileCalls = [];
  const execFn = makeExecFn('darwin', {
    execFileFn: (cmd, args, cb) => {
      execFileCalls.push({ cmd, args });
      cb(null, 'std-ok', '');
    },
  });
  const r = await execFn('npm', ['prefix', '-g']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'std-ok');
  assert.equal(execFileCalls.length, 1);
  assert.deepEqual(execFileCalls[0].args, ['prefix', '-g']);
});

test('run-cmd：posix 的 launchctl/systemctl 失败不 reject（残留清理约定保留）', async () => {
  const execFn = makeExecFn('darwin', {
    execFileFn: (cmd, args, cb) => {
      const err = new Error('not found');
      err.code = 3;
      cb(err, '', '');
    },
  });
  const r = await execFn('launchctl', ['bootout', 'gui/501/x']);
  assert.equal(r.code, 3);
});

test('run-cmd：win32 显式 timeout 透传给 spawn', async () => {
  const calls = [];
  const execFn = makeExecFn('win32', { spawnFn: fakeSpawnFn(calls) });
  await execFn('npm', ['x'], 25);
  assert.equal(calls[0].opts.timeout, 25);
});

test('run-cmd：显式 timeout 在 500ms 内终止真实长眠子进程', async () => {
  const execFn = makeExecFn(process.platform);
  const started = Date.now();
  let outcome;
  try {
    const result = await execFn(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], 25);
    outcome = result.code;
  } catch (error) {
    outcome = error.killed ? 'killed' : 'error';
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `真实子进程未被及时终止：${elapsed}ms`);
  assert.ok(outcome === 1 || outcome === 'killed' || outcome === 'error', `意外结果：${outcome}`);
});
