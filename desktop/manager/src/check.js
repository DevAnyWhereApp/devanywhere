// check.js — "is a newer component published?", answered without changing anything.
//
// The host already had an `update` command, which installs. What a settings page
// needs first is the *question*: reading the manifest, comparing versions, and
// saying what it found — with no download, no install, and no process started.
// Keeping the two separate is what stops "check now" from being a euphemism for
// "upgrade now" on a user's machine.
//
// The answer distinguishes three states, and the third one is why this returns a
// value instead of a boolean:
//
//   available    the manifest advertises something newer than what is installed
//   up-to-date   it does not
//   unknown      the manifest could not be read, so *nobody knows*
//
// Collapsing `unknown` into `up-to-date` is the failure this shape exists to
// prevent: it is silent, and it tells the user their working install is current
// when the truth is that the host never managed to ask.
import { asInstallError } from './errors.js';
import { listInstalled } from './gc.js';
import { findRunning } from './lifecycle.js';
import { compareVersions, resolveArtifact } from './manifest.js';

/**
 * Compares what is installed (or running) against what the channel advertises.
 *
 * `resolveArtifactFn` is injectable so the three outcomes can be tested without a
 * network. The installed/running lookup is not: it is the host's own disk state,
 * and a test that faked it would no longer be testing the rule that the *running*
 * version wins over the newest installed one.
 */
export async function checkForUpdate({
  paths,
  conf,
  appVersion,
  resolveArtifactFn = resolveArtifact,
}) {
  const running = await findRunning(paths);
  const installedVersions = listInstalled(paths).map((item) => item.version);
  // The running component is the truth about "what the user is on"; a merely
  // installed newer version is not running yet, and reporting it as current would
  // hide an update that is one restart away.
  const currentVersion = running?.version ?? installedVersions[0] ?? null;

  const base = {
    ok: true,
    command: 'check',
    component: conf.componentName,
    currentVersion,
    runningVersion: running?.version ?? null,
    installedVersions,
  };

  let artifact;
  try {
    artifact = await resolveArtifactFn({
      manifestUrl: conf.componentManifestUrl,
      appVersion,
      componentName: conf.componentName,
    });
  } catch (error) {
    const fact = asInstallError(error, 'CHECK_FAILED').toFact();
    return { ...base, outcome: 'unknown', availableVersion: null, reason: fact.error };
  }

  const isNewer = currentVersion ? compareVersions(artifact.version, currentVersion) > 0 : true;
  return {
    ...base,
    outcome: isNewer ? 'available' : 'up-to-date',
    availableVersion: artifact.version,
    minAppVersion: artifact.minAppVersion ?? null,
    // Reported so a caller can tell "the channel offers what I already have
    // installed but am not running" from a genuinely new download.
    alreadyInstalled: installedVersions.includes(artifact.version),
  };
}
