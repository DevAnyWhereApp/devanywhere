# 宿主 → 组件：环境变量契约

本文件是"宿主启动组件时注入了什么、组件读什么、不注入会怎样"的**唯一事实源**。
由宿主与组件两侧盘点确认后落地，2026-09-15（fresh export，两侧原 issue 编号留在前代仓）。

一句话纪律：**注入的集合是封闭的，集合里每一个名字都必须在组件里有真实读者。**
宿主导出一个组件不读的变量，不是"声明"，是"信念"——它让宿主以为告知了事实，而组件从未听见。

## 一、契约表

| 名字 | 谁设置 | 组件谁读 | 含义 | 未设置时的默认值 |
|---|---|---|---|---|
| `DEVANYWHERE_HOME` | 宿主 `desktop/manager/src/paths.js` `componentEnv()` —— **每个组件一个值**：默认组件是 `<dataDir>/component-home`（历史路径，里面装着用户的登录库），其余组件是 `<dataDir>/component-home/<name>`（`desktop/manager/src/components.js`） | `server/shared/utils.ts` `getConfigDir()`（`server/load-env.ts:46` 手抄同一规则） | 组件的配置根（命名空间隔离） | `~/.devanywhere` —— **v2 的命名空间**；实测两个产品会写同一个 `local-server.json`，所以这个默认值在宿主内等于故障 |
| `DEVANYWHERE_INSTALL_MODE` | 同上（`'component'`） | `server/shared/utils.ts` `resolveInstallMode()` → `server/index.ts` 的 `/health` 载荷与 `local-server.json` marker | 我是**怎么**被装上的 | `'npm'`（`utils.ts` 的 `\|\| 'npm'`）——在宿主内是**错值**，且宿主会把这个错值抄进自己的运行态 |
| `DVA_COMPONENT_HOST` | 同上（`'1'`） | `server/modules/cli/cli.service.ts` `resolveUpdateFact()`（决定 `update --check --json` 的 `context` / `actionRequired`） | 我在宿主内运行 | 组件按 `standalone` 处理 → `actionRequired: 'self'`，即建议自我更新（宿主内不可能做到） |
| `DVA_NO_UPDATE_CHECK` | 同上（`'1'`） | `server/modules/cli/cli.service.ts` 的 `start` 分支 | 跳过启动时的 npm registry 静默探针 | 探针照跑：私有 npm registry 在大陆不可达且会 stall，宿主内属于纯损耗 |
| `SERVER_PORT` | 宿主 `desktop/manager/src/lifecycle.js` `startComponent()`（先协商出空闲端口） | `server/index.ts:277` | 绑定的端口 | `3001` —— 会与别的进程撞车，症状是白屏而日志空白 |
| `HOST` | 同上（`127.0.0.1`） | `server/index.ts:278` | 绑定地址 | `0.0.0.0` —— 监听所有网卡，宿主内不可接受 |
| `DVA_AUTO_LOGIN_TOKEN` | 宿主 `desktop/manager/src/autoLogin.js` `resolveTicket()`（`index.js` 的 start / update 两条路径调用，`lifecycle.js:233` 仅在取到值时注入）。取值顺序：启动器环境给了就用它 → 否则读已存的票据 → 否则铸一枚并存下 | `server/modules/auth/auth.module.ts:36` | 免密票据 | 无免密，需正常登录 |

前四行是 `componentEnv()` 注入的**全部**内容（封闭集合）；后三行由启动路径的调用方按需追加。
一条测试与一条 CI 规则把这张表钉住，见第三节。

## 一之二、票据的另一半：谁去访问校验端点

注入只是链路的一半。组件实现的是 `GET /api/auth/auto?ticket=…`，它**只在被浏览器访问时**
才把会话写进 `localStorage['auth-token']`；宿主不访问它，用户看到的就是一个未登录的工作台
。四段路，两侧各管两段：

| 段 | 归谁 | 落点 |
|---|---|---|
| ① 铸票与存放 | 宿主 | `desktop/manager/src/autoLogin.js` `resolveTicket()` → `<dataDir>/auto-login-ticket`（0600、原子写） |
| ② 注入 | 宿主 | `lifecycle.js` → `DVA_AUTO_LOGIN_TOKEN`（start 与 update 两条路径都带，见 `update.js` 的 `ticket` 参数） |
| ③ 校验 | 组件 | `auth.service.ts` `loginWithTicket()`：无票据或不匹配 = **403**；匹配但还没有账号 = **409** |
| ④ 导航 | 宿主 | manager 先问一次（`askAcceptance()`），把结论作为事实 `autoLogin` 交给 Rust；**只有 `ready`（200）** 时 Rust 才把 webview 送到 `${组件自报的 url}/api/auth/auto?ticket=…`，且每轮启动**只送一次**（`Facts::pending_auto_login` 是 `take()` 而不是 `clone()`） |

两条由此定下来的性质：

