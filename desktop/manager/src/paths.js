// paths.js — every directory the manager touches, resolved in one place.
//
// The host keeps its own state under the operating system's application-data
// location for this app, and it relocates the *component's* configuration
// directory into a subdirectory of it by exporting an environment variable.
//
// Why relocate at all: the previous generation's namespace is shared with other
// products and with a different component generation — measured on a real
// machine, two unrelated installs were writing the same runtime-state file. Two
// products overwriting each other's facts is not a bug you debug, it is a bug
// you design out.
//
// The relocation variable is exported unconditionally. Until the component
// honours it the variable is simply ignored, so exporting it early is safe and
// means the isolation turns on the moment the component supports it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { InstallError } from './errors.js';

const APP_DIR_NAME = 'DevAnyWhere Desktop';
const COMPONENT_HOME_DIR = 'component-home';
const COMPONENTS_DIR = 'components';
const RUNTIME_STATE_FILE = 'runtime-state.json';
const AUTO_LOGIN_TICKET_FILE = 'auto-login-ticket';

function defaultDataDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', APP_DIR_NAME);
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, APP_DIR_NAME);
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(xdg, APP_DIR_NAME);
}

export function resolvePaths(env = process.env) {
  const dataDir = env.DEVANYWHERE_DATA_DIR || defaultDataDir();
  const componentHome = env.DEVANYWHERE_COMPONENT_HOME || path.join(dataDir, COMPONENT_HOME_DIR);
  return {
    dataDir,
    /** Where the component keeps its own state. Handed over via the env var. */
    componentHome,
    /** Installed component versions, one directory per version. */
    componentsDir: path.join(dataDir, COMPONENTS_DIR),
    /** The host's own record of what is running. Authoritative for the host. */
    runtimeStateFile: path.join(dataDir, RUNTIME_STATE_FILE),
    /**
     * The passwordless ticket the component was started with.
     *
     * It lives beside the component's other facts because its lifetime *is* that
     * component instance's lifetime: the component reads it once, at startup, and
     * a host that minted a different one on the next launch would be holding a
     * ticket the running server has never seen (see `autoLogin.js`). Mode 0600 —
     * it is a credential, even though it only opens a loopback endpoint.
     */
    autoLoginTicketFile: path.join(dataDir, AUTO_LOGIN_TICKET_FILE),
    /** Scratch space for downloads; swept on every start. */
    downloadsDir: path.join(dataDir, 'downloads'),
  };
}

export function ensureDirs(paths) {
  for (const dir of [paths.dataDir, paths.componentsDir, paths.downloadsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * The environment the component is started with.
 *
 * The set below is closed on purpose, and every name in it is read by the
 * component *today*, at a named place. That is the whole rule: a variable the
 * host exports and nobody reads is not a declaration, it is a belief. The
 * previous version of this function exported such a name — a plausible-looking
 * `*_COMPONENT_HOST` variant that the component has never read — so the host
 * "told" the component it was embedded and the component never heard it. The
 * reader lives in the component repository (`server/modules/cli/cli.service.ts`,
 * `server/shared/utils.ts`); the contract table with all four names, their
 * readers and their defaults is docs/env-contract.md.
 *
 *   DEVANYWHERE_HOME          the component's configuration root — the host's
 *                             half of the namespace-isolation contract, and the
 *                             reason the component does not write into the
 *                             previous generation's shared `~/.devanywhere/`
 *   DEVANYWHERE_INSTALL_MODE  how this component was installed, so the fact it
 *                             reports about itself (`/health`, the runtime-state
 *                             marker) is true instead of defaulting to "npm"
 *   DVA_COMPONENT_HOST        "you are running inside this host" — the component
 *                             uses it to answer "who owns updates", and the
 *                             answer must not depend on the network
 *   DVA_NO_UPDATE_CHECK       the host owns activation, and the component's npm
 *                             registry probe is unreachable and stall-prone from
 *                             the network this app is built for
 *   DVA_SUPERVISOR            "who supervises you" — read by the component's
 *                             machine-level instance registry (treaty C1): the
 *                             host-supervised component outranks a CLI workbench,
 *                             so the two can never both serve on one machine
 *
 * The ticket is deliberately NOT set here — it is minted and stored by the
 * component-instance's own owner (`autoLogin.js` `resolveTicket()`, called by the
 * start path that knows whether a component is being started or reused), so this
 * function cannot leak a credential into an unrelated process.
 */
export function componentEnv(paths, base = process.env, opts = {}) {
  // schema v2（X1b-2）：opts.homeEnv 指定注入的配置根变量名。经典组件（workbench）
  // 走四变量先例；engine（homeEnv=P2P_NET_HOME）今天只读两个名字——配置根 +
  // installMode 读回——不变量 8：注入的每个名字都必须有真实读者，多一个都不许。
  if (opts.homeEnv) {
    return {
      ...base,
      [opts.homeEnv]: paths.componentHome,
      DEVANYWHERE_INSTALL_MODE: 'component',
    };
  }
  return {
    ...base,
    DEVANYWHERE_HOME: paths.componentHome,
    DEVANYWHERE_INSTALL_MODE: 'component',
    DVA_COMPONENT_HOST: '1',
    DVA_NO_UPDATE_CHECK: '1',
    DVA_SUPERVISOR: 'host',
  };
}

/** Resolve the directory for one installed component version. */
export function versionDir(paths, version) {
  if (!version || /[/\\]/.test(version)) {
    throw new InstallError({
      code: 'BAD_VERSION',
      message: `Refusing to use a version string containing a path separator: ${version}`,
      hint: 'This is a packaging bug in the manifest, not something you did.',
    });
  }
  return path.join(paths.componentsDir, version);
}
