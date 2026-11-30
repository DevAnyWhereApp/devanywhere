/** devanywhere → p2p-net 引擎透传（login/start/service/doctor 等交互/长驻命令）。
 *  spawn stdio:'inherit'——login 有交互提示、start 长驻前台，不能用捕获式 execFile
 *  （execFn 保留给 status/self-test 等静默命令）；退出码原样透传。
 *  引擎缺失（ENOENT）报人话，不把堆栈甩给 C 端用户。
 *
 *  win32 根修（2026-10-24 中文用户名 Windows 机实证钉案）：旧形态 `spawn('p2p-net', args, { shell: true })`
 *  经 cmd 拼 .cmd shim——DEP0190（shell:true + args 数组拼接不转义）只是警告面，真坑是
 *  中文用户名机的代码页/空格分词（参数一旦含含非 ASCII 用户名的绝对路径即变形）。改为直指
 *  钉版运行环境的 node.exe + 引擎入口 js 绝对路径——不经 PATH、不经 shim、不经 cmd。
 *  与 wrappers.js 的启动壳同一「直指钉版运行环境」纪律。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { enginePkg, pkgSegments } from './pkg-names.js';
import { runtimeDir, runtimeNodePath } from './wrappers.js';

export const ENGINE_MISSING_HINT = '未检测到引擎，请先运行 devanywhere install';

/** 引擎包在钉版运行环境前缀内的入口（引擎包 bin 指向 dist/cli/bin.js；包名 S16 单源，env 可覆盖）。 */
export function engineEntryPath(home, platform, arch, env = process.env) {
  const rt = runtimeDir(home, platform, arch);
  if (!rt) return null;
  return join(rt, 'node_modules', ...pkgSegments(enginePkg(env)), 'dist', 'cli', 'bin.js');
}

export async function runEngine(args, deps = {}) {
  const spawnFn = deps.spawnFn ?? spawn;
  const err = deps.err ?? ((l) => console.error(l));
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const home = deps.home ?? homedir();
  const existsImpl = deps.existsImpl ?? existsSync;
  const pkgEnv = deps.env ?? process.env;

  // 目标解析：win32 直指钉版 node + 引擎入口；posix 保持 PATH 形态（启动壳/自装 PATH 已就位）
  let cmd = 'p2p-net';
  let spawnArgs = args;
  if (platform === 'win32') {
    const entry = engineEntryPath(home, platform, arch, pkgEnv);
    const nodeExe = runtimeNodePath(home, platform, arch);
    if (!entry || !nodeExe || !existsImpl(entry)) {
      err(ENGINE_MISSING_HINT);
      return 127;
    }
    cmd = nodeExe;
    spawnArgs = [entry, ...args];
  }

  return await new Promise((resolve) => {
    const child = spawnFn(cmd, spawnArgs, { stdio: 'inherit' });
    child.on('error', (e) => {
      if (e.code === 'ENOENT') {
        err(ENGINE_MISSING_HINT);
        resolve(127); // 与 shell 的 command-not-found 退出码一致
      } else {
        err(`引擎调用失败：${e.message}`);
        resolve(1);
      }
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}
