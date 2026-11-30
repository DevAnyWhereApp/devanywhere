/** 卸载编排测试（P2 Task 3）：先引擎受管服务双组件（win32 计划任务由引擎树杀），
 *  再清旧渲染器残留（posix 限定），最后 npm 卸两包；单组件失败不挡后续但整体非零。
 *  全部注入 fake（exec/runEngine/out）+ tmp home 真文件系统（purge 断言）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { runUninstall } from '../lib/uninstall.js';
import { runtimeNpmCliPath } from '../lib/wrappers.js';

function fakeDeps(over = {}) {
  const calls = [];
  const lines = [];
  const home = mkdtempSync(join(tmpdir(), 'dva-uninstall-'));
  const deps = {
    execFn: async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { code: 0, stdout: '', stderr: '' }; },
    runEngineFn: async (args) => { calls.push(`engine ${args.join(' ')}`); return 0; },
    out: (l) => lines.push(l),
    home,
    platform: 'linux',
    ...over,
  };
  return { calls, lines, home, deps };
}

test('uninstall：先引擎双组件受管服务（daemon→workbench），再 npm 卸两包，顺序钉版', async () => {
  const { calls, deps, home } = fakeDeps();
  const code = await runUninstall({ purge: false, deps });
  rmSync(home, { recursive: true, force: true });
  assert.equal(code, 0);
  const iDaemon = calls.findIndex((c) => c === 'engine service uninstall --role daemon');
  const iWb = calls.findIndex((c) => c === 'engine service uninstall --role workbench');
  const iNpm = calls.findIndex((c) => c.startsWith('npm uninstall'));
  assert.ok(iDaemon !== -1 && iWb !== -1 && iNpm !== -1, `调用序列不全: ${JSON.stringify(calls)}`);
  assert.ok(iDaemon < iWb && iWb < iNpm, '引擎受管服务必须先于 npm 卸载（引擎不在了就卸不了服务）');
});

test('uninstall：win32 跳过 posix 残留清理（launchctl/systemctl 零调用），引擎双组件照走', async () => {
  const { calls, deps, home } = fakeDeps({ platform: 'win32' });
  const code = await runUninstall({ purge: false, deps });
  rmSync(home, { recursive: true, force: true });
  assert.equal(code, 0);
  assert.ok(calls.some((c) => c === 'engine service uninstall --role daemon'), 'win32 也要卸引擎受管服务');
  assert.ok(calls.some((c) => c === 'engine service uninstall --role workbench'));
  assert.ok(!calls.some((c) => c.startsWith('launchctl') || c.startsWith('systemctl')), `win32 不得调 posix 工具: ${calls.join(' | ')}`);
});

test('uninstall：daemon 卸载失败不挡 workbench 与 npm 卸载，整体退出码非零', async () => {
  const { calls, deps, home } = fakeDeps({
    runEngineFn: async (args) => { calls.push(`engine ${args.join(' ')}`); return args.includes('daemon') ? 1 : 0; },
  });
  const code = await runUninstall({ purge: false, deps });
  rmSync(home, { recursive: true, force: true });
  assert.equal(code, 1, '单组件失败必须汇总非零（不谎报干净）');
  assert.ok(calls.some((c) => c === 'engine service uninstall --role workbench'), 'daemon 失败不得挡 workbench');
  assert.ok(calls.some((c) => c.startsWith('npm uninstall')), 'daemon 失败不得挡 npm 卸载');
});

test('uninstall --purge：清 ~/.p2p-net 与 ~/.devanywhere（tmp home 真文件系统）', async () => {
  const { deps, home } = fakeDeps();
  mkdirSync(join(home, '.p2p-net'), { recursive: true });
  mkdirSync(join(home, '.devanywhere'), { recursive: true });
  writeFileSync(join(home, '.p2p-net', 'config.json'), '{}');
  const code = await runUninstall({ purge: true, deps });
  assert.equal(code, 0);
  assert.ok(!existsSync(join(home, '.p2p-net')), '--purge 必须删 ~/.p2p-net');
  assert.ok(!existsSync(join(home, '.devanywhere')), '--purge 必须删 ~/.devanywhere');
  rmSync(home, { recursive: true, force: true });
});

test('uninstall 不带 --purge：配置目录保留', async () => {
  const { deps, home } = fakeDeps();
  mkdirSync(join(home, '.p2p-net'), { recursive: true });
  const code = await runUninstall({ purge: false, deps });
  assert.equal(code, 0);
  assert.ok(existsSync(join(home, '.p2p-net')), '无 --purge 不得删配置');
  rmSync(home, { recursive: true, force: true });
});

// ── 2026-10-23 中文 Windows 根治钉：npm 卸载同走 npm-cli.js 直调（不经 PATH shim） ──

test('uninstall：运行环境 npm-cli.js 在场 → npm 卸载走 execPath 直调；缺失 → PATH 回退（老装机兼容）', async () => {
  // 直调形态
  {
    const { calls, deps, home } = fakeDeps(); // platform linux
    const npmCli = runtimeNpmCliPath(home, 'linux', process.arch);
    mkdirSync(dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, '// stub\n');
    const code = await runUninstall({ purge: false, deps });
    rmSync(home, { recursive: true, force: true });
    assert.equal(code, 0);
    const npmCalls = calls.filter((c) => c.includes('uninstall -g'));
    assert.equal(npmCalls.length, 2, `两包卸载：${calls.join(' | ')}`);
    for (const c of npmCalls) {
      assert.ok(c.startsWith(`${process.execPath} `), `npm 必须经当前 node 直调：${c}`);
      assert.ok(c.includes(join('npm', 'bin', 'npm-cli.js')), `必须直指运行环境 npm-cli.js：${c}`);
    }
  }
  // 回退形态（无运行环境 = 现状面兼容）
  {
    const { calls, deps, home } = fakeDeps();
    const code = await runUninstall({ purge: false, deps });
    rmSync(home, { recursive: true, force: true });
    assert.equal(code, 0);
    const npmCalls = calls.filter((c) => c.includes('uninstall -g'));
    assert.equal(npmCalls.length, 2);
    assert.ok(npmCalls.every((c) => c.startsWith('npm uninstall -g ')), `无运行环境必须回退 PATH 形态：${calls.join(' | ')}`);
  }
});
