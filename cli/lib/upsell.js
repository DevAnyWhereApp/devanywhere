/** 升档/换机引导屏（P2 Task 5）：容量闸（blocked.json reason=plan_device_limit）的 C 端渲染与等待重试。
 *  识别只读结构化 reason 字段（禁匹 stderr 文案）；价格读 latest.json brand.plans（单一事实源 D11），
 *  缺失回退通用句——任何情况下不得出现 undefined/null 字样。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 档级递进：free→pro、pro→promax。 */
const NEXT_TIER = { free: 'pro', pro: 'promax' };
const TIER_LABEL = { free: 'Free', pro: 'Pro', promax: 'Pro Max' };
const TIER_LIMIT = { free: 1, pro: 3, promax: 10 };

/**
 * 渲染引导屏文案（spec §7.3 结构：档位上限陈述 + 两个选择）。
 *  plan=null（账号面读不到）→ 档级无关文案，绝不默认 Free 误导付费（终审 I4）；
 *  顶档 promax → 只渲染换机路径（无更高档可升，M11）。
 * @param {{plan?: string|null, devices?: string[], plans?: object|null, upgradeUrl?: string|null}} args
 * @returns {string[]} 逐行文案（调用方负责 QR 行）
 */
export function renderUpsell({ plan = 'free', devices = [], plans = null } = {}) {
  const label = plan ? (TIER_LABEL[plan] ?? 'Free') : null;
  const limit = plan ? (TIER_LIMIT[plan] ?? 1) : null;
  const nextKey = plan ? (NEXT_TIER[plan] ?? null) : 'pro';
  const next = nextKey ? plans?.[nextKey] : null;

  const lines = [];
  lines.push('');
  if (label) {
    lines.push(`这台电脑暂时无法接入：${label} 档可同时连接 ${limit} 台电脑`);
  } else {
    lines.push('这台电脑暂时无法接入：当前档位的设备数已满');
  }
  if (devices.length > 0) lines.push(`（你已接入：${devices.join('、')}）。`);
  lines.push('');
  if (nextKey) {
    lines.push('两个选择：');
    if (next?.priceCny && next?.devices) {
      lines.push(`① 升级 ${TIER_LABEL[nextKey]}（${next.priceCny}，可同时连接 ${next.devices} 台）：`);
    } else {
      lines.push('① 升级付费档可同时连接更多电脑：');
    }
    lines.push('   手机扫码打开 App →「我的」→ 升级，完成后回到这里按回车，立即继续。');
    lines.push('② 如果旧电脑已不用：手机打开 App → 我的 → 设备管理，');
    lines.push('   移除旧电脑后回到这里按回车，立即继续。');
  } else {
    lines.push('如果旧电脑已不用：手机打开 App → 我的 → 设备管理，');
    lines.push('移除旧电脑后回到这里按回车，立即继续。');
  }
  lines.push('');
  return lines;
}

/** 账号面读取（p2p-net status --json）：档位 + 已接入设备名；任何失败回退 null（渲染层自有回退）。 */
export async function readAccountFace(execFn) {
  try {
    const r = await execFn('p2p-net', ['status', '--json']);
    if (r.code !== 0) return null;
    const j = JSON.parse(r.stdout);
    // 只列电脑（终审 I5）：phone 行不混入「已接入电脑」口径；role 缺失行按电脑计（旧引擎无 role 字段）
    const devices = Array.isArray(j?.devices)
      ? j.devices.filter((d) => d.role !== 'phone').map((d) => d.hostname ?? d.id).filter(Boolean)
      : [];
    return { plan: j?.account?.plan ?? null, devices };
  } catch {
    return null;
  }
}

/** 引导屏 + 等待回车重试（login 链的默认 upsellFn）。返回 true = 回车了（重试接入链）。 */
export async function showUpsellAndWaitRetry(deps, blocked) {
  const face = await readAccountFace(deps.execFn);
  let plans = null;
  try {
    const res = await deps.fetchFn(deps.manifestUrl, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) plans = (await res.json())?.brand?.plans ?? null;
  } catch { /* 清单拉取失败 → plans 缺省，渲染层回退通用句 */ }
  const upgradeUrl = deps.upgradeUrl ?? await resolveUpgradeUrl(deps);
  const lines = renderUpsell({ plan: face?.plan ?? null, devices: face?.devices ?? [], plans, upgradeUrl });
  for (const l of lines) deps.out(l);
  if (deps.qrGenerate && upgradeUrl) {
    const qr = await deps.qrGenerate(upgradeUrl);
    if (qr) deps.out(qr);
  }
  await deps.promptFn('完成后回到这里，按回车继续…');
  return true;
}

/** 升级深链 URL（静态二维码目标，spec D8）：本地 config.json pwaUrl 优先（已装机实例、离线友好），
 *  缺则 latest.json instance.pwaUrls[0]；都不可得 → null（调用方只出文案不出 QR）。 */
export async function resolveUpgradeUrl({ configDir, fetchFn, manifestUrl }) {
  try {
    const cfg = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    if (typeof cfg.pwaUrl === 'string' && cfg.pwaUrl) return cfg.pwaUrl;
  } catch { /* 无本地配置则走清单 */ }
  try {
    const res = await fetchFn(manifestUrl, { signal: AbortSignal.timeout(2_000) });
    if (res.ok) {
      const m = await res.json();
      const u = m?.instance?.pwaUrls?.[0];
      if (typeof u === 'string' && u) return u;
    }
  } catch { /* 清单拉取失败 */ }
  return null;
}
