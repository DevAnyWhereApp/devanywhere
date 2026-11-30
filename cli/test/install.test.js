import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

import { install } from '../lib/install.js';
import { runtimeNodePath, runtimeNpmCliPath, WRAPPER_NAMES } from '../lib/wrappers.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const P2P_TGZ = 'fake-p2p-net-tarball-bytes';
const DEVUI_TGZ = 'fake-devui-tarball-bytes';

function manifest(overrides = {}) {
  return {
    cliVersion: '0.1.0',
    p2pNet: { version: '0.5.3', url: 'https://cos.example/p2p-net-0.5.3.tgz', sha256: sha(P2P_TGZ) },
    devui: { version: '3.37.4', url: 'https://cos.example/devui-3.37.4.tgz', sha256: sha(DEVUI_TGZ) },
    instance: {
      supabaseUrl: 'https://ref.supabase.co',
      publishableKey: 'sb_publishable_x',
      relays: [{ url: 'https://1.2.3.4' }, { url: 'https://[2001:db8::1]' }],
      pwaUrls: ['https://1.2.3.4'],
    },
    ...overrides,
  };
}

function makeDeps(opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dva-install-'));
  // 假 npm 全局根（挂在 home tmp 下随 finally 一起清）：默认带一个已装好的 @devanywhere/ui，
  // 其 package.json main 指向真实存在的入口文件——与 COS 构件 3.37.4 的标准 npm 布局一致
  const globalRoot = join(home, 'groot');
  const pkgMain = opts.pkgMain ?? 'dist-server/server/index.js';
  if (!opts.pkgAbsent) {
    const pkgDir = join(globalRoot, '@devanywhere', 'ui');
    mkdirSync(dirname(join(pkgDir, pkgMain)), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@devanywhere/ui', main: pkgMain, bin: { 'devanywhere-ui': 'dist-server/server/modules/cli/cli.js' } }));
    if (!opts.entryAbsent) writeFileSync(join(pkgDir, pkgMain), '#!/usr/bin/env node\n');
    if (opts.withRuntime) {
      // 工作台 bin 入口桩（启动壳取各包 package.json bin 字段——大摸底 S 修复钉）
      mkdirSync(join(pkgDir, 'dist-server', 'server', 'modules', 'cli'), { recursive: true });
      writeFileSync(join(pkgDir, 'dist-server', 'server', 'modules', 'cli', 'cli.js'), '#!/usr/bin/env node\n');
    }
  }
  const execCalls = [];
  // 大摸底 S 修复配套桩：withRuntime=true 时造钉版运行环境（假 node）+ 引擎/本 CLI 包桩
  // （全局根下 package.json bin 字段 + 真入口）——启动壳自愈的举证面
  if (opts.withRuntime) {
    const nodeBin = runtimeNodePath(home, opts.platform ?? 'darwin', process.arch);
    mkdirSync(dirname(nodeBin), { recursive: true });
    writeFileSync(nodeBin, '# fake node\n');
    chmodSync(nodeBin, 0o755);
    // 运行环境内 npm 真身桩（中文 Windows 根治钉：直调 npm-cli.js 不经 PATH shim）；npmCliAbsent 模拟老装机缺失面
    if (!opts.npmCliAbsent) {
      const npmCli = runtimeNpmCliPath(home, opts.platform ?? 'darwin', process.arch);
      mkdirSync(dirname(npmCli), { recursive: true });
      writeFileSync(npmCli, '// fake npm-cli\n');
    }
    for (const spec of [
      { name: 'p2p-net', dir: ['@devanywhere', 'p2p-net'], bin: 'dist/cli/bin.js' },
      { name: 'devanywhere', dir: ['@devanywhere', 'cli'], bin: 'bin/devanywhere.js' },
    ]) {
      const dir = join(globalRoot, ...spec.dir);
      mkdirSync(dirname(join(dir, spec.bin)), { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: spec.name, bin: { [spec.name]: spec.bin } }));
      if (opts.missingWrapperEntry !== spec.name) writeFileSync(join(dir, spec.bin), '#!/usr/bin/env node\n');
    }
  }
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('127.0.0.1')) {
      // 回环探针（service-state）：opts.probesUp=true 模拟双服务已在跑；缺省抛错 = 不在跑
      if (opts.probesUp) return new Response('{}', { status: 200 });
      throw new Error('connection refused');
    }
    if (u.endsWith('latest.json')) return new Response(JSON.stringify(manifest(opts.manifest ?? {})), { status: 200 });
    if (u.includes('p2p-net')) return new Response(P2P_TGZ, { status: 200 });
    if (u.includes('devui')) return new Response(DEVUI_TGZ, { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  };
  const execFn = async (cmd, args) => {
    execCalls.push([cmd, ...args].join(' '));
    if (cmd === 'p2p-net' && args.includes('--version')) {
      if (opts.installedVersion === null) throw new Error('not installed');
      if (opts.versionStdout !== undefined) return { code: 0, stdout: opts.versionStdout, stderr: '' };
      return { code: 0, stdout: `${opts.installedVersion ?? '0.5.3'}\n`, stderr: '' };
    }
    // npm 双形态应答：PATH shim 形态（cmd='npm'）与直调形态（cmd=process.execPath、args[0]=npm-cli.js 绝对路径）
    const npmArgs = cmd === 'npm' ? args : (String(args[0] ?? '').endsWith('npm-cli.js') ? args.slice(1) : null);
    if (npmArgs && npmArgs[0] === 'root' && npmArgs[1] === '-g') return { code: 0, stdout: `${globalRoot}\n`, stderr: '' };
    if (cmd === 'p2p-net' && args[0] === 'service' && args[1] === 'install') {
      if (opts.failRegistration) return { code: 1, stdout: '', stderr: 'unknown option --role' };
      if (opts.rejectRegistration) throw new Error('Command failed: p2p-net service install --role workbench …\n系统级服务安装需要管理员…');
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const out = [];
  const deps = {
    home, fetchImpl, execFn, out: (l) => out.push(l), platform: opts.platform ?? 'darwin',
    // 清单主通道 env 注入（假值）：fetchImpl 按 latest.json 后缀应答，宿主无关
    env: { DVA_MANIFEST_URL: 'https://manifest.example.invalid/latest.json' },
  };
  if (opts.uid !== undefined) deps.uid = opts.uid;
  return { home, globalRoot, execCalls, fetchImpl, execFn, outLines: out, deps };
}

test('install：写 ~/.p2p-net/config.json（0600，仅公开字段，relays url→ip 含 IPv6 剥括号）+ 两包按序装', async () => {
  const { home, deps, execCalls, outLines } = makeDeps();
  try {
    await install({}, deps);
    const cfgPath = join(home, '.p2p-net', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(cfg.supabaseUrl, 'https://ref.supabase.co');
    assert.deepEqual(cfg.relays, [{ ip: '1.2.3.4' }, { ip: '2001:db8::1' }]);
    assert.equal('tunnelSecret' in cfg, false, '公开 config 绝不含 tunnelSecret');
    assert.ok(typeof cfg.pwaUrl === 'string' && cfg.pwaUrl.length > 0, 'config.json 必须投影 pwaUrl——缺它引擎配对 URL 回退 relay-IP 原点，手机 /connect 404（2026-11-01 第二单用户手机打不开钉案）');
    assert.equal('tunnelToken' in cfg, false);
    assert.equal('deviceId' in cfg, false);
    assert.deepEqual(cfg.brand, { productName: 'DevAnyWhere', cliName: 'devanywhere' }, 'config.json 必须落品牌块（p2p-net CLI 消费渲染用户可见文案）');
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    // 两包全局安装（先 p2p-net 后 devui）
    const installs = execCalls.filter((c) => c.startsWith('npm install -g '));
    assert.equal(installs.length, 2);
    assert.ok(installs[0].includes('p2p-net'), '先装 p2p-net');
    assert.ok(installs[1].includes('devui'), '后装 devanywhere-ui');
    // 手机入口 URL 打给用户
    assert.ok(outLines.some((l) => l.includes('https://1.2.3.4')), '缺手机入口 URL');
    assert.ok(outLines.some((l) => l.includes('输入 devanywhere 回车即可登录并连接手机')), '缺裸动词登录引导（P2 Task 7 收口形态）');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：完成语只见 devanywhere 命令形态——不出现 p2p-net，且无 start/service 残留（login 即接入收口）', async () => {
  const { home, deps, outLines } = makeDeps();
  try {
    await install({}, deps);
    const idx = outLines.findIndex((l) => l.includes('装机完成'));
    assert.ok(idx >= 0, '缺完成语');
    const tail = outLines.slice(idx).join('\n');
    assert.ok(!tail.includes('p2p-net'), `完成语不得出现 p2p-net 命令形态：\n${tail}`);
    assert.ok(!/\bstart\b/.test(tail) && !/\bservice\b/.test(tail), `完成语不得残留 start/service（裸动词收口）：\n${tail}`);
    assert.ok(tail.includes('输入 devanywhere 回车'), '完成语缺裸动词指引');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// C 端终审扫尾：install 进度播报的引擎名残留品牌干净（产品名 DevAnyWhere）。
// npm 包装的是引擎 tgz（文件名/exec 调用是 OS 级事实，不动）；终端播报文案只说产品名。
test('install：进度播报品牌干净——引擎版本播报只见「DevAnyWhere 引擎」，不见 p2p-net', async () => {
  // 全新安装
  {
    const { home, deps, outLines } = makeDeps({ installedVersion: null });
    try {
      await install({}, deps);
      assert.ok(outLines.some((l) => l.includes('全新安装 DevAnyWhere 引擎 v0.5.3')), `缺全新安装播报：\n${outLines.join('\n')}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  // 升级路径
  {
    const { home, deps, outLines } = makeDeps({ installedVersion: '0.5.0' });
    try {
      await install({}, deps);
      assert.ok(outLines.some((l) => l.includes('检测到 DevAnyWhere 引擎 v0.5.0，升级到 v0.5.3')), `缺升级播报：\n${outLines.join('\n')}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  // 全程播报（除 config.json 落盘路径——~/.p2p-net 是引擎 OS 级目录事实）不得出现 p2p-net 版本播报形态
  {
    const { home, deps, outLines } = makeDeps();
    try {
      await install({}, deps);
      const offender = outLines.find((l) => /p2p-net v\d/.test(l));
      assert.equal(offender, undefined, `版本播报不得出现 p2p-net v… 形态：${offender}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('install：已装旧版 → 升级路径；manifest 版本低于已装 → 拒绝回退', async () => {
  // 升级：已装 0.5.0，manifest 0.5.3 → 装
  {
    const { home, deps, execCalls } = makeDeps({ installedVersion: '0.5.0' });
    try {
      await install({}, deps);
      assert.ok(execCalls.some((c) => c.includes('npm install -g') && c.includes('p2p-net')));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  // 回退拒绝：已装 0.5.3，manifest 0.5.0
  {
    const { home, deps } = makeDeps({ installedVersion: '0.5.3', manifest: { p2pNet: { version: '0.5.0', url: 'https://cos.example/p2p-net-0.5.0.tgz', sha256: sha(P2P_TGZ) } } });
    try {
      await assert.rejects(install({}, deps), (e) => {
        assert.match(e.message, /回退|低于|downgrade/i);
        assert.ok(!e.message.includes('p2p-net'), `回退拒绝文案品牌干净（终审扫尾）：${e.message}`);
        return true;
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('install：构件 sha256 不符 → 拒绝安装（完整性校验失败）', async () => {
  const { home, deps } = makeDeps({ manifest: { p2pNet: { version: '0.5.3', url: 'https://cos.example/p2p-net-0.5.3.tgz', sha256: 'f'.repeat(64) } } });
  try {
    await assert.rejects(install({}, deps), /完整性|sha256/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：旧版引擎 --version 吐帮助全文（内含低版本号）→ 解析首个 semver 按升级继续', async () => {
  const helpBlob = 'p2p-net —— 用法：p2p-net <命令>\n命令：login | start | service | doctor\n当前构建 v0.5.0，详见文档';
  const { home, deps, execCalls, outLines } = makeDeps({ versionStdout: helpBlob });
  try {
    await install({}, deps);
    assert.ok(execCalls.some((c) => c.includes('npm install -g') && c.includes('p2p-net')), '应继续装机流程');
    assert.ok(outLines.some((l) => l.includes('0.5.0') && l.includes('0.5.3')), '应按解析出的 0.5.0 → 0.5.3 打升级提示');
    assert.ok(!outLines.some((l) => l.includes('用法')), '输出不得混入帮助全文');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：--version 输出无 semver 形态 → 视为未安装/未知继续装机，而非抛回退乱码', async () => {
  const helpBlob = 'p2p-net —— 用法：p2p-net <命令>\n命令：login | start | service | doctor';
  const { home, deps, execCalls } = makeDeps({ versionStdout: helpBlob });
  try {
    await install({}, deps);
    assert.ok(execCalls.some((c) => c.includes('npm install -g') && c.includes('p2p-net')), '版本不可识别时必须继续装机');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：帮助全文里藏更高版本号 → 拒绝回退，报错为一行摘要、不含帮助全文', async () => {
  const helpBlob = 'p2p-net —— 用法：p2p-net <命令>\n命令：login | start | service | doctor\n当前构建 v0.5.9，详见文档';
  const { home, deps } = makeDeps({ versionStdout: helpBlob });
  try {
    const err = await install({}, deps).then(() => null, (e) => e);
    assert.ok(err, '已装 0.5.9 高于清单 0.5.3，应拒绝回退');
    assert.match(err.message, /拒绝回退安装/);
    assert.match(err.message, /0\.5\.9/, '报错应含解析出的已装版本号');
    assert.ok(!err.message.includes('\n'), '报错必须截断为一行摘要');
    assert.ok(!err.message.includes('用法'), '报错不得含帮助全文');
    assert.ok(!err.message.includes('p2p-net'), `回退拒绝文案品牌干净（终审扫尾）：${err.message}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：devanywhere-ui 常驻服务**交给厂商 CLI 注册**（运营者不自己写 plist/unit）', async () => {
  const { home, globalRoot, deps, execCalls, outLines } = makeDeps();
  try {
    await install({}, deps);
    // 契约：调 p2p-net service install --role workbench --entry <abs .js> --workspace <dir>
    const reg = execCalls.find((c) => c.startsWith('p2p-net service install'));
    assert.ok(reg !== undefined, `必须由厂商 CLI 注册工作台：${execCalls.join(' | ')}`);
    assert.ok(reg.includes('--role workbench'), reg);
    const entryIdx = reg.indexOf('--entry');
    assert.ok(entryIdx > -1, reg);
    const entryArg = reg.slice(entryIdx).split(' ')[1];
    // jsEntry 推导契约（真机实证钉死）：npm root -g 分平台给根（unix 自带 lib 段）+ 已装包 package.json main 字段
    assert.ok(execCalls.includes('npm root -g'), `必须由 npm root -g 推导全局根：${execCalls.join(' | ')}`);
    assert.ok(!execCalls.some((c) => c.startsWith('npm prefix')), '不得再用 npm prefix -g 手拼 node_modules（标准 unix 布局缺 lib 段必败）');
    assert.equal(entryArg, join(globalRoot, '@devanywhere', 'ui', 'dist-server', 'server', 'index.js'), entryArg);
    assert.ok(existsSync(entryArg), '传给厂商的入口必须真实存在');
    assert.ok(reg.includes('--workspace'), reg);
    // 运营者绝不自己写 plist/unit（spec §6：不 vendor、不另造服务包装）
    assert.equal(existsSync(join(home, 'Library/LaunchAgents/cn.devanywhere.workbench.plist')), false, '运营者不得再写 plist');
    assert.equal(execCalls.some((c) => c.startsWith('launchctl')), false, '运营者不得直接操作 launchd');
    assert.ok(outLines.some((l) => l.includes('已注册为常驻服务')), outLines.join(' | '));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：工作台入口跟随已装包 package.json 的 main 字段（包内布局搬家不致死）', async () => {
  const { home, globalRoot, deps, execCalls } = makeDeps({ pkgMain: 'custom/server.js' });
  try {
    await install({}, deps);
    const reg = execCalls.find((c) => c.startsWith('p2p-net service install'));
    const entryArg = reg.slice(reg.indexOf('--entry')).split(' ')[1];
    assert.equal(entryArg, join(globalRoot, '@devanywhere', 'ui', 'custom', 'server.js'), entryArg);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：工作台入口文件缺失 → 如实报错且不发起注册（不制造必败服务）', async () => {
  const { home, deps, execCalls } = makeDeps({ entryAbsent: true });
  try {
    await assert.rejects(install({}, deps), /工作台入口不存在/);
    assert.equal(execCalls.some((c) => c.startsWith('p2p-net service install')), false, '入口缺失时不得发起注册');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：厂商注册失败 → 如实报错（不冒充装机成功）', async () => {
  const { home, deps } = makeDeps({ failRegistration: true });
  try {
    await assert.rejects(install({}, deps), /工作台常驻服务未注册成功/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── P2 Task 7：install 收口（自动接力登录 + cliVersion 自升级提示） ──

test('install 成功后自动接力 loginFlowFn（在「装机完成」之后）', async () => {
  const { home, deps, outLines } = makeDeps();
  const loginCalls = [];
  deps.loginFlowFn = async (d) => { loginCalls.push(d); };
  try {
    await install({}, deps);
    assert.equal(loginCalls.length, 1, 'install 后必须接力登录流一次');
    assert.ok(loginCalls[0].execFn, '登录流必须拿到 execFn 等 deps');
    const idxDone = outLines.findIndex((l) => l.includes('装机完成'));
    assert.ok(idxDone >= 0, '缺装机完成语');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install --no-login（纯装机场景）→ 不接力登录流', async () => {
  const { home, deps } = makeDeps();
  let called = 0;
  deps.loginFlowFn = async () => { called++; };
  try {
    await install({ noLogin: true }, deps);
    assert.equal(called, 0, '--no-login 不得接力登录流');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('cliVersion 自升级提示：清单较新 → 提示出现；相等/较旧 → 静默', async () => {
  const selfVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  {
    const { home, deps, outLines } = makeDeps({ manifest: { cliVersion: '99.0.0' } });
    try {
      await install({ noLogin: true }, deps);
      assert.ok(outLines.some((l) => l.includes('新版本可用') && l.includes('99.0.0') && l.includes(selfVersion)), `缺自升级提示：\n${outLines.join('\n')}`);
      assert.ok(outLines.some((l) => l.includes('devanywhere.cn/i.sh') && l.includes('install 只升引擎')), `自升级提示必须点破官网 one-liner 与 install 不升 CLI（2026-11-01 用户歧路钉案）：\n${outLines.join('\n')}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  {
    const { home, deps, outLines } = makeDeps({ manifest: { cliVersion: selfVersion } });
    try {
      await install({ noLogin: true }, deps);
      assert.ok(!outLines.some((l) => l.includes('新版本可用')), '版本相等内容必须静默');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

// ── Linux sudo 墙续跑（2026-10-23）：root 预检指引 + 已在运行跳过 + 原始 exec 错误收口 ──

test('install：linux 非 root 且常驻未在跑 → 指引上屏 + 非零收尾，且绝不发起引擎注册', async () => {
  const { home, deps, execCalls, outLines } = makeDeps({ platform: 'linux', uid: 1000 });
  try {
    await assert.rejects(install({}, deps), (e) => {
      assert.match(e.message, /管理员授权/);
      return true;
    });
    const idx = outLines.findIndex((l) => l.includes('需要管理员授权'));
    assert.ok(idx >= 0, `缺指引首行：\n${outLines.join('\n')}`);
    const text = outLines.slice(idx).join('\n');
    assert.match(text, /sudo env PATH="\$PATH" devanywhere service install --component all/, `缺续跑命令：\n${text}`);
    assert.match(text, /完成后再运行 devanywhere/, `缺续跑收口：\n${text}`);
    assert.ok(!/p2p-net|daemon|19727|3001/i.test(text), `指引面禁词命中：\n${text}`);
    assert.equal(execCalls.some((c) => c.startsWith('p2p-net service install')), false, `非 root 不得发起注册：${execCalls.join(' | ')}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：双探针已在跑 → 跳过注册（沿用现有注册），装机照常完成', async () => {
  const { home, deps, execCalls, outLines } = makeDeps({ platform: 'linux', uid: 1000, probesUp: true });
  try {
    await install({ noLogin: true }, deps);
    assert.ok(outLines.some((l) => l.includes('常驻服务已在运行（沿用现有注册）')), `缺跳过行：\n${outLines.join('\n')}`);
    assert.equal(execCalls.some((c) => c.startsWith('p2p-net service install')), false, `已在跑不得再注册：${execCalls.join(' | ')}`);
    assert.ok(outLines.some((l) => l.includes('装机完成')), '装机须照常完成');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：darwin 行为不变——注册照发起；execFn reject（run-cmd 契约面）→ 人话收口不透引擎原文', async () => {
  const { home, deps, execCalls } = makeDeps({ platform: 'darwin', rejectRegistration: true });
  try {
    await assert.rejects(install({}, deps), (e) => {
      assert.match(e.message, /工作台常驻服务未注册成功/);
      assert.ok(!e.message.includes('Command failed'), `不得透原始 exec 错误：${e.message}`);
      assert.ok(!e.message.includes('p2p-net'), `不得透引擎名：${e.message}`);
      return true;
    });
    assert.ok(execCalls.some((c) => c.startsWith('p2p-net service install')), 'darwin 必须照发起注册');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});


// ── 2026-10-23 大摸底 S 修复钉：install 幂等自愈启动壳（旧装机重跑即补齐三入口） ──

test('install：运行环境在场 → 三入口启动壳写入 ~/.devanywhere/bin（直指钉版 node + 包入口，0755）', async () => {
  const { home, deps } = makeDeps({ withRuntime: true });
  try {
    await install({ noLogin: true }, deps);
    const binDir = join(home, '.devanywhere', 'bin');
    const nodeBin = runtimeNodePath(home, deps.platform, process.arch);
    for (const name of WRAPPER_NAMES) {
      const p = join(binDir, name);
      assert.ok(existsSync(p), `缺启动壳 ${name}`);
      const body = readFileSync(p, 'utf8');
      assert.ok(body.includes(`"${nodeBin}"`), `${name} 壳必须直指钉版 node：${body}`);
      assert.equal(statSync(p).mode & 0o777, 0o755, `${name} 必须可执行`);
    }
    const engineBody = readFileSync(join(binDir, 'p2p-net'), 'utf8');
    assert.ok(engineBody.includes(join('@devanywhere', 'p2p-net', 'dist', 'cli', 'bin.js')), engineBody);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：运行环境不在（开发机/非常规通道）→ 不造壳也不炸（现状面兼容）', async () => {
  const { home, deps } = makeDeps(); // 无运行环境桩
  try {
    await install({ noLogin: true }, deps);
    assert.equal(existsSync(join(home, '.devanywhere', 'bin', 'p2p-net')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：壳未就位（引擎入口缺失）且运行环境在场 → 如实炸出，不冒充装机成功', async () => {
  const { home, deps } = makeDeps({ withRuntime: true, missingWrapperEntry: 'p2p-net' });
  try {
    await assert.rejects(install({ noLogin: true }, deps), (e) => {
      assert.match(e.message, /启动壳未能就位/);
      assert.ok(!e.message.includes('p2p-net'), `报错不得透引擎名：${e.message}`);
      return true;
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 2026-10-23 中文 Windows 根治钉：npm 直调运行环境 npm-cli.js（不经 PATH shim） ──
// 根因（中文用户名 Windows 机实证）：系统 PATH 残留坏 shim 用 %CD% 相对推导 prefix，ssh 登录 cwd=home 时
// 拼出 <home>\node_modules\npm\bin\npm-cli.js 不存在 → install 必炸 MODULE_NOT_FOUND。

test('install：运行环境 npm-cli.js 在场 → install/root 全部 execPath + npm-cli.js 直调形态（不经 PATH shim）', async () => {
  const { home, deps, execCalls } = makeDeps({ withRuntime: true });
  try {
    await install({ noLogin: true }, deps);
    const npmCalls = execCalls.filter((c) => c.includes('npm-cli.js') || c.startsWith('npm '));
    assert.ok(npmCalls.length >= 4, `装两包 + 两次 root -g 至少 4 次 npm 调用：${execCalls.join(' | ')}`);
    for (const c of npmCalls) {
      assert.ok(c.startsWith(`${process.execPath} `), `npm 必须经当前 node 直调：${c}`);
      assert.ok(c.includes(join('npm', 'bin', 'npm-cli.js')), `必须直指运行环境 npm-cli.js：${c}`);
    }
    assert.equal(execCalls.some((c) => c.startsWith('npm ')), false, `不得再出现 PATH shim 形态：${execCalls.join(' | ')}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install：运行环境 npm-cli.js 缺失 → 回退 PATH npm 并记一行诊断（老装机兼容，不逐次刷屏）', async () => {
  const { home, deps, execCalls, outLines } = makeDeps({ withRuntime: true, npmCliAbsent: true });
  try {
    await install({ noLogin: true }, deps);
    assert.ok(execCalls.some((c) => c.startsWith('npm install -g ')), `npm-cli.js 缺失必须回退 PATH 形态：${execCalls.join(' | ')}`);
    assert.ok(execCalls.includes('npm root -g'), 'root -g 同样回退');
    const diag = outLines.filter((l) => l.includes('PATH') && l.includes('npm'));
    assert.equal(diag.length, 1, `回退诊断只记一行：\n${outLines.join('\n')}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
