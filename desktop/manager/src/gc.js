// gc.js — keep the installed versions that matter, delete the rest.
//
// Why this is not "delete everything except the newest": the newest version is
// often the one that has not proven itself yet. The rule that matters is that an
// upgrade must never be able to destroy the thing that is currently working, so
// the retention set is:
//
//   the running version + the previous version (the rollback target) + the newest
//
// and pruning happens only AFTER a new version has answered its health check —
// never before. A failed upgrade therefore leaves the previous version intact and
// still on disk, which is what makes automatic rollback possible at all.
//
// On Windows a directory in use cannot be deleted. Deleting it is not attempted:
// it is renamed to a tombstone and swept on a later start, because a rename is not
// blocked by an open handle the way an unlink is.
import fs from 'node:fs';
import path from 'node:path';

import { INSTALL_MARKER } from './install.js';
import { compareVersions } from './manifest.js';

const TOMBSTONE_PREFIX = '.trash-';

/** Every fully-installed version, newest first. */
export function listInstalled(paths) {
  let entries;
  try {
    entries = fs.readdirSync(paths.componentsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const versions = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(paths.componentsDir, entry.name);
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dir, INSTALL_MARKER), 'utf8'));
      if (marker.version !== entry.name) continue; // half-written; not installed
      fs.accessSync(path.join(dir, marker.entry));
      versions.push({ version: entry.name, dir, marker });
    } catch {
      continue;
    }
  }

  return versions.sort((a, b) => compareVersions(b.version, a.version));
}

/** The version to fall back to when the newest one fails. */
export function rollbackCandidate(paths, excludeVersion = null) {
  return listInstalled(paths).find((item) => item.version !== excludeVersion) ?? null;
}

function tombstone(dir) {
  const name = `${TOMBSTONE_PREFIX}${Date.now()}-${path.basename(dir)}`;
  const target = path.join(path.dirname(dir), name);
  try {
    fs.renameSync(dir, target);
    return target;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    // A locked directory on Windows, or a permission problem. Leave it: failing to
    // reclaim disk must never fail a start.
    console.error(`[manager] could not retire ${dir}: ${error?.code ?? error?.message}`);
    return null;
  }
}

/** Remove tombstones left by earlier runs, and stale scratch directories. */
export function sweep(paths) {
  let removed = 0;
  try {
    for (const entry of fs.readdirSync(paths.componentsDir)) {
      if (!entry.startsWith(TOMBSTONE_PREFIX)) continue;
      try {
        fs.rmSync(path.join(paths.componentsDir, entry), { recursive: true, force: true });
        removed += 1;
      } catch {
        // Still locked; try again next start.
      }
    }
  } catch {
    // No components dir yet.
  }

  try {
    for (const entry of fs.readdirSync(paths.downloadsDir)) {
      const full = path.join(paths.downloadsDir, entry);
      const age = Date.now() - fs.statSync(full).mtimeMs;
      if (age > 24 * 60 * 60 * 1000) {
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    }
  } catch {
    // No downloads dir yet.
  }

  return { removed };
}

/**
 * Keep the running version, the previous version and the newest; retire the rest.
 * Returns what was kept and what was retired, so the caller can log a fact rather
 * than a guess.
 */
export function collect(paths, { keepVersions = [], keepCount = 3 } = {}) {
  const installed = listInstalled(paths);
  const keep = new Set(keepVersions.filter(Boolean));
  const retired = [];

  // The newest entries fill the remaining slots after the explicit keep-set.
  for (const item of installed) {
    if (keep.size >= keepCount) break;
    keep.add(item.version);
  }

  for (const item of installed) {
    if (keep.has(item.version)) continue;
    if (tombstone(item.dir)) retired.push(item.version);
  }

  return { kept: [...keep], retired, installedBefore: installed.map((i) => i.version) };
}
