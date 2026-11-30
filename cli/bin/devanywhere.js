#!/usr/bin/env node
/** devanywhere —— DevAnyWhere 终端装机 CLI（薄编排：重活全在 p2p-net / devanywhere-ui）。
 *  命令：install / login / start / service / doctor / status / self-test / uninstall [--purge] / --version
 *  其中 login/start/service/doctor 原样透传给 p2p-net 引擎（spawn stdio:inherit，见 lib/engine.js）。
 */

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';

import { install } from '../lib/install.js';
import { selfTest } from '../lib/selftest.js';
import { runEngine } from '../lib/engine.js';
import { parseComponent, runComponents } from '../lib/components.js';
import { runUninstall } from '../lib/uninstall.js';
import { runLoginFlow, LoginFlowError } from '../lib/login.js';
import { qrToText } from '../lib/qr.js';
import { manifestUrlLenient } from '../lib/manifest.js';
import { ask, closePrompts } from '../lib/prompt.js';
import { helpText, runBareCommand } from '../lib/bare.js';
import { makeExecFn } from '../lib/run-cmd.js';
import { selfSufficientPath } from '../lib/wrappers.js';

/** 透传给引擎的命令（交互/长驻）；service 另经组件编排（--component daemon|workbench|all）。 */
const PASSTHROUGH = new Set(['start', 'doctor']);

const execFn = makeExecFn(process.platform);

const out = (l) => console.log(l);
const home = homedir();

// 自给 PATH（大摸底 S 修复配套）：壳目录（三入口启动壳）+ 钉版运行环境 bin  prepend——
// 经壳启动后，子进程对引擎/工作台的解析不再依赖用户 rc 是否生效
//（npm 不在此列：CLI 内部 npm 调用经 npmInvocation 直调运行环境 npm-cli.js——2026-10-23 中文 Windows 根治）。
process.env.PATH = selfSufficientPath(process.env.PATH, home);

async function status() {
  const probe = async (url, label) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      return `${label}：${res.ok ? '运行中' : '未就绪（请运行 devanywhere self-test 自检）'}`;
    } catch {
      return `${label}：未运行`;
    }
  };
  out(await probe('http://127.0.0.1:19727/status', '后台服务'));
  out(await probe('http://127.0.0.1:3001/health', '编码工作台'));
}

const cmd = process.argv[2];
try {
  if (cmd === 'install') {
    const noLogin = process.argv.includes('--no-login');
    try {
      await install(
        { noLogin },
        {
          home, execFn, out,
          platform: process.platform,
          tty: process.stdin.isTTY,
          promptFn: ask,
          qrGenerate: (text) => qrToText(text),
          spawnFn: (c, a, o) => spawn(c, a, o),
          loginFlowFn: noLogin
            ? undefined
            : async (d) => {
                try {
                  await runLoginFlow(d);
                } catch (e) {
                  if (e instanceof LoginFlowError) {
                    console.error(e.message);
                    process.exit(1);
                  }
                  throw e;
                }
              },
        },
      );
    } finally {
      closePrompts(); // 提问会话单例收场（否则 readline 挂住事件环，流程走完进程不退）
    }
  } else if (cmd === 'service') {
    // 组件编排（Task 5）：service <verb> [--component daemon|workbench|all] [其他选项]
    const { component, passthrough } = parseComponent(process.argv.slice(3));
    process.exit(await runComponents({ argv: passthrough, component, deps: { execFn, out, home, platform: process.platform } }));
  } else if (cmd === 'login') {
    try {
      await runLoginFlow({
        execFn, out, home,
        platform: process.platform,
        tty: process.stdin.isTTY,
        promptFn: ask,
        qrGenerate: (text) => qrToText(text),
        spawnFn: (c, a, o) => spawn(c, a, o),
        fetchFn: globalThis.fetch,
        manifestUrl: manifestUrlLenient(),
      });
    } catch (e) {
      if (e instanceof LoginFlowError) {
        console.error(e.message);
        process.exit(1);
      }
      throw e;
    } finally {
      closePrompts();
    }
  } else if (PASSTHROUGH.has(cmd)) {
    process.exit(await runEngine(process.argv.slice(2)));
  } else if (cmd === 'status') {
    await status();
  } else if (cmd === 'uninstall') {
    process.exitCode = await runUninstall({ purge: process.argv.includes('--purge'), deps: { execFn, out, home, platform: process.platform } });
  } else if (cmd === 'self-test') {
    const r = await selfTest({ home, fetchImpl: globalThis.fetch, execFn });
    for (const c of r.checks) out(`${c.ok ? '✓' : '✗'} ${c.name}：${c.detail}`);
    if (!r.ok) process.exit(1);
    out('自检全绿。');
  } else if (cmd === '--version' || cmd === 'version') {
    out(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  } else if (cmd === 'help' || cmd === '--help') {
    out(helpText({ ops: process.argv.includes('--ops') }));
  } else if (cmd === undefined) {
    // 裸动词（C 端唯一动词）：未登录 → 登录流；已登录 → 状态 + 连接二维码
    try {
      await runBareCommand({
        execFn, out, home,
        platform: process.platform,
        tty: process.stdin.isTTY,
        promptFn: ask,
        qrGenerate: (text) => qrToText(text),
        fetchFn: globalThis.fetch,
        manifestUrl: manifestUrlLenient(),
        spawnFn: (c, a, o) => spawn(c, a, o),
      });
    } catch (e) {
      if (e instanceof LoginFlowError) {
        console.error(e.message);
        process.exit(1);
      }
      throw e;
    } finally {
      closePrompts();
    }
  } else {
    out(helpText({ ops: false }));
  }
} catch (e) {
  console.error(`错误：${e.message}`);
  process.exit(1);
}
