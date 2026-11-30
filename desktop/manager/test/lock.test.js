// lock.test.js — the lock is the only thing between two app instances and a torn
// component tree, so it is tested against the failures it exists to prevent
// rather than against its own happy path.
//
// The property this file has to hold: removing the locking turns it red. With
// `withInstallLock` reduced to a bare `return fn()`, all twelve tests fail;
// before this file the suite had no assertion on the lock at all, so the lock
// could be deleted with every test still green.
//
// The three clocks are module constants (15 min stale, 10 min wait, 250 ms poll)
// and the wait is deliberately not a parameter, so the timeout is reached by
// mocking the clock the loop reads rather than by waiting ten minutes out —
// in this process below, and in the child for the tests that need one.
// Elapsed time is measured with `performance.now()`, which that mock cannot move.
//
// Covered now, and the reason this file grew: a lock *path* that exists but
// cannot be stat'd — a dangling symlink, a symlink loop. Both answer EEXIST to
// the mkdir and then fail the stat, and the stat failure used to retry forever
// at full CPU, out of reach of the deadline below it. The last three tests run
// that attempt in a child process, because the failure mode is a spin that no
// timer in this process can interrupt. (A lock path inside a directory we cannot
// search is *not* this case: the mkdir itself fails there, with EACCES, before
// the loop is ever entered.)
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';

import { InstallError } from '../src/errors.js';
import { withInstallLock } from '../src/lock.js';

const STALE_MS = 15 * 60 * 1000;
const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 250;
const LOCK_DIR_NAME = '3.1.0.install-lock';
const LOCK_MODULE_URL = new URL('../src/lock.js', import.meta.url).href;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempLockDir() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dva-lock-')), LOCK_DIR_NAME);
}

/**
 * Put a lock on disk as a departed holder would have left it: the directory, an
 * owner, and an age. The age is real (`utimes`) because that is what the stale
 * check actually reads.
 */
function leaveBehind(lockDir, { pid, ageMs }) {
  fs.mkdirSync(lockDir, { recursive: true });
  const owner = JSON.stringify({ pid, at: new Date().toISOString() }, null, 2);
  fs.writeFileSync(path.join(lockDir, 'owner.json'), owner, 'utf8');
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(lockDir, when, when);
}

function ownerOf(lockDir) {
  return JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
}

/** A pid that is certainly not running: a child that has already exited. */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  return child.pid;
}

test('a second install waits for the first instead of entering beside it', async () => {
  const lockDir = tempLockDir();
  const events = [];
  let inside = 0;
  let maxInside = 0;

  const enter = (name) => {
    inside += 1;
    maxInside = Math.max(maxInside, inside);
    events.push(`${name}:enter`);
  };

  // Acquisition is synchronous — `withInstallLock` creates the directory before
  // its first await — so the first call holds the lock by the time it returns.
  const first = withInstallLock(lockDir, async () => {
    enter('first');
    await sleep(600);
    events.push('first:exit');
    inside -= 1;
  });
  const second = withInstallLock(lockDir, async () => {
    enter('second');
    events.push('second:exit');
    inside -= 1;
  });

  await Promise.all([first, second]);

  assert.equal(maxInside, 1, 'both calls were inside the lock at the same time');
  assert.deepEqual(events, ['first:enter', 'first:exit', 'second:enter', 'second:exit']);
});

test('the holder publishes the pid another process needs, and cleans up after itself', async () => {
  const lockDir = tempLockDir();
  let owner = null;

  const result = await withInstallLock(lockDir, async () => {
    owner = ownerOf(lockDir);
    return 'installed';
  });

  assert.equal(result, 'installed', 'the lock must hand back what the work returned');
  assert.equal(owner.pid, process.pid, 'the recorded owner must be the process holding the lock');
  assert.ok(!Number.isNaN(Date.parse(owner.at)), 'the timestamp must be readable as a date');
  assert.equal(fs.existsSync(lockDir), false, 'the lock must be gone once the work finished');
});

