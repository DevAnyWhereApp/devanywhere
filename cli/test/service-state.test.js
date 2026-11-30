/** service-state（Linux sudo 墙续跑配套）：回环探针判「常驻服务已在跑」+ 管理员授权指引文案钉版。
 *  探针只敲回环 HTTP（任何身份可做），不动 systemctl；指引文案钉死禁词干净（C 端纪律）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LINUX_SUDO_GUIDANCE, probeServicesUp } from '../lib/service-state.js';

test('probeServicesUp：两探针都 200 → 双 up', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    return new Response('{}', { status: 200 });
  };
  const r = await probeServicesUp(fetchImpl);
  assert.deepEqual(r, { daemonUp: true, workbenchUp: true });
  assert.equal(seen.length, 2, '两枚探针各敲一次');
});

test('probeServicesUp：任一探针非 200 / 抛错 → 对应 down（不传染另一路）', async () => {
  // 引擎在跑、工作台挂了
  {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes(':3001')) throw new Error('connection refused');
      return new Response('{}', { status: 200 });
    };
    assert.deepEqual(await probeServicesUp(fetchImpl), { daemonUp: true, workbenchUp: false });
  }
  // 引擎 503（非 ok）、工作台在跑
  {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes(':19727')) return new Response('x', { status: 503 });
      return new Response('{}', { status: 200 });
    };
    assert.deepEqual(await probeServicesUp(fetchImpl), { daemonUp: false, workbenchUp: true });
  }
  // 全挂（双抛错）
  {
    const fetchImpl = async () => { throw new Error('connection refused'); };
    assert.deepEqual(await probeServicesUp(fetchImpl), { daemonUp: false, workbenchUp: false });
  }
});

test('probeServicesUp：带超时信号（探针不得挂死流程）', async () => {
  let sawSignal = false;
  const fetchImpl = async (url, init) => {
    if (init?.signal) sawSignal = true;
    return new Response('{}', { status: 200 });
  };
  await probeServicesUp(fetchImpl);
  assert.ok(sawSignal, '探针必须带 AbortSignal 超时');
});

test('LINUX_SUDO_GUIDANCE：含续跑命令与「再运行 devanywhere」收口，禁词干净', () => {
  const text = LINUX_SUDO_GUIDANCE.join('\n');
  assert.match(text, /sudo/);
  assert.match(text, /devanywhere service install/, '指引必须给出可续跑的注册命令');
  assert.match(text, /完成后再运行 devanywhere/, '指引必须告诉用户授权后如何续跑');
  // C 端禁词纪律：不透引擎名/组件黑话/端口号
  assert.ok(!/p2p-net|daemon|relay|19727|3001/i.test(text), `指引文案禁词命中：${text}`);
  assert.match(text, /不用 root 常驻/, '须明说服务不以 root 常驻（安心语义）');
});
