/** 升档/换机引导屏测试（P2 Task 5）：容量闸（blocked.json reason=plan_device_limit）的 C 端渲染。
 *  识别只读结构化字段（禁止匹 stderr 文案）；价格读 latest.json brand.plans（缺字段回退通用句）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderUpsell, showUpsellAndWaitRetry } from '../lib/upsell.js';

const PLANS = { pro: { priceCny: '¥29.90/月', devices: 3 }, promax: { priceCny: '¥69.90/月', devices: 10 } };

test('① free 撞闸 + plans 齐备：档位/上限/已接入设备名/Pro 价格/两个选择全在', () => {
  const lines = renderUpsell({ plan: 'free', devices: ['MacBook-Pro'], plans: PLANS, upgradeUrl: 'https://pwa.example.com' });
  const text = lines.join('\n');
  assert.ok(text.includes('Free 档可同时连接 1 台'), text);
  assert.ok(text.includes('你已接入：MacBook-Pro'), text);
  assert.ok(text.includes('升级 Pro（¥29.90/月，可同时连接 3 台）'), text);
  assert.ok(text.includes('①'), text);
  assert.ok(text.includes('②'), text);
  assert.ok(text.includes('设备管理'), text, '换机路径（设备管理移除旧机）必须在场');
});

test('② plans 缺失 → 通用句回退，且任何地方不得出现 undefined', () => {
  const lines = renderUpsell({ plan: 'free', devices: ['MacBook-Pro'], plans: null, upgradeUrl: null });
  const text = lines.join('\n');
  assert.ok(text.includes('升级付费档可同时连接更多电脑'), text);
  assert.ok(!text.includes('undefined'), text);
  assert.ok(!text.includes('null'), text);
});

test('③ pro 撞闸 → 引导升至 Pro Max（档级递进）', () => {
  const lines = renderUpsell({ plan: 'pro', devices: ['A', 'B', 'C'], plans: PLANS, upgradeUrl: null });
  const text = lines.join('\n');
  assert.ok(text.includes('Pro 档可同时连接 3 台'), text);
  assert.ok(text.includes('升级 Pro Max（¥69.90/月，可同时连接 10 台）'), text);
});

test('④ devices 空列表 → 不打印「你已接入」行（空括号尴尬文案）', () => {
  const lines = renderUpsell({ plan: 'free', devices: [], plans: PLANS, upgradeUrl: null });
  assert.ok(!lines.join('\n').includes('你已接入'));
});

// ── P2 终审修复：I4 档位未知不误导 / I5 已接入只列电脑 / M11 顶档不再卖 ──

import { readAccountFace } from '../lib/upsell.js';

test('I4：账号面读不到（plan=null）→ 档级无关文案，不默认 Free、不误导付费', () => {
  const lines = renderUpsell({ plan: null, devices: [], plans: PLANS, upgradeUrl: null });
  const text = lines.join('\n');
  assert.ok(text.includes('当前档位的设备数已满'), text);
  assert.ok(!text.includes('Free 档') && !text.includes('Pro 档可同时'), `不得假定档位：\n${text}`);
  assert.ok(text.includes('①') && text.includes('②'), '两个选择仍须在');
});

test('I5：「你已接入」只列电脑（phone 不混入；role 缺失行按电脑计）', async () => {
  const execFn = async () => ({
    code: 0,
    stdout: JSON.stringify({
      account: { plan: 'pro' },
      devices: [
        { id: 'd1', hostname: 'MacBook-Pro', role: 'desktop' },
        { id: 'p1', hostname: 'iPhone', role: 'phone' },
        { id: 'd2', hostname: 'Old-PC' },
      ],
    }),
    stderr: '',
  });
  const face = await readAccountFace(execFn);
  assert.deepEqual(face.devices, ['MacBook-Pro', 'Old-PC'], `phone 不得混入电脑口径：${face.devices}`);
});

test('M11：promax 顶档撞闸 → 只有 ② 换机路径（无更高档可升，不得再卖）', () => {
  const lines = renderUpsell({ plan: 'promax', devices: ['A'], plans: PLANS, upgradeUrl: null });
  const text = lines.join('\n');
  assert.ok(text.includes('Pro Max 档可同时连接 10 台'), text);
  assert.ok(!text.includes('①'), '顶档不得渲染升级项');
  assert.ok(!text.includes('②'), '顶档只剩一条路径时不得挂序号（孤②反而困惑）');
  assert.ok(text.includes('设备管理') && text.includes('移除旧电脑'), text);
});

test('慢清单 2.1s 仍应显示同源 Pro Max 价格，不得误退无价格文案', async () => {
  const lines = [];
  await showUpsellAndWaitRetry({
    execFn: async () => ({ code: 0, stdout: JSON.stringify({ account: { plan: 'pro' }, devices: [] }) }),
    fetchFn: async (_url, { signal }) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2100);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
      return new Response(JSON.stringify({ brand: { plans: PLANS } }));
    },
    manifestUrl: 'https://manifest.example.invalid',
    upgradeUrl: 'https://pwa.example.invalid',
    out: (line) => lines.push(line),
    promptFn: async () => {},
  }, { reason: 'plan_device_limit' });
  const text = lines.join('\n');
  assert.ok(text.includes('升级 Pro Max（¥69.90/月'), text);
});
