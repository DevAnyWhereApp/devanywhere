#!/usr/bin/env node
// index.js — the manager. This is the host's ENTIRE interface to the Node side,
// and the only thing the Rust shell executes.
//
// Contract with the Rust shell:
//
//   argv:  <command> [--json]
//   stdout: human-readable progress lines, then ONE final line of JSON
//   exit:  0 = the command succeeded, 1 = it did not
//
// The final JSON line is the contract, not a convenience. The shell does not
// parse prose, and a user-visible failure must arrive as a code plus a sentence
// written for a person — "spawnSync npm ENOENT" is a defect, not an error
// message, because it names something that should never have been reachable.
//
// Commands:
//   ensure   make a component available locally, without starting it
//   start    ensure, then start and wait until it answers; print its facts —
//            restoring the previous version if the new one dies on boot
//   stop     stop the component this host started
//   status   report facts without changing anything
//   check    ask the channel whether a newer component exists; change nothing
//   gc       retire old versions, keeping the running one and a rollback target
//   update   look for a newer component and activate it if one exists
//
// Every command takes `--component <name>` and defaults to the profile's default
// component, because a host is an operating system and an operating system has
// more than one program in it (`components.js`).
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parseManagerArguments } from './arguments.js';
import { alignRunning, askAcceptance, resolveTicket } from './autoLogin.js';
import { checkForUpdate } from './check.js';
import { readComponentProfile, resolveComponentScope } from './components.js';
import { asInstallError, InstallError } from './errors.js';
import { ensureDirs, resolvePaths } from './paths.js';
import { LOCK_SUFFIX } from './install.js';
import { installArtifact, isInstalled, installedEntryPath } from './install.js';
import { platformKey, resolveArtifact } from './manifest.js';
import { withInstallLock } from './lock.js';
import { collect, listInstalled, rollbackCandidate, sweep } from './gc.js';
import { findRunning, readState, startComponent, stopComponent, writeState } from './lifecycle.js';
import { applyUpdate, rollbackTargetFor, shouldCheck } from './update.js';
import { ensureComponent } from './ensure.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// One level up from src/ is the manager's own directory — the unit that ships as a
// packaged resource. Two levels up would leave that directory, which is how the
// profile ended up outside the packaged app (PROFILE_MISSING on first GUI launch).
const MANAGER_ROOT = path.resolve(__dirname, '..');
const PROFILE_PATH = process.env.DEVANYWHERE_RUNTIME_PROFILE || path.join(MANAGER_ROOT, 'runtime-profile.json');

const COMMANDS = new Set(['ensure', 'start', 'stop', 'status', 'check', 'gc', 'update']);

const log = (line) => process.stderr.write(`${line}\n`);

function emit(fact) {
  // The last stdout line is the contract. Everything else went to stderr, so a
  // caller can parse stdout without filtering.
  process.stdout.write(`${JSON.stringify(fact)}\n`);
}

// --- commands ----------------------------------------------------------------

// ensureComponent 迁至 ensure.js（先活后新降级合同的可测面）。

