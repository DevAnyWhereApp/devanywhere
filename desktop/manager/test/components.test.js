// A host manages *components*, plural. These tests pin the two things that makes
// real: every command can address one by name, and the component that was already
// installed keeps the paths it has always had — the alternative would move a
// user's login database to make a layout look tidier.
//
// The third thing they pin is the one rule that keeps the shared directory usable:
// the default component's *versions* live directly under `<dataDir>/components/`,
// so a component may not be named like a version. (An earlier draft tried to retire
// "the old layout" on every start; that layout *is* the default component's layout,
// which the rollback test caught by watching a working install get retired.)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { readComponentProfile, resolveComponentScope } from '../src/components.js';
import { resolvePaths } from '../src/paths.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dva-components-'));
}

function writeProfile(components, extra = {}) {
  const file = path.join(tempDir(), 'runtime-profile.json');
  fs.writeFileSync(file, JSON.stringify({
    schema: 1,
    components,
    targetRuntime: { version: '24.13.1', abi: 137 },
    platforms: ['linux-x64'],
    componentHomeEnv: 'DEVANYWHERE_HOME',
    ...extra,
  }), 'utf8');
  return file;
}

function pathsFor() {
  const dataDir = tempDir();
  const paths = resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.componentsDir, { recursive: true });
  return paths;
}

const WORKBENCH = {
  name: 'workbench',
  default: true,
  entry: 'dist-server/server/index.js',
  manifestUrl: 'https://example.invalid/workbench.json',
  preferredPort: 19527,
  keepVersions: 3,
};

test('the default component keeps the paths this host has always used', () => {
  const paths = pathsFor();
  const profile = readComponentProfile(writeProfile([WORKBENCH]));

  const scope = resolveComponentScope({ paths, profile });

  assert.equal(scope.name, 'workbench');
  assert.equal(scope.isDefault, true);
  assert.equal(scope.paths.componentsDir, path.join(paths.dataDir, 'components'));
  assert.equal(scope.paths.componentHome, path.join(paths.dataDir, 'component-home'));
  assert.equal(scope.paths.runtimeStateFile, path.join(paths.dataDir, 'runtime-state.json'));
  assert.equal(scope.conf.entry, 'dist-server/server/index.js');
  assert.equal(scope.conf.componentManifestUrl, 'https://example.invalid/workbench.json');
});

test('a second component gets its own installs, its own state root and its own facts', () => {
  const paths = pathsFor();
  const profile = readComponentProfile(writeProfile([
    WORKBENCH,
    {
      name: 'notetaker',
      entry: 'dist-server/server/index.js',
      manifestUrl: 'https://example.invalid/notetaker.json',
      preferredPort: 19528,
    },
  ]));

  const scope = resolveComponentScope({ paths, profile, name: 'notetaker' });

  assert.equal(scope.isDefault, false);
  assert.equal(scope.paths.componentsDir, path.join(paths.dataDir, 'components', 'notetaker'));
  // Two components sharing one configuration root is the namespace collision this
  // host already paid for once.
  assert.equal(scope.paths.componentHome, path.join(paths.dataDir, 'component-home', 'notetaker'));
  assert.equal(scope.paths.runtimeStateFile, path.join(paths.dataDir, 'notetaker-runtime-state.json'));
  assert.equal(scope.paths.autoLoginTicketFile, path.join(paths.dataDir, 'notetaker-auto-login-ticket'));
  assert.equal(scope.conf.componentName, 'notetaker');
  assert.equal(scope.conf.preferredPort, 19528);
});

test('a component that is not declared is a named failure, never a silent default', () => {
  const paths = pathsFor();
  const profile = readComponentProfile(writeProfile([WORKBENCH]));

  assert.throws(
    () => resolveComponentScope({ paths, profile, name: 'typo' }),
    (error) => error.code === 'UNKNOWN_COMPONENT' && /Known components: workbench/.test(error.hint),
  );
});

test('the first component becomes the default when none is marked', () => {
  const paths = pathsFor();
  const profile = readComponentProfile(writeProfile([{ ...WORKBENCH, default: undefined }]));

  assert.equal(resolveComponentScope({ paths, profile }).name, 'workbench');
});

test('a profile that declares no components, two defaults or one name twice is refused', () => {
  const paths = pathsFor();

  assert.throws(() => readComponentProfile(writeProfile([])), (error) => error.code === 'PROFILE_NO_COMPONENTS');
  assert.throws(
    () => readComponentProfile(writeProfile([WORKBENCH, { ...WORKBENCH, name: 'second', default: true }])),
    (error) => error.code === 'MULTIPLE_DEFAULT_COMPONENTS',
  );
  assert.throws(
    () => readComponentProfile(writeProfile([WORKBENCH, { ...WORKBENCH, default: false }])),
    (error) => error.code === 'DUPLICATE_COMPONENT',
  );
});

test('a component name that is not a plain directory name is refused', () => {
  const paths = pathsFor();

  assert.throws(
    () => readComponentProfile(writeProfile([{ ...WORKBENCH, name: '../escape' }])),
    (error) => error.code === 'BAD_COMPONENT_NAME',
  );
  assert.throws(
    () => resolveComponentScope({ paths, profile: readComponentProfile(writeProfile([WORKBENCH])), name: 'a/b' }),
    (error) => error.code === 'BAD_COMPONENT_NAME',
  );
  // An empty selection is malformed, not "no preference": it comes from a
  // `--component` flag whose value went missing, and silently acting on the
  // default component would hide that.
  assert.throws(
    () => resolveComponentScope({ paths, profile: readComponentProfile(writeProfile([WORKBENCH])), name: '' }),
    (error) => error.code === 'BAD_COMPONENT_NAME',
  );
});

