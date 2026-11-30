/** 安装脚本静态钉版（P2 Task 8）：i.sh / i.ps1 / runtime-manifest.json。
 *  真机行为验收在 P5（真实机器真实执行）；本文件钉静态契约：
 *  用户态（无 sudo/无管理员）、sha256 校验在场、manifest 三平台齐备且与脚本内嵌钉值一致（防漂移）、禁词审计。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const read = (p) => readFileSync(new URL(`../assets/${p}`, import.meta.url), 'utf8');

test('runtime-manifest.json：Node 版本钉版 + 平台条目齐备 + sha256 为 64 位 hex + 文件名与版本一致', () => {
  const m = JSON.parse(read('runtime-manifest.json'));
  assert.match(m.node, /^\d+\.\d+\.\d+$/);
  assert.match(m.base, /^https:\/\//);
  assert.match(m.baseFallback, /^https:\/\/nodejs\.org\//);
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win-x64']) {
    const p = m.platforms[key];
    assert.ok(p, `缺平台条目 ${key}`);
    assert.match(p.sha256, /^[0-9a-f]{64}$/, `${key} sha256 形态非法`);
    assert.ok(p.file.startsWith(`node-v${m.node}-`), `${key} 文件名与 node 版本不一致`);
  }
  assert.match(m.cli, /^https:\/\/.*devanywhere-latest\.tgz$/, 'CLI 必须取稳定别名（占位缺省不指向任何真实通道）');
});

test('i.sh：set -euo pipefail + sha256 校验 + 无 sudo + 禁词零命中 + bash -n 语法过', () => {
  const s = read('i.sh');
  assert.ok(s.includes('set -euo pipefail'), '缺安全模式');
  assert.match(s, /shasum -a 256|sha256sum/, '缺 sha256 校验');
  assert.ok(!/sudo/i.test(s), '脚本任何位置不得出现 sudo（含注释——C 端不该看到这个词）');
  for (const banned of ['p2p-net', 'daemon', 'relay', 'workbench', '19727', '3001']) {
    assert.ok(!s.toLowerCase().includes(banned.toLowerCase()), `i.sh 禁词命中: ${banned}`);
  }
  execFileSync('bash', ['-n', new URL('../assets/i.sh', import.meta.url).pathname], { stdio: 'pipe' });
});

test('i.ps1：Get-FileHash 校验 + Expand-Archive 用户态解压 + 无提权 + 禁词零命中', () => {
  const s = read('i.ps1');
  assert.match(s, /Get-FileHash/, '缺 sha256 校验');
  assert.match(s, /Expand-Archive/, '缺用户态解压');
  assert.ok(!/RunAs|runas/.test(s), '不得有提权面');
  assert.ok(!/sudo/i.test(s));
  for (const banned of ['p2p-net', 'daemon', 'relay', 'workbench', '19727', '3001']) {
    assert.ok(!s.toLowerCase().includes(banned.toLowerCase()), `i.ps1 禁词命中: ${banned}`);
  }
});

test('脚本与 manifest 钉值一致（防漂移）：每个平台 sha256 与文件名后缀必须在对应脚本中出现', () => {
  const m = JSON.parse(read('runtime-manifest.json'));
  const sh = read('i.sh');
  const ps = read('i.ps1');
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
    assert.ok(sh.includes(m.platforms[key].sha256), `i.sh 缺 ${key} 的 sha256 钉值`);
    const suffix = m.platforms[key].file.replace(`node-v${m.node}-`, '');
    assert.ok(sh.includes(suffix), `i.sh 缺 ${key} 的文件名后缀（${suffix}）`);
  }
  assert.ok(ps.includes(m.platforms['win-x64'].sha256), 'i.ps1 缺 win-x64 sha256 钉值');
  assert.ok(ps.includes(m.platforms['win-x64'].file.replace(`node-v${m.node}-`, '')), 'i.ps1 缺 win-x64 文件名后缀');
  // 两侧 node 版本与 CLI 别名同源
  assert.ok(sh.includes(m.node) && ps.includes(m.node), '脚本必须引用 manifest 钉的 node 版本');
  assert.ok(sh.includes('devanywhere-latest.tgz') && ps.includes('devanywhere-latest.tgz'));
});

test('PATH 持久化（终审 I2）：i.sh 幂等写 rc 文件；i.ps1 写用户域 Path——新终端可直接用 devanywhere', () => {
  const sh = read('i.sh');
  assert.match(sh, /\.zshrc/, 'i.sh 须写 zshrc');
  assert.match(sh, /\.bashrc/, 'i.sh 须写 bashrc');
  assert.match(sh, /grep -qF/, '幂等判定（grep -qF）必须在场——重复跑不得重复追加');
  const ps = read('i.ps1');
  assert.match(ps, /SetEnvironmentVariable\('Path'/, 'i.ps1 须持久化 Path');
  assert.match(ps, /'User'\)/, 'Path 写入用户域（免管理员）');
  assert.match(ps, /devanywhere\.cmd/, 'i.ps1 须在 ~/.devanywhere/bin 落 devanywhere.cmd 垫片（用户 Path 指向它）');
});


// ── 2026-10-23 大摸底 S 修复钉：自包含启动壳（干净机无 node 可跑）+ npm 直调钉前缀 ──

test('i.sh 自包含启动壳：软链形态退役 + npm 直调 npm-cli.js 钉前缀 + 壳就位校验 + 经壳进入登录', () => {
  const s = read('i.sh');
  assert.ok(!s.includes('ln -sf'), 'npm shim 软链形态必须退役（顺 $0 解析崩于干净机）');
  assert.match(s, /npm-cli\.js/, 'npm 必须直指运行环境内 npm-cli.js 真身（不经 shim 的 env node）');
  assert.match(s, /--prefix="?\$RT"?/, 'npm 全局前缀必须钉版到运行环境（防漂到用户 home）');
  assert.match(s, /write_launcher devanywhere /, '装机必须写 devanywhere 自包含启动壳');
  assert.match(s, /rm -f "\$DVA_HOME\/bin\/\$1"/, '写壳前必须 rm——旧装机软链直写会顺链误伤 shim 本体');
  assert.match(s, /exec [^\n]*\$RT\/bin\/node/, '壳必须 exec 钉版 node 绝对路径');
  assert.match(s, /\[ ! -x "\$DVA_HOME\/bin\/devanywhere" \]/, '壳就位校验必须在场（不假成功）');
  assert.ok(s.includes('"$DVA_HOME/bin/devanywhere" install'), '登录接力必须经启动壳（狗食同路）');
});

test('i.ps1 自包含启动壳：cmd/ps1 同构双写 + 直指 node.exe 与包入口 + 写前先清 + 不再垫片转手', () => {
  const s = read('i.ps1');
  assert.match(s, /devanywhere\.ps1/, 'ps1 壳同构必须在场');
  assert.match(s, /devanywhere\.cmd/, 'cmd 壳必须在场');
  assert.match(s, /%errorlevel%/, 'cmd 壳必须透传退出码');
  assert.match(s, /@args/, 'ps1 壳必须透传参数');
  assert.match(s, /node_modules\\@devanywhere\\cli\\bin\\devanywhere\.js/, '壳必须直指包入口真身（路径与 package.json name 同源）');
  assert.ok(!s.includes('$Rt\\devanywhere.cmd'), '不得再垫片转手给 npm shim（shim 前缀解析崩于干净机）');
  assert.match(s, /Remove-Item -Force \$CmdShim, \$PsShim/, '写壳前必须先清同名垫片/软链');
});


// ── 2026-10-23 大摸底 A4a 修复钉：i.ps1 不假成功（npm 真身直调 + 每步显式校验 + 失败即炸） ──

// ── 2026-10-23 中文 Windows 根治钉：壳路径 %USERPROFILE%/$env:USERPROFILE 相对化（壳文件纯 ASCII） ──

test('i.ps1 中文 Windows 根治：壳内容相对化写体 + 写前纯 ASCII 闸 + 读回展开校验壳内真身有效', () => {
  const s = read('i.ps1');
  assert.ok(s.includes('%USERPROFILE%\\$NodeExeRel'), 'cmd 壳必须以 %USERPROFILE% 占位（运行时展开，壳文件纯 ASCII）');
  assert.ok(s.includes('`$env:USERPROFILE\\$NodeExeRel'), 'ps1 壳必须以 $env:USERPROFILE 占位（写时 ` 转义 $）');
  assert.match(s, /Set-Content -Path \$CmdShim -Value \$CmdBody/, 'cmd 壳必须写相对化后的 $CmdBody');
  assert.match(s, /Set-Content -Path \$PsShim -Value \$PsBody/, 'ps1 壳必须写相对化后的 $PsBody');
  assert.ok(!/Set-Content[^\n]*(\$NodeExe|\$Entry)/.test(s), '壳内容不得再内嵌字面绝对路径（中文用户名曾被 ascii 吞成 ??）');
  assert.match(s, /纯 ASCII/, '写前纯 ASCII 闸必须在场（相对化失效宁炸不写坏壳）');
  assert.match(s, /\.Replace\('%USERPROFILE%', \$env:USERPROFILE\)/, '步后必答必须读回展开校验壳内路径有效（旧校验只查壳文件存在，坏壳曾通过）；字面 .Replace 防 -replace 替换串 $ 元字符坑');
});

test('i.ps1 不假成功：npm 直指 npm-cli.js 钉前缀 + 原生命令 $LASTEXITCODE 显式校验 + 成功语只在 try 尾部', () => {
  const s = read('i.ps1');
  assert.match(s, /npm-cli\.js/, 'npm 必须直指运行环境内 npm-cli.js 真身（npm.cmd 前缀解析崩于干净机）');
  assert.ok(!s.includes('npm.cmd'), 'npm.cmd shim 调用必须退役');
  assert.match(s, /--prefix \$Rt/, 'npm 全局前缀必须钉版到运行环境（实证曾漂到用户 home 报模块缺失）');
  // 每个原生调用（npm 装包、启动壳跑 install）后显式查 $LASTEXITCODE（PS 5.1 原生失败不吃 ErrorActionPreference）
  const checks = s.match(/\$LASTEXITCODE -ne 0/g) ?? [];
  assert.ok(checks.length >= 2, `原生调用步后校验不足（仅 ${checks.length} 处）`);
  assert.match(s, /& \$NodeExe \$NpmCli install -g --prefix \$Rt \$CliTgz\n\s*if \(\$LASTEXITCODE -ne 0\) \{ throw /, 'npm 步失败必须立即 throw');
  assert.match(s, /& \$CmdShim install\n\s*if \(\$LASTEXITCODE -ne 0\) \{ throw /, '登录接力步失败必须立即 throw');
  // 成功语只在 try 尾部（外层 catch 之前）——失败路径绝不到达（外层 catch 是最后一个）
  const iOk = s.indexOf('以后想用');
  const iCatch = s.lastIndexOf('} catch {');
  assert.ok(iOk > 0 && iCatch > 0 && iOk < iCatch, '成功语必须在 try 内、外层 catch 前——失败即炸不得打印成功语');
  assert.match(s, /安装没能完成：/, '失败收口人话必须在场');
  assert.match(s, /\$ErrorActionPreference = 'Stop'/, 'Stop 偏好必须在场');
  // 步后必答校验（运行环境双要件 + 包入口 + 启动壳）
  for (const pin of ['Test-Path \\$NodeExe', 'Test-Path \\$NpmCli', 'Test-Path \\$Entry', 'Test-Path \\$CmdShim']) {
    assert.match(s, new RegExp(pin), `缺步后必答校验：${pin}`);
  }
});
