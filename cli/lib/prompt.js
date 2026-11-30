/** 交互式提问（login 流程专用）：会话制——全流程共享一个 readline + 输入行队列，
 *  预输入/连贴的多行进队暂存，后续提问按序取走（旧版每问新建界面，第二行被吞）。
 *  secret 模式关回显：显式 output + 自管回显闸门，绝不触 rl.output（旧版不传 output 时
 *  rl.output 为 undefined，覆写里 rl.output.write 在 TERM=dumb/xterm 双路径全崩）。
 *  生产路径由 bin 注入 ask 并在流程 finally closePrompts()；测试用 createPromptSession 注入假流（无 TTY 依赖）。
 */

import { createInterface } from 'node:readline';

export function createPromptSession({ input = process.stdin, output = process.stdout, terminal = Boolean(input?.isTTY) } = {}) {
  const rl = createInterface({ input, output, terminal });
  const queue = []; // 预输入/连贴的行暂存（无待答提问时）
  const waiters = []; // 待答提问的兑现队列
  let muted = false;

  // 回显闸门：mute 时全部吞掉（答案末尾由 ask 统一补一个换行）；
  // 输出直写注入的 output——rl.output 未传 output 时是 undefined，碰即崩（本函数存在即根修钉）。
  rl._writeToOutput = (chunk) => {
    if (!muted) output.write(chunk);
  };
  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else queue.push(line);
  });

  const ask = (question, { secret = false } = {}) => {
    output.write(question);
    muted = secret;
    return new Promise((resolve) => {
      const done = (line) => {
        if (secret) output.write('\n');
        muted = false;
        resolve(line);
      };
      if (queue.length) done(queue.shift());
      else waiters.push(done);
    });
  };
  const close = () => rl.close();
  return { ask, close };
}

let shared = null;

export function ask(question, opts) {
  shared ??= createPromptSession({});
  return shared.ask(question, opts);
}

export function closePrompts() {
  shared?.close();
  shared = null;
}
