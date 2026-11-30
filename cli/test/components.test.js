/** 组件编排测试（Task 5）：service <verb> 的 --component 解析与投递；
 *  工作台未装时如实 not-ready（不冒充成功）；绝不 vendor 厂商源码、绝不自己写 unit/plist。
 *  全部注入 fake（exec/engine/out），零真实 npm/launchctl/systemctl。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseComponent, runComponents, engineArgsFor } from '../lib/components.js';

const okExec = (stdout = '') => async () => ({ code: 0, stdout, stderr: '' });

test('parseComponent：缺省 daemon；合法值透传；非法值人话拒绝', () => {
  assert.deepEqual(parseComponent(['install']), { component: 'daemon', passthrough: ['install'] });
  assert.deepEqual(parseComponent(['install', '--component', 'workbench']), { component: 'workbench', passthrough: ['install'] });
  assert.deepEqual(parseComponent(['status', '--json', '--component', 'all']), { component: 'all', passthrough: ['status', '--json'] });
  assert.throws(() => parseComponent(['install', '--component', 'bogus']), /--component 只能是 daemon\|workbench\|all/);
  assert.throws(() => parseComponent(['install', '--component']), /--component 只能是/);
});

test('engineArgsFor：daemon 走裸动词；workbench 强制 --role workbench 且剥掉 component 值', () => {
  assert.deepEqual(engineArgsFor('daemon', 'install', ['--start', '--component', 'all']), ['service', 'install', '--start']);
  const w = engineArgsFor('workbench', 'install', ['--component', 'workbench']);
  assert.deepEqual(w, ['service', 'install', '--role', 'workbench']);
});

test('runComponents(workbench)：未装工作台 → 如实 not-ready，退出码非零，不调引擎', async () => {
  const lines = [];
  const calls = [];
  const code = await runComponents({
    argv: ['install'],
    component: 'workbench',
    deps: {
      execFn: okExec('/nonexistent-prefix'),
      runEngineFn: async (args) => { calls.push(args); return 0; },
      out: (l) => lines.push(l),
    },
  });
  assert.equal(code, 1, '未装工作台必须非零（不冒充成功）');
  assert.ok(lines.some((l) => l.includes('未安装')), lines.join(' | '));
  assert.equal(calls.length, 0, '不得在入口未知时乱调引擎');
});

test('runComponents(all)：两组顺序执行；任一失败整体非零', async () => {
  const seq = [];
  const code = await runComponents({
    argv: ['status'],
    component: 'all',
    deps: {
      execFn: okExec('/nonexistent'),
      runEngineFn: async (args) => { seq.push(args[1]); return 0; },
      out: () => {},
    },
  });
  // daemon 成功、workbench 因未装而失败 → 整体非零
  assert.equal(code, 1);
  assert.deepEqual(seq, ['status'], '只应投递 daemon（workbench 入口未知时跳过）');
});

test('runComponents(daemon)：原样投递动词与选项（含 --json/--start 透传）', async () => {
  const calls = [];
  const code = await runComponents({
    argv: ['status', '--json'],
    component: 'daemon',
    deps: { execFn: okExec(), runEngineFn: async (a) => { calls.push(a); return 0; }, out: () => {} },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls[0], ['service', 'status', '--json']);
});

// ── P2 Task 2：workbench 入口统一推导（修 unix 缺 lib 段 + 错指 bin 包装） ──

test('resolveWorkbenchEntry：npm root -g 给根（npm 自己分平台）+ package.json main 推导入口', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'dva-resolve-')); // 扮演 npm root -g 的输出（unix 形态含 lib 段由 npm 决定）
  const pkgDir = join(root, '@devanywhere', 'ui');
  mkdirSync(join(pkgDir, 'dist-server', 'server'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ main: 'dist-server/server/index.js' }));
  writeFileSync(join(pkgDir, 'dist-server', 'server', 'index.js'), '// stub');
  const cmds = [];
  const execFn = async (cmd, args) => { cmds.push([cmd, ...args]); return { code: 0, stdout: root, stderr: '' }; };
  try {
    const { resolveWorkbenchEntry } = await import('../lib/resolve.js');
    const entry = await resolveWorkbenchEntry(execFn);
    assert.equal(entry, join(root, '@devanywhere', 'ui', 'dist-server', 'server', 'index.js'));
    assert.deepEqual(cmds[0], ['npm', 'root', '-g'], '必须用 npm root -g（npm 分平台给根），禁止 npm prefix -g 手拼');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runComponents(workbench)：已装 → --entry 指向 package.json main 的真入口（不再是 bin 包装）', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'dva-components-'));
  const pkgDir = join(root, '@devanywhere', 'ui');
  mkdirSync(join(pkgDir, 'dist-server', 'server'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ main: 'dist-server/server/index.js' }));
  writeFileSync(join(pkgDir, 'dist-server', 'server', 'index.js'), '// stub');
  const calls = [];
  try {
    const code = await runComponents({
      argv: ['install'],
      component: 'workbench',
      deps: {
        execFn: async () => ({ code: 0, stdout: root, stderr: '' }),
        runEngineFn: async (args) => { calls.push(args); return 0; },
        out: () => {},
      },
    });
    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    const entry = calls[0][calls[0].indexOf('--entry') + 1];
    assert.ok(entry.endsWith(join('dist-server', 'server', 'index.js')), `entry 应是 package.json main 真入口：${entry}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 2026-10-23 中文 Windows 根治钉：workbench 入口推导的 npm root -g 同走 npm-cli.js 直调 ──

test('resolveWorkbenchEntry：运行环境 npm-cli.js 在场 → npm root -g 走 execPath 直调形态（不经 PATH shim）', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, dirname } = await import('node:path');
  const { runtimeNpmCliPath } = await import('../lib/wrappers.js');
  const home = mkdtempSync(join(tmpdir(), 'dva-resolve-home-'));
  const root = mkdtempSync(join(tmpdir(), 'dva-resolve-root-'));
  const pkgDir = join(root, '@devanywhere', 'ui');
  mkdirSync(join(pkgDir, 'dist-server', 'server'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ main: 'dist-server/server/index.js' }));
  writeFileSync(join(pkgDir, 'dist-server', 'server', 'index.js'), '// stub');
  const npmCli = runtimeNpmCliPath(home, 'linux', 'x64');
  mkdirSync(dirname(npmCli), { recursive: true });
  writeFileSync(npmCli, '// stub\n');
  const cmds = [];
  const execFn = async (cmd, args) => { cmds.push([cmd, ...args]); return { code: 0, stdout: root, stderr: '' }; };
  try {
    const { resolveWorkbenchEntry } = await import('../lib/resolve.js');
    const entry = await resolveWorkbenchEntry(execFn, { home, platform: 'linux', arch: 'x64' });
    assert.ok(entry.startsWith(root), entry);
    assert.equal(cmds[0][0], process.execPath, 'npm 必须经当前 node 直调（不经 PATH shim）');
    assert.equal(cmds[0][1], npmCli, 'args 首项必须是运行环境 npm-cli.js 绝对路径');
    assert.deepEqual(cmds[0].slice(2), ['root', '-g']);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