test('a lock left behind by a dead holder is taken over', async () => {
  const lockDir = tempLockDir();
  const dead = deadPid();
  assert.throws(() => process.kill(dead, 0), { code: 'ESRCH' }, 'the test premise is that this pid is gone');
  leaveBehind(lockDir, { pid: dead, ageMs: STALE_MS + 5 * 60 * 1000 });

  const started = performance.now();
  let ownerUnderLock = null;
  const result = await withInstallLock(lockDir, async () => {
    ownerUnderLock = ownerOf(lockDir);
    return 'installed';
  });

  assert.equal(result, 'installed', 'a crashed install must not wedge every future install');
  assert.equal(ownerUnderLock.pid, process.pid, "the departed holder's claim must be replaced, not inherited");
  assert.ok(performance.now() - started < 5 * POLL_MS, 'the takeover must be immediate, not a wait');
});

test('an old lock whose holder is still alive is left alone', async (t) => {
  const lockDir = tempLockDir();
  // A real live process, so "alive" is a fact and not a guess about a pid.
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  const exited = new Promise((resolve) => holder.once('exit', resolve));

  leaveBehind(lockDir, { pid: holder.pid, ageMs: STALE_MS + 5 * 60 * 1000 });

  let entered = false;
  const waiter = withInstallLock(lockDir, async () => {
    entered = true;
    return 'took over';
  });

  await sleep(POLL_MS * 3);
  assert.equal(entered, false, 'a slow install must not be mistaken for a dead one');
  assert.equal(ownerOf(lockDir).pid, holder.pid, "the live holder's facts must not be overwritten");

  // Now the holder really dies, and the lock becomes legitimately takeable.
  holder.kill('SIGKILL');
  await exited;
  assert.equal(await waiter, 'took over', 'once the holder is gone, the wait must proceed');
});

test('a holder owned by another user counts as alive, not as gone', async (t) => {
  // pid 1 belongs to the system, so signal 0 raises EPERM for us. That is the
  // documented reading in `holderIsAlive`; where it cannot be produced, the test
  // says so rather than passing on a technicality.
  let eperm = false;
  try {
    process.kill(1, 0);
  } catch (error) {
    eperm = error?.code === 'EPERM';
  }
  if (!eperm) {
    t.skip('pid 1 is signalable here, so EPERM cannot be produced');
    return;
  }

  const lockDir = tempLockDir();
  leaveBehind(lockDir, { pid: 1, ageMs: STALE_MS + 5 * 60 * 1000 });

  let entered = false;
  const waiter = withInstallLock(lockDir, async () => {
    entered = true;
  });

  await sleep(POLL_MS * 3);
  assert.equal(entered, false, 'a lock held by another user must not be stolen');

  fs.rmSync(lockDir, { recursive: true, force: true });
  await waiter;
});

test('a holder that never releases ends as INSTALL_LOCK_TIMEOUT, not as a hung process', async (t) => {
  const lockDir = tempLockDir();
  leaveBehind(lockDir, { pid: process.pid, ageMs: 0 }); // young, and genuinely alive

  // The wait deadline is read from `Date.now()`, so the clock is what moves —
  // the real poll timer still runs. Ten minutes of waiting is not a test, it is
  // a break.
  const realNow = Date.now.bind(Date);
  let offset = 0;
  const clock = t.mock.method(Date, 'now', () => realNow() + offset);

  let entered = false;
  const started = performance.now();
  const waiter = withInstallLock(lockDir, async () => {
    entered = true;
  });

  const deadline = assert.rejects(waiter, (error) => {
    assert.ok(error instanceof InstallError, 'a user-visible failure must be an InstallError');
    assert.equal(error.code, 'INSTALL_LOCK_TIMEOUT');
    assert.match(error.hint, /close the other instance/i);
    return true;
  });
  setTimeout(() => {
    offset = WAIT_MS + 1;
  }, 300);

  await deadline;
  const elapsed = performance.now() - started;
  clock.mock.restore();

  assert.equal(entered, false, 'the work must not run when the lock was never acquired');
  assert.ok(elapsed < 5000, `the deadline must be reachable without waiting it out (took ${Math.round(elapsed)}ms)`);
  assert.equal(fs.existsSync(lockDir), true, "a timed-out waiter must not remove the holder's lock");
});

