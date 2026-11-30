// update.js — decide whether a newer component exists, and act on it.
//
// The boundary this file implements, decided after measuring what the component
// actually does (devanywhere-ui#14):
//
//   The component DECIDES; the host EXECUTES.
//
// A component running standalone (installed globally, run from a terminal) updates
// itself through its own package manager — that is correct and stays there. A
// component running *inside this app* is not a product of its own: it was placed
// here by the host, in a directory the host owns, started with a runtime the host
// ships. The component's own updater cannot work here even in principle — there is
// no package manager in the app's PATH, and the registry is unreachable from the
// network this app targets.
//
// So the host owns activation and the component owns identification. The host
// learns that a newer version exists by reading the same manifest it installs
// from, and never asks the component to fetch anything.
import fs from 'node:fs';
import path from 'node:path';

import { asInstallError, InstallError } from './errors.js';
import { compareVersions } from './manifest.js';
import { installedEntryPath, isInstalled } from './install.js';
import { listInstalled } from './gc.js';

const UPDATE_CHECK_FILE = 'last-update-check.json';
const MIN_INTERVAL_MS = 6 * 60 * 60 * 1000; // six hours between manifest reads

function checkStateFile(paths) {
  return path.join(paths.dataDir, UPDATE_CHECK_FILE);
}

function readLastCheck(paths) {
  try {
    return JSON.parse(fs.readFileSync(checkStateFile(paths), 'utf8'));
  } catch {
    return null;
  }
}

