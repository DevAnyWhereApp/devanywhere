/** 平台感知命令执行原语（P2 终审 C1）：win32 的全局 bin 是 .cmd shim，
 *  execFile 启动不了（ENOENT/EINVAL）——win32 走 spawn shell:true + 逐参数双引号转义 + 输出捕获；
 *  posix 保持 execFile 原形态（含 launchctl/systemctl 失败不 reject 的残留清理约定）。
 *  bin 的 execFn 由本原语构造，全链（install/login/uninstall/resolve/selftest/components）共享一处修复。
 */

import { execFile, spawn } from 'node:child_process';

export function makeExecFn(platform = process.platform, deps = {}) {
  if (platform !== 'win32') {
    const execFileFn = deps.execFileFn ?? execFile;
    return (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
      const options = timeoutMs === undefined ? undefined : { timeout: timeoutMs };
      const onResult = (err, stdout, stderr) => {
        if (err && !cmd.startsWith('launchctl') && !cmd.startsWith('systemctl')) reject(err);
        else resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      };
      if (options) execFileFn(cmd, args, options, onResult);
      else execFileFn(cmd, args, onResult);
    });
  }
  const spawnFn = deps.spawnFn ?? spawn;
  return (cmd, args, timeoutMs) => new Promise((resolve) => {
    // 逐参数双引号转义：用户名/路径含空格时不被 cmd.exe 切开
    const command = [cmd, ...args].map((a) => `"${String(a).replace(/"/g, '\\"')}"`).join(' ');
    const child = spawnFn(command, { shell: true, ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', () => resolve({ code: 127, stdout, stderr }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}
