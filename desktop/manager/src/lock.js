// lock.js — one installer at a time, across processes.
//
// Two instances of the app, or an app and a manual `ensure`, can otherwise
// extract into the same directory at the same time and leave a torn tree that
// installs "successfully" and fails at first use. That is not a theoretical
// race: concurrent installs corrupting a component directory is a measured
// failure from the previous generation, which is why the lock exists before the
// installer does.
//
// Implemented with mkdir, because directory creation is atomic on every platform
// we ship. Nothing here reads or writes a byte the installer cares about.
import fs from 'node:fs';
import path from 'node:path';

import { InstallError } from './errors.js';

const STALE_MS = 15 * 60 * 1000; // a holder older than this is presumed dead
const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 250;

function holderIsAlive(lockDir) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    if (typeof info.pid !== 'number') return false;
    // Signal 0 tests for existence without delivering anything. A different user's
    // process raises EPERM, which still means "the pid exists".
    process.kill(info.pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function withInstallLock(lockDir, fn) {
  const started = Date.now();

  for (;;) {
    try {
      fs.mkdirSync(lockDir, { recursive: false });
      fs.writeFileSync(
        path.join(lockDir, 'owner.json'),
        JSON.stringify({ pid: process.pid, at: new Date().toISOString() }, null, 2),
        'utf8',
      );
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;

      // A failed stat says "no facts here", and two situations arrive at it:
      // released underneath us (the path is gone; the next mkdir succeeds), or
      // the path exists but cannot be stat'd at all — a dangling symlink, a
      // symlink loop. The second has no age and no readable owner, so it cannot
      // be judged, and it does not resolve itself. Retrying it at once therefore
      // never reaches the deadline below and turns the wait into a spin at full
      // CPU that no clock can end: measured on a dangling lock path, 2.97 s of
      // CPU burned in 3 s of wall clock and only `kill -9` stopped it, while the
      // same call on a free path took 2 ms. Falling through to the shared
      // deadline and poll below gives both situations the same timeout, and
      // leaves exactly one way back to the top of the loop.
      let age = null;
      try {
        age = Date.now() - fs.statSync(lockDir).mtimeMs;
      } catch {
        age = null;
      }

      // A holder that died without cleaning up would otherwise wedge every future
      // install. Age alone is not enough to judge that — a genuinely slow install
      // is indistinguishable from a dead one by the clock — so the holder's pid is
      // consulted too, and the lock is only taken over when the pid is gone.
      if (age !== null && age > STALE_MS && !holderIsAlive(lockDir)) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }

      if (Date.now() - started > WAIT_MS) {
        throw new InstallError({
          code: 'INSTALL_LOCK_TIMEOUT',
          message: `Another install has held the lock for over ${Math.round(WAIT_MS / 60000)} minutes`,
          hint: 'Close the other instance of the app and try again.',
        });
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }

  try {
    return await fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}
