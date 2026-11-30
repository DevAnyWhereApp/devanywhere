/** runLoginFlow 测试（P2 Task 4）：login 即接入的宿主编排。
 *  全注入（spawnFn/execFn/fetchFn/promptFn/out），零真实进程/网络；
 *  假 execFn 在「service start」时向 tmp configDir 写 engine-facts.json/pairing.json（模拟 daemon 上线出票）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runLoginFlow, LoginFlowError } from '../lib/login.js';

const PAIRING = { url: 'https://pwa.example.com/connect?t=t-1&d=dev-1', deviceId: 'dev-1', issuedAt: '2026-10-22T00:00:00Z', expiresAt: new Date(Date.now() + 86_400_000).toISOString() };

function makeCtx(over = {}) {
  const calls = { spawn: [], exec: [], fetch: [], prompts: [] };
  const lines = [];
  const dir = mkdtempSync(join(tmpdir(), 'dva-login-'));
  // 假 npm 全局根：内置 devanywhere-ui 包（package.json main + 真入口文件），供 resolveWorkbenchEntry 走真路径
  const npmRoot = mkdtempSync(join(tmpdir(), 'dva-npmroot-'));
  const pkgDir = join(npmRoot, '@devanywhere', 'ui');
  mkdirSync(join(pkgDir, 'dist-server', 'server'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ main: 'dist-server/server/index.js' }));
  writeFileSync(join(pkgDir, 'dist-server', 'server', 'index.js'), '// stub');
  const child = new EventEmitter();
  child.kill = () => { child.killed = true; child.emit('exit', 0); };

  const spawnFn = (cmd, args, opts) => {
    calls.spawn.push({ cmd, args, env: opts?.env, stdio: opts?.stdio });
    return child;
  };
  const execFn = async (cmd, args) => {
    calls.exec.push([cmd, ...args]);
    if (args[0] === 'service' && args[1] === 'start') {
      writeFileSync(join(dir, 'engine-facts.json'), JSON.stringify({ deviceId: 'dev-1', version: '0.9.5', ports: { control: 19727, discovery: 19728 }, pid: 1, startedAt: '', installMode: 'component' }));
      writeFileSync(join(dir, 'pairing.json'), JSON.stringify(PAIRING));
    }
    return { code: 0, stdout: cmd === 'npm' ? npmRoot : '/tmp/npm-root', stderr: '' };
  };
  const authedEmail = over.authedEmail ?? 'lisa@example.com';
  const authUid = over.authUid ?? 'uid-lisa';
  const stateDir = over.deps?.configDir ?? (over.deps && Object.hasOwn(over.deps, 'configDir') ? join(dir, '.p2p-net') : dir);
  const fetchFn = async (url, init) => {
    const u = String(url);
    calls.fetch.push({ url: u, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
    // 常驻探针（service-state）：/status 与 :3001/health——probesUp 时双 200（模拟已在跑），缺省抛错 = 不在跑
    if (u.endsWith('/status') || u.includes(':3001/')) {
      if (over.probesUp) return new Response('{}', { status: 200 });
      throw new Error('connection refused');
    }
    if (u.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok', installMode: 'component' }), { status: 200 });
    if (u.endsWith('/login')) {
      if (over.auth404) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'auth.json'), JSON.stringify({ email: authedEmail, uid: authUid, accessToken: 'at-test', refreshToken: 'rt-test' }));
      return new Response(JSON.stringify({ ok: true, email: authedEmail }), { status: 200 });
    }
    if (u.endsWith('/register/begin')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (u.endsWith('/register/finish')) {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'auth.json'), JSON.stringify({ email: authedEmail, uid: authUid, accessToken: 'at-test', refreshToken: 'rt-test' }));
      return new Response(JSON.stringify({ ok: true, email: authedEmail }), { status: 200 });
    }
    // X1 续跑取票面：ticket404 时 404（老部署），缺省 200 出新票
    if (u.endsWith('/pair/ticket')) {
      if (over.ticket404) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      return new Response(JSON.stringify({ url: PAIRING.url, expiresAt: PAIRING.expiresAt, deviceId: 'dev-1' }), { status: 200 });
    }
    throw new Error(`未预期 fetch: ${u}`);
  };
  const answers = [...(over.answers ?? ['lisa@example.com', 'pw-123456'])];
  const promptFn = async (q, opts) => {
    calls.prompts.push({ q, secret: Boolean(opts?.secret) });
    const a = answers.shift();
    if (a === undefined) throw new Error(`脚本外提问: ${q}`);
    return a;
  };
  const deps = {
    spawnFn, execFn, fetchFn, promptFn,
    out: (l) => lines.push(l),
    platform: 'linux', uid: 0, configDir: dir, home: dir, hostnameFn: () => 'MacBook-Pro',
    tty: true, pollMs: 2, healthTimeoutMs: 5_000, exitTimeoutMs: 50, factsTimeoutMs: 5_000,
    qrGenerate: (text) => { lines.push(`QR:${text}`); return ''; },
    ...over.deps,
  };
  return { calls, lines, dir, child, deps, answers, npmRoot };
}

function cleanup(ctx) {
  rmSync(ctx.dir, { recursive: true, force: true });
}

test('happy path：四 ✓ 顺序 + QR + URL + 结束语；引擎组件契约（env/loopback）钉版', async () => {
  const ctx = makeCtx();
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.deviceId, 'dev-1');
    assert.equal(r.pairingUrl, PAIRING.url);
    // 组件契约：spawn 引擎带 DEVANYWHERE_INSTALL_MODE=component
    const sp = ctx.calls.spawn[0];
    assert.equal(sp.cmd, 'p2p-net');
    assert.deepEqual(sp.args, ['start', '--foreground']);
    assert.equal(sp.env.DEVANYWHERE_INSTALL_MODE, 'component', '宿主契约：组件模式 env');
    // 四 ✓ 顺序：已登录 → 已登记 → 后台服务已开启 → 手机通道已就绪
    const marks = ctx.lines.map((l, i) => ({ l, i })).filter((x) => x.l.startsWith('✓'));
    assert.equal(marks.length, 4, `四 ✓ 不齐: ${ctx.lines.join(' | ')}`);
    assert.ok(marks[0].l.includes('已登录') && marks[0].l.includes('lisa@example.com'));
    assert.ok(marks[1].l.includes('已登记') && marks[1].l.includes('MacBook-Pro'));
    assert.ok(marks[2].l.includes('后台服务已开启'));
    assert.ok(marks[3].l.includes('手机通道已就绪'));
    assert.ok(ctx.lines.some((l) => l === `QR:${PAIRING.url}`), 'QR 必须用配对 URL 渲染');
    assert.ok(ctx.lines.some((l) => l.includes(PAIRING.url)), '配对 URL 必须上屏');
    assert.ok(ctx.lines.some((l) => l.includes('24 小时') && l.includes('仅可使用一次')), '时效与单次说明必须上屏');
    assert.ok(ctx.lines.some((l) => l.includes('你可以关闭这个窗口了')));
    // 常驻链：install daemon + install workbench + start ×2
    const exec = ctx.calls.exec.map((c) => c.join(' '));
    assert.ok(exec.some((c) => c === 'p2p-net service install'), exec.join(' | '));
    assert.ok(exec.some((c) => c.includes('service install --role workbench --entry')));
    assert.ok(exec.filter((c) => c.includes('service start')).length >= 2);
  } finally {
    cleanup(ctx);
  }
});

test('bin 同形仅传 home：派生 configDir 必须传到真实取票链', async () => {
  const ctx = makeCtx({ deps: { configDir: undefined } });
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    const result = await baseExec(cmd, args);
    if (args[0] === 'service' && args[1] === 'start') {
      const configDir = join(ctx.dir, '.p2p-net');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'engine-facts.json'), JSON.stringify({ deviceId: 'dev-1' }));
      writeFileSync(join(configDir, 'pairing.json'), JSON.stringify(PAIRING));
    }
    return result;
  };
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.deviceId, 'dev-1');
    assert.equal(r.pairingUrl, PAIRING.url);
  } finally {
    cleanup(ctx);
  }
});

test('空密码 → OTP 注册流：register/begin → 验证码 → register/finish（含设密码）', async () => {
  const ctx = makeCtx({ answers: ['lisa@example.com', '', '482913', 'pw-new-123'] });
  try {
    await runLoginFlow(ctx.deps);
    const urls = ctx.calls.fetch.map((c) => c.url);
    const iBegin = urls.findIndex((u) => u.endsWith('/register/begin'));
    const iFinish = urls.findIndex((u) => u.endsWith('/register/finish'));
    assert.ok(iBegin !== -1 && iFinish !== -1 && iBegin < iFinish, `OTP 序列错: ${urls.join(' | ')}`);
    assert.ok(!urls.some((u) => u.endsWith('/login')), '空密码不得走 /login');
    const finish = ctx.calls.fetch[iFinish];
    assert.deepEqual(finish.body, { email: 'lisa@example.com', code: '482913', password: 'pw-new-123' });
  } finally {
    cleanup(ctx);
  }
});

test('非 TTY → 人话 + 非零（不起引擎、不提问）', async () => {
  const ctx = makeCtx({ deps: { tty: false } });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError);
      assert.match(e.message, /终端/);
      return true;
    });
    assert.equal(ctx.calls.spawn.length, 0, '非 TTY 不得起引擎');
  } finally {
    cleanup(ctx);
  }
});

test('facts 超时 → 人话「启动比预期慢」+ 引导自检 + 非零', async () => {
  const ctx = makeCtx({
    deps: {
      factsTimeoutMs: 30,
      execFn: async () => ({ code: 0, stdout: '/tmp/npm-root', stderr: '' }), // service start 不写 facts/pairing
    },
  });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError);
      assert.match(e.message, /启动比预期慢/);
      assert.match(e.message, /doctor/);
      return true;
    });
  } finally {
    cleanup(ctx);
  }
});

test('登录 400（密码错）→ 人话重试（只重问密码，邮箱不重问）；第二次成功照常走完', async () => {
  let loginCalls = 0;
  const ctx = makeCtx({
    answers: ['lisa@example.com', 'pw-bad', 'pw-good'],
    deps: {
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/health')) return new Response('{}', { status: 200 });
        if (u.endsWith('/login')) {
          loginCalls += 1;
          if (loginCalls === 1) return new Response(JSON.stringify({ error: '邮箱或密码不对，请重试' }), { status: 400 });
          return new Response(JSON.stringify({ ok: true, email: 'lisa@example.com' }), { status: 200 });
        }
        throw new Error(`未预期 fetch: ${u}`);
      },
    },
  });
  try {
    await runLoginFlow(ctx.deps);
    assert.equal(loginCalls, 2, '400 必须重试');
    assert.ok(ctx.lines.some((l) => l.includes('邮箱或密码不对')), '人话错误须上屏');
    const emailAsks = ctx.calls.prompts.filter((p) => p.q.startsWith('邮箱'));
    assert.equal(emailAsks.length, 1, '重试只重问密码，邮箱只问一次');
  } finally {
    cleanup(ctx);
  }
});

// ── P2 Task 5：容量闸接入升档/换机引导（识别只读 blocked.json reason，禁匹文案） ──

test('容量闸：blocked.json reason=plan_device_limit（文案漂移夹具）→ 仍触发 upsellFn；回车重试后链路走通', async () => {
  const upsellCalls = [];
  let started = 0;
  const ctx = makeCtx({
    deps: {
      upsellFn: async (blocked) => {
        upsellCalls.push(blocked);
        return true; // 回车 = 重试
      },
      execFn: async (cmd, args) => {
        ctx.calls.exec.push([cmd, ...args]);
        if (args[0] === 'service' && args[1] === 'start' && !args.includes('--role')) {
          started += 1;
          if (started === 1) {
            // 第一次 start：容量闸（文案故意漂移——识别不得依赖它）
            writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: '某种未来的新文案', at: new Date().toISOString() }));
          } else {
            // 重试：闸过 → 出票
            rmSync(join(ctx.dir, 'blocked.json'), { force: true });
            writeFileSync(join(ctx.dir, 'engine-facts.json'), JSON.stringify({ deviceId: 'dev-1', version: '0.9.5', ports: { control: 19727, discovery: 19728 }, pid: 1, startedAt: '', installMode: 'component' }));
            writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
          }
        }
        return { code: 0, stdout: cmd === 'npm' ? ctx.npmRoot : '', stderr: '' };
      },
    },
  });
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.deviceId, 'dev-1');
    assert.equal(upsellCalls.length, 1, 'upsellFn 必须被调一次');
    assert.equal(upsellCalls[0].reason, 'plan_device_limit', '识别只读 reason 字段');
    assert.equal(started, 2, '回车重试后必须重新 service start');
  } finally {
    cleanup(ctx);
  }
});

test('容量闸：用户放弃（upsellFn 返回 false）→ 人话收尾非零', async () => {
  const ctx = makeCtx({
    deps: {
      upsellFn: async () => false,
      execFn: async (cmd, args) => {
        ctx.calls.exec.push([cmd, ...args]);
        if (args[0] === 'service' && args[1] === 'start' && !args.includes('--role')) {
          writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: '设备数量已达当前档位上限', at: new Date().toISOString() }));
        }
        return { code: 0, stdout: ctx.npmRoot, stderr: '' };
      },
    },
  });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError);
      assert.match(e.message, /档位上限/);
      return true;
    });
  } finally {
    cleanup(ctx);
  }
});

// ── P2 终审修复：I1 子进程 error 面 / M5 启动即崩快速开口 / M12 重试只重问密码 / I3 工作台不静默 ──

test('引擎缺失（spawn ENOENT）→ LoginFlowError 人话「未检测到引擎」（不打栈不挂死）', async () => {
  const ctx = makeCtx({
    deps: {
      fetchFn: async () => { throw new Error('connection refused'); }, // 引擎没起来，loopback 必不可达
      spawnFn: () => {
        const child = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => {
          const e = new Error('spawn p2p-net ENOENT');
          e.code = 'ENOENT';
          child.emit('error', e);
        });
        return child;
      },
    },
  });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError, `应人话分型，实际 ${e}`);
      assert.match(e.message, /未检测到引擎/);
      return true;
    });
  } finally {
    cleanup(ctx);
  }
});

test('引擎启动即崩（进程秒退）→ 快速人话（不等满健康超时）', async () => {
  const ctx = makeCtx({
    deps: {
      healthTimeoutMs: 60_000,
      fetchFn: async () => { throw new Error('connection refused'); },
      spawnFn: () => {
        const child = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => child.emit('exit', 1));
        return child;
      },
    },
  });
  try {
    const t0 = Date.now();
    await assert.rejects(runLoginFlow(ctx.deps), (e) => e instanceof LoginFlowError);
    assert.ok(Date.now() - t0 < 10_000, '引擎秒崩必须快速开口，不得等满健康超时');
  } finally {
    cleanup(ctx);
  }
});

test('工作台注册失败 → 警示行但不致命（四 ✓ 仍在、配对照常出票）', async () => {
  const ctx = makeCtx({
    deps: {
      execFn: async (cmd, args) => {
        ctx.calls.exec.push([cmd, ...args]);
        if (args[0] === 'service' && args[1] === 'install' && args.includes('workbench')) {
          return { code: 1, stdout: '', stderr: 'boom' };
        }
        if (args[0] === 'service' && args[1] === 'start') {
          writeFileSync(join(ctx.dir, 'engine-facts.json'), JSON.stringify({ deviceId: 'dev-1', version: '0.9.5', ports: { control: 19727, discovery: 19728 }, pid: 1, startedAt: '', installMode: 'component' }));
          writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
        }
        return { code: 0, stdout: cmd === 'npm' ? ctx.npmRoot ?? '/tmp/npm-root' : '', stderr: '' };
      },
    },
  });
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.deviceId, 'dev-1', '工作台失败不得致命');
    assert.ok(ctx.lines.some((l) => l.startsWith('提示：编码工作台')), `缺警示行: ${ctx.lines.join(' | ')}`);
    assert.ok(ctx.lines.some((l) => l.includes('手机通道已就绪')), '配对照常');
  } finally {
    cleanup(ctx);
  }
});

// ── Linux sudo 墙续跑（2026-10-23）：root 预检指引 + 已在运行跳过续跑 + 原始 exec 泄漏收口 ──

test('linux 非 root 且常驻未在跑 → 授权指引上屏 + 人话非零，引擎注册/启动一律不发起', async () => {
  const ctx = makeCtx({ deps: { uid: 1000 } });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError, `应人话分型，实际 ${e}`);
      assert.match(e.message, /管理员授权/);
      return true;
    });
    const idx = ctx.lines.findIndex((l) => l.includes('需要管理员授权'));
    assert.ok(idx >= 0, `缺指引首行：\n${ctx.lines.join('\n')}`);
    const text = ctx.lines.slice(idx).join('\n');
    assert.match(text, /sudo env PATH="\$PATH" devanywhere service install --component all/, `缺续跑命令：\n${text}`);
    assert.match(text, /完成后再运行 devanywhere/, `缺续跑收口：\n${text}`);
    assert.ok(!/p2p-net|daemon|19727|3001/i.test(text), `指引面禁词命中：\n${text}`);
    const exec = ctx.calls.exec.map((c) => c.join(' '));
    assert.ok(!exec.some((c) => c.includes('service install') || c.includes('service start')), `非 root 不得发起注册/启动：${exec.join(' | ')}`);
    // 登录前半段照常（已登录 ✓ 在指引之前）
    assert.ok(ctx.lines.some((l) => l.includes('已登录')), '指引前登录须已完成');
  } finally {
    cleanup(ctx);
  }
});

test('双探针已在跑（X1 续跑分叉）→ 不 spawn 组件引擎、注册/启动全跳过、授权直打 loopback、票从 /pair/ticket 来', async () => {
  const ctx = makeCtx({ probesUp: true, deps: { uid: 1000 } });
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.pairingUrl, PAIRING.url, '续跑须直达取票');
    assert.equal(ctx.calls.spawn.length, 0, '常驻在跑绝不得再 spawn 组件引擎（旧形态撞控制面端口+毒写 blocked.json）');
    assert.equal(existsSync(join(ctx.dir, 'blocked.json')), false, '续跑全程不得碰 blocked.json');
    const ticketCalls = ctx.calls.fetch.filter((c) => c.url.endsWith('/pair/ticket'));
    assert.equal(ticketCalls.length, 1, '票必须从 loopback /pair/ticket 来');
    assert.equal(ticketCalls[0].method, 'POST');
    assert.ok(ctx.calls.fetch.some((c) => c.url.endsWith('/login')), '授权必须直打运行中常驻的 loopback 面');
    const exec = ctx.calls.exec.map((c) => c.join(' '));
    assert.ok(!exec.some((c) => c.includes('service install')), `已在跑不得再注册：${exec.join(' | ')}`);
    assert.ok(!exec.some((c) => c.includes('service start')), `已在跑不得再启动：${exec.join(' | ')}`);
    assert.ok(ctx.lines.some((l) => l.includes('常驻服务已在运行（沿用现有注册）')), `缺跳过行：\n${ctx.lines.join('\n')}`);
    const marks = ctx.lines.filter((l) => l.startsWith('✓'));
    assert.equal(marks.length, 4, `四 ✓ 不齐: ${ctx.lines.join(' | ')}`);
    assert.ok(marks[2].includes('后台服务已开启'), '后台服务已开启须在续跑链照常上屏');
    assert.ok(marks[3].includes('手机通道已就绪'));
    assert.ok(ctx.lines.some((l) => l === `QR:${PAIRING.url}`), 'QR 照常渲染');
  } finally {
    cleanup(ctx);
  }
});

test('X1 续跑：/pair/ticket 404（老部署）→ 人话提示 + 回退 pairing.json 现行为取票（不 spawn）', async () => {
  const ctx = makeCtx({ probesUp: true, ticket404: true, deps: { uid: 1000 } });
  // 老部署同账号的 auth/config 与既有票都在盘上——回退链读它，且不需要重建。
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'lisa@example.com', uid: 'uid-lisa' }));
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceUid: 'uid-lisa', deviceId: 'dev-1' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.pairingUrl, PAIRING.url, '404 回退须落到 pairing.json 现行为');
    assert.equal(ctx.calls.spawn.length, 0, '回退链同样不得 spawn');
    assert.ok(ctx.lines.some((l) => l.includes('版本过旧') && l.includes('重跑安装命令')), `缺升级提示行：\n${ctx.lines.join('\n')}`);
    assert.ok(ctx.lines.some((l) => l === `QR:${PAIRING.url}`), 'QR 照常渲染');
  } finally {
    cleanup(ctx);
  }
});

test('X1 续跑：/pair/ticket 404 且盘上无有效票 → 人话「版本过旧」升级指引，不 spawn', async () => {
  const ctx = makeCtx({ probesUp: true, ticket404: true, deps: { uid: 1000, factsTimeoutMs: 30 } });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError, `应人话分型，实际 ${e}`);
      assert.match(e.message, /版本过旧/);
      assert.match(e.message, /重跑安装命令/);
      return true;
    });
    assert.equal(ctx.calls.spawn.length, 0);
  } finally {
    cleanup(ctx);
  }
});

test('X1 续跑：授权面 404（更老部署，无 loopback 授权面）→ 人话「版本过旧」升级指引，不 spawn', async () => {
  const ctx = makeCtx({ probesUp: true, auth404: true, deps: { uid: 1000 } });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError, `应人话分型，实际 ${e}`);
      assert.match(e.message, /版本过旧/);
      return true;
    });
    assert.equal(ctx.calls.spawn.length, 0);
    assert.ok(ctx.calls.fetch.some((c) => c.url.endsWith('/login')), '授权须直打运行中常驻的 loopback 面');
  } finally {
    cleanup(ctx);
  }
});

test('常驻注册 execFn reject（run-cmd 契约面）→ 人话收口，不透 Command failed/引擎原文', async () => {
  const ctx = makeCtx({
    deps: {
      execFn: async (cmd, args) => {
        ctx.calls.exec.push([cmd, ...args]);
        if (args[0] === 'service' && args[1] === 'install') {
          throw new Error('Command failed: p2p-net service install\n系统级服务安装需要管理员：请用 sudo …');
        }
        return { code: 0, stdout: cmd === 'npm' ? ctx.npmRoot : '', stderr: '' };
      },
    },
  });
  try {
    await assert.rejects(runLoginFlow(ctx.deps), (e) => {
      assert.ok(e instanceof LoginFlowError, `应人话分型，实际 ${e}`);
      assert.match(e.message, /后台服务注册失败/);
      assert.ok(!e.message.includes('Command failed'), `不得透原始 exec 错误：${e.message}`);
      assert.ok(!e.message.includes('p2p-net'), `不得透引擎名：${e.message}`);
      return true;
    });
  } finally {
    cleanup(ctx);
  }
});

test('账号切换：旧组件有效票不得抢在新账号容量闸前返回', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid' });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.deps.upsellFn = async () => { ctx.upsell = (ctx.upsell ?? 0) + 1; return false; };
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'start') {
      ctx.blockTimers = [...(ctx.blockTimers ?? []), setTimeout(() => writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' })), 20)];
    }
    return baseExec(cmd, args);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.equal(ctx.upsell, 1);
    assert.equal(ctx.child.killed, true);
  } finally {
    for (const timer of ctx.blockTimers ?? []) clearTimeout(timer);
    cleanup(ctx);
  }
});

test('账号切换：daemon 先撞闸时 workbench 启动不得清除容量闸', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid', deps: { factsTimeoutMs: 30 } });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.deps.upsellFn = async () => { ctx.upsell = (ctx.upsell ?? 0) + 1; return false; };
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'start') {
      ctx.calls.exec.push([cmd, ...args]);
      if (args.includes('--role') && args.includes('workbench')) {
        rmSync(join(ctx.dir, 'blocked.json'), { force: true });
      } else {
        writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' }));
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    return baseExec(cmd, args);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.equal(ctx.upsell, 1);
    assert.equal(ctx.calls.exec.filter((c) => c.join(' ').includes('service start --role workbench')).length, 0);
  } finally {
    cleanup(ctx);
  }
});

test('workbench 出票后启动 reject：主旅程成功且必须警示', async () => {
  const ctx = makeCtx({ deps: { platform: 'darwin' } });
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'start' && args.includes('--role') && args.includes('workbench')) {
      ctx.calls.exec.push([cmd, ...args]);
      assert.ok(existsSync(join(ctx.dir, 'pairing.json')), 'workbench 必须在出票后启动');
      throw new Error('workbench start failed');
    }
    return baseExec(cmd, args);
  };
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.deviceId, 'dev-1');
    assert.ok(ctx.lines.some((l) => l.includes('提示：编码工作台没起来')), `缺 workbench 启动失败警示：${ctx.lines.join(' | ')}`);
  } finally {
    cleanup(ctx);
  }
});

test('常驻在跑时换账号：先停旧服务并走新取票链，不直接吃旧 /pair/ticket', async () => {
  const ctx = makeCtx({ probesUp: true, answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid' });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.deps.upsellFn = async () => { ctx.upsell = (ctx.upsell ?? 0) + 1; return false; };
  let stopped = false;
  let stopTimeoutMs;
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args, timeoutMs) => {
    if (args[0] === 'service' && args[1] === 'stop') {
      stopped = true;
      stopTimeoutMs = timeoutMs;
      writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' }));
    }
    return baseExec(cmd, args);
  };
  const baseFetch = ctx.deps.fetchFn;
  ctx.deps.fetchFn = async (url, init) => {
    if (stopped && String(url).endsWith('/status')) throw new Error('connection refused');
    return baseFetch(url, init);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.equal(ctx.upsell, 1);
    assert.ok(ctx.calls.exec.some((c) => c.join(' ') === 'p2p-net service stop'));
    assert.equal(stopTimeoutMs, 30_000);
    assert.equal(ctx.calls.fetch.filter((c) => c.url.endsWith('/pair/ticket')).length, 0);
  } finally {
    cleanup(ctx);
  }
});

test('账号切换时旧组件未退出：不得启动新服务或返回旧票', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid', deps: { exitTimeoutMs: 5 } });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.child.kill = () => { ctx.child.killed = true; };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /旧的后台进程未能退出/);
    assert.ok(!ctx.calls.exec.some((c) => c.join(' ').includes('service start')));
  } finally {
    cleanup(ctx);
  }
});

test('账号切换：本轮新签发的有效票可以正常返回', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid' });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  const fresh = { ...PAIRING, url: 'https://pwa.example.com/connect?t=new&d=dev-1', issuedAt: new Date().toISOString() };
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    const result = await baseExec(cmd, args);
    if (args[0] === 'service' && args[1] === 'start') {
      ctx.blockTimers = [...(ctx.blockTimers ?? []), setTimeout(() => writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify({ ...fresh, issuedAt: new Date().toISOString() })), 20)];
    }
    return result;
  };
  try {
    const r = await runLoginFlow(ctx.deps);
    assert.equal(r.pairingUrl, fresh.url);
    assert.equal(r.deviceId, 'dev-1');
  } finally {
    for (const timer of ctx.blockTimers ?? []) clearTimeout(timer);
    cleanup(ctx);
  }
});

test('事故后重跑：auth 已是新账号但 config/票仍旧时必须继续重建', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid' });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'free@example.com', uid: 'free-uid' }));
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceUid: 'promax-uid', deviceId: 'old-dev' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.deps.upsellFn = async () => { ctx.upsell = (ctx.upsell ?? 0) + 1; return false; };
  const timers = [];
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'start') {
      timers.push(setTimeout(() => writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' })), 20));
    }
    return baseExec(cmd, args);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.equal(ctx.upsell, 1);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    cleanup(ctx);
  }
});

test('auth 缺失但旧 config/票在场：按未知状态重建，不当作同账号', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid' });
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceUid: 'promax-uid', deviceId: 'old-dev' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.deps.upsellFn = async () => { ctx.upsell = (ctx.upsell ?? 0) + 1; return false; };
  const timers = [];
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'start') {
      timers.push(setTimeout(() => writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' })), 20));
    }
    return baseExec(cmd, args);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.equal(ctx.upsell, 1);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    cleanup(ctx);
  }
});

test('Linux 非 root 换账号：先给提权停止指引，不得直接尝试 stop', async () => {
  const ctx = makeCtx({ probesUp: true, answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid', deps: { uid: 1000, stopTimeoutMs: 5 } });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceUid: 'old-uid', deviceId: 'old-dev' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /管理员授权/);
    assert.ok(ctx.lines.some((l) => l.includes('sudo env PATH="$PATH" devanywhere service stop'), `缺提权停止指引：${ctx.lines.join(' | ')}`));
    assert.ok(!ctx.calls.exec.some((c) => c.join(' ') === 'p2p-net service stop'), '非 root 不得直接尝试系统级 stop');
    assert.equal(ctx.calls.fetch.filter((c) => c.url.endsWith('/pair/ticket')).length, 0);
  } finally {
    cleanup(ctx);
  }
});

test('stop 后 HTTP 500 仍是可达：必须等到连接拒绝才能启动', async () => {
  const ctx = makeCtx({ probesUp: true, answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid', deps: { stopTimeoutMs: 200 } });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceUid: 'old-uid', deviceId: 'old-dev' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.deps.upsellFn = async () => false;
  let stopped = false;
  let statusCalls = 0;
  let startStatusCalls = 0;
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'stop') {
      stopped = true;
      writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' }));
    }
    if (args[0] === 'service' && args[1] === 'start' && startStatusCalls === 0) startStatusCalls = statusCalls;
    return baseExec(cmd, args);
  };
  const baseFetch = ctx.deps.fetchFn;
  ctx.deps.fetchFn = async (url, init) => {
    if (stopped && String(url).endsWith('/status')) {
      statusCalls++;
      if (statusCalls < 3) return new Response('', { status: 500 });
      throw new Error('connection refused');
    }
    return baseFetch(url, init);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.ok(startStatusCalls >= 3, 'HTTP 500 不得被当作停止，第三个探测连接拒绝后才允许 start');
  } finally {
    cleanup(ctx);
  }
});

test('kill 只发 error 未 exit：不得视为已退出并继续启动', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid', deps: { exitTimeoutMs: 5 } });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  ctx.child.kill = () => { ctx.child.killed = true; ctx.child.emit('error', new Error('kill failed')); };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /旧的后台进程未能退出/);
    assert.ok(!ctx.calls.exec.some((c) => c.join(' ').includes('service start')));
  } finally {
    cleanup(ctx);
  }
});

test('config 已更新而 pairing 未更新：deviceId 不一致必须重建', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid' });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'free@example.com', uid: 'free-uid' }));
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceUid: 'free-uid', deviceId: 'new-dev' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify({ ...PAIRING, deviceId: 'old-dev' }));
  ctx.deps.upsellFn = async () => { ctx.upsell = (ctx.upsell ?? 0) + 1; return false; };
  const timers = [];
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'start') {
      timers.push(setTimeout(() => writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' })), 20));
    }
    return baseExec(cmd, args);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.equal(ctx.upsell, 1);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    cleanup(ctx);
  }
});

test('legacy 缺 deviceUid：不能仅凭前后同账号就接受旧票', async () => {
  const ctx = makeCtx({ answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid' });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'free@example.com', uid: 'free-uid' }));
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceId: 'old-dev' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify({ ...PAIRING, deviceId: 'old-dev' }));
  ctx.deps.upsellFn = async () => { ctx.upsell = (ctx.upsell ?? 0) + 1; return false; };
  const timers = [];
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'start') {
      timers.push(setTimeout(() => writeFileSync(join(ctx.dir, 'blocked.json'), JSON.stringify({ reason: 'plan_device_limit', message: 'free limit' })), 20));
    }
    return baseExec(cmd, args);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /free limit/);
    assert.equal(ctx.upsell, 1);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    cleanup(ctx);
  }
});

test('status 挂起直到 Abort 与总 deadline：不得视为停止或启动', async () => {
  const ctx = makeCtx({ probesUp: true, answers: ['free@example.com', 'pw-123456'], authedEmail: 'free@example.com', authUid: 'free-uid', deps: { stopTimeoutMs: 30 } });
  writeFileSync(join(ctx.dir, 'auth.json'), JSON.stringify({ email: 'promax@example.com', uid: 'old-uid' }));
  writeFileSync(join(ctx.dir, 'config.json'), JSON.stringify({ deviceUid: 'old-uid', deviceId: 'old-dev' }));
  writeFileSync(join(ctx.dir, 'pairing.json'), JSON.stringify(PAIRING));
  let stopped = false;
  const baseExec = ctx.deps.execFn;
  ctx.deps.execFn = async (cmd, args) => {
    if (args[0] === 'service' && args[1] === 'stop') stopped = true;
    return baseExec(cmd, args);
  };
  const baseFetch = ctx.deps.fetchFn;
  ctx.deps.fetchFn = async (url, init) => {
    if (stopped && String(url).endsWith('/status')) {
      return new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('pending')), 1000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal.reason ?? new Error('aborted'));
        });
      });
    }
    return baseFetch(url, init);
  };
  try {
    await assert.rejects(runLoginFlow(ctx.deps), /旧的后台服务未能停止/);
    assert.ok(!ctx.calls.exec.some((c) => c.join(' ').includes('service start')));
  } finally {
    cleanup(ctx);
  }
});
