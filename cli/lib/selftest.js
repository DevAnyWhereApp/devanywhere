/** `devanywhere self-test`：装机自检四项——manifest 可达 / config 合法 / 两 bin 可执行 / 工作台健康。 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fetchManifest } from './manifest.js';

export async function selfTest(deps = {}) {
  const home = deps.home ?? process.env.HOME;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const execFn = deps.execFn;
  const env = deps.env ?? process.env;
  const checks = [];
  const check = async (name, fn) => {
    try {
      await fn();
      checks.push({ name, ok: true, detail: 'ok' });
    } catch (e) {
      checks.push({ name, ok: false, detail: e.message });
    }
  };

  await check('manifest', async () => {
    await fetchManifest(undefined, fetchImpl, env);
  });
  await check('config', async () => {
    let cfg;
    try {
      cfg = JSON.parse(readFileSync(join(home, '.p2p-net', 'config.json'), 'utf8'));
    } catch (e) {
      throw new Error(`config.json 缺失或不可读——请先运行 devanywhere install（${e.message}）`);
    }
    if (!cfg.supabaseUrl || !cfg.publishableKey || !Array.isArray(cfg.relays) || cfg.relays.length === 0) {
      throw new Error('config.json 缺公开字段——请先运行 devanywhere install');
    }
  });
  // check 名/报错文案品牌干净（C 端终审扫尾）：终端可见处只说「引擎」——p2p-net 二进制名是 OS 级调用事实，不进文案
  await check('engine', async () => {
    const r = await execFn('p2p-net', ['--version']);
    if (r.code !== 0) throw new Error('引擎自检失败（--version 非零退出）——请重跑 devanywhere install');
    if (!/\d+\.\d+\.\d+/.test(String(r.stdout))) {
      throw new Error('引擎自检失败（--version 输出无版本号）——请重跑 devanywhere install');
    }
  });
  await check('workbench', async () => {
    const res = await fetchImpl('http://127.0.0.1:3001/health');
    if (!res.ok) throw new Error('编码工作台未就绪——请重跑 devanywhere install（或先运行 devanywhere 完成登录）');
  });

  return { ok: checks.every((c) => c.ok), checks };
}
