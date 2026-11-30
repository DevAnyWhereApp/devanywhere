/** workbench 入口推导单一事实源（P2 Task 2）：npm root -g 由 npm 自己分平台给根
 *  （unix 含 lib 段、win 不含），入口取已装包 package.json 的 main 字段（包内布局契约）。
 *  install.js 与 components.js 共用——禁止再手拼 prefix+node_modules+bin 死路径
 *  （旧拼法 unix 缺 lib 段、且错指 bin 包装而非 main 真入口）。
 *  返回路径可能不存在：存在性语义归调用方（components 跳过并报 not-ready / install 抛错）。
 *  npm 调用形态（2026-10-23 中文 Windows 根治）：env 带 home 时经 npmInvocation 直调运行环境
 *  npm-cli.js（不经 PATH shim——坏 shim 的 %CD% 相对推导会把全局根指错，入口跟着错）；
 *  env 缺省（无 home）→ PATH npm 原形态（开发机/老装机兼容）。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { pkgSegments, uiPkg } from './pkg-names.js';
import { npmInvocation } from './wrappers.js';

export async function resolveWorkbenchEntry(execFn, npmEnv = {}, pkgEnv = process.env) {
  const inv = npmInvocation(['root', '-g'], npmEnv);
  const globalRoot = String((await execFn(inv.cmd, inv.args)).stdout).trim();
  const pkgDir = join(globalRoot, ...pkgSegments(uiPkg(pkgEnv)));
  let pkgMain = 'dist-server/server/index.js';
  try {
    pkgMain = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).main ?? pkgMain;
  } catch { /* 元数据不可读时按契约路径，由调用方存在性校验兜底 */ }
  return join(pkgDir, pkgMain);
}
