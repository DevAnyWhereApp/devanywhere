/** 组件编排（Task 5）：把 devanywhere 的 service 动词统一投递给厂商受管服务。
 *
 *  spec §6：运营者只消费厂商公开 CLI（不 vendor 源码、不另造 Windows 服务包装）；
 *  daemon 与 workbench 是两个可报告角色，`--component daemon|workbench|all` 统一入口。
 *
 *  厂商契约（p2p-net v0.5.x 起）：
 *    p2p-net service install|start|stop|restart|status|logs|uninstall|migrate|upgrade
 *      [--start] [--root <dir>] [--user <name>] [--role daemon|workbench]
 *      [--entry <abs.js>] [--workspace <dir>] [--config-dir <dir>] [--json]
 *  workbench 的入口是 devanywhere-ui 的 bin（npm 全局解析的绝对路径）——绝不让运营者
 *  自己写 plist/unit（旧 lib/service.js 的渲染器随本版废弃）。
 */

import { existsSync } from 'node:fs';

import { runEngine } from './engine.js';
import { resolveWorkbenchEntry } from './resolve.js';

export const COMPONENTS = ['daemon', 'workbench', 'all'];

/** 解析 --component（缺省 daemon：最小惊讶——只有明确要求才动工作台）。 */
export function parseComponent(argv) {
  const i = argv.indexOf('--component');
  if (i === -1) return { component: 'daemon', passthrough: argv.slice() };
  const value = argv[i + 1];
  if (!value || !COMPONENTS.includes(value)) {
    throw new Error(`--component 只能是 ${COMPONENTS.join('|')}（实得 ${value ?? '空'}）`);
  }
  const passthrough = argv.filter((_, idx) => idx !== i && idx !== i + 1);
  return { component: value, passthrough };
}

/** workbench 注册时给厂商的 **node 入口**推导已收口到 resolve.js（npm root -g + package.json main）；
 *  旧手拼函数（workbenchEntry/workbenchJsEntry）随 P2 Task 2 删除——unix 缺 lib 段、错指 bin 包装。 */

/** 各角色要跑的厂商动词参数（剥掉 --component 及其取值——那是运营者侧语法，不进厂商 CLI）。 */
export function engineArgsFor(role, verb, rest) {
  const stripComponent = (args) => {
    const out = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--component') {
        i++; // 跳过取值
        continue;
      }
      out.push(args[i]);
    }
    return out;
  };
  const cleaned = stripComponent(rest);
  if (role === 'daemon') return ['service', verb, ...cleaned];
  return ['service', verb, '--role', 'workbench', ...cleaned];
}

/**
 * 执行组件编排。
 * @returns {Promise<number>} 退出码（任一组件失败即非零——不谎报整体成功）
 */
export async function runComponents({ argv, component, deps = {} }) {
  const execFn = deps.execFn;
  const runEngineFn = deps.runEngineFn ?? runEngine;
  const out = deps.out ?? ((l) => console.log(l));
  const platform = deps.platform ?? process.platform;

  const verb = argv[0];
  const rest = argv.slice(1);
  const roles = component === 'all' ? ['daemon', 'workbench'] : [component];

  let failed = 0;
  for (const role of roles) {
    let args = engineArgsFor(role, verb, rest);
    if (role === 'workbench') {
      // workbench 必须显式入口（否则厂商会按 daemon 契约跑 service-runner）
      if (!args.includes('--entry')) {
        let entry = '';
        try {
          // npm 调用经 npmInvocation（home 在 deps 时直调运行环境 npm-cli.js，不经 PATH shim——中文 Windows 根治同源）
          entry = await resolveWorkbenchEntry(execFn, { home: deps.home, platform, arch: deps.arch });
        } catch (e) {
          out(`无法解析工作台入口（${e.message}）——跳过 workbench，请先 devanywhere install`);
          failed++;
          continue;
        }
        if (!existsSync(entry)) {
          // 未装工作台：如实报告 not-ready，不冒充成功（spec §6：缺 provider 显示 not-ready）
          out(`编码工作台未安装（缺 ${entry}）——跳过 workbench，请先 devanywhere install`);
          failed++;
          continue;
        }
        args = [...args, '--entry', entry];
      }
    }
    if (roles.length > 1) out(`—— ${role} ——`);
    const code = await runEngineFn(args, deps.engineDeps);
    if (code !== 0) failed++;
  }
  return failed === 0 ? 0 : 1;
}
