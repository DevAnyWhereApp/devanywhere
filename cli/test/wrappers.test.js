/** wrappers.js 钉测试（2026-10-23 大摸底 S 修复钉）：
 *  ① 钉版同源——运行环境目录名从打包的 runtime-manifest.json 读（禁魔法猜测），平台映射齐备；
 *  ② 三入口壳生成——内容直指钉版 node + 各包 package.json bin 真入口、0755、幂等重写；
 *  ③ 软链陷阱——旧装机 bin/devanywhere 是指向 npm shim 的软链，写壳前必须 rm（否则顺链盖掉 shim 本体）；
 *  ④ 干净环境冒烟——env -i（PATH 无 node）下壳可直接跑（posix 实测）；spawn('p2p-net') 解析面 ENOENT 消失。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { ensureWrappers, homeRelativeShellPath, npmInvocation, platformKey, runtimeDir, runtimeNodePath, runtimeNpmCliPath, selfSufficientPath, WRAPPER_NAMES } from '../lib/wrappers.js';

const MANIFEST = JSON.parse(readFileSync(new URL('../assets/runtime-manifest.json', import.meta.url), 'utf8'));

/** 造一台「已装机」的家：钉版运行环境（假 node）+ 全局 npm 根（三包，bin 字段 + 真入口）。
 *  homeName 可造含中文/空格的 home（中文 Windows「张三」实证形态）。 */
