/** `devanywhere install`：一条命令把家中/办公区机器装好——
 *  拉运营者 manifest → 写 ~/.p2p-net/config.json（0600，公开字段 + 品牌块）→ 校验并全局安装
 *  p2p-net 与 devanywhere-ui（sha256 完整性）→ 注册 devanywhere-ui 常驻服务 → 打印手机入口。
 *
 *  纪律：config.json 绝不含 tunnelSecret/tunnelToken（enrollment 由 p2p-net start 自动完成）；
 *  brand 块（productName/cliName）供 p2p-net CLI 渲染用户可见文案，属本地 CLI 面，
 *  不进运营者发布物（scripts/publish-instance.mjs 的 projectInstance 白名单投影钉死）。
 *  devanywhere-ui 只绑 127.0.0.1:3001（隧道终结于本机 daemon）。
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { fetchManifest, manifestUrlLenient } from './manifest.js';
import { resolveWorkbenchEntry } from './resolve.js';
import { compareVersion } from './service.js';
import { LINUX_SUDO_GUIDANCE, probeServicesUp } from './service-state.js';
import { ensureWrappers, npmInvocation } from './wrappers.js';

function relaysToIps(relays) {
  return relays.map((r) => {
    const host = new URL(r.url).hostname;
    return { ip: host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host };
  });
}

/**
 * 下载回退规则表（2026-11-01 首单事故收口的参数化形态，与 desktop/manager 同名同形）：
 * 注入而非随仓发布——公开形态缺省空表 = 不回退（单通道下载）。运营/发布环境经
 * `DVA_COS_FALLBACK_RULES` 注入 JSON 数组 `[{"hostSuffix":"…","targetPrefix":"…"}]`：
 * hostname 以 `hostSuffix` 结尾（前导点=显式标签边界）→ 回退 `targetPrefix + 原路径`
 * （同源代理供同一对象，sha256 校验双通道覆盖）。未设 = 不回退；设了但形状坏 = 响亮人话错
 * ——静默丢回退会掩盖这条通道要修的跨境故障。
 */
export const COS_FALLBACK_RULES_ENV = 'DVA_COS_FALLBACK_RULES';

/**
 * 解析注入的规则表。未设/空白 → []（不回退）；非「{hostSuffix,targetPrefix} 字符串对数组」→
 * 人话错 FALLBACK_RULES_MALFORMED 语义（指名变量与正确形状）。
 * @param {NodeJS.ProcessEnv} [env] 测试注入
 * @returns {Array<{hostSuffix: string, targetPrefix: string}>}
 */
