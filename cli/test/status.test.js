import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/devanywhere.js', import.meta.url));

test('status：探针标签为「后台服务/编码工作台」（C 端禁词：daemon/HTTP 码/端口号/引擎名全不出现）', async () => {
  const { stdout } = await execFileP(process.execPath, [BIN, 'status']);
  assert.ok(stdout.includes('后台服务'), `缺品牌标签：${stdout}`);
  assert.ok(stdout.includes('编码工作台'), `缺工作台标签：${stdout}`);
  assert.ok(!stdout.includes('p2p-net'), `status 输出不得透传引擎名：${stdout}`);
  assert.ok(!/daemon|HTTP \d|19727|3001/.test(stdout), `status 输出不得含禁词（daemon/HTTP 码/端口）：${stdout}`);
});