- **票据的生命周期 = 组件实例的生命周期。** 组件在启动时把环境变量读一次，之后一直拿它比较，
  所以宿主**不能**每次启动重铸：重铸等于拿着组件没见过的值去问，结果恒 403。票据存在数据目录里，
  下一次启动接着用（显式给了 `DVA_AUTO_LOGIN_TOKEN` 时以环境为准，且**不落盘**）。
- **origin 必须逐字一致。** `localStorage` 按 origin 分库，`localhost` 与 `127.0.0.1` 是两个库
  （本机实测：`~/Library/WebKit/com.devanywhere.host/WebsiteData/Default/*/origin` 里两者各占
  一个目录）。所以导航 URL 一律**在组件自报的 url 后面接路径**，宿主不自己拼主机名 —— 写票据的
  origin 与打开工作台的 origin 因此是同一个字符串，而不是「应当相同」。

**canonical 名的取法**：取"**消费者已经在读、且有测试覆盖**"的那个名字（组件仓 `DVA_COMPONENT_HOST` /
`DEVANYWHERE_INSTALL_MODE` 均有测试），宿主对齐组件，组件零改动。这避免了"统一前缀"式改名要两侧
同批改 + 保留一个 release 别名的代价 —— 前缀审美不值得一次契约迁移。

## 二、为什么这份契约需要机器门禁

2026-09-15 实测（两仓各自当时顶点，fresh export 后 SHA 不再可考）：

1. **死变量**：宿主导出一个形如 `*_COMPONENT_HOST` 的名字，组件全仓（含测试）从不出现它；
   组件读的是 `DVA_COMPONENT_HOST`。两侧各说各话，这个变量**一周内完全无效**。
2. **错误事实**：`DEVANYWHERE_INSTALL_MODE` 组件读、宿主不注入 → 组件在宿主内必然自报
   `installMode: 'npm'`，而宿主把读回值写进运行态并对外回报（`index.js:146`）。
3. **悬空能力**：组件的 `update --check --json`（`UpdateCheckFact`）现无消费者。宿主按设计
   从 manifest 自判版本（`desktop/manager/src/update.js:16-18`），**不接驳**：这是给
   standalone 用户与 agent 用的公开接口，不是"待接线"的宿主职责。修好输入后它在宿主上下文里
   会回 `context: 'host'` + `actionRequired: 'host'`，是正确答案。

## 三、门禁（两条，都在本仓）

| 门禁 | 位置 | 咬什么 |
|---|---|---|
| 契约等价断言 | `desktop/manager/test/lifecycle.test.js` 「the component environment is exactly the declared contract, no more and no less」 | `componentEnv()` 的注入键值集合 **deepEqual** 一张在测试里写全的契约表。改名、增删名字都会红；期望值**不从实现推导**（否则改名两侧一起变，等于没断言） |
| 死名字禁令 | 发布工程面 invariants 门禁（规则 4 `dead-env-contract-name`；执行件随发布链）；本仓执法面 = 下一行契约等价断言 | 死名字以任何形式出现在 `desktop/` 下即红，并指名 canonical 名 |
| 免密四段路 | `desktop/manager/test/auto-login.test.js` | 铸票/存放/覆盖顺序、URL 的 origin 逐字取自组件自报地址、空票据不拼 URL、四个 verdict 与「只有 200 才导航」的对应；末两条跑**真进程**：宿主注入的票，组件自己的 `/api/auth/auto` 认（200/409），换一枚就 403 |
| 首启「已登录」 | 验收套件 mac 驱动 §5b（断言在验收自洽审计器里点名钉住；执行件属发布工程面 e2e/acceptance） | 宿主存的票组件认不认；票据铸出的会话能不能过 `/api/auth/user`；**webview 自己的 localStorage 里有没有 `auth-token`**（跑前跑后对比，防止拿上一次运行的会话顶账） |

四条都在既有 CI workflow 里跑（manager tests 进本仓 CI；invariants 与 acceptance 执行件随发布工程面），
**不新增 workflow 步骤**。免密那两条来自一次真实事故复盘：那段链路的四段里断的是第
④ 段，而当时的三条门禁没有一条会红 —— 它们问的都是「注入对不对」，没有一条问「用户到底登没登上」。

## 四、`isOurComponent()` 的收紧（已解锁，2026-09-15）

`desktop/manager/src/lifecycle.js` 的 `isOurComponent()` 现在要求三项：`status: 'ok'` + `version` 是字符串
+ **`installMode === 'component'`**。第三项是这张契约表的**读回**：宿主注入什么，组件就必须报什么回来。
一个报不出注入值的组件，是没收到契约其余部分的组件 —— 尤其是 `DEVANYWHERE_HOME`，那条把 v3 挡在
v2 的 `~/.devanywhere/` 之外的隔离。

### 为什么当时不能加（保留，勿凭直觉倒推）

2026-09-15 实测当时线上清单的六个 3.0.0 构件（`manifest-beta.json`，原样下载并解包核对 sha256）：

