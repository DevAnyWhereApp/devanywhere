/** 裸动词语义 + 帮助面（P2 Task 6）：裸 `devanywhere` 是 C 端唯一动词——
 *  未登录 → 登录流（login 即接入）；已登录 → 状态摘要 + 配对二维码（票过期则重启服务等新票，不重登）。
 *  帮助面收敛：默认只见 C 端五命令（install/login/status/self-test/uninstall）；
 *  `devanywhere help --ops` 才见 B 端命令（start/service/doctor——引擎名 p2p-net 直达先例不变）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { runLoginFlow, startServicesAndAwaitPairing } from './login.js';

export function helpText({ ops = false } = {}) {
  const base = `用法：devanywhere            —— 登录 / 查看状态与连接二维码
      devanywhere install    —— 安装或升级（一条命令装机）
      devanywhere login      —— 登录账号（第一次用会直接带你注册）
      devanywhere status     —— 本机状态
      devanywhere self-test  —— 自检
      devanywhere uninstall  —— 卸载（--purge 连配置一起清）
在手机上访问你家里/办公区的 Web 服务`;
  if (!ops) return base;
  return `${base}

—— 运维面（--ops）——
      devanywhere start      —— 前台运行引擎（调试用）
      devanywhere service <install|start|stop|restart|status|logs|uninstall|migrate|upgrade> [--component daemon|workbench|all]
      devanywhere doctor     —— 八层归因诊断`;
}

async function probe(fetchFn, url) {
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(2_000) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function runBareCommand(deps = {}) {
  const out = deps.out ?? ((l) => console.log(l));
  const configDir = deps.configDir ?? join(deps.home, '.p2p-net');

  if (!existsSync(join(configDir, 'auth.json'))) {
    const loginFlowFn = deps.loginFlowFn ?? ((d) => runLoginFlow(d));
    return loginFlowFn(deps);
  }

  let email = '';
  try {
    email = JSON.parse(readFileSync(join(configDir, 'auth.json'), 'utf8')).email ?? '';
  } catch { /* 半截文件按未登录态之外处理——继续走状态摘要 */ }
  out(`已登录${email ? `：${email}` : ''}`);

  if (deps.fetchFn) {
    const daemonOk = await probe(deps.fetchFn, 'http://127.0.0.1:19727/status');
    const wbOk = await probe(deps.fetchFn, 'http://127.0.0.1:3001/health');
    out(`后台服务：${daemonOk ? '运行中' : '未运行'}；编码工作台：${wbOk ? '运行中' : '未运行'}`);
  }

  const pairingPath = join(configDir, 'pairing.json');
  let pairing = null;
  if (existsSync(pairingPath)) {
    try {
      const p = JSON.parse(readFileSync(pairingPath, 'utf8'));
      if (p?.url && Date.parse(p.expiresAt ?? '') > Date.now()) pairing = p;
    } catch { /* 半截文件按无票处理 */ }
  }
  if (!pairing) {
    out('正在唤醒后台服务…');
    // 2026-10-31 首单事故钉案：deps 不带 configDir 时 login.js 里 join(undefined,…) 直接
    // 抛 ERR_INVALID_ARG_TYPE——每个已登录用户第二次裸运行 100% 炸。透传本流算好的 configDir。
    pairing = await startServicesAndAwaitPairing({ ...deps, configDir });
  }

  out('');
  out('用手机扫码连接这台电脑：');
  if (deps.qrGenerate) {
    const qr = await deps.qrGenerate(pairing.url);
    if (qr) out(qr);
  }
  out(`或手机浏览器打开: ${pairing.url}`);
  out('（24 小时内有效，仅可使用一次）');
  return { pairingUrl: pairing.url, expiresAt: pairing.expiresAt };
}
