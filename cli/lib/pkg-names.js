/** 引擎/工作台 npm 包名（公开主仓 Task 4，S16 单一事实源）。
 *  默认名 @devanywhere/*（公开 scope），env 可整体覆盖（DEVANYWHERE_ENGINE_PKG / DEVANYWHERE_UI_PKG）；
 *  engine.js（引擎入口拼接）/ resolve.js（工作台目录推导）/ uninstall.js（npm 卸载名）/
 *  wrappers.js（三入口壳的包目录）四处消费本模块——消费处禁止再硬编码默认名（防两处漂移）。
 *  覆盖语义：全名替换（值形如 `@scope/name`，裸名亦可），拼接路径/卸载名/壳入口随覆盖整体切换
 *  ——uninstall 必须能卸载 env 指定的实际安装名，故与安装面共用同一解析。
 */

export const ENGINE_PKG_ENV = 'DEVANYWHERE_ENGINE_PKG';
export const UI_PKG_ENV = 'DEVANYWHERE_UI_PKG';

export const DEFAULT_ENGINE_PKG = '@devanywhere/p2p-net';
export const DEFAULT_UI_PKG = '@devanywhere/ui';

function resolvePkg(envVar, fallback, env) {
  const raw = env?.[envVar];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value === '' ? fallback : value;
}

/** 引擎包名：缺省 {@link DEFAULT_ENGINE_PKG}，env `DEVANYWHERE_ENGINE_PKG` 整体覆盖（空白值视同未设）。 */
export function enginePkg(env = process.env) {
  return resolvePkg(ENGINE_PKG_ENV, DEFAULT_ENGINE_PKG, env);
}

/** 工作台包名：缺省 {@link DEFAULT_UI_PKG}，env `DEVANYWHERE_UI_PKG` 整体覆盖（空白值视同未设）。 */
export function uiPkg(env = process.env) {
  return resolvePkg(UI_PKG_ENV, DEFAULT_UI_PKG, env);
}

/** 包名 → npm 全局根下的目录段（`@scope/name` → ['@scope','name']；裸名 → [name]）。 */
export function pkgSegments(pkg) {
  return String(pkg).split('/');
}