async function commandStart({ paths, conf, appVersion, onLog }) {
  // S2（条约 C1 v1）：standalone → component-home 一次性状态迁移。幂等——
  // component-home 里的记录文件抑制后续每次启动的重检；冲突（两侧都有
  // auth.db）只记录不覆盖，留人裁决。
  {
    const { planStandaloneMigration, executeStandaloneMigration } = await import('./migrate-standalone.js');
    const plan = planStandaloneMigration({ componentHome: paths.componentHome });
    if (plan) {
      const result = await executeStandaloneMigration(plan, { onLog });
      if (result.status !== 'conflict-recorded') onLog?.(`standalone migration: ${result.copies.length} file(s), agent ${result.agent}`);
      else onLog?.('standalone migration: both sides have auth.db — recorded, human decision required');
    }
  }
  // Resolved before anything is started, because it is the value the component
  // will be *started with* — and reused as-is when a component is already
  // running, because that instance was started with this very value.
  // X1b-2（终审 M4）：pinnedPorts 组件（engine）无免密票据契约——不铸票、不注入、不探验收。
  const { ticket, source } = conf.pinnedPorts?.length ? { ticket: null, source: 'skipped-pinned' } : resolveTicket(paths, conf.ticket);

  const running = await findRunning(paths);
  if (running) {
    const { replaced, verdict } = await alignRunning({
      running,
      ticket,
      ask: askAcceptance,
      stop: () => stopComponent(paths),
      onLog,
    });
    if (!replaced) {
      return {
        ok: true,
        command: 'start',
        started: false,
        reused: true,
        url: running.url,
        port: running.port,
        version: running.version,
        installMode: running.installMode ?? null,
        autoLogin: { ticket, source, ...verdict },
      };
    }
  }

  // X1b-2（spec §3.3/§3.4）：pinnedPorts 组件启动前探测-裁决三态——
  // 钉死端口上已有本引擎 daemon（CLI 装态）→ 认养只读（零装零写零 spawn，不进级联）；
  // 端口闲 → 正常组件路径；被非引擎占用 → 人话报错（绝不 spawn 第二个实例撞端口）。
  // 探测必须先于 ensureComponent：认养态下连组件包都不该下载。
  if (conf.pinnedPorts && conf.pinnedPorts.length > 0) {
    const { probePinnedForAdoption } = await import('./lifecycle.js');
    const verdict = await probePinnedForAdoption(conf.pinnedPorts[0]);
    if (verdict.outcome === 'conflict') {
      const { InstallError } = await import('./errors.js');
      throw new InstallError({ code: 'PINNED_PORT_CONFLICT', message: verdict.message, hint: '钉死端口是契约，宿主不可偏移也不可抢占' });
    }
    if (verdict.outcome === 'adopted') {
      writeState(paths, {
        url: `http://127.0.0.1:${conf.pinnedPorts[0]}`,
        port: conf.pinnedPorts[0],
        adopted: true,
        managedBy: 'cli',
        version: verdict.status?.version ?? null,
        deviceId: verdict.status?.deviceId ?? null,
      });
      const { ensureEngineConfig } = await import('./instance-config.js');
      await ensureEngineConfig({ componentHome: paths.componentHome, adopted: true });
      return {
        ok: true,
        command: 'start',
        started: false,
        adopted: true,
        url: `http://127.0.0.1:${conf.pinnedPorts[0]}`,
        port: conf.pinnedPorts[0],
        version: verdict.status?.version ?? null,
        managedBy: 'cli',
      };
    }
  }

  const ensured = await ensureComponent({ paths, conf, appVersion, onLog });

  // X1b-2（spec §3.4）：声明 homeEnv 的组件（engine）启动前先让 config.json 就位——
  // 实例投影自运营者清单通道，幂等；失败即中止本组件启动（不碰其他组件）。
  if (conf.homeEnv) {
    const { ensureEngineConfig } = await import('./instance-config.js');
    await ensureEngineConfig({ componentHome: paths.componentHome });
  }

  let started;
  try {
    started = await startComponent({
      paths,
      version: ensured.version,
      entryRelative: conf.entry,
      preferredPort: conf.preferredPort,
      args: conf.args,
      pinnedPorts: conf.pinnedPorts,
      homeEnv: conf.homeEnv,
      ticket,
      onLog,
    });
  } catch (error) {
    const startError = asInstallError(error, 'COMPONENT_START_FAILED');
    // A release can be installed and still be unusable — it dies before it ever
    // listens, which is the one failure a download and a checksum cannot catch.
    // The previous version is on disk (installation never replaces a running tree,
    // and GC only runs after a version has answered), so the host starts it
    // instead of leaving the user with a window and no workbench.
    const target = rollbackTargetFor(paths, ensured.version, conf.entry);
    if (!target) throw startError;

    onLog?.(`Component ${ensured.version} did not start (${startError.code}); restoring ${target.version}.`);
    let restored;
    try {
      restored = await startComponent({
        paths,
        version: target.version,
        entryRelative: conf.entry,
        preferredPort: conf.preferredPort,
        args: conf.args,
        pinnedPorts: conf.pinnedPorts,
        homeEnv: conf.homeEnv,
        ticket,
        onLog,
      });
    } catch (rollbackError) {
      // Both failures are real and the caller has to see both: the root cause
      // keeps the code and the sentence, the second failure is named in the hint.
      const rollbackFact = asInstallError(rollbackError, 'ROLLBACK_FAILED');
      throw new InstallError({
        code: startError.code,
        message: startError.message,
        hint: `${startError.hint ?? ''} The previous version ${target.version} could not be started either (${rollbackFact.code}: ${rollbackFact.message})`.trim(),
        cause: error,
      });
    }

    // Deliberately no GC here, unlike the success path below: nothing new has
    // proven itself, so this is not the moment to retire anything — and a keep-set
    // built from the version that just failed would be able to retire the version
    // that is now running.
    onLog?.(`Component ${ensured.version} is installed but not running; the version in use is ${target.version}. Reclaiming old versions is deferred to the next clean start.`);

    // The same question the success path asks, for the same reason: the ticket was
    // minted for the *running* component, and the component that is running now is
    // this one.
    const verdict = await askAcceptance(restored.url, ticket);

    return {
      ok: true,
      command: 'start',
      started: true,
      reused: false,
      outcome: 'rolled-back',
      url: restored.url,
      port: restored.port,
      pid: restored.pid,
      version: restored.version,
      installMode: restored.installMode ?? null,
      rollback: { version: target.version, url: restored.url, failedVersion: ensured.version },
      // The failure is reported, not swallowed: the shell can tell the user which
      // release is broken while it opens the workbench of the one that works.
      error: startError.toFact().error,
      autoLogin: { ticket, source, ...verdict },
    };
  }

  // The component deferred to a live registry winner (EXIT_ADOPT_EXISTING):
  // nothing is broken and nothing this host started is running. Adopt the
  // winner read-only — same posture as the engine adoption above — and skip
  // GC: no new version has proven itself, so nothing may be retired.
  if (started.adopted) {
    return {
      ok: true,
      command: 'start',
      started: false,
      reused: true,
      adopted: true,
      url: started.url,
      port: started.port,
      pid: started.pid,
      version: started.version,
      installMode: started.installMode ?? 'component',
    };
  }

  // Reclaim what is no longer needed only after a version has proven it works.
  const gc = collect(paths, { keepVersions: [started.version], keepCount: conf.keepVersions ?? 3 });
  sweep(paths);

  // Ask the component itself rather than reporting "we passed it a ticket": the
  // fact the host navigates on has to be the component's answer, and it is also
  // the only way "this ticket is wrong" ever becomes visible. A question, not a
  // state change — the endpoint is idempotent by construction.
  const verdict = await askAcceptance(started.url, ticket);

  return {
    ok: true,
    command: 'start',
    started: true,
    reused: false,
    url: started.url,
    port: started.port,
    offeredPort: started.offeredPort,
    pid: started.pid,
    version: started.version,
    installMode: started.installMode ?? null,
    componentVersion: ensured.version,
    gc: { kept: gc.kept, retired: gc.retired },
    autoLogin: { ticket, source, ...verdict },
  };
}