test('a failed install still holds the lock, and then releases it', async () => {
  const lockDir = tempLockDir();
  const boom = new Error('extraction failed');

  const failing = withInstallLock(lockDir, async () => {
    throw boom;
  });
  let secondEntered = false;
  const second = withInstallLock(lockDir, async () => {
    secondEntered = true;
    return 'installed';
  });

  // Read synchronously: a failing install holds the lock until it has failed,
  // so the next installer is waiting, not already inside.
  assert.equal(secondEntered, false, 'the second call entered while the first was still failing');

  await assert.rejects(
    failing,
    (error) => error === boom,
    'the original failure must reach the caller unchanged',
  );

  assert.equal(await second, 'installed', 'the next install must not be blocked by the failure');
  assert.equal(fs.existsSync(lockDir), false, 'a failure must not leave the lock behind');
  assert.equal(await withInstallLock(lockDir, async () => 'installed'), 'installed', 'the lock must be reusable');
});

test('a wait survives the lock directory disappearing underneath it', async () => {
  const lockDir = tempLockDir();
  leaveBehind(lockDir, { pid: process.pid, ageMs: 0 });

  let entered = false;
  const waiter = withInstallLock(lockDir, async () => {
    entered = true;
    return 'installed';
  });

  await sleep(POLL_MS + 50);
  assert.equal(entered, false, 'the lock existed, so the wait must have started as a wait');

  // Released by whoever held it — an external `rm`, a container teardown, a user
  // cleaning up. The waiter has to notice and proceed.
  fs.rmSync(lockDir, { recursive: true, force: true });
  assert.equal(await waiter, 'installed');
  assert.equal(entered, true);
});

// The other half of that stat failure: the path is still there, and cannot be
// read at all (`mkdir` says EEXIST, `stat` fails, so there is no age to measure
// and no owner to consult). The only honest end is the same deadline as every
// other wait.
//
// These run in a child process on purpose. The defect they pin down is a loop
// that never awaits, so nothing in *this* process can observe it — a timer in
// the offending process never fires, which is why the failure had to be ended by
// `kill -9` rather than by any clock. The parent therefore watches the child and
// kills it when the budget runs out; a killed child is the failure, not a
// timeout in the runner.
const DEADLINE_BUDGET_MS = 5000;

const UNREADABLE_LOCK_PATHS = [
  {
    name: 'a dangling symlink',
    make: (lockDir) => {
      const target = `${lockDir}.gone`;
      fs.symlinkSync(target, lockDir);
      return target;
    },
  },
  {
    name: 'a symlink loop',
    make: (lockDir) => {
      const target = `${lockDir}.2`;
      fs.symlinkSync(target, lockDir);
      fs.symlinkSync(lockDir, target);
      return target;
    },
  },
];

// The child moves its own `Date.now` past the deadline shortly after it starts,
// so ten minutes arrive in about one poll. The poll timer is real, that is what
// is being observed, and elapsed/CPU are measured with `performance.now()` and
// `process.cpuUsage()`, which no clock mock can move.
const ATTEMPT_SOURCE = `
  import fs from 'node:fs';
  import { withInstallLock } from ${JSON.stringify(LOCK_MODULE_URL)};
  const realNow = Date.now.bind(Date);
  let offset = 0;
  setTimeout(() => { offset = ${WAIT_MS + 1}; }, ${POLL_MS + 50});
  Date.now = () => realNow() + offset;
  const cpuBefore = process.cpuUsage();
  const t0 = performance.now();
  const report = { outcome: 'acquired' };
  try {
    await withInstallLock(process.env.LOCK_DIR, async () => {
      report.held = fs.existsSync(process.env.LOCK_DIR);
    });
  } catch (error) {
    report.outcome = 'error';
    report.code = error?.code ?? null;
    report.name = error?.constructor?.name ?? null;
  }
  const cpu = process.cpuUsage(cpuBefore);
  report.elapsedMs = Math.round(performance.now() - t0);
  report.cpuMs = Math.round((cpu.user + cpu.system) / 1000);
  await new Promise((resolve) => process.stdout.write(JSON.stringify(report), resolve));
`;

/**
 * Run one lock attempt in its own process. Returns `null` when the attempt had
 * to be killed, which is the observable form of "it never came back".
 */
