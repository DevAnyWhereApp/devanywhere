/** 自包含启动壳生成（2026-10-23 大摸底 S 修复）：~/.devanywhere/bin 下三入口
 *  （本 CLI + 引擎 + 工作台）的壳直指钉版运行环境的 node 与包入口——干净机器
 *  （PATH 里没有 node）上命令从此可跑；可运行性不再依赖 npm shim 的 env node 解析。
 *  运行环境目录名钉版（node-v<manifest.node>-<平台键>）与本模块打包的 runtime-manifest.json 同源
 *  （i.sh/i.ps1 内嵌钉值由 bootstrap.test.js 对拍防漂移）——禁止魔法猜测。
 *  幂等：每次 install 重写（自愈旧装机）；写前先 rm——旧装机的 bin 软链指向 npm shim，
 *  直接写会顺软链把 shim 本体盖掉。
 *  win 壳路径相对化（2026-10-23 中文用户名 Windows 机实证根治）：壳内嵌字面
 *  非 ASCII 路径在任何固定编码下都不可能通吃（cmd 按当前控制台代码页解码——本地终端 936=GBK、
 *  OpenSSH 会话 65001=UTF-8 互读对方产物皆乱码）——home 前缀一律写成 %USERPROFILE%/$env:USERPROFILE
 *  由壳运行时展开，壳文件保持纯 ASCII、任何代码页免疫；posix sh 壳天然 utf8 无此坑，不动。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { enginePkg, pkgSegments, uiPkg } from './pkg-names.js';

const RUNTIME_MANIFEST = JSON.parse(readFileSync(new URL('../assets/runtime-manifest.json', import.meta.url), 'utf8'));

/** CLI 自身包名：单一事实源 = 本包 package.json 的 name（npm 全局安装目录随包名走，
 *  壳入口推导/i.sh 启动壳路径必须与之同源——改名只动 package.json 一处）。 */
const SELF_PKG_NAME = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;

/** 三入口命令名（壳文件名/用户可见命令，不随包名 env 覆盖变化）。 */
const TARGET_NAMES = ['devanywhere', 'p2p-net', 'devanywhere-ui'];

export const WRAPPER_NAMES = TARGET_NAMES;

/** 三入口 → 全局 npm 根下的包目录（bin 真入口读各包 package.json 的 bin 字段，不手拼死路径）。
 *  引擎/工作台包名 S16 单源（pkg-names.js），env 可整体覆盖；CLI 自身条目随 package.json name。 */
function targets(env = process.env) {
  return [
    { name: 'devanywhere', pkg: pkgSegments(SELF_PKG_NAME) },
    { name: 'p2p-net', pkg: pkgSegments(enginePkg(env)) },
    { name: 'devanywhere-ui', pkg: pkgSegments(uiPkg(env)) },
  ];
}

/** process.platform/arch → manifest 平台键；不支持的组合 → null（该机器不在装机通道内）。 */
export function platformKey(platform, arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'linux' && (arch === 'arm64' || arch === 'arm')) return 'linux-arm64';
  if (platform === 'win32' && arch === 'x64') return 'win-x64';
  return null;
}

/** 钉版运行环境目录；平台不支持 → null。 */
export function runtimeDir(home, platform, arch) {
  const key = platformKey(platform, arch);
  if (!key || !RUNTIME_MANIFEST.platforms[key]) return null;
  return join(home, '.devanywhere', 'runtime', `node-v${RUNTIME_MANIFEST.node}-${key}`);
}

/** 运行环境的 node 二进制绝对路径（posix: bin/node；win32: node.exe）。 */
export function runtimeNodePath(home, platform, arch) {
  const dir = runtimeDir(home, platform, arch);
  if (!dir) return null;
  return platform === 'win32' ? join(dir, 'node.exe') : join(dir, 'bin', 'node');
}

/** 钉版运行环境内 npm 真身（npm-cli.js）绝对路径（win32: node_modules/npm/bin；posix: lib/node_modules/npm/bin）；
 *  平台不在装机通道 → null。与 i.sh/i.ps1 内嵌直调形态同源（同一 runtimeDir 推导，禁魔法猜测）。 */