| 构件 | sha256（前 12） | `dist-server/server/index.js` 里的 installMode | 是否读 `DEVANYWHERE_HOME` |
|---|---|---|---|
| `mac-x64` | `6d849a351bb2` | `const installMode = 'npm'`（字面量） | 否 |
| `mac-arm64` | `e0bcf4faecd4` | `const installMode = 'npm'`（字面量） | 否 |
| `win-x64` | `2d943d56ac04` | `const installMode = 'npm'`（字面量） | 否 |
| `win-arm64` | `ed2c46bd314b` | `resolveInstallMode()` | 是 |
| `linux-x64` | `82d02716bd35` | `resolveInstallMode()` | 是 |
| `linux-arm64` | `4b8148f0d6f7` | `resolveInstallMode()` | 是 |

前三个构件产自组件「installMode / 配置根可重定向」改动（随 3.0.1 发布）合并**之前**的快照，因此**注入什么都会报 `npm`**。
来源可证（组件仓改动历史，fresh export 后 SHA 留在前代仓）：该字面量由初始提交引入、由上述改动删除，而这三个构件的包内仍是那个字面量。
**若当时收紧**，`start` 会在 90 秒就绪窗口里一直认不出自己的组件，最后 `COMPONENT_NOT_READY`
—— 即 macOS 双架构 + Windows x64 三个平台开箱即坏。所以当时只改了 JSDoc，把解锁条件写在这里。

**当时的行为复现（本机 Intel Mac，解包线上 mac-x64 构件，注入契约后启动）**：

```
$ DEVANYWHERE_HOME=/tmp/wb-probe-comp DEVANYWHERE_INSTALL_MODE=component \
  DVA_COMPONENT_HOST=1 DVA_NO_UPDATE_CHECK=1 SERVER_PORT=19537 HOST=127.0.0.1 \
  node dist-server/server/index.js
$ curl -s http://127.0.0.1:19537/health
{"status":"ok","timestamp":"...","installMode":"npm","version":"3.0.0"}      # ← 注入被这个构件无视
$ ls -A /tmp/wb-probe-comp        # 0 项：DEVANYWHERE_HOME 同样被无视
$ cat $HOME/.devanywhere/local-server.json   # 反而写进了 v2 命名空间
```

### 解锁条件与解锁证据（2026-09-15）

**解锁条件**：清单指向的六个构件全部来自含 `#19` 的构建（判据 = 每个构件的
`dist-server/server/index.js` 含 `resolveInstallMode()`，且 `dist-server/server/shared/utils.js` 含
`DEVANYWHERE_HOME`）。

**满足证据**：组件 3.0.1 发布后，从公网逐构件复核（`manifest-beta.json?t=<epoch>`，
manifest 声明 `components.workbench.version == "3.0.1"`，六键齐全；下载字节的 sha256 与清单逐字吻合）：

| 构件 | sha256（前 12，与清单核对） | `index.js:43` | `resolveInstallMode()` | `const installMode = 'npm';` 计数 | `utils.js` 读 HOME |
|---|---|---|---|---|---|
| `mac-x64` | `c034eff13ed8` | `const installMode = resolveInstallMode();` | 1 | 0 | 是 |
| `mac-arm64` | `0748e69eadd3` | 同上 | 1 | 0 | 是 |
| `win-x64` | `7bf10f5977fb` | 同上 | 1 | 0 | 是 |
| `win-arm64` | `926e9b7781e7` | 同上 | 1 | 0 | 是 |
| `linux-x64` | `c9cfae43f193` | 同上 | 1 | 0 | 是 |
| `linux-arm64` | `086bf9556508` | 同上 | 1 | 0 | 是 |

（`linux-x64` 是 3.0.0 时唯一读注入值的平台，用它做前后对照：同一份检查在 3.0.0 上
`mac-x64` 报字面量、`linux-x64` 报 `resolveInstallMode()`，在 3.0.1 上六个全部一致。）

**落地**：谓词加一项（`lifecycle.js`）+ 两条测试（`desktop/manager/test/lifecycle.test.js`：
「三态判定」逐例断言 `installMode` 缺失 / `npm` / `component` / 大小写不符，以及
「运行中的旧组件不被认领、宿主启动替代件」的真进程用例）。JSDoc 已改成与实现一致，
并保留上面这段"当时为什么不能加、什么变了才加"的历史。

## 五、改这份契约的流程

1. **两仓各一 PR，同批合并**（本仓宪法 §四：一次跨仓改动 = N 个 PR）。宿主 PR 改注入，
   组件 PR 改读取端与测试；只在组件已读该名字时，宿主才可以单独发版。
2. 本仓改动必触发两条门禁（第三节）——门禁红即意味着契约表需要同步更新。
3. 更新本文件的表格与"未落地项"，并检查 `desktop/README.md` 的禁令清单（规则 4 已列入）。
4. **注入侧的每一次收紧都要先问"线上构件读得到吗"**：注入值是单向的（宿主写、组件读），
   宿主单方面的正确不等于链路上的正确。第四节那张 sha256 表就是这条的模板 —— 收紧前
   从公网把每个平台的构件拉下来，看它是不是真的读。