test('an unreadable profile is a named failure rather than a crash', () => {
  assert.throws(
    () => readComponentProfile(path.join(tempDir(), 'missing.json')),
    (error) => error.code === 'PROFILE_MISSING',
  );
});

test('a component may not be named like a version, because versions live beside it', () => {
  // The default component's installs are `<dataDir>/components/<version>/`; a
  // component named `3.0.1` would make that one directory mean two things.
  assert.throws(
    () => readComponentProfile(writeProfile([{ ...WORKBENCH, name: '3.0.1' }])),
    (error) => error.code === 'VERSION_LIKE_COMPONENT_NAME',
  );
});

test('schema v2：args 与 pinnedPorts 原样读出，pinned 组件不指派协商端口', () => {
  const ENGINE = {
    name: 'engine',
    entry: 'dist/cli/bin.js',
    args: ['start'],
    pinnedPorts: [19727, 19728],
    manifestUrl: 'https://example.invalid/engine.json',
    installModeEnv: 'DEVANYWHERE_INSTALL_MODE',
    homeEnv: 'P2P_NET_HOME',
    factsFile: 'engine-facts.json',
    keepVersions: 3,
  };
  const profile = readComponentProfile(writeProfile([WORKBENCH, ENGINE]));
  const engine = profile.components.find((c) => c.name === 'engine');
  assert.deepEqual(engine.args, ['start']);
  assert.deepEqual(engine.pinnedPorts, [19727, 19728]);
  assert.equal(engine.preferredPort, null, 'pinnedPorts 组件没有可协商端口');
  assert.equal(engine.installModeEnv, 'DEVANYWHERE_INSTALL_MODE');
  assert.equal(engine.homeEnv, 'P2P_NET_HOME');
  assert.equal(engine.factsFile, 'engine-facts.json');
  const workbench = profile.components.find((c) => c.name === 'workbench');
  assert.deepEqual(workbench.args, [], '经典组件 args 缺省为空');
  assert.equal(workbench.pinnedPorts, null, '经典组件无 pinnedPorts');
  assert.equal(workbench.homeEnv, null, '经典组件的 homeEnv 走 DEVANYWHERE_HOME 先例');
});

test('schema v2：args 非字符串数组 / pinnedPorts 形态坏 = 命名失败，不静默兜底', () => {
  const ENGINE = { name: 'engine', entry: 'dist/cli/bin.js', args: ['start'], pinnedPorts: [19727], manifestUrl: 'https://example.invalid/engine.json' };
  assert.throws(
    () => readComponentProfile(writeProfile([WORKBENCH, { ...ENGINE, args: 'start' }])),
    (error) => error.code === 'PROFILE_BAD_ARGS',
  );
  assert.throws(
    () => readComponentProfile(writeProfile([WORKBENCH, { ...ENGINE, pinnedPorts: '19727' }])),
    (error) => error.code === 'PROFILE_BAD_PINNED_PORTS',
  );
  assert.throws(
    () => readComponentProfile(writeProfile([WORKBENCH, { ...ENGINE, pinnedPorts: [0] }])),
    (error) => error.code === 'PROFILE_BAD_PINNED_PORTS',
  );
});

// --- manifestUrl 注入（公开形态）：runtime-profile.json 不带生产下载镜像地址 ----
// 公开形态的 profile 里 manifestUrl 是占位空串；组件清单地址由环境注入
// DVA_COMPONENT_MANIFEST_URL_<NAME 大写>。两者皆缺 = 空串，由 resolveArtifact
// 以 NO_MANIFEST_URL 响亮人话显形（缺失=响亮，绝不静默）。

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return Promise.resolve().then(fn).finally(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

test('profile manifestUrl 占位空串 → env DVA_COMPONENT_MANIFEST_URL_<NAME> 注入生效', async () => {
  await withEnv('DVA_COMPONENT_MANIFEST_URL_WORKBENCH', 'https://updates.example.com/workbench/manifest.json', async () => {
    const profile = readComponentProfile(writeProfile([{ ...WORKBENCH, manifestUrl: '' }]));
    assert.equal(
      profile.components[0].manifestUrl,
      'https://updates.example.com/workbench/manifest.json',
      '空占位读环境注入，组件名大写拼进变量名',
    );
  });
});

test('profile manifestUrl 非空 → profile 值优先于 env 注入', async () => {
  await withEnv('DVA_COMPONENT_MANIFEST_URL_WORKBENCH', 'https://updates.example.com/from-env.json', async () => {
    const profile = readComponentProfile(writeProfile([{ ...WORKBENCH, manifestUrl: 'https://profile.example.com/workbench.json' }]));
    assert.equal(profile.components[0].manifestUrl, 'https://profile.example.com/workbench.json');
  });
});

test('manifestUrl 皆缺（占位空串 + 无 env）→ 清单地址为空串（后续由 NO_MANIFEST_URL 响亮显形）', async () => {
  await withEnv('DVA_COMPONENT_MANIFEST_URL_WORKBENCH', undefined, async () => {
    const profile = readComponentProfile(writeProfile([{ ...WORKBENCH, manifestUrl: '' }]));
    assert.equal(profile.components[0].manifestUrl, '');
  });
});
