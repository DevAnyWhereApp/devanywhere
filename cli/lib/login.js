/** runLoginFlow（P2 Task 4）：login 即接入——wrapper 化身宿主，复用引擎 X1b 组件契约（treaty C7）。
 *
 *  编排：spawn 引擎组件模式（DEVANYWHERE_INSTALL_MODE=component：无登录态时只服务 loopback 授权面，
 *  首登成功即净退出）→ /health 就绪 → 邮箱/密码（空密码 → 邮箱验证码注册 begin→finish）→
 *  service install（daemon + workbench）→ service start → 轮询 engine-facts.json / pairing.json →
 *  四 ✓ + QR + URL +「你可以关闭这个窗口了」。
 *
 *  X1 续跑分叉（2026-10-23 大摸底）：常驻已在跑（回环探针先行）→ 绝不再 spawn 组件引擎
 *  （旧形态 spawn 撞控制面端口 → 冲突退出 + 毒写 blocked.json）——授权直打运行中常驻的
 *  loopback 授权面（生产装配层总注入 auth 三面），取票走 POST /pair/ticket（引擎侧新增可选端点，
 *  返回 {url, expiresAt}）；端点 404 = 老部署 → 人话提示 + 回退 pairing.json 现行为。
 *
 *  容量闸：service start 后 daemon 若因档位上限终止，引擎写 blocked.json {reason:'plan_device_limit'}
 *  （P1 契约）——本流识别后调 deps.upsellFn（升档/换机引导屏，Task 5），其返回 true 即重试接入链。
 *  C 端纪律：引擎全程 stdio 静默（日志在引擎日志文件），本文件输出的每一句话都遵守禁词表。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

import { resolveWorkbenchEntry } from './resolve.js';
import { LINUX_SUDO_GUIDANCE, probeServicesUp } from './service-state.js';
import { showUpsellAndWaitRetry } from './upsell.js';

export class LoginFlowError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'LoginFlowError';
  }
}

const CONTROL = 'http://127.0.0.1:19727';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 人话化 loopback 错误（引擎 auth 面 400/503/429 的 body.error 已是人话，直接透传展示）。
 *  404 = 老部署无此面（授权/取票端点都是后期契约）→ 升级指引人话。 */
async function postAuth(fetchFn, path, body) {
  let res;
  try {
    res = await fetchFn(`${CONTROL}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new LoginFlowError('本地服务暂时没响应——请关闭本窗口重试；若反复出现，请运行 devanywhere doctor 自检');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 404) {
      // 404 = 老部署无此面（授权/取票端点都是后期契约）——终态不重试，直接升级指引
      const err = new LoginFlowError('本机部署版本过旧——请重跑安装命令升级后再试');
      err.terminal = true;
      throw err;
    }
    const msg = typeof data.error === 'string' ? data.error : '请求暂时失败——请重试一次；反复出现请运行 devanywhere doctor 自检';
    const err = new LoginFlowError(msg);
    err.retryable = res.status === 429 || res.status === 503;
    throw err;
  }
  return data;
}

/** X1 续跑取票：POST 运行中常驻的 /pair/ticket（引擎侧新增可选端点，返回 {url, expiresAt}）。
 *  404 = 老部署（无此面）→ 返回 null 交调用方回退现行为；其余非 200 → 人话炸出。 */
async function fetchPairingTicket(fetchFn) {
  let res;
  try {
    res = await fetchFn(`${CONTROL}/pair/ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
  } catch {
    throw new LoginFlowError('本地服务暂时没响应——请关闭本窗口重试；若反复出现，请运行 devanywhere doctor 自检');
  }
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof data.error === 'string' ? data.error : '取票暂时失败——请重试一次；反复出现请运行 devanywhere doctor 自检';
    throw new LoginFlowError(msg);
  }
  if (typeof data.url !== 'string' || !data.url) {
    throw new LoginFlowError('取票结果不完整——请运行 devanywhere doctor 自检，再把结果发给我们');
  }
  return data;
}

function readAccountIdentity(configDir) {
  try {
    const auth = JSON.parse(readFileSync(join(configDir, 'auth.json'), 'utf8'));
    return {
      uid: typeof auth?.uid === 'string' ? auth.uid : '',
      email: typeof auth?.email === 'string' ? auth.email.trim().toLowerCase() : '',
    };
  } catch {
    return { uid: '', email: '' };
  }
}

