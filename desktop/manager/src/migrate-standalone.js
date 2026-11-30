// Standalone → host-component state migration (S2, treaty C1 v1).
//
// Machines that ran the CLI-installed workbench (`~/.devanywhere` state root)
// before the desktop host arrived carry state the host's component cannot see:
// auth.db (accounts/sessions), plugins/, plugins.json. The machine-level
// instance registry stops the two from *serving* side by side; this module
// moves the *state* so nothing the user built is stranded on the losing side.
//
// Deliberate conservatism, each line a decision:
//   - Only migrate when the target slot is empty (no auth.db in component-home).
//     A populated target means the host component already has its own users;
//     overwriting it would destroy a state to save one. Both-present is a
//     human decision, recorded, never made by this code.
//   - Copy, never move: the source stays in ~/.devanywhere until a human
//     deletes it. Rollback = deleting the record and the copies.
//   - Idempotent: a record file in component-home suppresses every later run.
//   - The workbench LaunchAgent is unloaded, not deleted: the installer that
//     owns the plist (p2p-net service install) is the only rightful deleter.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MIGRATION_RECORD = 'migration-from-standalone.json';

const WORKBENCH_LABEL = 'net.p2p-net.devanywhere-workbench';
const AGENT_PLIST = 'devanywhere-workbench.plist';

/**
 * Decide what migration would do, without doing it. Returns null when there is
 * nothing to migrate (no standalone root, nothing in it, or a record already
 * exists). `conflict: true` means both sides have an auth.db — the plan then
 * carries NO copies and exists only so the caller can log the situation.
 */
export function planStandaloneMigration({ homeDir, componentHome, agentDir } = {}) {
  const sourceRoot = path.join(homeDir ?? osHomedir(), '.devanywhere'); // DEVANYWHERE_HOME intentionally not used: the migration source IS the legacy standalone namespace, not this component's state root
  const targetRoot = componentHome;
  if (!targetRoot) return null;
  const recordPath = path.join(targetRoot, MIGRATION_RECORD);
  if (fs.existsSync(recordPath)) return null;
  if (!fs.existsSync(sourceRoot)) return null;

  const sourceAuth = path.join(sourceRoot, 'auth.db');
  const targetAuth = path.join(targetRoot, 'auth.db');
  const standaloneHasState = fs.existsSync(sourceAuth) || fs.existsSync(path.join(sourceRoot, 'plugins.json'));
  if (!standaloneHasState) return null;

  const conflict = fs.existsSync(sourceAuth) && fs.existsSync(targetAuth);
  const copies = [];
  if (!conflict) {
    if (fs.existsSync(sourceAuth)) copies.push({ from: sourceAuth, to: targetAuth });
    for (const name of ['plugins.json']) {
      const from = path.join(sourceRoot, name);
      if (fs.existsSync(from)) copies.push({ from, to: path.join(targetRoot, name) });
    }
    const sourcePlugins = path.join(sourceRoot, 'plugins');
    if (fs.existsSync(sourcePlugins)) {
      copies.push({ from: sourcePlugins, to: path.join(targetRoot, 'plugins') });
    }
  }

  return {
    sourceRoot,
    targetRoot,
    copies,
    agentPlist: path.join(agentDir ?? path.join(homeDir ?? osHomedir(), 'Library', 'LaunchAgents'), AGENT_PLIST),
    recordPath,
    conflict,
  };
}

function osHomedir() {
  return process.env.HOME || process.env.USERPROFILE || '';
}

/**
 * Execute a non-conflicted plan: copy state, unload the workbench agent if its
 * plist is present (tolerated failure — the registry keeps the twin from
 * serving either way), write the record. Returns a fact-shaped summary.
 */
function defaultExec(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'ignore' });
    child.once('error', () => resolve({ code: -1, stdout: '', stderr: 'spawn failed' }));
    child.once('exit', (code) => resolve({ code: code ?? 0, stdout: '', stderr: '' }));
  });
}

export async function executeStandaloneMigration(plan, deps = {}) {
  const exec = deps.exec ?? defaultExec;
  const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const onLog = deps.onLog;
  if (plan.conflict) {
    return { status: 'conflict-recorded', sourceRoot: plan.sourceRoot, targetRoot: plan.targetRoot };
  }
  fs.mkdirSync(plan.targetRoot, { recursive: true });
  for (const copy of plan.copies) {
    fs.mkdirSync(path.dirname(copy.to), { recursive: true });
    fs.cpSync(copy.from, copy.to, { recursive: true, force: false, errorOnExist: true });
    onLog?.(`migrated ${path.basename(copy.from)} → component-home`);
  }
  let agent = 'not-installed';
  if (fs.existsSync(plan.agentPlist) && exec) {
    const label = WORKBENCH_LABEL;
    const bootout = await exec('launchctl', ['bootout', `gui/${uid}/${label}`]);
    agent = bootout.code === 0 ? 'unloaded' : `bootout-failed-code-${bootout.code}`;
    if (bootout.code !== 0) onLog?.(`workbench agent bootout failed (${bootout.code}); the instance registry keeps it from serving`);
  } else if (fs.existsSync(plan.agentPlist)) {
    agent = 'plist-present-not-unloaded';
  }
  const record = {
    migratedAt: new Date().toISOString(),
    sourceRoot: plan.sourceRoot,
    copies: plan.copies.map((c) => path.basename(c.from)),
    agent,
    note: 'Source left in place under ~/.devanywhere; delete by hand once the component is proven. Rollback = delete this record and the copied files.',
  };
  fs.writeFileSync(plan.recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return { status: 'migrated', ...record };
}
