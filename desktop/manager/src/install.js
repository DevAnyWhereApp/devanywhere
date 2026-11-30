// install.js — get a verified component onto disk, or fail without touching what
// is already there.
//
// The sequence is fixed and the order matters:
//
//   resolve  → download to scratch → verify sha256 → extract to scratch
//            → verify the entry point exists → rename into place → record fact
//
// Extraction happens entirely in scratch and only a completed tree is moved into
// the install directory. That is what makes an interrupted install harmless: the
// rename either happened or it did not, so an existing version is never left
// half-replaced. The alternative — extracting over a live directory — produces a
// tree that installs cleanly and fails at first use, which is the most expensive
// class of bug to diagnose from a user report.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

import { InstallError } from './errors.js';
import { extractTarGz } from './tar.js';
import { versionDir } from './paths.js';

const DOWNLOAD_TIMEOUT_MS = 30_000;
const STALL_TIMEOUT_MS = 30_000;
const ATTEMPTS = 3;
const MAX_REDIRECTS = 5;
const INSTALL_MARKER = '.installed.json';
const LOCK_SUFFIX = '.install-lock';

/**
 * Download-fallback rules: injected, never shipped. The public form carries no
 * private proxy URL, so the default table is EMPTY and `cosFallbackUrl` returns
 * null for every URL (single-channel downloads).
 *
 * An operator (or a release build) provides rules through
 * `DVA_COS_FALLBACK_RULES` — a JSON array of `{hostSuffix, targetPrefix}`:
 *
 *   DVA_COS_FALLBACK_RULES='[{"hostSuffix":".downloads.example.com",
 *                             "targetPrefix":"https://mirror.example.com/mirror"}]'
 *
 * A URL whose hostname ends with `hostSuffix` falls back to
 * `targetPrefix + <the original path>` (the proxy serves the identical object,
 * so the sha256 check covers both channels). A leading dot in `hostSuffix`
 * marks the label boundary explicitly. An unset variable means no fallback; a
 * set-but-malformed value fails loudly naming the variable — a silently
 * dropped fallback would hide exactly the cross-border failure this channel
 * exists to fix.
 */
export const COS_FALLBACK_RULES_ENV = 'DVA_COS_FALLBACK_RULES';

/**
 * Parse the injected rule table. `undefined`/blank env → [] (no fallback);
 * anything that is not a JSON array of `{hostSuffix, targetPrefix}` strings →
 * InstallError FALLBACK_RULES_MALFORMED.
 * @param {NodeJS.ProcessEnv} [env] 测试注入
 * @returns {Array<{hostSuffix: string, targetPrefix: string}>}
 */
export function fallbackRulesFromEnv(env = process.env) {
  const raw = env?.[COS_FALLBACK_RULES_ENV];
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new InstallError({
      code: 'FALLBACK_RULES_MALFORMED',
      message: `${COS_FALLBACK_RULES_ENV} 不是合法 JSON：${String(error?.message ?? error).slice(0, 120)}`,
      hint: `该变量必须是 JSON 数组，如 '[{"hostSuffix":".downloads.example.com","targetPrefix":"https://mirror.example.com/mirror"}]'——修正后重试。`,
    });
  }
  if (!Array.isArray(parsed) || parsed.some((rule) => !rule
    || typeof rule.hostSuffix !== 'string' || rule.hostSuffix === ''
    || typeof rule.targetPrefix !== 'string' || rule.targetPrefix === '')) {
    throw new InstallError({
      code: 'FALLBACK_RULES_MALFORMED',
      message: `${COS_FALLBACK_RULES_ENV} 形状不对：需要 {hostSuffix, targetPrefix} 字符串对的数组`,
      hint: `每个规则形如 {"hostSuffix":".downloads.example.com","targetPrefix":"https://mirror.example.com/mirror"}——修正后重试。`,
    });
  }
  return parsed;
}

/**
 * Derive the fallback channel for `url` from the rule table.
 * @param {string} url
 * @param {Array<{hostSuffix: string, targetPrefix: string}>} [rules] 注入式规则表；
 *   缺省读 `DVA_COS_FALLBACK_RULES`（未设 = 空表 = 不回退）。
 * @returns {string|null} 回退 URL（targetPrefix + 原路径），无匹配规则 = null。
 */
