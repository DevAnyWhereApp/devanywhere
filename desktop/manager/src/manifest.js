// manifest.js — read the component manifest and pick the artifact for this machine.
//
// The manifest is the one thing both sides agree on, so it is parsed defensively:
// a manifest that cannot be read produces a named error, never a half-installed
// component. The shape is fixed by the publisher (`runtime-profile.json` on the
// component side); the rules that matter here are:
//
//   - an artifact missing `key` or `sha256` is treated as ABSENT, not as usable.
//     A missing digest is not "skip verification", it is "do not install".
//   - `minAppVersion` is a floor the host enforces BEFORE downloading, so a
//     component built against a newer contract cannot be pulled by an older app.
//     A floor that is too high makes the component invisible rather than broken,
//     which is the failure mode worth preferring.
//   - the platform key is `<mac|win|linux>-<arm64|x64>`.
import https from 'node:https';

import { InstallError } from './errors.js';
import { cosFallbackUrl } from './install.js';

const MANIFEST_SCHEMA = 1;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_MANIFEST_BYTES = 1 << 20; // a manifest is small; anything larger is wrong

/** The key this machine is addressed by, in the manifest's vocabulary. */
export function platformKey(platform = process.platform, arch = process.arch) {
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : 'linux';
  const cpu = arch === 'arm64' ? 'arm64' : 'x64';
  return `${os}-${cpu}`;
}

/** Compare two dotted numeric versions. Returns -1, 0 or 1. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const pb = String(b).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const left = pa[i] ?? 0;
    const right = pb[i] ?? 0;
    if (left > right) return 1;
    if (left < right) return -1;
  }
  return 0;
}

function fetchText(url, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { timeout: FETCH_TIMEOUT_MS }, (response) => {
      const { statusCode, headers } = response;

      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        response.resume();
        if (redirectsLeft <= 0) {
          reject(new InstallError({
            code: 'MANIFEST_TOO_MANY_REDIRECTS',
            message: `Manifest redirected more than ${MAX_REDIRECTS} times`,
            hint: 'The download endpoint may be misconfigured.',
          }));
          return;
        }
        resolve(fetchText(new URL(headers.location, url).toString(), redirectsLeft - 1));
        return;
      }

      if (statusCode !== 200) {
        response.resume();
        reject(new InstallError({
          code: 'MANIFEST_HTTP_ERROR',
          message: `Manifest request returned HTTP ${statusCode}`,
          hint: 'Check your network connection, then try again.',
        }));
        return;
      }

      let body = '';
      let bytes = 0;
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_MANIFEST_BYTES) {
          response.destroy();
          reject(new InstallError({
            code: 'MANIFEST_TOO_LARGE',
            message: 'Manifest is implausibly large',
            hint: 'The download endpoint may be serving the wrong document.',
          }));
          return;
        }
        body += chunk;
      });
      response.on('end', () => resolve(body));
      response.on('error', reject);
    });

    request.on('timeout', () => {
      request.destroy();
      reject(new InstallError({
        code: 'MANIFEST_TIMEOUT',
        message: `Manifest request timed out after ${FETCH_TIMEOUT_MS} ms`,
        hint: 'The network is slow or unreachable. The app will retry.',
      }));
    });
    request.on('error', (error) => {
      reject(new InstallError({
        code: 'MANIFEST_UNREACHABLE',
        message: `Could not reach the manifest: ${String(error?.message ?? error).slice(0, 200)}`,
        hint: 'Check your network connection, then try again.',
      }));
    });
  });
}

/**
 * Fetch and resolve. Returns the artifact for this machine plus the component
 * version it belongs to.
 */
export async function resolveArtifact({
  manifestUrl,
  appVersion,
  platform = process.platform,
  arch = process.arch,
  componentName = 'workbench',
  fetch = fetchText,
}) {
  if (!manifestUrl) {
    // 公开形态：runtime-profile.json 的 manifestUrl 是占位空串，真实地址由环境
    // 注入（DVA_COMPONENT_MANIFEST_URL_<NAME>，见 components.js）。缺失必须响亮
    // ——把组件名拼进变量名，让人话错直接给出注入方法。
    throw new InstallError({
      code: 'NO_MANIFEST_URL',
      message: `No component manifest URL is configured for "${componentName}" (set DVA_COMPONENT_MANIFEST_URL_${String(componentName).toUpperCase()})`,
      hint: `Inject the component's manifest URL: DVA_COMPONENT_MANIFEST_URL_${String(componentName).toUpperCase()}=<manifest.json HTTPS URL> (or a non-empty manifestUrl in runtime-profile.json), then retry.`,
    });
  }

  let body;
  try {
    // 双通道（CLI 0.3.9 同款）：直连失败回退注入式规则表派生的同源代理
    // （DVA_COS_FALLBACK_RULES，见 install.js cosFallbackUrl；缺省空表=不回退）
    // ——跨境机器拿不到主通道时清单链不该死在起点。
    body = await (async () => {
      try {
        return await fetch(manifestUrl);
      } catch (error) {
        const fallback = cosFallbackUrl(manifestUrl);
        if (!fallback) throw error;
        try {
          return await fetch(fallback);
        } catch {
          throw error;
        }
      }
    })();
  } catch (error) {
    if (error instanceof InstallError) throw error;
    throw new InstallError({
      code: 'MANIFEST_UNREACHABLE',
      message: `Could not reach the manifest: ${String(error?.message ?? error).slice(0, 200)}`,
      hint: 'Check your network connection, then try again.',
    });
  }
  let manifest;
  try {
    manifest = JSON.parse(body);
  } catch (error) {
    throw new InstallError({
      code: 'MANIFEST_MALFORMED',
      message: `Manifest is not valid JSON: ${String(error?.message ?? error).slice(0, 200)}`,
      hint: 'The download endpoint may be serving the wrong document.',
    });
  }

  if (manifest?.schema !== MANIFEST_SCHEMA) {
    throw new InstallError({
      code: 'MANIFEST_SCHEMA_UNSUPPORTED',
      message: `Manifest schema ${manifest?.schema} is not supported (expected ${MANIFEST_SCHEMA})`,
      hint: 'This app version is too old for that component. Update the app.',
    });
  }

  const component = manifest?.components?.[componentName];
  if (!component) {
    throw new InstallError({
      code: 'MANIFEST_COMPONENT_MISSING',
      message: `Manifest does not list a "${componentName}" component`,
      hint: 'The release may be incomplete. Try again later.',
    });
  }

  const key = platformKey(platform, arch);
  const artifact = component.artifacts?.[key];

  // Absent, not "usable without a digest": installing unverified bytes would
  // defeat the whole point of publishing a digest at all.
  if (!artifact?.key || !artifact?.sha256) {
    throw new InstallError({
      code: 'NO_ARTIFACT_FOR_PLATFORM',
      message: `No ${componentName} build is published for ${key}`,
      hint: 'This platform is not supported by the current release yet.',
    });
  }

  if (artifact.minAppVersion && compareVersions(appVersion, artifact.minAppVersion) < 0) {
    throw new InstallError({
      code: 'COMPONENT_REQUIRES_NEWER_APP',
      message: `Component ${component.version} needs app ${artifact.minAppVersion} or newer (this app is ${appVersion})`,
      hint: 'Update the app to receive this component.',
    });
  }

  return {
    version: String(component.version),
    platformKey: key,
    url: String(new URL(artifact.key, manifestUrl)),
    sha256: String(artifact.sha256).toLowerCase(),
    size: Number(artifact.size) || null,
    minAppVersion: artifact.minAppVersion ?? null,
  };
}
