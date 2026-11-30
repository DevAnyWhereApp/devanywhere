// Standalone → component-home migration (S2, treaty C1 v1).
//
// The machine registry stops the twin from *serving*; this moves the *state*
// so nothing the user built on the CLI side is stranded. Conservative by
// design: copy-never-move, target-must-be-empty, idempotent via a record file,
// the workbench agent unloaded (not deleted — its installer owns the plist).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { executeStandaloneMigration, planStandaloneMigration, MIGRATION_RECORD } from '../src/migrate-standalone.js';

function makeTree() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-migrate-'));
  const home = path.join(base, 'home');
  const source = path.join(home, '.devanywhere'); // DEVANYWHERE_HOME intentionally unused: fixture builds the legacy standalone namespace
  const target = path.join(base, 'component-home');
  const agentDir = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  return { base, home, source, target, agentDir };
}

const cleanup = [];
after(async () => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('nothing to migrate: no standalone root → null', () => {
  const { base, target } = makeTree();
  cleanup.push(base);
  assert.equal(planStandaloneMigration({ homeDir: path.join(base, 'nohome'), componentHome: target }), null);
});

test('nothing to migrate: standalone root empty → null', () => {
  const { base, home, target } = makeTree();
  cleanup.push(base);
  assert.equal(planStandaloneMigration({ homeDir: home, componentHome: target }), null);
});

test('a planned migration copies auth.db, plugins.json and the plugins dir, and unloads the agent', async () => {
  const { base, home, source, target, agentDir } = makeTree();
  cleanup.push(base);
  fs.writeFileSync(path.join(source, 'auth.db'), 'auth-bytes');
  fs.writeFileSync(path.join(source, 'plugins.json'), '{}');
  fs.mkdirSync(path.join(source, 'plugins', 'one'), { recursive: true });
  fs.writeFileSync(path.join(source, 'plugins', 'one', 'index.js'), '// plugin');
  fs.writeFileSync(path.join(agentDir, 'devanywhere-workbench.plist'), '<plist/>');

  const plan = planStandaloneMigration({ homeDir: home, componentHome: target, agentDir });
  assert.equal(plan.copies.length, 3);
  const bootouts = [];
  const result = await executeStandaloneMigration(plan, {
    uid: 501,
    exec: async (cmd, args) => {
      bootouts.push(`${cmd} ${args.join(' ')}`);
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(result.status, 'migrated');
  assert.equal(fs.readFileSync(path.join(target, 'auth.db'), 'utf8'), 'auth-bytes');
  assert.ok(fs.existsSync(path.join(target, 'plugins', 'one', 'index.js')));
  assert.deepEqual(bootouts, ['launchctl bootout gui/501/net.p2p-net.devanywhere-workbench']);
  assert.equal(result.agent, 'unloaded');
  assert.ok(fs.existsSync(path.join(target, MIGRATION_RECORD)), 'the record suppresses every later run');
  assert.ok(fs.existsSync(path.join(source, 'auth.db')), 'source stays in place (copy, never move)');
  // 幂等：记录存在后 plan 消失
  assert.equal(planStandaloneMigration({ homeDir: home, componentHome: target, agentDir }), null);
});

test('conflict: both sides have auth.db → plan carries no copies and execution records nothing over', async () => {
  const { base, home, source, target, agentDir } = makeTree();
  cleanup.push(base);
  fs.writeFileSync(path.join(source, 'auth.db'), 'standalone-auth');
  fs.writeFileSync(path.join(target, 'auth.db'), 'host-auth');

  const plan = planStandaloneMigration({ homeDir: home, componentHome: target, agentDir });
  assert.equal(plan.conflict, true);
  assert.equal(plan.copies.length, 0, 'a conflict must never copy');
  const result = await executeStandaloneMigration(plan, { exec: async () => ({ code: 0, stdout: '', stderr: '' }) });
  assert.equal(result.status, 'conflict-recorded');
  assert.equal(fs.readFileSync(path.join(target, 'auth.db'), 'utf8'), 'host-auth', 'target auth.db untouched');
});

test('agent bootout failure is tolerated and recorded (the registry still guards the machine)', async () => {
  const { base, home, source, target, agentDir } = makeTree();
  cleanup.push(base);
  fs.writeFileSync(path.join(source, 'auth.db'), 'auth');
  fs.writeFileSync(path.join(agentDir, 'devanywhere-workbench.plist'), '<plist/>');

  const plan = planStandaloneMigration({ homeDir: home, componentHome: target, agentDir });
  const result = await executeStandaloneMigration(plan, {
    uid: 501,
    exec: async () => ({ code: 5, stdout: '', stderr: 'not in domain' }),
  });
  assert.equal(result.agent, 'bootout-failed-code-5');
  assert.ok(fs.existsSync(path.join(target, 'auth.db')), 'state still migrates when the agent unload fails');
});
