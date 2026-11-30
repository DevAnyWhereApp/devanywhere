/** 卸载编排（P2 Task 3）：先引擎受管服务双组件（daemon+workbench——win32 计划任务与树杀由引擎负责，
 *  运营者不自己碰 schtasks），再清旧渲染器时代残留（posix 限定的历史名字 cn.devanywhere.workbench），
 *  最后 npm 全局卸两包。任一组件失败不挡后续，但整体退出码非零（不谎报干净）。
 *  --purge 追加删 ~/.p2p-net 与 ~/.devanywhere。
 */

import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { runEngine } from './engine.js';
import { enginePkg, uiPkg } from './pkg-names.js';
import { npmInvocation } from './wrappers.js';

export async function runUninstall({ purge = false, deps = {} }) {
  const runEngineFn = deps.runEngineFn ?? ((args) => runEngine(args, deps.engineDeps));
  const execFn = deps.execFn;
  const out = deps.out ?? ((l) => console.log(l));
  const home = deps.home ?? homedir();
  const platform = deps.platform ?? process.platform;
  let failed = 0;

  out('卸载受管服务（引擎 + 编码工作台）…');
  for (const role of ['daemon', 'workbench']) {
    let code = 1;
    try {
      code = await runEngineFn(['service', 'uninstall', '--role', role]);
    } catch { code = 1; }
    if (code !== 0) {
      out(`受管服务卸载未净（${role}）——继续其余卸载，退出码将非零`);
      failed++;
    }
  }

  if (platform !== 'win32') {
    // 旧渲染器时代残留（历史名字，引擎不管这段历史）；失败静默——卫生动作不挡主流程
    await execFn('launchctl', ['bootout', `gui/${process.getuid?.() ?? 501}/cn.devanywhere.workbench`]).catch(() => {});
    await execFn('systemctl', ['--user', 'disable', '--now', 'devanywhere-workbench']).catch(() => {});
    rmSync(join(home, 'Library', 'LaunchAgents', 'cn.devanywhere.workbench.plist'), { force: true });
    rmSync(join(home, '.config', 'systemd', 'user', 'devanywhere-workbench.service'), { force: true });
  }

  out('卸载 npm 全局包…');
  // npm 直调（2026-10-23 中文 Windows 根治同源）：运行环境 npm-cli.js 在场 → execPath 直调不经 PATH shim；
  // 不在（老装机/开发机）→ PATH npm 原形态。失败静默（catch）是既有 best-effort 语义，不变。
  const npmEnv = { home, platform, arch: deps.arch ?? process.arch };
  const npmExec = (args) => {
    const inv = npmInvocation(args, npmEnv);
    return execFn(inv.cmd, inv.args);
  };
  // 卸载名与安装面同一单源（pkg-names.js）+ 同款 env 覆盖——卸载的必须是 env 指定的实际安装名
  const pkgEnv = deps.env ?? process.env;
  await npmExec(['uninstall', '-g', uiPkg(pkgEnv)]).catch(() => {});
  await npmExec(['uninstall', '-g', enginePkg(pkgEnv)]).catch(() => {});

  if (purge) {
    rmSync(join(home, '.p2p-net'), { recursive: true, force: true });
    rmSync(join(home, '.devanywhere'), { recursive: true, force: true });
    out('已清除本机配置与数据（--purge）');
  } else {
    out('配置保留在 ~/.p2p-net 与 ~/.devanywhere（重装可复用；彻底清除加 --purge）');
  }
  out(failed === 0 ? '卸载完成。' : '卸载完成（部分组件未能卸净，见上方提示）。');
  return failed === 0 ? 0 : 1;
}