function readConfigIdentity(configDir) {
  try {
    const config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    return {
      deviceUid: typeof config?.deviceUid === 'string' ? config.deviceUid : '',
      deviceId: typeof config?.deviceId === 'string' ? config.deviceId : '',
    };
  } catch {
    return { deviceUid: '', deviceId: '' };
  }
}

function readPairingIdentity(configDir) {
  try {
    const pairing = JSON.parse(readFileSync(join(configDir, 'pairing.json'), 'utf8'));
    return { deviceId: typeof pairing?.deviceId === 'string' ? pairing.deviceId : '' };
  } catch {
    return { deviceId: '' };
  }
}

function isConnectionRefused(error) {
  const code = error?.cause?.code ?? error?.code;
  return code === 'ECONNREFUSED' || /connection refused/i.test(String(error?.message ?? error));
}

export async function runLoginFlow(deps = {}) {
  const out = deps.out ?? ((l) => console.log(l));
  const tty = deps.tty ?? Boolean(process.stdin.isTTY);
  if (!tty) {
    throw new LoginFlowError('登录需要在可交互的终端窗口里进行——请直接打开终端运行 devanywhere（不要在脚本或管道里调用）');
  }
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const execFn = deps.execFn;
  const promptFn = deps.promptFn;
  const spawnFn = deps.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
  const platform = deps.platform ?? process.platform;
  const home = deps.home;
  const configDir = deps.configDir ?? join(home, '.p2p-net');
  const previousIdentity = readAccountIdentity(configDir);
  const pollMs = deps.pollMs ?? 500;
  const healthTimeoutMs = deps.healthTimeoutMs ?? 30_000;
  const exitTimeoutMs = deps.exitTimeoutMs ?? 10_000;
  const factsTimeoutMs = deps.factsTimeoutMs ?? 90_000;
  const hostname = (deps.hostnameFn ?? (() => '这台电脑'))();
  const qrGenerate = deps.qrGenerate;

  // 0) 常驻在机探测前置（X1 续跑分叉）：后台服务已在跑 → 续跑直打其 loopback 面，
  //    绝不再 spawn 组件引擎（旧形态 spawn 撞控制面端口 → 冲突退出 + 毒写 blocked.json）
  const probesEarly = await probeServicesUp(fetchFn);
  const resumeMode = probesEarly.daemonUp;

  // 1) 引擎组件模式起来（无登录态时只服务 loopback 授权面；首登成功即净退出）；续跑分叉不 spawn
  let child = null;
  let childExit = null;
  if (!resumeMode) {
    child = spawnFn('p2p-net', ['start', '--foreground'], {
      stdio: 'ignore',
      env: { ...process.env, DEVANYWHERE_INSTALL_MODE: 'component' },
      shell: platform === 'win32',
    });
    let spawnError = null;
    let crashed = false;
    child.on('error', (e) => { spawnError = e; });
    childExit = new Promise((r) => {
      child.on('exit', (code) => r({ kind: 'exit', code }));
      child.on('error', (e) => r({ kind: 'error', err: e }));
    });
    childExit.then(() => { crashed = true; }).catch(() => {});

    const deadline1 = Date.now() + healthTimeoutMs;
    let healthy = false;
    while (Date.now() < deadline1 && !healthy && !crashed) {
      try {
        const res = await fetchFn(`${CONTROL}/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch { /* 未就绪，继续等 */ }
      await sleep(pollMs);
    }
    if (spawnError) {
      child.kill?.();
      if (spawnError.code === 'ENOENT') {
        throw new LoginFlowError('未检测到引擎——请先运行官网上的安装命令（一条命令装机），或重跑 devanywhere install');
      }
      throw new LoginFlowError('引擎调用失败——请重试；反复出现请运行 devanywhere doctor 自检');
    }
    if (!healthy) {
      child.kill?.();
      if (crashed) {
        throw new LoginFlowError('引擎启动后立即退出——请运行 devanywhere doctor 自检，再把结果发给我们');
      }
      throw new LoginFlowError('启动比预期慢——请关闭本窗口后运行 devanywhere doctor 自检，再把结果发给我们');
    }
  }

  // 2) 收凭据并走 loopback 授权（邮箱只问一次；密码/验证码错误最多重试 3 次）
  const email = (await promptFn('邮箱: ')).trim();
  if (!email) throw new LoginFlowError('邮箱不能为空——请重新运行 devanywhere 并输入你的邮箱');
  let authed = null;
  for (let attempt = 0; attempt < 3 && !authed; attempt++) {
    try {
      const password = await promptFn(attempt === 0 ? '密码（第一次用？直接回车，我们把验证码发到你邮箱）: ' : '密码: ', { secret: true });
      if (password === '') {
        await postAuth(fetchFn, '/register/begin', { email });
        out('验证码已发到你的邮箱（60 分钟内有效）。');
        const code = (await promptFn('验证码: ')).trim();
        const newPassword = await promptFn('请设置密码（至少 6 位）: ', { secret: true });
        if (newPassword.length < 6) throw new LoginFlowError('密码至少 6 位——请重新运行 devanywhere 再试');
        const r = await postAuth(fetchFn, '/register/finish', { email, code, password: newPassword });
        authed = r.email ?? email;
      } else {
        const r = await postAuth(fetchFn, '/login', { email, password });
        authed = r.email ?? email;
      }
    } catch (e) {
      if (!(e instanceof LoginFlowError)) throw e;
      if (/密码至少/.test(e.message)) throw e;
      if (e.terminal) throw e; // 终态（如部署版本过旧 404）——重试无义，直接升级指引
      if (attempt >= 2) throw e;
      out(e.message);
    }
  }
  out(`✓ 已登录（${authed}）`);
  const currentIdentity = readAccountIdentity(configDir);
  const configIdentity = readConfigIdentity(configDir);
  const pairingIdentity = readPairingIdentity(configDir);
  const accountSwitched = Boolean(
    (previousIdentity.uid && currentIdentity.uid && previousIdentity.uid !== currentIdentity.uid)
    || (previousIdentity.email && currentIdentity.email && previousIdentity.email !== currentIdentity.email),
  );
  const sameBinding = Boolean(currentIdentity.uid && configIdentity.deviceUid && currentIdentity.uid === configIdentity.deviceUid);
  const bindingMismatch = Boolean(currentIdentity.uid && configIdentity.deviceUid && currentIdentity.uid !== configIdentity.deviceUid);
  const hasPairingFile = existsSync(join(configDir, 'pairing.json'));
  const hasPairingState = hasPairingFile || Boolean(configIdentity.deviceId);
  const pairingConsistent = !hasPairingFile || Boolean(configIdentity.deviceId && pairingIdentity.deviceId && configIdentity.deviceId === pairingIdentity.deviceId);
  const mustRebuildPairing = accountSwitched || bindingMismatch || (hasPairingState && !sameBinding) || (hasPairingFile && !pairingConsistent);

  // 3) 引擎净退出（组件契约）：必须等到真实退出，不能让旧组件与后续常驻并存。
  if (child) {
    child.kill?.();
    const exited = await Promise.race([childExit, sleep(exitTimeoutMs).then(() => null)]);
    if (exited?.kind !== 'exit') throw new LoginFlowError('旧的后台进程未能退出——请关闭相关终端后重试；若反复出现，请运行 devanywhere doctor 自检');
  }

  // 4) 常驻：service install（daemon + workbench）→ service start；容量闸走升档/换机引导。
  //  Linux sudo 墙续跑（2026-10-23）三步分流：① 双探针已在跑 → 沿用现有注册，跳过注册/启动直取票
  //  （sudo 注册后续跑的主旅程；Linux 上注册/启停是系统级动作，非 root 必败——不试才不泄漏原始报错）；
  //  ② linux 非 root → 授权指引 + 中止；③ 其余原链（execFn 非零即 reject 的契约面同口径人话收口）。
  //  X1 续跑（同批大摸底）：daemon 在跑、工作台未跑 → 只补工作台一侧（不碰在跑的常驻）。
  const devHome = join(home, '.devanywhere');
  const uid = deps.uid ?? process.getuid?.();
  if (resumeMode && mustRebuildPairing && platform === 'linux' && uid !== 0) {
    for (const line of LINUX_SUDO_GUIDANCE) out(line);
    out('账号已更换：请先执行 sudo env PATH="$PATH" devanywhere service stop，再重新运行 devanywhere。');
    throw new LoginFlowError('登录暂停：需要先完成上面的管理员授权步骤');
  }
  if (resumeMode && mustRebuildPairing) {
    const stopTimeoutMs = deps.stopTimeoutMs ?? 30_000;
    const stopDeadline = Date.now() + stopTimeoutMs;
    const stopped = await execFn('p2p-net', ['service', 'stop'], stopTimeoutMs).catch(() => ({ code: 1 }));
    if (stopped.code !== 0) throw new LoginFlowError('旧的后台服务未能停止——请运行 devanywhere doctor 自检后重试');
    for (;;) {
      const remaining = stopDeadline - Date.now();
      if (remaining <= 0) throw new LoginFlowError('旧的后台服务未能停止——请运行 devanywhere doctor 自检后重试');
      try {
        await fetchFn(`${CONTROL}/status`, { signal: AbortSignal.timeout(Math.max(1, Math.min(1_500, remaining))) });
      } catch (error) {
        if (isConnectionRefused(error)) {
          if (Date.now() > stopDeadline) throw new LoginFlowError('旧的后台服务未能停止——请运行 devanywhere doctor 自检后重试');
          break;
        }
      }
      if (Date.now() > stopDeadline) throw new LoginFlowError('旧的后台服务未能停止——请运行 devanywhere doctor 自检后重试');
      await sleep(pollMs);
    }
  }
  const probes = resumeMode && !mustRebuildPairing ? probesEarly : await probeServicesUp(fetchFn);
  const skipServiceSetup = !mustRebuildPairing && probes.daemonUp && probes.workbenchUp;
  if (skipServiceSetup) {
    out('常驻服务已在运行（沿用现有注册）');
  } else if (platform === 'linux' && uid !== 0) {
    for (const line of LINUX_SUDO_GUIDANCE) out(line);
    throw new LoginFlowError('登录暂停：需要先完成上面的管理员授权步骤');
  } else if (resumeMode) {
    let wbEntry = '';
    try {
      wbEntry = await resolveWorkbenchEntry(execFn);
    } catch {
      wbEntry = '';
    }
    if (wbEntry && existsSync(wbEntry)) {
      const reg = await execFn('p2p-net', ['service', 'install', '--role', 'workbench', '--entry', wbEntry, '--workspace', join(devHome, 'workspaces')]).catch(() => ({ code: 1 }));
      const startWb = reg.code === 0
        ? await execFn('p2p-net', ['service', 'start', '--role', 'workbench']).catch(() => ({ code: 1 }))
        : { code: 1 };
      if (startWb.code !== 0) {
        out('提示：编码工作台没能启动——手机访问电脑不受影响；之后可运行 devanywhere self-test 自检');
      }
    } else {
      out('提示：编码工作台暂未找到——手机访问电脑不受影响；重跑安装命令可补齐');
    }
  } else {
    const installDaemon = await execFn('p2p-net', ['service', 'install']).catch(() => ({ code: 1 }));
    if (installDaemon.code !== 0) {
      throw new LoginFlowError('后台服务注册失败——请运行 devanywhere doctor 自检，再把结果发给我们');
    }
    let wbEntry = '';
    try {
      wbEntry = await resolveWorkbenchEntry(execFn);
    } catch {
      wbEntry = '';
    }
    if (wbEntry && existsSync(wbEntry)) {
      const reg = await execFn('p2p-net', ['service', 'install', '--role', 'workbench', '--entry', wbEntry, '--workspace', join(devHome, 'workspaces')]).catch(() => ({ code: 1 }));
      if (reg.code !== 0) {
        // 不致命但不静默（终审 I3）：工作台失败不影响手机访问电脑的主旅程
        out('提示：编码工作台没能注册成功——手机访问电脑不受影响；之后可运行 devanywhere self-test 自检');
      }
    } else {
      out('提示：编码工作台暂未找到——手机访问电脑不受影响；重跑安装命令可补齐');
    }
  }

  // 5) 取票：续跑分叉直打运行中常驻的 /pair/ticket（404 = 老部署 → 人话提示 + 回退 pairing.json 现行为）；
  //    首装链轮询 pairing.json（service start 后常驻出票落盘）
  const factsPath = join(configDir, 'engine-facts.json');
  const pairingNotBefore = mustRebuildPairing ? Date.now() : 0;
  let pairing;
  if (resumeMode && !mustRebuildPairing) {
    const ticket = await fetchPairingTicket(fetchFn);
    if (ticket) {
      pairing = { url: ticket.url, expiresAt: ticket.expiresAt, deviceId: ticket.deviceId ?? '' };
    } else {
      out('提示：本机部署版本过旧——本次按既有方式取票；重跑安装命令即可升级。');
      try {
        pairing = await startServicesAndAwaitPairing({ ...deps, configDir, skipServiceStart: true });
      } catch (e) {
        if (e instanceof LoginFlowError && /启动比预期慢/.test(e.message)) {
          throw new LoginFlowError('本机部署版本过旧且没有有效配对票——请重跑安装命令升级后再试');
        }
        throw e;
      }
    }
  } else {
    pairing = await startServicesAndAwaitPairing({ ...deps, configDir, pairingNotBefore, skipServiceStart: skipServiceSetup });
  }
  const facts = (() => {
    try {
      return existsSync(factsPath) ? JSON.parse(readFileSync(factsPath, 'utf8')) : {};
    } catch {
      return {}; // 半截文件按无 facts 处理（deviceId 兜底空串）
    }
  })();
  out(`✓ 这台电脑已登记为「${hostname}」`);
  out('✓ 后台服务已开启（重启电脑也无需任何操作）');
  out('✓ 手机通道已就绪');
  out('');
  out('用手机扫码，立即控制这台电脑：');
  if (qrGenerate) {
    const qr = await qrGenerate(pairing.url);
    if (qr) out(qr);
  }
  out(`或手机浏览器打开: ${pairing.url}`);
  out('（24 小时内有效，仅可使用一次）');
  out('');
  out('你可以关闭这个窗口了。以后想用，随时输入 devanywhere 回车。');
  return { deviceId: facts.deviceId ?? '', pairingUrl: pairing.url, expiresAt: pairing.expiresAt };
}

/** 常驻链（login 首装与裸动词共用）：先启动 daemon 并轮询 pairing.json / blocked.json；
 *  成功出票后才启动 workbench，避免另一角色的 start 清掉 daemon 刚写入的容量闸；
 *  容量闸（blocked.json reason=plan_device_limit）→ upsell 屏，回车重试；
 *  超时/失败 → LoginFlowError 人话。返回 pairing.json 内容 {url, deviceId, expiresAt}。
 *  deps.skipServiceStart=true：常驻已在跑（sudo 注册后续跑）——跳过启动动作直取票；
 *  deps.pairingNotBefore：换账号时只接受本轮启动后签发的票，旧组件/旧账号票不得提前终结等待；
 *  execFn 非零即 reject 的契约面与 code!==0 同口径人话收口（不透引擎原文）。 */
export async function startServicesAndAwaitPairing(deps) {
  const { execFn, configDir, pairingNotBefore = 0 } = deps;
  const pollMs = deps.pollMs ?? 500;
  const factsTimeoutMs = deps.factsTimeoutMs ?? 90_000;
  const skipStart = deps.skipServiceStart === true;
  const pairingPath = join(configDir, 'pairing.json');
  const blockedPath = join(configDir, 'blocked.json');

  for (;;) {
    if (!skipStart) {
      const startDaemon = await execFn('p2p-net', ['service', 'start']).catch(() => ({ code: 1 }));
      if (startDaemon.code !== 0) {
        throw new LoginFlowError('后台服务启动失败——请运行 devanywhere doctor 自检，再把结果发给我们');
      }
    }

    const deadline = Date.now() + factsTimeoutMs;
    let pairing = null;
    let blockedLimit = null;
    while (Date.now() < deadline && !pairing && !blockedLimit) {
      if (existsSync(blockedPath)) {
        try {
          const b = JSON.parse(readFileSync(blockedPath, 'utf8'));
          if (b?.reason === 'plan_device_limit') blockedLimit = b;
        } catch { /* 读到半截文件，下拍再读 */ }
      }
      if (!blockedLimit && existsSync(pairingPath)) {
        try {
          const p = JSON.parse(readFileSync(pairingPath, 'utf8'));
          const fresh = pairingNotBefore === 0 || Date.parse(p?.issuedAt ?? '') >= pairingNotBefore;
          if (p?.url && fresh && Date.parse(p.expiresAt ?? '') > Date.now()) pairing = p;
        } catch { /* 同上 */ }
      }
      if (!pairing && !blockedLimit) await sleep(pollMs);
    }

    if (blockedLimit) {
      const upsellFn = deps.upsellFn ?? ((b) => showUpsellAndWaitRetry(deps, b));
      const retry = await upsellFn(blockedLimit);
      if (retry) continue; // 用户在手机端完成升级/移除旧机，回车重试
      throw new LoginFlowError(blockedLimit.message ?? '设备数量已达当前档位上限');
    }
    if (!pairing) {
      throw new LoginFlowError('启动比预期慢——请运行 devanywhere doctor 自检，再把结果发给我们（doctor 会告诉你卡在哪一步）');
    }
    if (!skipStart) {
      const startWb = await execFn('p2p-net', ['service', 'start', '--role', 'workbench']).catch(() => ({ code: 1 }));
      if (startWb.code !== 0) {
        deps.out?.('提示：编码工作台没起来——手机访问电脑不受影响；devanywhere self-test 可自检');
      }
    }
    return pairing;
  }
}
