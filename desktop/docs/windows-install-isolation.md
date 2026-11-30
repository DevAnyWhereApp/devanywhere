# Windows 安装隔离：v3 与 v2 / 0.9.x 共存

> 写作 2026-09-15。由来：验收在 Windows 测试机上实测到 `%LOCALAPPDATA%\DevAnyWhere`
> 里躺着 v2 的数据与程序文件，而 Tauri NSIS 的 currentUser 默认安装目录正是
> `%LOCALAPPDATA%\<productName>` —— 同一个目录。
>
> 修法在 [`src-tauri/nsis/hooks.nsh`](../src-tauri/nsis/hooks.nsh)（文件头有逐段注释）；
> 隔离门禁属发布工程面（assertion 集见第四节）。
> 本文件记的是**为什么**、**目录怎么选的**、**怎么复测**、以及**还没解决的**。

## 一、隐患（在 Windows 测试机上实测，不是推测）

三条线共用同一个产品名 `DevAnyWhere`，于是共用同一批路径与注册表键：

| 线 | 程序/数据目录 | Add/Remove 键 | 卸载器 |
|---|---|---|---|
| 0.9.x | `C:\Program Files\DevAnyWhere` | `HKLM\...\Uninstall\DevAnyWhere`（0.9.19） | `...\uninstall.exe` |
| v2 | `%LOCALAPPDATA%\DevAnyWhere`（数据+程序）、`C:\DevAnyWhere`（程序） | `HKCU\...\Uninstall\DevAnyWhere`（2.0.0-beta.5） | `C:\DevAnyWhere\uninstall.exe` |
| v3（修复前） | `%LOCALAPPDATA%\DevAnyWhere` ← **与 v2 撞** | `HKCU\...\Uninstall\DevAnyWhere` ← **与 v2 撞** | 同键覆盖 |

按模板执行顺序，不带 hook 装 v3 会依次发生：

1. `.onInit` 里 `RestorePreviousInstallLocation` 读 `HKCU\Software\DevAnyWhere\DevAnyWhere`
   （v2 的安装器写的是 `C:\DevAnyWhere`）→ `$INSTDIR` 被指向 v2 的目录；
2. `Section Install` 里 `Delete "$INSTDIR\$OldMainBinaryName"`，而 `$OldMainBinaryName`
   来自共享卸载键里的 `MainBinaryName=DevAnyWhere.exe` → **删掉 v2 正在跑的那个可执行文件**；
3. 共享卸载键被 v3 覆盖（两代产品同名同键），v2 从"应用和功能"里消失；
4. 重装页面（`PageReinstall`）读同一个共享键，判定"装了旧版本"，**默认勾选
   「卸载后安装」**，用户点下一步就会去执行 v2 的卸载器。

第 4 条是最隐蔽的一条：它发生在任何 `NSIS_HOOK_*` 之前，因此光有安装 hook 挡不住。

## 二、修法

`nsis/hooks.nsh` 做三件事：

1. **目录**：安装目录落在 `%LOCALAPPDATA%\DevAnyWhere v3`（与 v2、与 0.9.x 都不同）。
   判定规则（顺序即优先级）：
   - 被 quarantine 的条目指向 `$INSTDIR` → 那是别人的家，改道；
   - 目录名恰好是 `DevAnyWhere`（任何盘、任何层级）且里面没有 `devanywhere-host.exe`
     → 那是这条产品线的默认名，改道；里面有我们的二进制 = 修复前的 3.0.0 原地升级，不放；
   - 目录里有 `install-daemon.ps1`（v2/0.9.x 每一份安装都带的脚本）→ 别人的，改道；
   - 其余（用户手选目录、`/D=`、本产品上次装的目录）→ 尊重。
2. **注册表**：v3 自己用 `...\Uninstall\DevAnyWhere v3`（`DisplayName=DevAnyWhere v3`），
   v2 的原条目在安装前被"取走"（stash）并在安装完成后原样放回；卸载时同样取走、事后放回。
   取走的判据是 `MainBinaryName`（三线各异：`app.exe` / `DevAnyWhere.exe` /
   `devanywhere-host.exe`）——**不要**用路径判断，因为 `.onInit` 已经先把 `$INSTDIR`
   恢复成 v2 的目录了，路径判据会把 v2 的条目误判成自己的（这正是第一版实现踩的坑）。
3. **可更新性**：本产品把上次安装目录记在自己的键里（`DvaInstallDir`），
   即使共享位置键被别的产品改写，更新也回到原目录；共享位置键在 v3 卸载时交还给 v2
   （否则 v2 下次安装/更新会被指到一个已经不属于它的目录）。

挂点：

| 挂点 | 用途 | 为什么必须是它 |
|---|---|---|
| welcome 页 `MUI_PAGE_CUSTOMFUNCTION_SHOW` | quarantine + 目录判定 | 模板里唯一"在重装页面之前、且 GUI 会跑到"的代码位（`.onGUIInit` / `.onUserAbort` 已被 MUI2 占用） |
| `NSIS_HOOK_PREINSTALL` | 同样的判定，再跑一次 | **silent 安装不跑任何页面回调**（实测），必须由它兜底；GUI 用户改了目录也由它再判一次 |
| `NSIS_HOOK_POSTINSTALL` | 发布自己的条目 + 交还共享键 | 模板此时已写完共享键 |
| `NSIS_HOOK_PRE/POSTUNINSTALL` | 取走/放回 v2 条目，删掉自己的键 | 模板卸载器会删共享键（那是 v2 的数据） |

