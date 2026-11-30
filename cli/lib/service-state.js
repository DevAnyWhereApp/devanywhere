/** 常驻服务在机探测（Linux sudo 墙续跑配套，2026-10-23）：
 *  不动 systemctl——只敲回环探针：引擎控制面 /status、编码工作台 /health，GET 200 = 在跑；
 *  任何错误/非 200 = 不在（超时兜底防挂死）。供 install/login 判「已在运行则沿用现有注册」。
 *  （Linux 上注册/启停是系统级服务动作须 root；探测只是回环 HTTP，任何身份可做。）
 *
 *  LINUX_SUDO_GUIDANCE：Linux 首装到常驻一步的续跑指引（引擎在 Linux 只做系统级注册，
 *  产品已接纳这一步提权）。sudo 走 env PATH 透传——sudo 默认安全路径找不到用户态命令，
 *  且脚本 shebang 的 env node 也吃同一份 PATH；--component all 双组件一次装齐
 *  （缺省只装主服务的话工作台探针永不在线，续跑会原地打转）。文案钉死在 service-state.test.js。
 */

export const LINUX_SUDO_GUIDANCE = [
  '需要管理员授权来设置开机自启（仅此一步；服务仍以你的身份运行，不用 root 常驻）。',
  '请运行：sudo env PATH="$PATH" devanywhere service install --component all',
  '完成后再运行 devanywhere 继续登录和连接手机。',
];

const PROBE_TIMEOUT_MS = 1_500;

export async function probeServicesUp(fetchImpl = globalThis.fetch, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const probe = async (url) => {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  };
  const [daemonUp, workbenchUp] = await Promise.all([
    probe('http://127.0.0.1:19727/status'),
    probe('http://127.0.0.1:3001/health'),
  ]);
  return { daemonUp, workbenchUp };
}