export function fallbackRulesFromEnv(env = process.env) {
  const raw = env?.[COS_FALLBACK_RULES_ENV];
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${COS_FALLBACK_RULES_ENV} 不是合法 JSON：${String(error?.message ?? error).slice(0, 120)}——该变量必须是 JSON 数组，如 '[{"hostSuffix":".downloads.example.com","targetPrefix":"https://mirror.example.com/mirror"}]'，修正后重试。`);
  }
  if (!Array.isArray(parsed) || parsed.some((rule) => !rule
    || typeof rule.hostSuffix !== 'string' || rule.hostSuffix === ''
    || typeof rule.targetPrefix !== 'string' || rule.targetPrefix === '')) {
    throw new Error(`${COS_FALLBACK_RULES_ENV} 形状不对：需要 {hostSuffix, targetPrefix} 字符串对的数组，如 '[{"hostSuffix":".downloads.example.com","targetPrefix":"https://mirror.example.com/mirror"}]'——修正后重试。`);
  }
  return parsed;
}

/**
 * 按规则表推导 url 的回退通道。
 * @param {string} url
 * @param {Array<{hostSuffix: string, targetPrefix: string}>} [rules] 注入式规则表；
 *   缺省读 `DVA_COS_FALLBACK_RULES`（未设 = 空表 = 不回退）。
 * @returns {string|null} 回退 URL（targetPrefix + 原路径），无匹配规则/非 URL 形态 = null。
 */
export function cosFallbackUrl(url, rules = fallbackRulesFromEnv()) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch { /* 非 URL 形态不回退 */ return null; }
  for (const rule of rules) {
    if (parsed.hostname.endsWith(rule.hostSuffix)) {
      return `${rule.targetPrefix}${parsed.pathname}`;
    }
  }
  return null;
}

export async function downloadVerified(url, sha256, fetchImpl, fallbackRules) {
  let res;
  try {
    res = await fetchImpl(url);
  } catch (e) {
    const fb = cosFallbackUrl(url, fallbackRules);
    if (!fb) throw new Error(`构件下载失败（网络不可达 ${url}）：${e.message}`);
    try {
      res = await fetchImpl(fb);
    } catch (e2) {
      throw new Error(`构件下载失败（含同源回退 ${fb}）：${e2.message}`);
    }
  }
  if (!res.ok) throw new Error(`构件下载失败：HTTP ${res.status}（${url}）`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== sha256) {
    throw new Error(`构件完整性校验失败（sha256 不符）：${url}——可能被篡改，已中止安装`);
  }
  return buf;
}

export async function install(opts = {}, deps = {}) {
  const home = deps.home;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const execFn = deps.execFn;
  const out = deps.out ?? ((l) => console.log(l));
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  // env 注入面（测试/嵌入）：清单通道解析与引擎/工作台包名解析共用——缺省 process.env
  const env = deps.env ?? process.env;

  // npm 直调（2026-10-23 中文 Windows 根治）：钉版运行环境内 npm-cli.js 在场 → 当前 node
  // （process.execPath）直调，不经 PATH 的 npm shim（中文用户名 Windows 机实证：系统 PATH 残留坏 shim 用 %CD%
  // 相对推导 prefix，ssh 登录 cwd=home 时拼出不存在的 <home>\node_modules\npm\bin\npm-cli.js，
  // install 必炸 MODULE_NOT_FOUND）；不在（老装机/开发机直跑）→ 回退 PATH npm 并记一行诊断（不逐次刷屏）。
  const npmEnv = { home, platform, arch };
  let npmFallbackNoted = false;
  const npmExec = (args) => {
    const inv = npmInvocation(args, npmEnv);
    if (inv.via === 'path' && !npmFallbackNoted) {
      npmFallbackNoted = true;
      out('未检测到装机运行环境内的包管理器，改用系统 PATH 里的 npm（旧装机形态）');
    }
    return execFn(inv.cmd, inv.args);
  };

  out('DevAnyWhere 装机开始：拉取装机清单…');
  const manifest = await fetchManifest(opts.manifestUrl, fetchImpl, env);

  // 回退防护：manifest 版本低于已装版本即拒绝
  let installed = null;
  let versionRaw = '';
  try {
    const r = await execFn('p2p-net', ['--version']);
    versionRaw = String(r.stdout).trim();
    // 旧版引擎 --version 吐的是帮助全文——取首个 semver 形态子串，取不到视为未安装/未知继续装机
    installed = versionRaw.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
  } catch {
    installed = null; // 未安装
  }
  if (installed && compareVersion(manifest.p2pNet.version, installed) < 0) {
    // 品牌纪律（C 端终审扫尾）：终端可见文案只说产品名「DevAnyWhere 引擎」——p2p-net 是 npm 包/二进制名（OS 级事实），不进播报
    throw new Error(`拒绝回退安装：本机已装 DevAnyWhere 引擎 v${installed}，清单版本 v${manifest.p2pNet.version} 低于已装版本`);
  }
  if (versionRaw && !installed) out('已装引擎版本不可识别（--version 输出非版本号），按清单版本继续装机');
  out(installed ? `检测到 DevAnyWhere 引擎 v${installed}，升级到 v${manifest.p2pNet.version}` : `全新安装 DevAnyWhere 引擎 v${manifest.p2pNet.version}`);

  // config（0600）：supabaseUrl/publishableKey/relays + brand（p2p-net CLI 消费的品牌块）——无 tunnelSecret/tunnelToken/deviceId（enrollment 前态）
  const cfgDir = join(home, '.p2p-net');
  mkdirSync(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, 'config.json');
  // 2026-11-01 第二单用户钉案：pwaUrl 必须随配置下发——引擎配对 URL 的 origin 全靠它
  // （buildConnectUrl：pwaUrl 在场收口 PWA 托管域；缺省回退 https://<relay-IP>，
  // relay 无 /connect 路由 → 手机扫码 404「Not Found」，用户扫码后什么都打不开）。
  writeFileSync(cfgPath, JSON.stringify({
    supabaseUrl: manifest.instance.supabaseUrl,
    publishableKey: manifest.instance.publishableKey,
    relays: relaysToIps(manifest.instance.relays),
    pwaUrl: manifest.instance.pwaUrl ?? manifest.instance.pwaUrls?.[0] ?? null,
    brand: { productName: 'DevAnyWhere', cliName: 'devanywhere' },
  }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(cfgPath, 0o600);
  out(`配置已写入 ${cfgPath}（0600，公开字段 + 品牌块）`);

  // 下载 + 校验 + 全局安装（先 p2p-net 后工作台）
  const tmp = join(cfgDir, '.install-tmp');
  mkdirSync(tmp, { recursive: true });
  for (const [name, art] of [['p2p-net', manifest.p2pNet], ['devui', manifest.devui]]) {
    const buf = await downloadVerified(art.url, art.sha256, fetchImpl);
    const tgz = join(tmp, `${name}-${art.version}.tgz`);
    writeFileSync(tgz, buf);
    const r = await npmExec(['install', '-g', tgz]);
    if (r.code !== 0) throw new Error(`npm install -g ${name} 失败：${r.stderr || r.stdout}`);
    out(`${name === 'p2p-net' ? 'DevAnyWhere 引擎' : '编码工作台（devanywhere-ui）'} v${art.version} 已安装`);
  }

  // 启动壳（2026-10-23 大摸底 S 修复）：~/.devanywhere/bin 三入口自包含壳直指钉版运行环境——
  // 干净机器（PATH 无 node）可跑；幂等重写即自愈旧装机（npm 软链形态由壳内 rm 先行清掉）。
  // 运行环境在场而壳未就位 = 装机不完整，如实炸出（不冒充成功）。
  const globalRoot = String((await npmExec(['root', '-g'])).stdout).trim();
  const wr = ensureWrappers({ home, platform, arch, globalRoot, env });
  if (wr.runtimePresent && wr.skipped.length > 0) {
    throw new Error('启动壳未能就位——请重跑安装命令；反复出现请在手机 App 里「告诉我们」');
  }

  // devanywhere-ui 常驻服务：**交给厂商受管服务**（Task 5——运营者不自己写 plist/unit，
  // 也不再 vendor 渲染器；厂商负责 OS 原生注册、最小权限、崩溃恢复与退出映射）。
  const devHome = join(home, '.devanywhere');
  mkdirSync(join(devHome, 'logs'), { recursive: true });
  // jsEntry 推导统一走 resolve.js（P2 Task 2 收口）：npm root -g 由 npm 自己分平台给根
  // （unix 含 lib 段、win 不含），入口取已装包 package.json 的 main 字段——不再手拼死路径。
  // npm 调用同走 npmInvocation 直调（npmEnv：运行环境 npm-cli.js 在场即 execPath 直调，不经 PATH shim）。
  const jsEntry = await resolveWorkbenchEntry(execFn, npmEnv, env);
  if (!existsSync(jsEntry)) {
    throw new Error(`工作台入口不存在：${jsEntry}——devanywhere-ui 全局安装不完整，请重跑 install`);
  }
  // 常驻注册三步分流（Linux sudo 墙续跑，2026-10-23）：
  // ① 双探针已在跑 → 沿用现有注册（续跑/重装不重复注册）；② linux 非 root → 授权指引 + 中止
  // （引擎在 Linux 只做系统级 systemd 注册，service install 非 root 必败——不试才不泄漏原始报错）；
  // ③ 其余平台/身份原路径注册；execFn 非零即 reject 的契约面与 code!==0 同口径人话收口。
  const uid = deps.uid ?? process.getuid?.();
  const probes = await probeServicesUp(fetchImpl);
  if (probes.daemonUp && probes.workbenchUp) {
    out('常驻服务已在运行（沿用现有注册）');
  } else if (platform === 'linux' && uid !== 0) {
    for (const line of LINUX_SUDO_GUIDANCE) out(line);
    throw new Error('装机暂停：需要先完成上面的管理员授权步骤');
  } else {
    let reg;
    try {
      reg = await execFn('p2p-net', ['service', 'install', '--role', 'workbench', '--entry', jsEntry, '--workspace', join(devHome, 'workspaces')]);
    } catch {
      reg = { code: 1, stdout: '', stderr: '' };
    }
    if (reg.code !== 0) {
      // 不冒充成功：如实报告，并给出下一步（C 端禁词纪律：人话 + 下一步，不透引擎名/技术细节）
      out('编码工作台常驻服务注册失败——请重跑安装命令；仍失败请运行 devanywhere self-test 自检');
      throw new Error('工作台常驻服务未注册成功');
    }
    out('编码工作台已注册为常驻服务（只对本机开放）');
  }

  out('');
  out('装机完成。');
  out(`手机端入口：${manifest.instance.pwaUrls[0]}（装机后也可直接打开这个网址）`);
  // 自升级提示（cliVersion 为单一事实源）：清单较新 → 一行提示（非阻塞， install 本身已完成）
  const selfVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  if (compareVersion(manifest.cliVersion, selfVersion) > 0) {
    // 2026-11-01 用户歧路钉案：旧文案「重跑安装命令即可升级」被用户读成重跑 `devanywhere install`
    // （它只升引擎/工作台，永不升 CLI 自己）→ 死循环。必须点名官网 one-liner 是 CLI 升级通道。
    out(`新版本可用：重跑官网那一条安装命令（bash <(curl -fsSL https://devanywhere.cn/i.sh)）即可升级 CLI（当前 ${selfVersion}，最新 ${manifest.cliVersion}；devanywhere install 只升引擎不升 CLI）`);
  }
  // login 即接入（spec §7.1）：缺省自动接力登录流；--no-login 纯装机场景留一行指引
  if (opts.noLogin) {
    out('输入 devanywhere 回车即可登录并连接手机。');
    return;
  }
  if (deps.loginFlowFn) {
    // 登录流只拿 best-effort 消费面（upsell 档位/升级深链，拉取失败静默降级）——env 未设落官网通道
    await deps.loginFlowFn({ ...deps, fetchFn: deps.fetchImpl, manifestUrl: opts.manifestUrl ?? manifestUrlLenient() });
  } else {
    out('输入 devanywhere 回车即可登录并连接手机。');
  }
}
