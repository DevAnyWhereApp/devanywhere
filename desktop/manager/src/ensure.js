// ensure.js — resolve the wanted component version and get it onto disk — or,
// when the network cannot finish the job, degrade to the version already
// installed ("先活后新"): a resident host brings up the old component and takes
// the update later; only a machine with nothing installed stays down, loudly.
//
// Extracted from index.js so the degrade contract is testable without running
// the manager entry point.
import path from 'node:path';

import { resolveArtifact } from './manifest.js';
import { installArtifact, isInstalled, installedEntryPath, LOCK_SUFFIX } from './install.js';
import { withInstallLock } from './lock.js';
import { findRunning } from './lifecycle.js';
import { rollbackCandidate } from './gc.js';

const RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 先活后新的降级出口（解析失败与安装失败共用）：有已装版就带它出工，
 * fact 带 degraded/wanted 让宿主人话提示「稍后自动更新」；没有地板才抛。
 */
function degradedEnsure(paths, { wanted, error, onLog, reason }) {
  const prev = rollbackCandidate(paths);
  if (!prev) return null;
  onLog?.(`  ${reason}；先用已装 ${prev.version}，稍后自动更新`);
  return {
    ok: true,
    command: 'ensure',
    degraded: true,
    installed: true,
    downloaded: false,
    version: prev.version,
    entry: path.join(prev.dir, prev.marker.entry),
    wanted,
    error: { code: error?.code ?? 'RESOLVE_FAILED', message: String(error?.message ?? error).slice(0, 200) },
    running: null,
  };
}

export async function ensureComponent({ paths, conf, appVersion, onLog, fetch, platform, arch, retryDelaysMs = RETRY_DELAYS_MS }) {
  // 重试窗覆盖启动竞态：登录项在 DNS 就绪前拉起（2026-11-03 重启实录
  // getaddrinfo ENOTFOUND）——瞬态失败退避重试；仍不可达则降级起已装版。
  let artifact = null;
  let resolveError = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      artifact = await resolveArtifact({
        manifestUrl: conf.componentManifestUrl,
        appVersion,
        platform,
        arch,
        componentName: conf.componentName,
        ...(fetch ? { fetch } : {}),
      });
      break;
    } catch (error) {
      resolveError = error;
      if (attempt < retryDelaysMs.length) await sleep(retryDelaysMs[attempt]);
    }
  }
  if (!artifact) {
    const degraded = degradedEnsure(paths, {
      wanted: null,
      error: resolveError,
      onLog,
      reason: `清单不可达（${resolveError?.code ?? 'RESOLVE_FAILED'}）`,
    });
    if (degraded) return degraded;
    throw resolveError;
  }

  if (isInstalled(paths, artifact.version, conf.entry)) {
    const running = await findRunning(paths);
    return {
      ok: true,
      command: 'ensure',
      installed: true,
      downloaded: false,
      version: artifact.version,
      entry: installedEntryPath(paths, artifact.version, conf.entry),
      running: running ? { url: running.url, version: running.version, reused: true } : null,
    };
  }

  const lockDir = path.join(paths.componentsDir, `${artifact.version}${LOCK_SUFFIX}`);
  try {
    await withInstallLock(lockDir, async () => {
      // Re-check under the lock: another process may have finished while we waited.
      if (isInstalled(paths, artifact.version, conf.entry)) return;
      await installArtifact({ paths, artifact, entryRelative: conf.entry, lockDir, onProgress: (event) => onLog?.(`  ${event.phase}`) });
    });
  } catch (error) {
    // 先活后新：拿不到新版就先用已装版——常驻宿主不该因一次网络失败就全灭。
    const degraded = degradedEnsure(paths, {
      wanted: artifact.version,
      error,
      onLog,
      reason: `无法获取 ${artifact.version}`,
    });
    if (degraded) return degraded;
    throw error;
  }

  return {
    ok: true,
    command: 'ensure',
    installed: true,
    downloaded: true,
    version: artifact.version,
    entry: installedEntryPath(paths, artifact.version, conf.entry),
    running: null,
  };
}