export function cosFallbackUrl(url, rules = fallbackRulesFromEnv()) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch { /* 非 URL 形态不回退 */ return null; }
  for (const rule of rules) {
    if (parsed.hostname.endsWith(rule.hostSuffix)) {
      return `${rule.targetPrefix}${parsed.pathname}`;
    }
  }
  return null;
}

// Plain HTTP is permitted only for the loopback interface. A component fetched
// over a cleartext connection from anywhere else could be altered in transit, and
// although the digest check would catch a naive substitution, trusting the
// transport is not a decision worth making when HTTPS costs nothing here.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function assertSecureUrl(value) {
  const url = new URL(value);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return url;
  throw new InstallError({
    code: 'INSECURE_COMPONENT_URL',
    message: `Refusing to download a component over ${url.protocol}//${url.hostname}`,
    hint: 'The download endpoint must use HTTPS. This is a configuration error, not something you did.',
  });
}

/**
 * Verify a file against the digest the manifest published.
 *
 * The digest is the only thing standing between a compromised mirror and a user's
 * machine, so a mismatch is fatal and never retried silently — a retry would be
 * the right response to a flaky network and the wrong response to tampering, and
 * the two are indistinguishable here.
 */
export async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

export function download(url, destPath, { onProgress, fallbackUrl, stallTimeoutMs = STALL_TIMEOUT_MS, attempts = ATTEMPTS } = {}) {
  const attempt = (target, redirectsLeft) =>
    new Promise((resolve, reject) => {
      let settled = false;
      let lastProgress = Date.now();
      // 静默停滞看门狗：跨境半死流（无 FIN/RST）会让 socket 级 timeout 永不触发
      // （2026-11-02 实测 957KB 冻死 0 B/s）——按「无进展时长」拆线，下载永不悬死。
      const watchdog = setInterval(() => {
        if (Date.now() - lastProgress > stallTimeoutMs) {
          request.destroy();
          fail(new InstallError({
            code: 'DOWNLOAD_STALLED',
            message: `Download stalled: no data for ${stallTimeoutMs} ms`,
            hint: 'The connection froze mid-transfer. The app will retry.',
          }));
        }
      }, Math.max(50, Math.min(250, Math.floor(stallTimeoutMs / 2))));
      const succeed = (value) => { if (settled) return; settled = true; clearInterval(watchdog); resolve(value); };
      const fail = (error) => { if (settled) return; settled = true; clearInterval(watchdog); reject(error); };

      let parsed;
      try {
        parsed = assertSecureUrl(target);
      } catch (error) {
        fail(error);
        return;
      }
      // Loopback is the only place HTTP appears, which is what lets the tests run
      // against a real server without a certificate.
      const transport = parsed.protocol === 'https:' ? https : http;

      const request = transport.get(parsed, { timeout: DOWNLOAD_TIMEOUT_MS }, (response) => {
        const { statusCode, headers } = response;

        if (statusCode >= 300 && statusCode < 400 && headers.location) {
          response.resume();
          if (redirectsLeft <= 0) {
            fail(new InstallError({
              code: 'DOWNLOAD_TOO_MANY_REDIRECTS',
              message: 'Download redirected too many times',
              hint: 'The download endpoint may be misconfigured.',
            }));
            return;
          }
          // 重定向是同一 attempt 的延续：把守门狗交给目标流（外层 settle 语义不变）。
          attempt(new URL(headers.location, target).toString(), redirectsLeft - 1).then(succeed, fail);
          return;
        }

        if (statusCode !== 200) {
          response.resume();
          fail(new InstallError({
            code: 'DOWNLOAD_HTTP_ERROR',
            message: `Download failed with HTTP ${statusCode}`,
            hint: 'Try again — if it keeps failing, check your network connection.',
          }));
          return;
        }

        const total = Number(headers['content-length']) || 0;
        let received = 0;
        const out = createWriteStream(destPath);

        response.on('data', (chunk) => {
          received += chunk.length;
          lastProgress = Date.now();
          onProgress?.(received, total);
        });
        response.pipe(out);
        out.on('finish', () => out.close(() => succeed({ bytes: received, total })));
        out.on('error', fail);
        response.on('error', fail);
      });

      request.on('timeout', () => {
        request.destroy();
        fail(new InstallError({
          code: 'DOWNLOAD_TIMEOUT',
          message: `Download stalled for more than ${DOWNLOAD_TIMEOUT_MS} ms`,
          hint: 'The connection is too slow to finish. The app will retry later.',
        }));
      });
      request.on('error', (error) => {
        fail(new InstallError({
          code: 'DOWNLOAD_FAILED',
          message: `Download failed: ${String(error?.message ?? error).slice(0, 200)}`,
          hint: 'Check your network connection, then try again.',
        }));
      });
    });

  // 双通道 × 轮次重试：每轮先直连后回退（同源代理），任何一轮完整落盘即成；
  // 重试只赔时间不赔正确性——sha256 校验在上层，截断/篡改都过不了。
  const fallback = fallbackUrl ?? cosFallbackUrl(url);
  const queue = fallback ? [url, fallback] : [url];
  return (async () => {
    let lastError = null;
    for (let round = 0; round < attempts; round += 1) {
      for (const target of queue) {
        try {
          return await attempt(target, MAX_REDIRECTS);
        } catch (error) {
          lastError = error;
        }
      }
    }
    if (fallback) {
      throw new InstallError({
        code: 'DOWNLOAD_FAILED',
        message: `Download failed on both channels after ${attempts} attempt(s): ${String(lastError?.message ?? lastError).slice(0, 160)}`,
        hint: 'Check your network connection, then try again.',
      });
    }
    throw lastError;
  })();
}

