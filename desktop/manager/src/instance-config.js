/** instance-config（X1b-2 Task 4，spec §3.4）：宿主把运营者实例清单的 instance 块
 *  投影为引擎配置根的 config.json。纪律：
 *  - 白名单字段（INSTANCE_WHITELIST），通道实际提供什么写什么，缺键不写；
 *  - 幂等：同值不重写；既有 config 的其余字段（deviceId/deviceUid/auth/tunnelToken）一字节不动；
 *  - 认养态（adopted = CLI 的 daemon 已在跑）：零拉取零写——~/.p2p-net 是 CLI 的领土；
 *  - 原子写（tmp+rename）0600；通道失败 = InstallError 人话，不写残文件。 */
import fs from 'node:fs';
import path from 'node:path';

import { InstallError } from './errors.js';

export const INSTANCE_WHITELIST = ['supabaseUrl', 'publishableKey', 'relays', 'pwaUrl', 'brand'];

/**
 * 装机清单（latest.json）通道的唯一入口：环境注入，仓内不带生产 URL（公开形态
 * 缺省无值）。缺失在调用时以人话错显形——绝不许 undefined 或私面 URL 静默流出。
 */
export const LATEST_MANIFEST_URL_ENV = 'DVA_LATEST_MANIFEST_URL';

/**
 * 解析装机清单 URL。env 未设或空白 → InstallError（UPDATE_SOURCE_NOT_CONFIGURED）：
 * 指名变量与注入方法。
 * @param {NodeJS.ProcessEnv} [env] 测试注入
 * @returns {string} latest.json 的 HTTPS URL
 */
export function resolveLatestManifestUrl(env = process.env) {
  const raw = env?.[LATEST_MANIFEST_URL_ENV];
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (url === '') {
    throw new InstallError({
      code: 'UPDATE_SOURCE_NOT_CONFIGURED',
      message: `更新源未配置：环境变量 ${LATEST_MANIFEST_URL_ENV} 为空——装机清单（latest.json）没有可用的拉取地址`,
      hint: `在宿主启动环境注入 ${LATEST_MANIFEST_URL_ENV}=<latest.json 的 HTTPS URL>（构建期注入或 operator-config 提供）后重试；调用方也可显式传 manifestUrl 参数。`,
    });
  }
  return url;
}

const FETCH_TIMEOUT_MS = 30_000;

async function defaultFetch(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  return { ok: res.ok, status: res.status, json: async () => res.json() };
}

/**
 * @param {object} opts
 * @param {string} opts.componentHome 引擎配置根（$P2P_NET_HOME 落点）
 * @param {boolean} [opts.adopted] 认养态：零副作用直接返回
 * @param {Function} [opts.fetchImpl] 测试注入；返回 {ok,status,json}
 * @param {string} [opts.manifestUrl] latest.json 通道；缺省（含空串）读
 *   {@link resolveLatestManifestUrl}（DVA_LATEST_MANIFEST_URL 注入，缺失=响亮人话错）。
 *   显式非空参数优先于 env。解析发生在 adopted 短路之后：认养态零拉取，不需要更新源。
 */
export async function ensureEngineConfig({ componentHome, adopted = false, fetchImpl = defaultFetch, manifestUrl } = {}) {
  if (adopted) return { wrote: false, adopted: true };

  const url = manifestUrl || resolveLatestManifestUrl();
  let instance;
  try {
    const res = await fetchImpl(url);
    if (!res?.ok) throw new Error(`HTTP ${res?.status}`);
    instance = (await res.json())?.instance;
  } catch (error) {
    throw new InstallError({
      code: 'INSTANCE_MANIFEST_UNREACHABLE',
      message: `拉取运营者实例清单失败：${String(error?.message ?? error).slice(0, 160)}`,
      hint: '检查网络后重试；该清单是引擎出配对票的前置。',
    });
  }
  if (!instance || typeof instance !== 'object') {
    throw new InstallError({
      code: 'INSTANCE_MANIFEST_UNREACHABLE',
      message: '运营者实例清单缺少 instance 块',
      hint: '发布通道可能异常，请稍后重试或联系运营者。',
    });
  }

  const projection = {};
  for (const key of INSTANCE_WHITELIST) {
    if (instance[key] !== undefined) projection[key] = instance[key];
  }

  const confPath = path.join(componentHome, 'config.json');
  let existing = {};
  if (fs.existsSync(confPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(confPath, 'utf8'));
    } catch {
      throw new InstallError({
        code: 'INSTANCE_CONFIG_MALFORMED',
        message: `${confPath} 不是合法 JSON——不覆盖可能是人工维护的配置`,
        hint: '修复或移走该文件后重试。',
      });
    }
    const same = INSTANCE_WHITELIST.every(
      (key) => JSON.stringify(existing[key] ?? null) === JSON.stringify(projection[key] ?? null),
    ) && Object.keys(projection).every((key) => key in existing || !(key in projection));
    if (same && Object.keys(projection).every((key) => key in existing)) return { wrote: false };
  }

  const next = { ...existing, ...projection };
  fs.mkdirSync(componentHome, { recursive: true });
  const tmp = path.join(componentHome, `.config.json.tmp-${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, confPath);
  fs.chmodSync(confPath, 0o600);
  return { wrote: true };
}