async function commandStatus({ paths, conf }) {
  const running = await findRunning(paths);
  const installed = listInstalled(paths);
  // X1b-2（终审 I3）：认养态随 status 输出——findRunning 按设计不认 adopted（无 pid 记录），
  // 但事实就在 state 文件里；「由命令行安装托管」必须是可见事实，不是隐状态。
  const state = readState(paths);
  return {
    ok: true,
    command: 'status',
    running: running ? { url: running.url, port: running.port, version: running.version, pid: running.pid ?? null, reused: Boolean(running.reused) } : null,
    adopted: state?.adopted === true,
    managedBy: state?.managedBy ?? null,
    installed: installed.map((item) => item.version),
    rollback: (rollbackCandidate(paths, running?.version ?? null) ?? {}).version ?? null,
    dataDir: paths.dataDir,
    componentHome: paths.componentHome,
    entry: conf.entry,
  };
}

async function commandStop({ paths }) {
  const result = await stopComponent(paths);
  return { ok: true, command: 'stop', ...result };
}

async function commandGc({ paths, conf }) {
  const running = await findRunning(paths);
  const result = collect(paths, { keepVersions: [running?.version], keepCount: conf.keepVersions ?? 3 });
  const swept = sweep(paths);
  return { ok: true, command: 'gc', kept: result.kept, retired: result.retired, swept: swept.removed };
}

