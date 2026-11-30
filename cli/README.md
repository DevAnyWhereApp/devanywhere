# @devanywhere/cli — DevAnyWhere 终端装机 CLI

一条命令把家中/办公区机器装好：拉装机清单 → 引擎与编码工作台全局安装（sha256 校验）→
注册常驻服务 → 打印手机入口。命令面：`devanywhere install / login / start / service /
doctor / status / self-test / uninstall [--purge]`。

## 安装

公共 npm 通道：

```sh
npm install -g @devanywhere/cli
```

装机通道（由发布环境提供的 one-liner；安装包通道经环境变量注入，见下表）在终端执行
运营者公布的安装命令即可——脚本全程用户态（无 sudo/无管理员），macOS / Linux / Windows
通用流程：探测平台 → 下载钉版 Node 运行环境（sha256 校验）→ 安装本 CLI → 写自包含启动壳
→ 进入登录。

## 环境契约（本 CLI 自身读取的变量）

纪律与 desktop/manager 一致：**仓内不带任何生产地址/私面值**——清单通道与下载回退全部
环境注入，缺省形态「缺失=响亮人话错，绝不静默」；占位缺省（`example.invalid`）不指向
任何真实通道。

| 名字 | 谁注入 | 读者 | 含义 | 未设置时 |
|---|---|---|---|---|
| `DVA_MANIFEST_URL` | 发布环境 / operator 配置 | `lib/manifest.js` `resolveManifestUrl()`（`fetchManifest` 缺省参数链） | 装机清单（latest.json）主通道；官网通道 `https://devanywhere.cn/latest.json`（公开事实）恒为回退 | 人话错（指名本变量与注入方法）；显式 `url` 参数优先（单通道，测试/灰度面） |
| `DEVANYWHERE_ENGINE_PKG` | 发布环境（可选） | `lib/pkg-names.js` `enginePkg()`（engine/resolve/uninstall/wrappers 四处消费） | 引擎 npm 包名，缺省 `@devanywhere/p2p-net`；全名覆盖（值形如 `@scope/name`），入口拼接/卸载名/壳入口随之 | 缺省名生效 |
| `DEVANYWHERE_UI_PKG` | 发布环境（可选） | `lib/pkg-names.js` `uiPkg()` | 编码工作台 npm 包名，缺省 `@devanywhere/ui`；覆盖语义同上 | 缺省名生效 |
| `DVA_COS_FALLBACK_RULES` | operator 运行环境（可选） | `lib/install.js` `fallbackRulesFromEnv()` / `cosFallbackUrl()` | 下载回退规则表，JSON 数组 `[{"hostSuffix":"…","targetPrefix":"…"}]`：hostname 以 `hostSuffix` 结尾（前导点=显式标签边界）→ 回退 `targetPrefix + 原路径`（同一对象双通道，sha256 覆盖） | 空表 = 不回退（单通道下载）；**设了但形状坏** = 人话错（静默丢回退会掩盖跨境故障，故响亮） |
| `DEVANYWHERE_CLI_TGZ_URL` | 发布环境（装机脚本） | `assets/i.sh` / `assets/i.ps1` | CLI 自身安装包（tgz）下载通道 | 占位缺省 `https://cli-tgz.example.invalid/devanywhere-latest.tgz`（不指向任何真实通道） |

优先级规则：

- `install`/`fetchManifest` 显式 `manifestUrl` 参数 > `DVA_MANIFEST_URL` env >（未设即人话错；
  官网通道只作 env 主通道的第二回退，不作静默缺省）；
- best-effort 消费面（upsell 品牌档位/升级深链）用宽松解析：`DVA_MANIFEST_URL` > 官网通道
  （拉取失败本就静默降级，不挡主流程）；
- `downloadVerified` 的显式规则参数（测试注入面）> `DVA_COS_FALLBACK_RULES` 派生。

> 同一 latest.json 工件在桌面 manager 侧的环境名是 `DVA_LATEST_MANIFEST_URL`（见
> [`desktop/manager/README.md`](../desktop/manager/README.md)）——同一工件，各组件 env 名各异。

## 包名与目录同源

npm 全局安装目录随 package.json `name` 走（`@devanywhere/cli` →
`node_modules/@devanywhere/cli`）。启动壳入口推导（`lib/wrappers.js`）与装机脚本启动壳路径
（`assets/i.sh` / `assets/i.ps1`）都从该名字同源推导/对拍——改名只动 `package.json` 一处。

## 开发

```sh
npm test          # node --test（全注入，零真实网络/npm）
npm pack --dry-run # 白名单对拍：bin/lib/assets/vendor 进包，test/ 不进
```
