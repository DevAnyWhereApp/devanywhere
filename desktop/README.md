# desktop — 桌面宿主（the host application）

桌面宿主：Tauri 2（Rust）壳 + Node 侧生命周期 manager。它解决**分发**与**操作系统**问题，不解决产品问题——工作台界面归组件（devanywhere-ui 仓），网络数据面归引擎（p2p-net 仓）。

## 布局

| 路径 | 职责 |
|---|---|
| `src-tauri/` | Rust 壳：窗口、托盘、自启、一次性提权 helper |
| `manager/` | Node 侧：清单 → 下载 → sha256 校验 → **进程内解压** → 原子安装；监管若干组件（`runtime-profile.json` 的 `components`，每个组件一个目录与一个状态根）；`check` 只答不装 |
| `runtime/` | 随包分发的 Node 二进制，构建期由发布 CI 从 nodejs.org 拉取（只取 `bin/node` 一个文件；本地不落此目录） |
| `ui/`（在 `src-tauri/ui/`） | 宿主自有资产——启动器/状态页、设置面板。工作台归组件，不在此 |
| `check-config.mjs` | 本仓配置卫生门禁：断言 updater 端点/公钥/签名身份为构建期注入占位（见根目录 [BOUNDARY.md](../BOUNDARY.md) §4） |

> Node 版本双轨（设计如此）：宿主随包捆绑的 Node 按 [`manager/runtime-profile.json`](manager/runtime-profile.json) 定版（24.13.1）；CLI bootstrap 自带的运行时按 [`cli/assets/runtime-manifest.json`](../cli/assets/runtime-manifest.json) 钉版（24.22.1）——两个载体各服其面。

## 永不可落地（违反即缺陷，CI 门禁执法）

- **运行时 shell-out 外部工具链**（`tar`/`npm`/`node`/`git`/`curl`…）：用户机器上的 GUI 进程 PATH 极简且无工具链，解包必须进程内。
- **硬编码 `~/.p2p-net` 之外的 CLI 装态争用**：GUI 装态根 = `DEVANYWHERE_HOME`，与 CLI 装态（`~/.p2p-net`）互不抢目录。
- **假定端口**：端口是发现的——注入值 → 契约值 → 偏移值 → 读回组件自报事实，最后一项是唯一权威。
- **注入组件不读的环境变量**：注入集封闭，`manager/test/lifecycle.test.js` 逐名断言。契约表见 `docs/env-contract.md`。
- **凭 `/health` 应答就认领端口上的服务为本组件**：组件必须读回宿主注入的事实（`installMode: 'component'`），读不回 = 不认领。

各条的推理与产生它们的事故见 [AGENTS.md](AGENTS.md)；开源/闭源边界见根目录 [BOUNDARY.md](../BOUNDARY.md)。