function makeMachine({ withRuntime = true, missingEntry = null, homeName = 'dva-wrap-' } = {}) {
  const home = mkdtempSync(join(tmpdir(), homeName));
  const globalRoot = join(home, 'groot');
  const pkgs = [
    { name: 'devanywhere', dir: ['@devanywhere', 'cli'], bin: 'bin/devanywhere.js' },
    { name: 'p2p-net', dir: ['@devanywhere', 'p2p-net'], bin: 'dist/cli/bin.js' },
    { name: 'devanywhere-ui', dir: ['@devanywhere', 'ui'], bin: 'dist-server/server/modules/cli/cli.js' },
  ];
  for (const p of pkgs) {
    const dir = join(globalRoot, ...p.dir);
    mkdirSync(join(dir, ...p.bin.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: p.name, bin: { [p.name]: p.bin } }));
    if (missingEntry !== p.name) writeFileSync(join(dir, p.bin), '#!/usr/bin/env node\n');
  }
  let nodeBin = null;
  if (withRuntime) {
    nodeBin = runtimeNodePath(home, process.platform, process.arch);
    mkdirSync(join(nodeBin, '..'), { recursive: true });
    writeFileSync(nodeBin, '# fake node\n');
  }
  return { home, globalRoot, nodeBin, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test('钉版同源：目录名 = node-v<manifest.node>-<平台键>；支持平台映射齐备，不支持 → null', () => {
  for (const [platform, arch, key] of [
    ['darwin', 'arm64', 'darwin-arm64'],
    ['darwin', 'x64', 'darwin-x64'],
    ['linux', 'x64', 'linux-x64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['win32', 'x64', 'win-x64'],
  ]) {
    assert.equal(platformKey(platform, arch), key);
    assert.ok(runtimeDir('/home/x', platform, arch).endsWith(join('runtime', `node-v${MANIFEST.node}-${key}`)), '目录名必须与 manifest 钉版同源');
  }
  assert.equal(platformKey('freebsd', 'x64'), null);
  assert.equal(runtimeDir('/home/x', 'freebsd', 'x64'), null);
  assert.equal(runtimeNodePath('/h', 'linux', 'x64'), join('/h', '.devanywhere', 'runtime', `node-v${MANIFEST.node}-linux-x64`, 'bin', 'node'));
  assert.equal(runtimeNodePath('/h', 'win32', 'x64'), join('/h', '.devanywhere', 'runtime', `node-v${MANIFEST.node}-win-x64`, 'node.exe'));
});

test('posix：三入口壳写入 ~/.devanywhere/bin——内容直指钉版 node + bin 真入口，0755，幂等重写', () => {
  if (process.platform === 'win32') return;
  const m = makeMachine();
  try {
    const r = ensureWrappers({ home: m.home, platform: process.platform, arch: process.arch, globalRoot: m.globalRoot });
    assert.deepEqual(r.written.sort(), [...WRAPPER_NAMES].sort());
    assert.equal(r.skipped.length, 0);
    for (const name of WRAPPER_NAMES) {
      const p = join(m.home, '.devanywhere', 'bin', name);
      const body = readFileSync(p, 'utf8');
      assert.ok(body.startsWith('#!/bin/sh\n'), `${name} 缺 shebang`);
      assert.ok(body.includes(`exec "${m.nodeBin}" `), `${name} 必须直指钉版 node：${body}`);
      assert.ok(body.includes(m.globalRoot), `${name} 必须指向全局根下的包入口：${body}`);
      assert.ok(body.includes('"$@"'), `${name} 必须透传参数`);
      assert.equal(statSync(p).mode & 0o777, 0o755, `${name} 必须可执行`);
    }
    // 入口真身 = 各包 package.json bin 字段推导（非手拼）
    const engineBody = readFileSync(join(m.home, '.devanywhere', 'bin', 'p2p-net'), 'utf8');
    assert.ok(engineBody.includes(join('@devanywhere', 'p2p-net', 'dist', 'cli', 'bin.js')), engineBody);
    // 幂等重写不炸
    const r2 = ensureWrappers({ home: m.home, platform: process.platform, arch: process.arch, globalRoot: m.globalRoot });
    assert.equal(r2.written.length, 3);
  } finally {
    m.cleanup();
  }
});

test('软链陷阱：旧装机 bin/devanywhere 是指向 npm shim 的软链——写壳前 rm，shim 本体不受误伤', () => {
  if (process.platform === 'win32') return;
  const m = makeMachine();
  try {
    const binDir = join(m.home, '.devanywhere', 'bin');
    mkdirSync(binDir, { recursive: true });
    const shimBody = '#!/bin/sh\n# npm shim 本体（哨兵）\n';
    const shimPath = join(m.home, 'shim-target');
    writeFileSync(shimPath, shimBody);
    symlinkSync(shimPath, join(binDir, 'devanywhere'));
    ensureWrappers({ home: m.home, platform: process.platform, arch: process.arch, globalRoot: m.globalRoot });
    assert.equal(readFileSync(shimPath, 'utf8'), shimBody, '软链目标本体绝不得被改写');
    const p = join(binDir, 'devanywhere');
    assert.ok(!lstatSync(p).isSymbolicLink(), '原位必须是真文件壳而非软链');
    assert.ok(readFileSync(p, 'utf8').includes('exec "' + m.nodeBin + '"'));
  } finally {
    m.cleanup();
  }
});

test('入口缺失 → skipped 记因不写壳；运行环境不在 → runtimePresent=false 整体跳过（开发机直跑不炸）', () => {
  {
    const m = makeMachine({ missingEntry: 'p2p-net' });
    try {
      const r = ensureWrappers({ home: m.home, platform: process.platform, arch: process.arch, globalRoot: m.globalRoot });
      assert.equal(r.runtimePresent, true);
      assert.deepEqual(r.skipped, [{ name: 'p2p-net', reason: 'entry-missing' }]);
      assert.equal(existsSync(join(m.home, '.devanywhere', 'bin', 'p2p-net')), false, '缺入口不得写断壳');
      assert.equal(r.written.length, 2);
    } finally {
      m.cleanup();
    }
  }
  {
    const m = makeMachine({ withRuntime: false });
    try {
      const r = ensureWrappers({ home: m.home, platform: process.platform, arch: process.arch, globalRoot: m.globalRoot });
      assert.equal(r.runtimePresent, false);
      assert.equal(r.written.length, 0);
      assert.equal(existsSync(join(m.home, '.devanywhere', 'bin')), false, '运行环境不在不得造壳目录');
    } finally {
      m.cleanup();
    }
  }
});

test('win32 形态：.cmd 与 .ps1 同构双写——home 前缀一律 %USERPROFILE%/$env:USERPROFILE 占位 + %* / @args 透传', () => {
  const m = makeMachine();
  try {
    const nodeBinWin = runtimeNodePath(m.home, 'win32', 'x64');
    mkdirSync(join(nodeBinWin, '..'), { recursive: true });
    writeFileSync(nodeBinWin, 'REM fake\n');
    const r = ensureWrappers({ home: m.home, platform: 'win32', arch: 'x64', globalRoot: m.globalRoot });
    assert.equal(r.written.length, 3);
    const binDir = join(m.home, '.devanywhere', 'bin');
    const cmd = readFileSync(join(binDir, 'devanywhere.cmd'), 'utf8');
    const ps1 = readFileSync(join(binDir, 'devanywhere.ps1'), 'utf8');
    // 中文 Windows 根治（2026-10-23 中文用户名 Windows 机实证）：node/entry 均在 home 下 → 壳内必须占位展开，不得字面内嵌绝对路径
    assert.ok(cmd.includes('"%USERPROFILE%\\'), `cmd 壳必须以 %USERPROFILE% 占位：${cmd}`);
    assert.ok(!cmd.includes(nodeBinWin), `cmd 壳不得字面内嵌 home 下绝对路径：${cmd}`);
    assert.ok(cmd.includes('%*'), 'cmd 壳须透传参数');
    assert.ok(ps1.includes('& "$env:USERPROFILE\\'), `ps1 壳必须以 $env:USERPROFILE 占位：${ps1}`);
    assert.ok(ps1.includes('@args'), 'ps1 壳须透传参数');
    assert.ok(cmd.includes('bin\\devanywhere.js') || cmd.includes('bin/devanywhere.js'), cmd);
  } finally {
    m.cleanup();
  }
});

// ── 2026-10-23 中文 Windows 根治（中文用户名 Windows 机实证，用户名「张三」）：壳内容相对化纯 ASCII ──

test('homeRelativeShellPath：home 前缀 → 占位（分隔符归一/大小写不敏感/段边界防误吃），非 home 前缀原样保留', () => {
  assert.equal(
    homeRelativeShellPath('C:\\Users\\张三\\.devanywhere\\runtime\\x\\node.exe', 'C:\\Users\\张三', '%USERPROFILE%'),
    '%USERPROFILE%\\.devanywhere\\runtime\\x\\node.exe',
  );
  assert.equal(homeRelativeShellPath('C:/Users/张三/x.exe', 'C:\\Users\\张三', '%USERPROFILE%'), '%USERPROFILE%\\x.exe', '正斜杠输入须归一');
  assert.equal(homeRelativeShellPath('c:\\users\\张三\\x.exe', 'C:\\Users\\张三', '%USERPROFILE%'), '%USERPROFILE%\\x.exe', 'NTFS 大小写不敏感');
  assert.equal(homeRelativeShellPath('C:\\Users\\张三', 'C:\\Users\\张三\\', '%USERPROFILE%'), '%USERPROFILE%', 'home 尾部分隔符须归一');
  assert.equal(
    homeRelativeShellPath('C:\\Users\\张三2\\x.exe', 'C:\\Users\\张三', '%USERPROFILE%'),
    'C:\\Users\\张三2\\x.exe',
    '段边界防误吃：张三2 不是张三的子路径',
  );
  assert.equal(
    homeRelativeShellPath('C:\\other\\张三\\x.exe', 'C:\\Users\\张三', '%USERPROFILE%'),
    'C:\\other\\张三\\x.exe',
    '非 home 前缀路径原样保留',
  );
  assert.equal(
    homeRelativeShellPath('D:\\tools\\node.exe', 'C:\\Users\\张三', '$env:USERPROFILE'),
    'D:\\tools\\node.exe',
    '跨盘符不得替换',
  );
  assert.equal(homeRelativeShellPath('C:\\Users\\张三\\x.exe', '', '%USERPROFILE%'), 'C:\\Users\\张三\\x.exe', 'home 为空不得替换');
});

test('win32 壳纯 ASCII 免疫（中文 Windows 根治）：含中文/空格 home 下 .cmd/.ps1 每个字节 < 128 且占位在场', () => {
  const m = makeMachine({ homeName: 'dva-wrap-张三 hm-' }); // 中文用户名 Windows 机实证形态：用户名「张三」+ 空格
  try {
    const nodeBinWin = runtimeNodePath(m.home, 'win32', 'x64');
    mkdirSync(join(nodeBinWin, '..'), { recursive: true });
    writeFileSync(nodeBinWin, 'REM fake\n');
    const r = ensureWrappers({ home: m.home, platform: 'win32', arch: 'x64', globalRoot: m.globalRoot });
    assert.equal(r.written.length, 3);
    const binDir = join(m.home, '.devanywhere', 'bin');
    for (const name of WRAPPER_NAMES) {
      const cmd = readFileSync(join(binDir, `${name}.cmd`), 'utf8');
      const ps1 = readFileSync(join(binDir, `${name}.ps1`), 'utf8');
      for (const [label, body] of [['cmd', cmd], ['ps1', ps1]]) {
        assert.ok(
          [...body].every((ch) => ch.codePointAt(0) < 128),
          `${name}.${label} 壳必须纯 ASCII（任何控制台代码页免疫）：${JSON.stringify(body)}`,
        );
        assert.ok(!body.includes('张三'), `${name}.${label} 壳不得内嵌字面非 ASCII 用户名`);
      }
      assert.ok(cmd.includes('"%USERPROFILE%\\.devanywhere\\runtime\\node-v'), `${name}.cmd 缺 %USERPROFILE% 占位：${cmd}`);
      assert.ok(cmd.includes('exit /b %errorlevel%'), `${name}.cmd 须透传退出码`);
      assert.ok(ps1.includes('& "$env:USERPROFILE\\.devanywhere\\runtime\\node-v'), `${name}.ps1 缺 $env:USERPROFILE 占位：${ps1}`);
      assert.ok(ps1.includes('exit $LASTEXITCODE'), `${name}.ps1 须透传退出码`);
    }
  } finally {
    m.cleanup();
  }
});

test('干净环境冒烟（posix）：env -i（PATH 无 node、HOME 全新）下壳直接跑通 --version 形态', () => {
  if (process.platform === 'win32') return;
  const m = makeMachine({ withRuntime: false });
  try {
    // 假运行环境：node = 当前进程 node 的软链（绝对路径照指，PATH 无 node 是本案要害）
    const nodeBin = runtimeNodePath(m.home, process.platform, process.arch);
    mkdirSync(join(nodeBin, '..'), { recursive: true });
    symlinkSync(process.execPath, nodeBin);
    const entry = join(m.globalRoot, '@devanywhere', 'cli', 'bin', 'devanywhere.js');
    writeFileSync(entry, 'console.log("clean-ok");\n');
    ensureWrappers({ home: m.home, platform: process.platform, arch: process.arch, globalRoot: m.globalRoot });
    const out = execFileSync(join(m.home, '.devanywhere', 'bin', 'devanywhere'), ['--version'], {
      env: { HOME: m.home, PATH: '/usr/bin:/bin' }, // env -i 等价面：无 node 的干净 PATH
      encoding: 'utf8',
    });
    assert.equal(out.trim(), 'clean-ok', '壳在 PATH 无 node 的干净环境必须可跑');
  } finally {
    m.cleanup();
  }
});

test('解析面钉（posix）：PATH 只含壳目录时 spawn 引擎名 ENOENT 消失', () => {
  if (process.platform === 'win32') return;
  const m = makeMachine({ withRuntime: false });
  try {
    const nodeBin = runtimeNodePath(m.home, process.platform, process.arch);
    mkdirSync(join(nodeBin, '..'), { recursive: true });
    symlinkSync(process.execPath, nodeBin);
    writeFileSync(join(m.globalRoot, '@devanywhere', 'p2p-net', 'dist', 'cli', 'bin.js'), 'console.log("engine-ok");\n');
    ensureWrappers({ home: m.home, platform: process.platform, arch: process.arch, globalRoot: m.globalRoot });
    const r = spawnSync('p2p-net', ['--version'], {
      env: { HOME: m.home, PATH: `${join(m.home, '.devanywhere', 'bin')}${delimiter}/usr/bin:/bin` },
      encoding: 'utf8',
    });
    assert.equal(r.error, undefined, `有壳后 spawn 不得再 ENOENT：${r.error?.message ?? ''}`);
    assert.equal(r.stdout.trim(), 'engine-ok');
    assert.equal(r.status, 0);
  } finally {
    m.cleanup();
  }
});

test('自给 PATH：壳目录与钉版运行环境 bin 按序 prepend（去重、保留原序）', () => {
  const home = mkdtempSync(join(tmpdir(), 'dva-path-'));
  try {
    const binDir = join(home, '.devanywhere', 'bin');
    const p = selfSufficientPath(`/usr/bin${delimiter}/bin`, home, 'darwin', 'arm64');
    const parts = p.split(delimiter);
    assert.equal(parts[0], binDir, '壳目录居首');
    assert.deepEqual(parts.slice(1), ['/usr/bin', '/bin'], '运行环境不在 → 只补壳目录');
    // 运行环境在场 → 其 bin 紧随壳目录
    const nodeBin = runtimeNodePath(home, 'darwin', 'arm64');
    mkdirSync(join(nodeBin, '..'), { recursive: true });
    writeFileSync(nodeBin, '# fake\n');
    chmodSync(nodeBin, 0o755);
    const p2 = selfSufficientPath(`${binDir}${delimiter}/usr/bin`, home, 'darwin', 'arm64'); // 壳目录已在 → 不重复
    const parts2 = p2.split(delimiter);
    assert.deepEqual(parts2, [binDir, join(nodeBin, '..'), '/usr/bin'], '去重 + 按序（运行环境 bin 紧随壳目录）');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 2026-10-23 中文 Windows 根治（npm 直调）：npm-cli.js 真身推导 + execPath 直调/PATH 回退 ──

test('npmInvocation：运行环境 npm-cli.js 在场 → execPath 直调（win/posix 双布局）；不在/无 home/平台不在通道 → PATH 回退', () => {
  const home = mkdtempSync(join(tmpdir(), 'dva-npminv-'));
  const execPath = join(home, 'fake-node'); // 桩：实证调用形态只关心「当前 node 绝对路径 + npm-cli.js」
  try {
    // win32 布局：<rt>\node_modules\npm\bin\npm-cli.js
    const winCli = runtimeNpmCliPath(home, 'win32', 'x64');
    assert.ok(winCli.endsWith(join('node_modules', 'npm', 'bin', 'npm-cli.js')), `win npm-cli 布局：${winCli}`);
    assert.ok(winCli.startsWith(join(home, '.devanywhere', 'runtime')), 'npm-cli 必须在钉版运行环境内');
    // 文件不在 → PATH 回退（老装机兼容）
    assert.deepEqual(
      npmInvocation(['root', '-g'], { home, platform: 'win32', arch: 'x64', execPath }),
      { cmd: 'npm', args: ['root', '-g'], via: 'path' },
    );
    mkdirSync(join(winCli, '..'), { recursive: true });
    writeFileSync(winCli, '// stub\n');
    // 在场 → execPath 直调，args 首项 npm-cli.js 绝对路径
    const inv = npmInvocation(['install', '-g', 'x.tgz'], { home, platform: 'win32', arch: 'x64', execPath });
    assert.deepEqual(inv, { cmd: execPath, args: [winCli, 'install', '-g', 'x.tgz'], via: 'npm-cli' });
    // posix 布局：<rt>/lib/node_modules/npm/bin/npm-cli.js
    const nixCli = runtimeNpmCliPath(home, 'linux', 'x64');
    assert.ok(nixCli.endsWith(join('lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')), `posix npm-cli 布局：${nixCli}`);
    mkdirSync(join(nixCli, '..'), { recursive: true });
    writeFileSync(nixCli, '// stub\n');
    const inv2 = npmInvocation(['root', '-g'], { home, platform: 'linux', arch: 'x64', execPath });
    assert.deepEqual(inv2, { cmd: execPath, args: [nixCli, 'root', '-g'], via: 'npm-cli' });
    // 平台不在装机通道 / home 缺失 → PATH 回退（直调绝不到处乱指）
    assert.equal(npmInvocation(['x'], { home, platform: 'freebsd', arch: 'x64', execPath }).via, 'path');
    assert.equal(npmInvocation(['x'], { execPath }).via, 'path');
    assert.equal(runtimeNpmCliPath(home, 'freebsd', 'x64'), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
