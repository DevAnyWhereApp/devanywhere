/** 引擎/工作台包名参数化钉测（公开主仓 Task 4，S16 单源）：
 *  ① 默认包名 = @devanywhere/p2p-net、@devanywhere/ui（engineEntryPath / resolveWorkbenchEntry /
 *     uninstall / wrappers 四处消费同一单源模块 lib/pkg-names.js——默认名禁止第二份硬编码）；
 *  ② env 覆盖生效：DEVANYWHERE_ENGINE_PKG / DEVANYWHERE_UI_PKG 整体切换（拼接路径/卸载名/壳入口随之）；
 *  ③ 覆盖是全名替换（值形如 @scope/name），不是 scope 替换。
 *  全部注入（显式 env 对象 / fake exec / tmp 根），零真实 npm、零 process.env 污染。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { DEFAULT_ENGINE_PKG, DEFAULT_UI_PKG, ENGINE_PKG_ENV, UI_PKG_ENV, enginePkg, uiPkg, pkgSegments } from '../lib/pkg-names.js';
import { engineEntryPath } from '../lib/engine.js';
import { resolveWorkbenchEntry } from '../lib/resolve.js';
import { runUninstall } from '../lib/uninstall.js';
import { ensureWrappers, runtimeNodePath } from '../lib/wrappers.js';

const HOME = '/home/tester';

test('默认包名（S16 单源常量）：引擎 @devanywhere/p2p-net、工作台 @devanywhere/ui；env 名钉版', () => {
  assert.equal(DEFAULT_ENGINE_PKG, '@devanywhere/p2p-net');
  assert.equal(DEFAULT_UI_PKG, '@devanywhere/ui');
  assert.equal(ENGINE_PKG_ENV, 'DEVANYWHERE_ENGINE_PKG');
  assert.equal(UI_PKG_ENV, 'DEVANYWHERE_UI_PKG');
  assert.equal(enginePkg({}), '@devanywhere/p2p-net');
  assert.equal(uiPkg({}), '@devanywhere/ui');
});

test('pkgSegments：@scope/name → 两段；裸名 → 单段（npm 全局根目录拼接用）', () => {
  assert.deepEqual(pkgSegments('@devanywhere/p2p-net'), ['@devanywhere', 'p2p-net']);
  assert.deepEqual(pkgSegments('devanywhere'), ['devanywhere']);
});

test('① engineEntryPath 默认拼 @devanywhere/p2p-net 的 dist/cli/bin.js', () => {
  const p = engineEntryPath(HOME, 'win32', 'x64');
  assert.ok(p, 'win32/x64 在装机通道内，入口不得为 null');
  assert.ok(p.includes(join('node_modules', '@devanywhere', 'p2p-net', 'dist', 'cli', 'bin.js')), p);
});

test('② DEVANYWHERE_ENGINE_PKG 覆盖 → 引擎入口路径整体随覆盖名走', () => {
  const p = engineEntryPath(HOME, 'win32', 'x64', { [ENGINE_PKG_ENV]: '@engine-over/net' });
  assert.ok(p.includes(join('node_modules', '@engine-over', 'net', 'dist', 'cli', 'bin.js')), p);
  assert.ok(!p.includes('@devanywhere'), '覆盖后默认名不得残留');
});

test('① resolveWorkbenchEntry 默认读 @devanywhere/ui 包目录', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dva-pkgname-ui-'));
  try {
    const pkgDir = join(root, '@devanywhere', 'ui');
    mkdirSync(join(pkgDir, 'dist-server', 'server'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ main: 'dist-server/server/index.js' }));
    writeFileSync(join(pkgDir, 'dist-server', 'server', 'index.js'), '// stub');
    const execFn = async () => ({ code: 0, stdout: root, stderr: '' });
    const entry = await resolveWorkbenchEntry(execFn);
    assert.equal(entry, join(root, '@devanywhere', 'ui', 'dist-server', 'server', 'index.js'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('② DEVANYWHERE_UI_PKG 覆盖 → 工作台入口在覆盖包目录下解析', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dva-pkgname-uienv-'));
  try {
    const pkgDir = join(root, '@ui-over', 'workbench');
    mkdirSync(join(pkgDir, 'custom'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ main: 'custom/server.js' }));
    writeFileSync(join(pkgDir, 'custom', 'server.js'), '// stub');
    const execFn = async () => ({ code: 0, stdout: root, stderr: '' });
    const entry = await resolveWorkbenchEntry(execFn, {}, { [UI_PKG_ENV]: '@ui-over/workbench' });
    assert.equal(entry, join(root, '@ui-over', 'workbench', 'custom', 'server.js'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('② uninstall 受同款 env 覆盖——卸载的是 env 指定的实际安装名', async () => {
  const calls = [];
  const deps = {
    execFn: async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { code: 0, stdout: '', stderr: '' }; },
    runEngineFn: async () => 0,
    out: () => {},
    home: mkdtempSync(join(tmpdir(), 'dva-pkgname-un-')),
    platform: 'linux',
    env: { [ENGINE_PKG_ENV]: '@engine-over/net', [UI_PKG_ENV]: '@ui-over/workbench' },
  };
  try {
    const code = await runUninstall({ purge: false, deps });
    assert.equal(code, 0);
    assert.ok(calls.some((c) => c === 'npm uninstall -g @ui-over/workbench'), `卸载名须随 UI env：${calls.join(' | ')}`);
    assert.ok(calls.some((c) => c === 'npm uninstall -g @engine-over/net'), `卸载名须随引擎 env：${calls.join(' | ')}`);
    assert.ok(!calls.some((c) => c.includes('@devanywhere')), '覆盖后默认名不得残留');
  } finally {
    rmSync(deps.home, { recursive: true, force: true });
  }
});

test('② ensureWrappers 受同款 env 覆盖——壳入口解析在覆盖包目录下（含 @scope 两段布局）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dva-pkgname-wrap-'));
  try {
    const globalRoot = join(home, 'groot');
    const entryRel = 'dist/cli/bin.js';
    const engineDir = join(globalRoot, '@engine-over', 'net');
    mkdirSync(dirname(join(engineDir, entryRel)), { recursive: true });
    writeFileSync(join(engineDir, 'package.json'), JSON.stringify({ name: '@engine-over/net', bin: { 'p2p-net': entryRel } }));
    writeFileSync(join(engineDir, entryRel), '#!/usr/bin/env node\n');
    // 工作台与 CLI 用默认名（只覆盖引擎——证明覆盖是按包名各自的）
    const uiDir = join(globalRoot, '@devanywhere', 'ui');
    const uiBin = 'dist-server/server/modules/cli/cli.js';
    mkdirSync(dirname(join(uiDir, uiBin)), { recursive: true });
    writeFileSync(join(uiDir, 'package.json'), JSON.stringify({ name: '@devanywhere/ui', bin: { 'devanywhere-ui': uiBin } }));
    writeFileSync(join(uiDir, uiBin), '#!/usr/bin/env node\n');
    const cliDir = join(globalRoot, '@devanywhere', 'cli');
    mkdirSync(dirname(join(cliDir, 'bin/devanywhere.js')), { recursive: true });
    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ name: '@devanywhere/cli', bin: { devanywhere: 'bin/devanywhere.js' } }));
    writeFileSync(join(cliDir, 'bin/devanywhere.js'), '#!/usr/bin/env node\n');
    // 钉版运行环境（假 node）
    const nodeBin = runtimeNodePath(home, process.platform, process.arch);
    mkdirSync(dirname(nodeBin), { recursive: true });
    writeFileSync(nodeBin, '# fake node\n');
    const r = ensureWrappers({
      home, platform: process.platform, arch: process.arch, globalRoot,
      env: { [ENGINE_PKG_ENV]: '@engine-over/net' },
    });
    assert.equal(r.runtimePresent, true);
    assert.deepEqual(r.written.sort(), ['devanywhere', 'devanywhere-ui', 'p2p-net']);
    const body = readFileSync(join(home, '.devanywhere', 'bin', 'p2p-net'), 'utf8');
    assert.ok(body.includes(join('@engine-over', 'net', 'dist', 'cli', 'bin.js')), `壳必须指向覆盖后的引擎入口：${body}`);
    const uiBody = readFileSync(join(home, '.devanywhere', 'bin', 'devanywhere-ui'), 'utf8');
    assert.ok(uiBody.includes(join('@devanywhere', 'ui', 'dist-server')), `未覆盖包仍走默认名：${uiBody}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
