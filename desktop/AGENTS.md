# desktop/AGENTS.md — 桌面宿主宪法

本目录 = **桌面宿主（host）**。本文件是结论化的宿主构建纪律，继承自前代主仓宪法的实测结论（fresh export，前代历史不在本仓）。

## 一、定位

| 它负责 | 它不负责 |
|---|---|
| 桌面平台产物与安装包 | 工作台界面（组件的） |
| 自带 Node runtime（随包分发，不用用户本机） | 登录、账号的产品逻辑（引擎/Supabase 的） |
| 开机自启、托盘、窗口管理 | 网络传输（P2P / 隧道 / TURN——p2p-net 的） |
| 组件的 下载 → 校验 → 安装 → 启动 生命周期 | 组件的内部实现、依赖、构建 |

**边界即设计。** 宿主对组件的唯一接口是 `下载 → 校验 → 安装`；组件对宿主的接口 = 可执行入口 + 机器可读运行时事实（runtime-profile.json）。两侧各自独立演化、独立发布。

## 二、三层边界

| 层 | 职责 | 落点 |
|---|---|---|
| **F · Foundation** | 进程、权限、端点、路径、凭证、版本、升级交接、组件分发 | **本目录**（`desktop/`） |
| **P · Data Plane** | 三通道建立、保活、级联、升降级；配对；服务发现 | `DevAnyWhereApp/p2p-net` 仓（p2p-net 引擎，第二被管组件） |
| **W · Workbench** | 工作台界面与服务本体 | `DevAnyWhereApp/devanywhere-ui` 仓 |

## 三、宿主 / 组件切割表（最高裁决依据）

归宿主：平台矩阵与产物、**宿主自更新**（latest.json + minisign 验签，与组件更新是两条通道两个版本号）、Node runtime（钉版、只取 bin/node、随包分发）、组件分发（进程内解压、原子安装）、**多组件监管**（runtime-profile.json 的 components 清单；组件名不能长得像版本号）、版本目录/GC/回滚/并发锁、进程生命周期（spawn/探活/**崩溃重启/退出级联/失败回滚**——已接线）、环境注入（封闭集）、免密导航（每轮启动只送一次、票据 take() 一次、origin 逐字相同、组件自报地址为唯一权威）、宿主自有 UI、系统集成（自启/托盘/首次提权 helper）、免密票据（0600、数据目录、不入注入集）。

归组件：服务本体与 API、运行时事实（/health、端口自报、事实文件）、start/version 自报、免密校验（200 铸票 / 403 不认 / 409 认但无账号）、配置目录（经 `DEVANYWHERE_HOME` 重定向）。

「这个功能该放哪侧」的争议先在此表登记归属；组件能力缺失先在组件仓开 issue 论证（模板见 `.github/ISSUE_TEMPLATE/component-capability.md`），**不把组件能力搬到宿主编实现**。

## 四、不变量（违反即缺陷）

1. 宿主从不用外部命令解包——进程内 tar/zip 实现。
2. 宿主从不使用用户本机的 node/npm/git——组件由自带 node 执行。
3. 宿主从不假定端口——注入 → 契约 → 偏移 → 读回组件自报，读回为唯一权威。
4. 组件永远不碰系统态；特权操作只在宿主系统级 helper，且同机只存在一个。
5. 跨端契约字段任一处丢失 = 全链路故障——生产/传输/消费同批改、加断言、留可读事实。
6. 组件永远在用户态运行，不提权。
7. `DEVANYWHERE_HOME` 命名空间隔离——GUI 装态与 CLI 装态（`~/.p2p-net`）互不争用。
8. 注入组件的环境变量集合封闭（`manager/src/paths.js` `componentEnv()` 声明集——经典组件含 `DVA_SUPERVISOR`；票据刻意不入集），且**注入什么必须读回什么**（`installMode === 'component'` 才认领）；收紧契约前先从公网拉各平台构件验证读不读。
9. 宿主自更新与组件更新互不牵连——两条通道、两个清单、两个版本号；更新签名私钥只存在于控制机，不进 CI/git（OSS 构建的签名分离见根目录 [BOUNDARY.md](../BOUNDARY.md) §4）。
10. 免密登录是一次会话不是一次注入——票据生命周期 = 组件实例生命周期（不得每轮重铸，恒 403 教训在案）；票据只出现在一次导航里（take 非 clone）；组件说不认就不把浏览器送过去。

## 五、已裁决事项

- 激活策略：Dock + Cmd-Tab + 菜单栏三者都有（Regular + Tray）；登录拉起后直接显示窗口。
- 系统级安装不放弃，提权攒到首次运行一次问完。
- 宿主不依赖私有 npm registry（公开 npm 公共 registry 可达性按环境自担，装机 CLI 有镜像面处理）。
- appId = `com.devanywhere.desktop`，productName = `DevAnyWhere Desktop`；NSIS 隔离 hooks 四挂点结构保留作防御。
- 引擎是第二被管组件；引擎端口 19727/19728 为契约钉死（pinnedPorts），不参与端口注入/偏移；CLI/GUI 共存走 detect-and-adopt（探 19727/status，活则认养只读，不监管生命周期）。
- **updater 三面（endpoints/pubkey/signingIdentity）为构建期注入**——仓内 `tauri.conf.json` 只持占位，`check-config.mjs` 执法（见 [BOUNDARY.md](../BOUNDARY.md) §4）。

## 六、已知缺口（诚实记录）

- 真实「注销-登录拉起」端到端证据——linux 已真证（XDG 自启项→注销→重登录→宿主自动拉起+组件健康）；win 待 RDP 测试用户；mac 登记既有正向证据（SMAppService 登录项状态），真注销待补。
- Linux 自启全量——mac SMAppService + linux XDG autostart 登录拉起已证；win HKCU-Run 待。
- 干净机器验收——三平台开源构建的干净机器验收随公开 CI 构建链落地后补。
- 点击式自更新闭环——mac 双腿真机翻牌已证（真检查/真验签/真换包/重启自报）；win/linux 翻牌 UI 待仪器解锁。
- Windows/Linux 安装包签名姿态（一期接受 SmartScreen 警告，知情裁决在案；开源构建本就不携带商业签名身份）。

## 七、归因分级与实验纪律

因果声明必带【实测】/【推断】/【未验证】；「根因/修复方向」只许【实测】级。实验纪律：预注册对照、单变量、混杂先排除、原始证据全留、失败也是交付。对外发布的证据（issue/PR）贴命令与输出，不贴断言。
