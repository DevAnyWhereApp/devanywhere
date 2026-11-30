# DevAnyWhere

**Open-source remote coding-agent platform: your machines, your VPS, your Supabase
project — driven from your desktop, your workbench, and your phone.**

DevAnyWhere lets you drive coding agents running on your own machines from
anywhere: a P2P transport engine, a self-hosted web workbench, a desktop host,
and a phone PWA — all inspectable, all self-hostable, full-featured on the free
tier. This repository is the **main repository** of the project: it aggregates
the desktop host (Tauri shell + component manager), the install CLI, the product
documentation, and the project's [boundary contract](BOUNDARY.md).

> **Fresh export.** This repository's git history starts at its open-sourcing
> commit; it intentionally carries no prior history. See
> [BOUNDARY.md §6](BOUNDARY.md#6-history-note).

> **简体中文**见下文[「简体中文」](#简体中文)节。

## Repositories

| Repository | License | Layer |
|---|---|---|
| [`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net) | MIT | Transport engine (tunnels/relay/signaling/pairing), phone PWA, self-hosted backend package, protocol contracts |
| [`DevAnyWhereApp/devanywhere-ui`](https://github.com/DevAnyWhereApp/devanywhere-ui) | AGPL-3.0-or-later | Web workbench (coding-agent UI + local server) |
| **`DevAnyWhereApp/devanywhere`** (this repo) | MIT | Desktop host (Tauri shell + component manager), install CLI, product docs, boundary contract |

See [BOUNDARY.md](BOUNDARY.md) for what is open, what is not, and why — including
the promises that the data plane stays open and licenses never change.

## What's in this repository

- [`desktop/`](desktop/) — the desktop **host**: a Tauri shell (tray, windows,
  autostart, updater UI) plus a Node **component manager** that downloads,
  verifies, installs, launches, supervises, and upgrades the workbench component
  and the engine component. The host's only interface to a component is
  *download → verify → install*; everything else is the component's business.
- [`cli/`](cli/) — the **install CLI**: boots a working DevAnyWhere install from
  one command (engine, workbench, pairing), designed for "paste one line into a
  fresh VPS".
- [`docs/`](docs/) — product documentation: architecture overview, self-hosting
  guide entry points, OSS install & update notes, troubleshooting entry.
- [`export-manifest.md`](export-manifest.md) — the audited export ledger: every
  file of the source tree, and whether it was kept, extracted to the private
  operations side, or dropped.

## Install

### Desktop host (open-source builds)

Open-source desktop builds for macOS / Windows / Linux are published on this
repository's **[GitHub Releases](https://github.com/DevAnyWhereApp/devanywhere/releases)**
page, produced by GitHub-hosted CI. Update feeds for these builds point at
GitHub Releases as well; updater endpoints and signing material are injected at
build time — never stored in this repository. See
[docs/oss-install-and-update.md](docs/oss-install-and-update.md).

> Builds are not code-signed with a commercial identity. If your OS warns about
> an unsigned/unknown-publisher binary, verify the SHA256SUMS published with the
> release.

### Install CLI (engine + workbench from one command)

```bash
npm i -g @devanywhere/cli
devanywhere install        # interactive; boots engine + workbench + pairing
```

`devanywhere install` consumes the engine package (`@devanywhere/p2p-net`) as the
operator-manifest artifact tgz (downloaded, sha256-verified, then
`npm install -g <tgz>`), while the public npm registry surface carries the
package identity and the self-hosting quickstart (`npm i -g @devanywhere/p2p-net`);
package names and download sources are overridable via environment
variables (see [`cli/README.md`](cli/README.md)).

## Self-hosting in one paragraph

You need: one VPS (this is part of the product definition — "your Supabase + your
VPS"), a free [Supabase](https://supabase.com) project, and 15 minutes. The
six-part self-hosting guide lives in
[`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net) (start at
its `docs/self-hosting/`):

1. Supabase setup & `init` bootstrap
2. Bring your own relay (env reference, security groups, TURN keys)
3. Entitlement gates & free-only mode
4. Payment-provider interface (bring-your-own billing)
5. `operator.json` schema (branding / white-label)
6. Client protocol Edge Functions contract

Then: `npm i -g @devanywhere/p2p-net && p2p-net init && p2p-net start`, pair your
phone via the PWA, and optionally add the workbench UI and this desktop host on
top.

## Documentation

- [docs/architecture.md](docs/architecture.md) — how the three layers fit together
- [docs/self-hosting.md](docs/self-hosting.md) — self-hosting entry point
- [docs/oss-install-and-update.md](docs/oss-install-and-update.md) — OSS desktop builds & updates
- [docs/troubleshooting.md](docs/troubleshooting.md) — troubleshooting entry point
- [BOUNDARY.md](BOUNDARY.md) — the open/closed boundary contract
- [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [TRADEMARK.md](TRADEMARK.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## The project's website

The product website is [https://devanywhere.cn](https://devanywhere.cn) — it
introduces the product and links to the same open-source channels described
above. Downloads there may route through region-optimized mirrors operated by the
project; the open-source builds themselves always live in this repository's
GitHub Releases.

## Contributing

PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Contributions are licensed
under the project's license (inbound = outbound, no CLA).

## License

[MIT](LICENSE). "DevAnyWhere" and the project logos are trademarks of the project
owner; the license does **not** grant trademark rights — see
[TRADEMARK.md](TRADEMARK.md).

---

## 简体中文

**开源自托管的远程 coding agent 平台：你的机器、你的 VPS、你的 Supabase
项目——从桌面、工作台、手机随处驱动。**

DevAnyWhere 让你在任何地方驱动跑在自己机器上的 coding agent：P2P 传输引擎、
自托管 Web 工作台、桌面宿主、手机 PWA——全部可审计、全部可自托管、免费档
全功能。本仓是项目的**主仓/聚合仓**：聚合桌面宿主（Tauri 壳 + 组件
manager）、装机 CLI、产品文档与项目的[边界契约](BOUNDARY.md)。

> **Fresh export。** 本仓 git 历史始于开源提交，刻意不含更早历史。见
> [BOUNDARY.md §6](BOUNDARY.md#6-history-note)。

### 仓库地图

| 仓库 | 许可证 | 层 |
|---|---|---|
| [`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net) | MIT | 传输引擎（隧道/relay/信令/配对）、手机 PWA、自托管后端包、协议契约 |
| [`DevAnyWhereApp/devanywhere-ui`](https://github.com/DevAnyWhereApp/devanywhere-ui) | AGPL-3.0-or-later | Web 工作台（coding agent UI + 本地服务） |
| **`DevAnyWhereApp/devanywhere`**（本仓） | MIT | 桌面宿主（Tauri 壳 + 组件 manager）、装机 CLI、产品文档、边界契约 |

什么开、什么不开、为什么——以及「数据面全开、许可证永不变更」的承诺，见
[BOUNDARY.md](BOUNDARY.md)。

### 本仓内容

- [`desktop/`](desktop/) — 桌面**宿主**：Tauri 壳（托盘、窗口、自启、更新 UI）+
  Node **组件 manager**（下载 → 校验 → 安装 → 启动 → 监管 → 升级工作台组件与
  引擎组件）。宿主对组件的唯一接口是「下载 → 校验 → 安装」；其余都是组件的事。
- [`cli/`](cli/) — **装机 CLI**：一条命令拉起可用安装（引擎、工作台、配对），
  为「新 VPS 上粘一行」而设计。
- [`docs/`](docs/) — 产品文档：架构总览、自托管指南入口、OSS 安装与更新、
  故障排查入口。
- [`export-manifest.md`](export-manifest.md) — 审计过的导出台账：源树每个文件
  保留/抽出/舍弃的判定与证据。

### 安装

#### 桌面宿主（开源构建）

macOS / Windows / Linux 开源构建发布在本仓
**[GitHub Releases](https://github.com/DevAnyWhereApp/devanywhere/releases)**，
由 GitHub-hosted CI 产出；更新源同样指向 GitHub Releases。updater 端点与签名
材料为构建期注入——绝不入库。见
[docs/oss-install-and-update.md](docs/oss-install-and-update.md)。
构建不携带商业签名身份；如系统提示未签名/未知发布者，请核对 release 附带的
SHA256SUMS。

#### 装机 CLI（一条命令装引擎+工作台）

```bash
npm i -g @devanywhere/cli
devanywhere install        # 交互式；拉起引擎+工作台+配对
```

`devanywhere install` 经 operator 清单工件 tgz 消费引擎包（`@devanywhere/p2p-net`：下载、
sha256 校验后 `npm install -g <tgz>`）；公共 npm registry 面承载包身份与自托管快捷装
（`npm i -g @devanywhere/p2p-net`）；包名与下载源可用环境变量覆盖（见
[`cli/README.md`](cli/README.md)）。

### 自托管（一段话版）

需要：一台 VPS（产品定义的一部分——"你的 Supabase + 你的 VPS"）、一个免费的
[Supabase](https://supabase.com) 项目、15 分钟。六篇自托管指南在
[`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net)（从它的
`docs/self-hosting/` 开始）：

1. Supabase 设置与 `init` bootstrap
2. 自带 relay（env 全表、安全组、TURN 密钥）
3. 权益闸与 free-only 模式
4. 支付提供者接口（自带计费）
5. `operator.json` schema（品牌/白标）
6. 客户端协议 Edge Functions 契约

然后：`npm i -g @devanywhere/p2p-net && p2p-net init && p2p-net start`，手机经
PWA 配对，可选叠加工作台 UI 与本桌面宿主。

### 文档

- [docs/architecture.md](docs/architecture.md) — 三层如何咬合
- [docs/self-hosting.md](docs/self-hosting.md) — 自托管入口
- [docs/oss-install-and-update.md](docs/oss-install-and-update.md) — 开源桌面构建与更新
- [docs/troubleshooting.md](docs/troubleshooting.md) — 故障排查入口
- [BOUNDARY.md](BOUNDARY.md) — 开源/闭源边界契约
- [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [TRADEMARK.md](TRADEMARK.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

### 项目官网

产品官网是 [https://devanywhere.cn](https://devanywhere.cn)——介绍产品并指向
上述开源通道。官网的下载可能经项目运营的区域优化镜像；开源构建本体永远在
本仓 GitHub Releases。

### 贡献

欢迎 PR——见 [CONTRIBUTING.md](CONTRIBUTING.md)。贡献按项目许可证授权
（inbound = outbound，无 CLA）。

### 许可证

[MIT](LICENSE)。"DevAnyWhere" 与项目 logo 是项目所有者的商标；许可证**不**
授予商标权利——见 [TRADEMARK.md](TRADEMARK.md)。