async function commandUpdate({ paths, conf, appVersion, onLog, force }) {
  if (!shouldCheck(paths, { force })) {
    return { ok: true, command: 'update', outcome: 'skipped-recently-checked' };
  }
  // X1b-2（终审 I2）：adopted 组件由命令行安装托管——宿主升级它会撞死在钉死端口上，
  // 且越权碰 CLI 的生命周期；如实告知走 CLI 升级。
  const state = readState(paths);
  if (state?.adopted) {
    throw new InstallError({
      code: 'COMPONENT_ADOPTED_CLI_MANAGED',
      message: '该引擎由命令行安装托管，请用 CLI 升级（devanywhere upgrade）',
      hint: '宿主对认养组件只读展示，不监管其生命周期。',
    });
  }
  const running = await findRunning(paths);
  const lockDir = path.join(paths.componentsDir, 'update.lock');
  // The replacement component is a *new* instance, so it is started with the
  // ticket this host holds — otherwise every component update would silently drop
  // the passwordless login until the next host launch noticed and repaired it.
  // X1b-2（终审 M4）：pinnedPorts 组件（engine）无免密票据契约，跳过铸票与注入。
  const { ticket } = conf.pinnedPorts?.length ? { ticket: null } : resolveTicket(paths, conf.ticket);

  const result = await withInstallLock(lockDir, async () =>
    applyUpdate({
      paths,
      artifact: await resolveArtifact({
        manifestUrl: conf.componentManifestUrl,
        appVersion,
        componentName: conf.componentName,
      }),
      entryRelative: conf.entry,
      runningVersion: running?.version ?? null,
      lockDir,
      ticket,
      installArtifact,
      startComponent: (options) => startComponent({
        ...options,
        paths,
        // X1b-2（终审 I2）：schema v2 字段必须随启动透传——裸 bin.js 无 start 必死，
        // 回滚同样缺参同样死，会一个 engine 都不剩。
        args: conf.args,
        pinnedPorts: conf.pinnedPorts,
        homeEnv: conf.homeEnv,
      }),
      stopComponent: () => stopComponent(paths),
      onLog,
    }),
  );

  return { ok: true, command: 'update', ...result };
}

/**
 * Answer whether a newer component is published, without changing anything.
 *
 * `--force` is accepted and ignored on purpose: unlike `update`, this command has
 * no rate limit to bypass — it does not write, so there is nothing to protect the
 * user from by refusing to run.
 */
async function commandCheck(base) {
  const fact = await checkForUpdate(base);
  return { ...fact, component: base.conf.componentName };
}

// --- main --------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  const { command, component: componentName, componentRequested, force } = parseManagerArguments(argv);

  if (!COMMANDS.has(command)) {
    emit({
      ok: false,
      error: {
        code: 'UNKNOWN_COMMAND',
        message: `Unknown command: ${command}`,
        hint: `Expected one of: ${[...COMMANDS].join(', ')}`,
      },
    });
    process.exit(1);
  }

  const paths = resolvePaths();
  ensureDirs(paths);

  const profile = readComponentProfile(PROFILE_PATH);
  const scope = resolveComponentScope({
    paths,
    profile,
    // An empty value after `--component` is a malformed request, not "no
    // preference": passing it through makes the name validation say so.
    name: componentRequested ? componentName : null,
    ticket: process.env.DVA_AUTO_LOGIN_TOKEN || null,
  });
  const appVersion = process.env.DEVANYWHERE_APP_VERSION || '0.0.0';
  const base = {
    paths: scope.paths,
    conf: scope.conf,
    appVersion,
    force,
    onLog: log,
  };

  // X1b-2 命名组件目录就位（X1b-2 实证捕获：v3 的命名组件安装路径从未在生产跑过——
  // 安装锁 mkdir 的父目录 components/<name>/ 不存在即 ENOENT）。默认组件的根目录由
  // ensureDirs 已建；命名组件的 componentsDir/componentHome 按 scope 补建（幂等）。
  fs.mkdirSync(scope.paths.componentsDir, { recursive: true });
  fs.mkdirSync(scope.paths.componentHome, { recursive: true });

  log(`platform: ${platformKey()}`);
  log(`data dir: ${paths.dataDir}`);
  log(`component: ${scope.name}${scope.isDefault ? ' (default)' : ''}`);

  let fact;
  switch (command) {
    case 'ensure':
      fact = await ensureComponent(base);
      break;
    case 'start':
      fact = await commandStart(base);
      break;
    case 'stop':
      fact = await commandStop(base);
      break;
    case 'status':
      fact = await commandStatus(base);
      break;
    case 'check':
      fact = await commandCheck(base);
      break;
    case 'gc':
      fact = await commandGc(base);
      break;
    case 'update':
      fact = await commandUpdate(base);
      break;
    default:
      fact = { ok: false, error: { code: 'UNREACHABLE', message: command, hint: '' } };
  }

  // The component name travels with every fact: with more than one component in a
  // host, "version 3.0.1" without a name is not an answer.
  emit({ ...fact, component: scope.name });
  process.exit(fact.ok === false && fact.error?.code === 'UNKNOWN_COMMAND' ? 1 : fact.ok === false ? 1 : 0);
}

main().catch((error) => {
  const installError = asInstallError(error, 'MANAGER_FAILED');
  console.error(`\n[manager] ${installError.code}: ${installError.message}`);
  if (installError.hint) console.error(`[manager] ${installError.hint}`);
  emit(installError.toFact());
  process.exit(1);
});