async function attemptInChild(lockDir, t) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', ATTEMPT_SOURCE], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, LOCK_DIR: lockDir },
  });
  t.after(() => child.kill('SIGKILL'));

  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });

  const exited = new Promise((resolve) => child.once('exit', (code) => resolve({ done: true, code })));
  let budgetTimer = null;
  const budget = new Promise((resolve) => {
    budgetTimer = setTimeout(() => resolve({ done: false }), DEADLINE_BUDGET_MS);
  });

  const attempt = await Promise.race([exited, budget]);
  clearTimeout(budgetTimer);
  if (!attempt.done) {
    child.kill('SIGKILL');
    await exited;
    return null;
  }

  try {
    return { code: attempt.code, report: JSON.parse(stdout) };
  } catch {
    assert.fail(`the child exited with ${attempt.code} without reporting a result: ${JSON.stringify(stdout)}`);
  }
}

test('the control: the same attempt against a free lock path takes the lock at once', async (t) => {
  const lockDir = tempLockDir();

  const attempt = await attemptInChild(lockDir, t);
  assert.ok(attempt, 'the control had to be killed, so nothing measured below means anything');
  assert.equal(attempt.code, 0, 'the control must exit cleanly');
  assert.equal(attempt.report.outcome, 'acquired', 'a free path must be taken, not waited on');
  assert.equal(attempt.report.held, true, 'the control must be holding the lock, not merely running its work');
  assert.equal(attempt.report.cpuMs < 500, true, `the control burned ${attempt.report.cpuMs}ms of CPU`);
});

for (const { name, make } of UNREADABLE_LOCK_PATHS) {
  test(`a lock path that cannot be stat'd (${name}) waits, then ends as INSTALL_LOCK_TIMEOUT`, async (t) => {
    const lockDir = tempLockDir();
    const linkTarget = make(lockDir);

    const attempt = await attemptInChild(lockDir, t);
    assert.ok(
      attempt,
      `the call had to be killed after ${DEADLINE_BUDGET_MS}ms: it is spinning, so the deadline is unreachable and no lock a user can clear ever ends this wait`,
    );
    assert.equal(attempt.code, 0, 'the failure must be reported as an error, not as a crash');
    assert.equal(attempt.report.outcome, 'error', 'a path that cannot be read must not be taken as a free lock');
    assert.equal(attempt.report.name, 'InstallError', 'a user-visible failure must be an InstallError');
    assert.equal(attempt.report.code, 'INSTALL_LOCK_TIMEOUT', 'the same timeout as any other lock that is never released');
    assert.equal(
      attempt.report.cpuMs < 1000,
      true,
      `a wait sleeps between polls; this one burned ${attempt.report.cpuMs}ms of CPU in ${attempt.report.elapsedMs}ms`,
    );
    assert.equal(fs.readlinkSync(lockDir), linkTarget, 'a timed-out waiter must not delete a path it could not read');
  });
}

test('a second process waits for the first process, not beside it', async (t) => {
  const lockDir = tempLockDir();
  const parent = path.dirname(lockDir);
  const marker = path.join(parent, 'child-is-inside');
  const childSource = `
    import fs from 'node:fs';
    import { withInstallLock } from ${JSON.stringify(LOCK_MODULE_URL)};
    await withInstallLock(process.env.LOCK_DIR, async () => {
      fs.writeFileSync(process.env.MARKER, String(process.pid));
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, LOCK_DIR: lockDir, MARKER: marker },
  });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((resolve) => child.once('exit', resolve));

  const waitForMarker = async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (fs.existsSync(marker)) return;
      if (child.exitCode !== null) break;
      await sleep(50);
    }
    assert.fail(`the other process never took the lock (exit ${child.exitCode})`);
  };
  await waitForMarker();

  let entered = false;
  const waiter = withInstallLock(lockDir, async () => {
    entered = true;
    return 'installed';
  });

  await sleep(600);
  assert.equal(entered, false, 'the lock was held by another process and must have been respected');
  assert.equal(ownerOf(lockDir).pid, child.pid, 'the lock must still name the process that took it');

  await exited;
  assert.equal(await waiter, 'installed', 'the parent must proceed once the other process let go');
});
