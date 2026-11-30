/** 版本比较（`devanywhere install` 的回退防护用）。
 *
 *  历史注记（Task 5 起，2026-10-15）：本文件曾同时导出 `renderLaunchdPlist` /
 *  `renderSystemdUnit`（运营者自写 plist/unit）。那套渲染器已**删除**，原因见
 *  `cli/lib/components.js` 的契约注记：OS 级服务注册一律投递给厂商受管服务
 *  （`p2p-net service install --role workbench --entry <abs .js>`），运营者不 vendor 源码、
 *  不另造包装。旧渲染器还内嵌了两个正是本轮迁移要消灭的反模式——
 *  launchd `KeepAlive=true` 与 systemd `Restart=always`：它们连 **exit 0（终态）** 都会重启，
 *  对没有门闩语义的程序即无界重启风暴。任何人若需要再看这两个渲染器，请读 git 历史，
 *  不要把「连终态也重启」的形态带回来（`cli/test/service.test.js` 有复活门禁）。
 */

export function compareVersion(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}