export function runtimeNpmCliPath(home, platform, arch) {
  const dir = runtimeDir(home, platform, arch);
  if (!dir) return null;
  return platform === 'win32'
    ? join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : join(dir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

/** npm 调用形态（2026-10-23 中文 Windows 根治）：运行环境 npm-cli.js 在场 → 当前 node（process.execPath）
 *  直调，args 首项为 npm-cli.js 绝对路径——不经 PATH 的 npm shim（中文用户名 Windows 机实证：系统 PATH 残留坏 shim
 *  用 %CD% 相对推导 prefix，ssh 登录 cwd=home 时拼出不存在的 <home>\node_modules\npm\bin\npm-cli.js，
 *  install 必炸 MODULE_NOT_FOUND）；npm-cli.js 不在（老装机/开发机直跑）→ 回退 PATH 的 npm，
 *  回退由调用方如实记一行诊断。execFn 契约面：win32 直调时 cmd=execPath（绝对路径无 shim 解析问题）。
 *  返回 { cmd, args, via: 'npm-cli' | 'path' }。 */
export function npmInvocation(npmArgs, { home, platform = process.platform, arch = process.arch, execPath = process.execPath, existsImpl = existsSync } = {}) {
  const cli = home ? runtimeNpmCliPath(home, platform, arch) : null;
  if (cli && existsImpl(cli)) return { cmd: execPath, args: [cli, ...npmArgs], via: 'npm-cli' };
  return { cmd: 'npm', args: [...npmArgs], via: 'path' };
}

/** 包入口真路径：读已装包 package.json 的 bin 字段（对象取同名键，字符串直接用）；读不到 → null。 */
function resolveEntry(globalRoot, target) {
  try {
    const pkgDir = join(globalRoot, ...target.pkg);
    const bin = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).bin;
    const rel = typeof bin === 'string' ? bin : bin?.[target.name];
    return rel ? join(pkgDir, rel) : null;
  } catch {
    return null;
  }
}

/** win 壳路径的 home 前缀 → 壳内占位（cmd: %USERPROFILE%；ps1: $env:USERPROFILE），壳文件保持纯 ASCII。
 *  只在路径确实以 home 开头时替换：分隔符归一为 \ 后按段边界比较（NTFS 大小写不敏感）——
 *  「…\用户名2\…」不得被「…\用户名」误吃；非 home 前缀路径原样保留（调用方存在性校验兜底）。 */
export function homeRelativeShellPath(absPath, home, placeholder) {
  if (!home) return String(absPath);
  const norm = (p) => String(p).replace(/[\\/]+/g, '\\').replace(/\\+$/, '');
  const nPath = norm(absPath);
  const nHome = norm(home);
  if (nPath.toLowerCase() === nHome.toLowerCase()) return placeholder;
  if (nPath.toLowerCase().startsWith(`${nHome.toLowerCase()}\\`)) return placeholder + nPath.slice(nHome.length);
  return String(absPath);
}

function launcherContent(platform, nodeBin, entry, home) {
  if (platform === 'win32') {
    const cmdNode = homeRelativeShellPath(nodeBin, home, '%USERPROFILE%');
    const cmdEntry = homeRelativeShellPath(entry, home, '%USERPROFILE%');
    const psNode = homeRelativeShellPath(nodeBin, home, '$env:USERPROFILE');
    const psEntry = homeRelativeShellPath(entry, home, '$env:USERPROFILE');
    return {
      cmd: `@echo off\r\nrem DevAnyWhere launcher (auto-generated, do not edit) - pinned runtime, no PATH lookup\r\n"${cmdNode}" "${cmdEntry}" %*\r\nexit /b %errorlevel%\r\n`,
      ps1: `# DevAnyWhere launcher (auto-generated, do not edit) - pinned runtime, no PATH lookup\r\n& "${psNode}" "${psEntry}" @args\r\nexit $LASTEXITCODE\r\n`,
    };
  }
  return {
    sh: `#!/bin/sh\n# DevAnyWhere 启动壳（装机自动生成，请勿手改）——直指钉版运行环境，可运行性不依赖 PATH\nexec "${nodeBin}" "${entry}" "$@"\n`,
  };
}

/** 幂等写三入口壳。返回 { runtimePresent, binDir, written: [...], skipped: [{name, reason}] }。
 *  runtime 不在（非装机通道形态，如开发机直跑）→ 整体跳过不炸（runtimePresent=false）。
 *  @param {object} opts
 *  @param {NodeJS.ProcessEnv} [opts.env] 引擎/工作台包名 env 注入（S16 测试面）；缺省 process.env。 */
export function ensureWrappers({ home, platform, arch, globalRoot, env = process.env }) {
  const targetList = targets(env);
  const nodeBin = runtimeNodePath(home, platform, arch);
  if (!nodeBin || !existsSync(nodeBin)) {
    return { runtimePresent: false, binDir: null, written: [], skipped: targetList.map((t) => ({ name: t.name, reason: 'runtime-missing' })) };
  }
  const binDir = join(home, '.devanywhere', 'bin');
  mkdirSync(binDir, { recursive: true });
  const written = [];
  const skipped = [];
  for (const target of targetList) {
    const entry = resolveEntry(globalRoot, target);
    if (!entry || !existsSync(entry)) {
      skipped.push({ name: target.name, reason: 'entry-missing' });
      continue;
    }
    const body = launcherContent(platform, nodeBin, entry, home);
    if (platform === 'win32') {
      for (const [ext, text] of [['cmd', body.cmd], ['ps1', body.ps1]]) {
        const p = join(binDir, `${target.name}.${ext}`);
        rmSync(p, { force: true }); // 先 rm：旧装机可能是软链/垫片，直接写会误伤目标本体
        writeFileSync(p, text);
      }
    } else {
      const p = join(binDir, target.name);
      rmSync(p, { force: true });
      writeFileSync(p, body.sh);
      chmodSync(p, 0o755);
    }
    written.push(target.name);
  }
  return { runtimePresent: true, binDir, written, skipped };
}

/** CLI 自给 PATH（bin 启动时装配）：壳目录与钉版运行环境 bin 按序 prepend——子进程对
 *  引擎/工作台的解析不再依赖用户 rc 是否生效（壳经绝对路径启动时 PATH 可能两者皆无）。
 *  npm 不在此列：CLI 内部 npm 调用经 npmInvocation 直调运行环境 npm-cli.js（2026-10-23 中文
 *  Windows 根治），PATH 里的 npm shim 只服务用户在终端的人手调用。返回新 PATH。 */
export function selfSufficientPath(envPath, home, platform = process.platform, arch = process.arch) {
  const extra = [join(home, '.devanywhere', 'bin')];
  const nodeBin = runtimeNodePath(home, platform, arch);
  if (nodeBin && existsSync(nodeBin)) extra.push(platform === 'win32' ? runtimeDir(home, platform, arch) : join(runtimeDir(home, platform, arch), 'bin'));
  // extra 强制前置且保序（壳目录优先于运行环境 bin 里的 shim）——从原 PATH 摘出后重排，不靠原位去重
  const cur = String(envPath ?? '').split(delimiter).filter(Boolean);
  const rest = cur.filter((d) => !extra.includes(d));
  return [...extra, ...rest].join(delimiter);
}
