// Machine-level instance registry — host side.
//
// The workbench component claims the machine's single-server slot through
// ~/.devanywhere/instance-registry.json before it binds (devanywhere-ui
// docs/instance-registry.md, treaty C1). A component this host spawns exits
// with EXIT_ADOPT_EXISTING when a live equal-or-higher-precedence instance
// already owns the machine; this module reads the registry back so the manager
// can adopt the winner — point the host's facts at it — instead of reading
// "the component died" and rolling back a release that is not broken.
//
// Identity, not pid, is the liveness test: the winner entry carries the
// instanceId its /health echoes, so pid reuse cannot fake aliveness and a
// stranger that happens to answer on the port cannot be adopted.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const EXIT_ADOPT_EXISTING = 3;

const PROBE_TIMEOUT_MS = 800;
const REGISTRY_FILE_NAME = 'instance-registry.json';

export function defaultRegistryPath() {
  const override = process.env.DEVANYWHERE_INSTANCE_REGISTRY?.trim();
  if (override) return path.resolve(override);
  // The registry namespaces machine-level coordination, not state (see
  // desktop/manager/src/instance-registry.js header) — every install mode must
  // resolve the same file, so DEVANYWHERE_HOME is deliberately not the fallback.
  return path.join(os.homedir(), '.devanywhere', REGISTRY_FILE_NAME); // DEVANYWHERE_HOME intentionally unused here
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    return true; // EPERM and friends: exists, just not signalable by us
  }
}

function probeIdentity(entry) {
  return new Promise((resolve) => {
    const request = http.get(
      {
        hostname: '127.0.0.1',
        port: entry.port,
        path: '/health',
        timeout: PROBE_TIMEOUT_MS,
      },
      (response) => {
        let body = '';
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            // The adopted server must be a host-installed component answering
            // with the identity the registry recorded — not merely "some HTTP".
            resolve(
              response.statusCode === 200 &&
                parsed.instanceId === entry.instanceId &&
                parsed.installMode === 'component',
            );
          } catch {
            resolve(false);
          }
        });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
    request.on('error', () => {
      resolve(false);
    });
  });
}

/**
 * The live winning registry entry, or null when nobody owns the machine.
 * Dead pids, identity mismatches, and unreadable registries all read as null —
 * an absent winner turns the caller's adopt path back into the ordinary
 * broken-release error, which is the honest answer when nothing can be shown.
 */
export async function readLiveWinner({ registryPath = defaultRegistryPath() } = {}) {
  let entries;
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    entries = Array.isArray(parsed) ? parsed : [];
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry || typeof entry.pid !== 'number' || typeof entry.port !== 'number') continue;
    if (typeof entry.instanceId !== 'string') continue;
    if (!pidAlive(entry.pid)) continue;
    if (await probeIdentity(entry)) return entry;
  }
  return null;
}