## 三、目录为什么是 `DevAnyWhere v3`（而不是 `DevAnyWhere\v3` 或 perMachine）

- **兄弟目录，不是子目录**：v2 的卸载器最后会 `RMDir "$INSTDIR"`；把 v3 塞进
  `DevAnyWhere\v3` 等于把文件放进 v2 的树里，"删 v2 目录"这类操作（包括用户手删）会连带 v3。
- **不用 perMachine（`C:\Program Files\DevAnyWhere`）**：这台机器上 0.9.19 就住在那里，
  仍然是撞车；而且要 UAC，把免提权的 currentUser 安装变成管理员安装。
- **目录名带产品名的完整前缀**：`DevAnyWhere v3` 在资源管理器与任务管理器里可辨认，
  且与 `DevAnyWhere` 不构成前缀关系（`DevAnyWhere` 不会匹配到它）。

## 四、门禁与复测

- CI 门禁（发布工程面持执行件）：断言
  `installerHooks` 仍挂在配置上、四个宏都在、`installMode` 仍是 `currentUser`、
  目录名不是 `DevAnyWhere`、文件是纯 ASCII（NSIS 按系统代码页读脚本）。
- 真机复测（Windows 测试机，四步）：
  1. 备份 + 基线：`Compress-Archive "$env:LOCALAPPDATA\DevAnyWhere"` +
     `Get-ChildItem -Recurse | Get-FileHash` 清单；
  2. `Start-Process <安装包> -ArgumentList '/S' -Wait`；
  3. 断言：v3 文件落在 `%LOCALAPPDATA%\DevAnyWhere v3`；v2 目录与清单**逐字节一致**；
     记下 HKCU 卸载表两条（v2 的原条目 + `DevAnyWhere v3`）；
  4. `%LOCALAPPDATA%\DevAnyWhere v3\uninstall.exe /S` → 新目录消失、v2 目录仍逐字节一致。
  脚本：`%TEMP%\win-acceptance.ps1`（本轮验收用过的那份，随 PR 附输出）。

## 五、残留（诚实清单）

1. **快捷方式同名**：模板里是字面 `$SMPROGRAMS\${PRODUCTNAME}.lnk` / `$DESKTOP\${PRODUCTNAME}.lnk`，
   运行时不可改。v3 安装会接管名为 `DevAnyWhere.lnk` 的快捷方式，卸载时会删掉它；
   如果 v2 也建过同名快捷方式，会被接管。非破坏性，但用户可见。
2. **共享位置键**：`HKCU\Software\DevAnyWhere\DevAnyWhere` 在 v3 装着时指向 v3 的目录
   （模板行为，且重装页面需要它指向"当前产品的目录"）；v3 卸载时交还 v2 的目录。
   v2 在 v3 装着期间重装会被指到 v3 的目录（v2 已冻结，且不删文件）。
3. **向导中途取消**：GUI 在 quarantine 之后、安装完成之前被关掉，会让 v2 的条目暂时
   躺在 stash 里（Add/Remove 里暂时看不到）。下一次 v3 安装会先还原再继续；期间 v2 文件完好，
   也可以手工 `C:\DevAnyWhere\uninstall.exe`。
4. **修复前装过 3.0.0 的机器**：`%LOCALAPPDATA%\DevAnyWhere` 里有 `devanywhere-host.exe` 时
   视为本产品目录、原地升级（不搬目录）；当机无 v2 时这是对的，有 v2 时 3.0.0 早已破坏 v2，
   无法回溯。
5. **长期解法**是产品身份分离（三条线的 `productName`/安装目录/注册表键各不相同），
   但那会改所有平台的产物名与目录名，属产品级决策，不在本次修复范围。
6. **一个空注册表键**（2026-09-15 实测）：stash 用完后 `DeleteRegKey` 删掉的是子键
   `HKCU\Software\DevAnyWhere v3\installer`，父键 `HKCU\Software\DevAnyWhere v3`
   会以"0 值 0 子键"的空壳留下。无功能影响（没有任何代码读它、资源管理器不显示），
   但不够干净。下次动 `hooks.nsh` 时在两条 `DVA_RESTORE_STASH_BODY` 的
   `DeleteRegKey` 后各加一行 `DeleteRegKey /ifempty HKCU "Software\DevAnyWhere v3"`
   即可（模板自己对 `MANUKEY` 用的就是这个写法）。**本次发布产物未含这一行 —— 行为改动
   必须在构建之前落地，不能让 main 领先于已发布的二进制。**

## 六、坑（给下一个动 `hooks.nsh` 的人）

- hook 文件在模板 `!define PRODUCTNAME` **之前**被 `!include`：函数体里不能引用
  `${PRODUCTNAME}` / `${UNINSTKEY}` / `SHCTX`，模板定义只在宏展开处可用。
- silent 安装**不跑任何页面回调**（`/S` 实测：连 `.onInit` 之外的页面代码都不执行）；
  passive 会跑 welcome 页的 PRE（跳过页面），GUI 才会跑 SHOW。
- `.onGUIInit` 与 `.onUserAbort` 都已被 MUI2 定义，重复定义会编译失败。
- 文件保持**纯 ASCII**：NSIS 3.x 按系统代码页读脚本，除非有 BOM。
- 改完必须真机复测（第四节四步），"编译通过"证明不了隔离。
