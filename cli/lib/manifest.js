/** DevAnyWhere 装机清单（latest.json）的获取与校验。
 *  通道参数化（公开主仓 Task 4，S17 缺省语义）：主通道 env `DVA_MANIFEST_URL` 必填——
 *  未设/空白在函数级人话错（指名变量与注入方法，同 desktop/manager 的「未配置更新源」语义），
 *  缺省形态绝无私面桶 URL、绝不静默；官网通道（公开官网域=公开事实）恒为回退。
 *  显式 url 参数优先于 env（单通道——测试/灰度注入面）。
 */

export const MANIFEST_URL_ENV = 'DVA_MANIFEST_URL';

/** 官网清单通道（公开官网域，公开事实）：env 主通道失败时的同源回退，也服务 best-effort 消费面。 */
export const OFFICIAL_MANIFEST_URL = 'https://devanywhere.cn/latest.json';

/**
 * 严格解析清单主通道。env 未设/空白 → 人话错（指名变量与注入方法），绝不静默。
 * @param {NodeJS.ProcessEnv} [env] 测试注入
 * @returns {string} latest.json 的 HTTPS URL
 */
export function resolveManifestUrl(env = process.env) {
  const raw = env?.[MANIFEST_URL_ENV];
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (url === '') {
    throw new Error(
      `更新源未配置：环境变量 ${MANIFEST_URL_ENV} 为空——装机清单（latest.json）没有可用的拉取地址。`
      + `请在运行环境注入 ${MANIFEST_URL_ENV}=<latest.json 的 HTTPS URL>（构建期注入或 operator 配置提供）后重试。`,
    );
  }
  return url;
}

/**
 * 宽松解析（best-effort 消费面：upsell 品牌档位/升级深链——拉取失败本就静默降级，不挡主流程）：
 * env 未设 → 官网通道（公开事实）；设了 → env 值。
 * @param {NodeJS.ProcessEnv} [env] 测试注入
 */
export function manifestUrlLenient(env = process.env) {
  const raw = env?.[MANIFEST_URL_ENV];
  const url = typeof raw === 'string' ? raw.trim() : '';
  return url === '' ? OFFICIAL_MANIFEST_URL : url;
}

/**
 * 清单通道表：env 主通道 + 官网回退。env 未设 → 经 {@link resolveManifestUrl} 响亮抛错。
 * （2026-10-31 首单事故的回退纪律保留：主通道失败自动落官网通道——用户侧 Node fetch 与 curl
 * 走不同网络栈（系统代理/IPv6），单通道必死，双通道×人话错误带全通道清单。）
 * @param {NodeJS.ProcessEnv} [env] 测试注入
 * @returns {string[]} 双通道 URL 数组
 */
export function manifestUrls(env = process.env) {
  return [resolveManifestUrl(env), OFFICIAL_MANIFEST_URL];
}

function fail(detail) {
  throw new Error(`DevAnyWhere 装机清单（latest.json）无效：${detail}。请稍后重试或到 https://devanywhere.cn/docs 查看安装指引`);
}

function isObj(x) { return typeof x === 'object' && x !== null && !Array.isArray(x); }

function checkArtifact(x, tag) {
  if (!isObj(x)) fail(`缺 ${tag} 构件块`);
  if (typeof x.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(x.version)) fail(`${tag}.version 必须是 x.y.z 形态（当前 ${JSON.stringify(x.version)}）`);
  if (typeof x.url !== 'string') fail(`${tag}.url 缺失`);
  try { new URL(x.url); } catch { fail(`${tag}.url 非法`); }
  if (typeof x.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(x.sha256)) fail(`${tag}.sha256 必须是 64 位十六进制`);
}

export function validateManifest(x) {
  if (!isObj(x)) fail('manifest 不是 JSON 对象');
  if (typeof x.cliVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(x.cliVersion)) fail('cliVersion 形态非法');
  checkArtifact(x.p2pNet, 'p2pNet');
  checkArtifact(x.devui, 'devui');
  if (!isObj(x.instance)) fail('缺 instance 块');
  if (typeof x.instance.supabaseUrl !== 'string' || !x.instance.supabaseUrl) fail('instance.supabaseUrl 缺失');
  if (typeof x.instance.publishableKey !== 'string' || !x.instance.publishableKey) fail('instance.publishableKey 缺失');
  if (!Array.isArray(x.instance.relays) || x.instance.relays.length === 0) fail('instance.relays 至少一台');
  for (const r of x.instance.relays) {
    if (!isObj(r) || typeof r.url !== 'string' || !r.url) fail('relays 条目缺 url');
  }
  if (!Array.isArray(x.instance.pwaUrls) || x.instance.pwaUrls.length === 0) fail('instance.pwaUrls 至少一条');
  return x;
}

/**
 * 拉取装机清单（多通道×人话收口）。
 * @param {string} [url] 显式通道（优先于 env，单通道——测试/灰度注入面）；缺省（含空串）走
 *   {@link manifestUrls}（env 主通道 + 官网回退；env 缺失 = 响亮人话错）。
 * @param {Function} [fetchImpl] 测试注入
 * @param {NodeJS.ProcessEnv} [env] 测试注入
 */
export async function fetchManifest(url, fetchImpl = globalThis.fetch, env = process.env) {
  const urls = url ? [url] : manifestUrls(env);
  const fails = [];
  for (const u of urls) {
    try {
      let res;
      try {
        res = await fetchImpl(u, { cache: 'no-store' });
      } catch (e) {
        throw new Error(`网络不可达：${e.message}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return validateManifest(await res.json());
    } catch (e) {
      fails.push(`${u} → ${e.message}`);
    }
  }
  throw new Error(`装机清单拉取失败（${urls.length} 个通道全败）：${fails.join('；')}`);
}