function writeLastCheck(paths, record) {
  fs.writeFileSync(checkStateFile(paths), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

/**
 * Decide whether to look for a new version.
 *
 * Rate-limited on purpose: the manifest is small and cached at the edge, but a
 * resident app that polls on every start turns a slow network into a slow launch
 * for no benefit. An explicit user action bypasses the limit.
 */
export function shouldCheck(paths, { force = false, now = Date.now() } = {}) {
  if (force) return true;
  const last = readLastCheck(paths);
  if (!last?.checkedAt) return true;
  return now - Date.parse(last.checkedAt) > MIN_INTERVAL_MS;
}

/**
 * Download and install a newer component, activating it only after it answers.
 *
 * `ticket` is carried into the replacement's environment: a restarted component
 * that does not receive the passwordless ticket would leave the workbench logged
 * out after an update — the same failure as never injecting it at all. It is
 * carried into a *rollback* for the same reason: the restored version is a new
 * process too, and it has to be startable again for the user to log in.
 *
 * Returns a discriminated result rather than throwing for the ordinary outcomes,
 * because "no update" and "an update failed but the old one still works" are both
 * normal states for a resident background process — an exception would push
 * callers into try/catch for control flow and lose the distinction.
 *
 * The outcomes, and what the caller may assume from each:
 *
 *   no-artifact / up-to-date / already-installed  nothing was changed
 *   install-failed                                nothing was changed; the running
 *                                                 version was never stopped
 *   activated                                     the new version is what is running
 *   rolled-back                                   the new version was stopped, did
 *                                                 not come up, and the previous one
 *                                                 is running again (`version`, `url`)
 *                                                 — `error` still names the failure
 *   activation-failed                             nothing is running: no earlier
 *                                                 version was installed, or it
 *                                                 could not be started either
 *                                                 (`rollbackError`)
 */
export async function applyUpdate({ paths, artifact, entryRelative, runningVersion, resolveArtifact, installArtifact, lockDir, startComponent, stopComponent, ticket, onLog }) {
  const record = { checkedAt: new Date().toISOString(), target: artifact?.version ?? null };

  if (!artifact?.version) {
    writeLastCheck(paths, { ...record, outcome: 'no-artifact' });
    return { outcome: 'no-artifact' };
  }

  if (runningVersion && compareVersions(artifact.version, runningVersion) <= 0) {
    writeLastCheck(paths, { ...record, outcome: 'up-to-date', runningVersion });
    return { outcome: 'up-to-date', version: runningVersion };
  }

  if (isInstalled(paths, artifact.version, entryRelative)) {
    writeLastCheck(paths, { ...record, outcome: 'already-installed', version: artifact.version });
    return { outcome: 'already-installed', version: artifact.version };
  }

  onLog?.(`Installing component ${artifact.version}…`);
  try {
    await installArtifact({ paths, artifact, entryRelative, lockDir, onProgress: (event) => onLog?.(`  ${event.phase}`) });
  } catch (error) {
    const installError = asInstallError(error, 'UPDATE_INSTALL_FAILED');
    writeLastCheck(paths, { ...record, outcome: 'install-failed', code: installError.code });
    // The running version is untouched: installation happens in scratch and only a
    // completed tree is moved into place. Reporting the failure without disturbing
    // the working install is the whole reason that ordering exists.
    return { outcome: 'install-failed', error: installError.toFact().error };
  }

  // Activate: stop the old process, start the new one, and require it to answer.
  //
  // An activation failure does not end the sequence. The previous version is still
  // on disk by construction — installation happens in scratch and GC runs only
  // after a version has answered — so the host brings it back up rather than
  // leaving the user with no workbench at all. "Report the failure and stop" is the
  // behaviour this function used to have, and it left a machine whose newest
  // component was broken with nothing running until the next launch.
  //
  // What it must never do while recovering: report the new version as activated,
  // or lose the reason it failed. Both facts come back in the same result.
  onLog?.(`Activating component ${artifact.version}…`);
  try {
    const wasRunning = Boolean(runningVersion);
    if (wasRunning) await stopComponent(paths);
    const started = await startComponent({
      version: artifact.version,
      entryRelative,
      preferredPort: undefined,
      ticket,
      onLog,
    });
    writeLastCheck(paths, { ...record, outcome: 'activated', version: artifact.version });
    return { outcome: 'activated', version: artifact.version, url: started.url };
  } catch (error) {
    const activationError = asInstallError(error, 'UPDATE_ACTIVATION_FAILED');
    const fallback = rollbackTargetFor(paths, artifact.version, entryRelative);
    onLog?.(
      `Component ${artifact.version} did not start (${activationError.code}); ` +
        (fallback ? `restoring ${fallback.version}.` : 'no earlier version is installed to restore.'),
    );

    if (fallback) {
      try {
        const restored = await startComponent({
          version: fallback.version,
          entryRelative,
          preferredPort: undefined,
          ticket,
          onLog,
        });
        writeLastCheck(paths, {
          ...record,
          outcome: 'rolled-back',
          version: fallback.version,
          code: activationError.code,
        });
        return {
          outcome: 'rolled-back',
          version: fallback.version,
          url: restored.url,
          failedVersion: artifact.version,
          // The cause of the update travels with the fact that says the old
          // version is back: a rollback that hides why it happened is how a
          // broken release stays broken without anyone noticing.
          error: activationError.toFact().error,
          fallback,
        };
      } catch (rollbackError) {
        const rollbackFact = asInstallError(rollbackError, 'UPDATE_ROLLBACK_FAILED');
        writeLastCheck(paths, {
          ...record,
          outcome: 'activation-failed',
          code: activationError.code,
          rollbackCode: rollbackFact.code,
        });
        return {
          outcome: 'activation-failed',
          error: activationError.toFact().error,
          fallback,
          rollbackError: rollbackFact.toFact().error,
        };
      }
    }

    writeLastCheck(paths, { ...record, outcome: 'activation-failed', code: activationError.code });
    return { outcome: 'activation-failed', error: activationError.toFact().error, fallback: null };
  }
}

/**
 * The version to return to after a bad activation.
 *
 * Chosen from what is *installed*, not from what is recorded as running — the
 * running record points at the version that just failed.
 */
export function rollbackTargetFor(paths, failedVersion, entryRelative) {
  const candidate = listInstalled(paths).find(
    (item) => item.version !== failedVersion && fs.existsSync(installedEntryPath(paths, item.version, entryRelative)),
  );
  return candidate ? { version: candidate.version, entry: installedEntryPath(paths, candidate.version, entryRelative) } : null;
}

/** Refuse to compare a version we cannot parse, rather than guessing. */
export function parseVersionOrNull(value) {
  return /^\d+\.\d+/.test(String(value ?? '')) ? String(value) : null;
}

export { MIN_INTERVAL_MS, UPDATE_CHECK_FILE };