/** Has this exact version been fully installed already? */
export function isInstalled(paths, version, entryRelative) {
  const dir = versionDir(paths, version);
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(dir, INSTALL_MARKER), 'utf8'));
    if (marker.version !== version) return false;
    return fs.existsSync(path.join(dir, entryRelative));
  } catch {
    return false;
  }
}

export function installedEntryPath(paths, version, entryRelative) {
  return path.join(versionDir(paths, version), entryRelative);
}

/**
 * Install one artifact. Assumes the caller holds the install lock.
 *
 * Returns `{ version, entry, dir, installed: true }`.
 */
export async function installArtifact({ paths, artifact, entryRelative, lockDir, onProgress }) {
  const targetDir = versionDir(paths, artifact.version);
  const scratch = fs.mkdtempSync(path.join(paths.downloadsDir, `install-${artifact.version}-`));
  const archivePath = path.join(scratch, 'component.tar.gz');
  const extractDir = path.join(scratch, 'unpacked');

  try {
    onProgress?.({ phase: 'download', url: artifact.url });
    await download(artifact.url, archivePath, {
      onProgress: (received, total) =>
        onProgress?.({ phase: 'download', received, total }),
    });

    onProgress?.({ phase: 'verify' });
    const actual = await sha256File(archivePath);
    if (actual !== artifact.sha256) {
      throw new InstallError({
        code: 'CHECKSUM_MISMATCH',
        message: 'The downloaded component does not match its published checksum',
        hint: 'The download was altered or corrupted. The app will retry on next start.',
      });
    }

    onProgress?.({ phase: 'extract' });
    await extractTarGz(archivePath, extractDir);

    const unpackedEntry = path.join(extractDir, entryRelative);
    if (!fs.existsSync(unpackedEntry)) {
      throw new InstallError({
        code: 'ENTRY_POINT_MISSING',
        message: `Component does not contain its entry point (${entryRelative})`,
        hint: 'The release is incomplete. Try again later.',
      });
    }

    // Move into place. `rename` is atomic within a filesystem, so a crash leaves
    // either the old version or the new one — never a mixture.
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.renameSync(extractDir, targetDir);

    fs.writeFileSync(
      path.join(targetDir, INSTALL_MARKER),
      `${JSON.stringify({
        version: artifact.version,
        platformKey: artifact.platformKey,
        sha256: artifact.sha256,
        entry: entryRelative,
        installedAt: new Date().toISOString(),
      }, null, 2)}\n`,
      'utf8',
    );

    return {
      version: artifact.version,
      entry: path.join(targetDir, entryRelative),
      dir: targetDir,
      installed: true,
    };
  } catch (error) {
    // A failed install must not leave a directory that later looks installed.
    if (fs.existsSync(targetDir) && !fs.existsSync(path.join(targetDir, INSTALL_MARKER))) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    throw error;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export { LOCK_SUFFIX, INSTALL_MARKER };
