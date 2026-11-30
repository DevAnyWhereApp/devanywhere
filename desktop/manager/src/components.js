// components.js — which components this host manages, and the paths each one owns.
//
// The host is an operating system, not an app: `runtime-profile.json` carries a
// *list* of components, each with its own manifest, entry point, port and state.
// The first shape of the manager assumed exactly one component called "workbench"
// and hard-coded its directories; a second component cannot share them — two
// programs writing one fact file is the namespace collision this host has already
// paid for once, and the fix was an environment variable.
//
// The default component keeps the paths it has always had, and that is deliberate:
// its component home holds the user's login database, so renaming it to make the
// layout prettier would log every existing user out and buy nothing. This is the
// same rule the component side states for its own defaults — an unset variable
// reproduces historical behavior — and it is why the rule lives here, in one
// function, instead of being spread across the command implementations.
//
// Layout:
//
//   default component   <dataDir>/components/<version>/           (installs)
//                       <dataDir>/component-home/                 (its state root)
//                       <dataDir>/runtime-state.json              (host's facts)
//                       <dataDir>/auto-login-ticket
//   other components    <dataDir>/components/<name>/<version>/
//                       <dataDir>/component-home/<name>/
//                       <dataDir>/<name>-runtime-state.json
//                       <dataDir>/<name>-auto-login-ticket
import fs from 'node:fs';
import path from 'node:path';

import { InstallError } from './errors.js';

const DEFAULT_ENTRY = 'dist-server/server/index.js';
const DEFAULT_PORT = 19527;
const DEFAULT_KEEP_VERSIONS = 3;

/**
 * 组件清单地址的环境注入变量名（公开形态 runtime-profile.json 的 manifestUrl 是
 * 占位空串——仓内不带生产下载镜像地址；地址由环境按组件注入）。
 * @param {string} name 组件名（大写后拼进变量名）
 * @returns {string} 如 DVA_COMPONENT_MANIFEST_URL_WORKBENCH
 */
export function componentManifestUrlEnvName(name) {
  return `DVA_COMPONENT_MANIFEST_URL_${String(name).toUpperCase()}`;
}

/**
 * 组件清单地址的解析：profile 值优先；为空（公开形态的缺省）时读环境注入
 * `componentManifestUrlEnvName(name)`。两者皆缺 → 空串，由 resolveArtifact 以
 * NO_MANIFEST_URL 人话错显形（缺失=响亮，绝不静默流 undefined）。
 */
function resolveManifestUrl(entry, name, env = process.env) {
  const fromProfile = typeof entry?.manifestUrl === 'string' ? entry.manifestUrl.trim() : '';
  if (fromProfile !== '') return fromProfile;
  const fromEnv = env?.[componentManifestUrlEnvName(name)];
  return typeof fromEnv === 'string' ? fromEnv.trim() : '';
}

/**
 * A component name that looks like a version would be indistinguishable from the
 * default component's installed versions: they share one directory
 * (`<dataDir>/components/`), so `<name>/` and `<version>/` cannot both be true for
 * the same string.
 */
const VERSION_LIKE_NAME = /^\d+\.\d+/;

/** A component name is used as a directory name, so it has to be one. */
function assertUsableName(name) {
  if (!name || /[/\\]/.test(name) || name === '.' || name === '..') {
    throw new InstallError({
      code: 'BAD_COMPONENT_NAME',
      message: `Refusing to use a component name that is not a plain directory name: ${String(name)}`,
      hint: 'Check the --component value, and the runtime profile this build ships.',
    });
  }
  if (VERSION_LIKE_NAME.test(name)) {
    throw new InstallError({
      code: 'VERSION_LIKE_COMPONENT_NAME',
      message: `Refusing to name a component "${name}": it reads as a version, and versions live in the same directory`,
      hint: 'Give the component a name, not a number.',
    });
  }
  return name;
}

/**
 * Reads and validates the runtime profile.
 *
 * Consumers: the manager's entry point (`index.js`). Tests call it with a
 * temporary profile so the shipped file is never what a test asserts against.
 */
