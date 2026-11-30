/** detect-and-adopt（X1b-2 Task 5，spec §3.3）：pinnedPorts 组件启动前的探测-裁决三态。 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { probePinnedForAdoption, ADOPT_ENGINE_SHAPE } from '../src/lifecycle.js';

/** 起一个假 /status 服务器；shape=null 时返回非引擎形态。 */
async function fakeStatusServer(shape) {
  const srv = http.createServer((req, res) => {
    if (req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(shape ?? { hello: 'world' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return { srv, port: srv.address().port };
}

const ENGINE_STATUS = { uptime: 12, deviceId: 'dev-abc', sessions: [], services: [], mode: 'service' };

test('探测到引擎形态 /status → 裁决 adopted（不 spawn、不进级联）', async () => {
  const { srv, port } = await fakeStatusServer(ENGINE_STATUS);
  try {
    const verdict = await probePinnedForAdoption(port);
    assert.equal(verdict.outcome, 'adopted');
    assert.equal(verdict.status.deviceId, 'dev-abc');
  } finally {
    srv.close();
  }
});

test('连接被拒（端口闲）→ 裁决 spawn（正常组件路径）', async () => {
  // 占一个随机端口再释放，保证该端口此刻无人监听
  const { srv, port } = await fakeStatusServer(ENGINE_STATUS);
  srv.close();
  await new Promise((r) => setTimeout(r, 50));
  const verdict = await probePinnedForAdoption(port);
  assert.equal(verdict.outcome, 'spawn');
});

test('端口被非引擎占用（/status 不应答或形态不对）→ 裁决 conflict 人话', async () => {
  const { srv, port } = await fakeStatusServer(null);
  try {
    const verdict = await probePinnedForAdoption(port);
    assert.equal(verdict.outcome, 'conflict');
    assert.match(verdict.message, /被占用/);
  } finally {
    srv.close();
  }
});

test('引擎形态判定锚：deviceId 或 uptime 字段存在才算本引擎', () => {
  assert.equal(ADOPT_ENGINE_SHAPE({ deviceId: 'x' }), true);
  assert.equal(ADOPT_ENGINE_SHAPE({ uptime: 3 }), true);
  assert.equal(ADOPT_ENGINE_SHAPE({ status: 'ok' }), false);
  assert.equal(ADOPT_ENGINE_SHAPE(null), false);
});

// --- CLI 级：adopted 全链（探测→认养→stop 不动别人的进程） -------------------------

test('CLI start：钉死端口上已有引擎 → adopted，不 spawn；stop 只清态不杀进程', async (t) => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { resolvePaths } = await import('../src/paths.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const { srv, port } = await fakeStatusServer(ENGINE_STATUS);
  // 断言中途失败也必须关服务器——开着它 node --test 永远不退出（两次实证挂起）
  t.after(() => srv.close());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-adopt-cli-'));
  // profile：engine pinned 组件（manifestUrl 用不可达地址——adopted 路径根本不该拉清单）
  const profilePath = path.join(dataDir, 'runtime-profile.json');
  fs.writeFileSync(profilePath, JSON.stringify({
    schema: 1,
    components: [{ name: 'engine', entry: 'dist/cli/bin.js', args: ['start'], pinnedPorts: [port], manifestUrl: 'http://127.0.0.1:1/unreachable.json', homeEnv: 'P2P_NET_HOME', factsFile: 'engine-facts.json' }],
    targetRuntime: { version: '24.13.1', abi: 137 },
    platforms: ['mac-arm64'],
    componentHomeEnv: 'DEVANYWHERE_HOME',
  }));

  const env = { ...process.env, DEVANYWHERE_DATA_DIR: dataDir, DEVANYWHERE_RUNTIME_PROFILE: profilePath, DEVANYWHERE_APP_VERSION: '2.0.0-beta.1' };
  const managerEntry = new URL('../src/index.js', import.meta.url).pathname;
  const { stdout: out } = await execFileAsync(process.execPath, [managerEntry, 'start', '--component', 'engine'], { env, encoding: 'utf8' });
  const lastLine = JSON.parse(out.trim().split('\n').pop());
  assert.equal(lastLine.adopted, true, JSON.stringify(lastLine));
  assert.equal(lastLine.managedBy, 'cli');

  const { stdout: stopOut } = await execFileAsync(process.execPath, [managerEntry, 'stop', '--component', 'engine'], { env, encoding: 'utf8' });
  void stopOut;
  // adopted 态的 stop：假引擎必须还活着
  const alive = await new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/status`, (res) => resolve(res.statusCode === 200));
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
  });
  assert.equal(alive, true, 'adopted 组件的 stop 不得杀死别人的 daemon');

  srv.close();
});
