/** prompt.js 钉测试（2026-10-23 大摸底 S2 修复钉）：
 *  ① 崩面回归——createInterface 不传 output 时 rl.output=undefined，覆写 _writeToOutput 里
 *    rl.output.write 在 TERM=dumb（_ttyWriteDumb）与 TERM=xterm（_ttyWrite）双路径全崩；
 *    修复 = 显式 output + 自管回显闸门。测试以 terminal:true + 管道数据真驱 _ttyWrite → _writeToOutput 链。
 *  ② 吞行回归——预输入/连贴的第二行（密码）不得丢：会话共享一个 readline + 行队列。
 *  全程注入假流（Readable/Writable），无 TTY 依赖；TERM 分派在 createInterface 构造期读 env，可进程内切换。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';

import { ask, closePrompts, createPromptSession } from '../lib/prompt.js';

function makeSession({ term = 'xterm-256color', terminal = true } = {}) {
  const chunks = [];
  const input = new Readable({ read() {} });
  const output = new Writable({
    write(c, _e, cb) { chunks.push(String(c)); cb(); },
  });
  const oldTerm = process.env.TERM;
  process.env.TERM = term;
  const session = createPromptSession({ input, output, terminal }); // TERM 分派发生在构造期
  process.env.TERM = oldTerm;
  return { session, input, text: () => chunks.join('') };
}

test('预输入两行（提问前一次性灌入）→ 第二问照样拿到第二行，不丢行', async () => {
  const { session, input } = makeSession({ terminal: false });
  try {
    input.push('lisa@example.com\npw-123456\n'); // 两行一梭（粘贴/管道形态）
    const email = await session.ask('邮箱: ');
    const password = await session.ask('密码: ', { secret: true });
    assert.equal(email, 'lisa@example.com');
    assert.equal(password, 'pw-123456', '第二行（密码）必须进队暂存而非被吞');
  } finally {
    session.close();
  }
});

test('连贴（第一问待答时第二行已到达）→ 按序兑现，第二行不丢', async () => {
  const { session, input } = makeSession({ terminal: false });
  try {
    const pEmail = session.ask('邮箱: ');
    input.push('lisa@example.com\npw-123456\n'); // 第一问还挂着，第二行就到了
    assert.equal(await pEmail, 'lisa@example.com');
    assert.equal(await session.ask('密码: ', { secret: true }), 'pw-123456');
  } finally {
    session.close();
  }
});

test('三行预输入 → 三问按序取走（队列保序）', async () => {
  const { session, input } = makeSession({ terminal: false });
  try {
    input.push('a@b.c\npw-1\ncode-2\n');
    assert.equal(await session.ask('q1: '), 'a@b.c');
    assert.equal(await session.ask('q2: ', { secret: true }), 'pw-1');
    assert.equal(await session.ask('q3: '), 'code-2');
  } finally {
    session.close();
  }
});

for (const term of ['dumb', 'xterm-256color']) {
  test(`secret 提示在 TERM=${term} 不崩（_writeToOutput 链真驱动）且答案不回显`, async () => {
    const { session, input, text } = makeSession({ term, terminal: true });
    try {
      const p = session.ask('密码: ', { secret: true });
      input.push('s3cr3t\n'); // terminal:true → keypress → _ttyWrite/_ttyWriteDumb → _writeToOutput（旧崩点）
      assert.equal(await p, 's3cr3t');
      const shown = text();
      assert.ok(shown.startsWith('密码: '), `提示语须上屏：${JSON.stringify(shown)}`);
      assert.ok(!shown.includes('s3cr3t'), `密码字符绝不得回显：${JSON.stringify(shown)}`);
      assert.ok(shown.endsWith('\n'), '答案落定时须补换行（光标不乱）');
    } finally {
      session.close();
    }
  });
}

test('非 secret 提问照常回显（terminal 路径：键入字符经回显闸门写出）', async () => {
  const { session, input, text } = makeSession({ terminal: true });
  try {
    const p = session.ask('邮箱: ');
    input.push('a@b.c\n');
    assert.equal(await p, 'a@b.c');
    const shown = text();
    assert.ok(shown.includes('邮箱: '));
    assert.ok(shown.includes('a@b.c'), `非 secret 输入须照常回显：${JSON.stringify(shown)}`);
  } finally {
    session.close();
  }
});

test('模块级 ask/closePrompts：closePrompts 幂等（未提问也可调，流程 finally 安全）', () => {
  closePrompts();
  closePrompts();
});

test('模块级 ask/closePrompts：关闭后再问重建会话（流程 finally 收口后下一流程不受污染）', async (t) => {
  // 不驱 process.stdin（进程级污染面）——钉生命周期形态：ask → closePrompts → ask 可重建
  const p = ask('q: '); // 挂起在共享会话上
  closePrompts();
  const p2 = ask('q2: '); // 关闭后重建新会话（不得复用已关界面）
  closePrompts();
  assert.ok(p instanceof Promise && p2 instanceof Promise);
  t.diagnostic('挂起的提问随 closePrompts 收场（生产路径 bin finally 必调）');
});