export function readComponentProfile(profilePath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  } catch (error) {
    throw new InstallError({
      code: 'PROFILE_MISSING',
      message: `Could not read the runtime profile at ${profilePath}: ${String(error?.message ?? error).slice(0, 160)}`,
      hint: 'This build is incomplete. Reinstall the app.',
    });
  }

  const declared = Array.isArray(raw?.components) ? raw.components : [];
  if (declared.length === 0) {
    throw new InstallError({
      code: 'PROFILE_NO_COMPONENTS',
      message: `The runtime profile at ${profilePath} does not declare any components`,
      hint: 'This build is incomplete. Reinstall the app.',
    });
  }

  const seen = new Set();
  const components = declared.map((entry) => {
    const name = assertUsableName(String(entry?.name ?? ''));
    if (seen.has(name)) {
      throw new InstallError({
        code: 'DUPLICATE_COMPONENT',
        message: `The runtime profile lists "${name}" twice`,
        hint: 'This is a packaging bug in the runtime profile, not something you did.',
      });
    }
    seen.add(name);
    // schema v2（X1b-2）：args（可选字符串数组，缺省 []）与 pinnedPorts（可选正整数
    // 数组，缺省 null）。pinnedPorts 组件的端口是契约钉死的，不参与协商/偏移，
    // 因此 preferredPort 为 null；经典组件维持 preferredPort 先例。
    const args = entry?.args ?? [];
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
      throw new InstallError({
        code: 'PROFILE_BAD_ARGS',
        message: `Component "${name}" has a malformed args (must be a list of strings)`,
        hint: 'This is a packaging bug in the runtime profile, not something you did.',
      });
    }
    let pinnedPorts = null;
    if (entry?.pinnedPorts !== undefined) {
      if (!Array.isArray(entry.pinnedPorts) || entry.pinnedPorts.length === 0
        || entry.pinnedPorts.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) {
        throw new InstallError({
          code: 'PROFILE_BAD_PINNED_PORTS',
          message: `Component "${name}" has malformed pinnedPorts (must be a non-empty list of port numbers)`,
          hint: 'This is a packaging bug in the runtime profile, not something you did.',
        });
      }
      pinnedPorts = entry.pinnedPorts;
    }
    return {
      name,
      isDefault: Boolean(entry?.default),
      entry: String(entry?.entry ?? DEFAULT_ENTRY),
      manifestUrl: resolveManifestUrl(entry, name),
      preferredPort: pinnedPorts ? null : (Number(entry?.preferredPort) || DEFAULT_PORT),
      pinnedPorts,
      args,
      installModeEnv: typeof entry?.installModeEnv === 'string' ? entry.installModeEnv : null,
      homeEnv: typeof entry?.homeEnv === 'string' ? entry.homeEnv : null,
      factsFile: typeof entry?.factsFile === 'string' ? entry.factsFile : null,
      keepVersions: Number(entry?.keepVersions) || DEFAULT_KEEP_VERSIONS,
    };
  });

  // Exactly one component is the default, and it is the one the historical paths
  // belong to. A profile may mark none explicitly; then the first is it.
  const explicitDefaults = components.filter((component) => component.isDefault);
  if (explicitDefaults.length === 0) components[0].isDefault = true;
  if (explicitDefaults.length > 1) {
    throw new InstallError({
      code: 'MULTIPLE_DEFAULT_COMPONENTS',
      message: `The runtime profile marks ${explicitDefaults.length} components as default`,
      hint: 'This is a packaging bug in the runtime profile, not something you did.',
    });
  }

  return {
    components,
    /** Fields every component shares: the runtime it runs under, and its platforms. */
    shared: {
      schema: raw.schema ?? 1,
      targetRuntime: raw.targetRuntime ?? null,
      platforms: raw.platforms ?? [],
      componentHomeEnv: raw.componentHomeEnv ?? null,
    },
  };
}

/**
 * The directories and command inputs one component owns.
 *
 * The default component inherits everything the host already had; any other
 * component gets its own subdirectory (and its own fact files, named after it).
 */
function scopeFor({ paths, component, ticket }) {
  const componentPaths = component.isDefault
    ? paths
    : {
      ...paths,
      componentsDir: path.join(paths.componentsDir, component.name),
      componentHome: path.join(paths.componentHome, component.name),
      runtimeStateFile: path.join(paths.dataDir, `${component.name}-runtime-state.json`),
      autoLoginTicketFile: path.join(paths.dataDir, `${component.name}-auto-login-ticket`),
    };

  return {
    name: component.name,
    isDefault: component.isDefault,
    paths: componentPaths,
    conf: {
      componentName: component.name,
      entry: component.entry,
      componentManifestUrl: component.manifestUrl,
      preferredPort: component.preferredPort,
      pinnedPorts: component.pinnedPorts,
      args: component.args,
      installModeEnv: component.installModeEnv,
      homeEnv: component.homeEnv,
      factsFile: component.factsFile,
      keepVersions: component.keepVersions,
      // An explicit ticket from the launcher's environment. It is an *override*,
      // not the source: normally `autoLogin.js` mints one and stores it beside the
      // component's facts, because the ticket has to outlive this process.
      ticket: ticket ?? null,
    },
  };
}

/**
 * The scope for `name`, or the default component when no name is given.
 *
 * Consumers: the manager's entry point, once per invocation. An unknown name is a
 * named failure rather than a silent fallback to the default: a command addressed
 * to a component that does not exist must not quietly act on a different one.
 */
export function resolveComponentScope({ paths, profile, name = null, ticket = null }) {
  // `null` means "no selection was asked for"; an empty string is a malformed
  // request and must fail rather than quietly act on the default component.
  const wanted = name === null || name === undefined ? null : assertUsableName(String(name));
  const component = wanted
    ? profile.components.find((candidate) => candidate.name === wanted)
    : profile.components.find((candidate) => candidate.isDefault);

  if (!component) {
    throw new InstallError({
      code: 'UNKNOWN_COMPONENT',
      message: `No component named "${wanted}" is declared by this build`,
      hint: `Known components: ${profile.components.map((candidate) => candidate.name).join(', ')}`,
    });
  }

  return scopeFor({ paths, component, ticket });
}
