# manager — Node 侧生命周期管理器

组件的下载 → sha256 校验 → 进程内解压 → 原子安装 → 监管。入口 `src/index.js`，
由 Rust 壳（`../src-tauri/`）以唯一接口方式执行。总览见 [../README.md](../README.md)；
宿主→组件的注入契约见 [../docs/env-contract.md](../docs/env-contract.md)（那是宿主
**注入给**组件的集合；本页是 manager 自身**读取**的环境变量）。

## 环境契约（manager 自身读取的变量）

纪律与 desktop/docs/env-contract.md 一致：**仓内不带任何生产地址/私面值**——
更新源与下载回退全部环境注入，缺省形态「缺失=响亮人话错，绝不静默」。

| 名字 | 谁注入 | 读者 | 含义 | 未设置时 |
|---|---|---|---|---|
| `DVA_LATEST_MANIFEST_URL` | 宿主构建期 / operator-config | `src/instance-config.js` `resolveLatestManifestUrl()`（`ensureEngineConfig` 缺省参数链） | 装机清单（latest.json）通道，instance 块投影为引擎 `config.json` | `UPDATE_SOURCE_NOT_CONFIGURED` 人话错（指名本变量与注入方法）；认养态（adopted）不需要它 |
| `DVA_COMPONENT_MANIFEST_URL_<NAME>` | 宿主构建期 / operator-config | `src/components.js`（profile `manifestUrl` 为空时按组件名大写拼变量名，如 `DVA_COMPONENT_MANIFEST_URL_WORKBENCH`） | 组件清单（manifest.json）地址；runtime-profile.json 里的 `manifestUrl` 是占位空串 | 为空 → `resolveArtifact` 抛 `NO_MANIFEST_URL` 人话错（message/hint 指名该组件的变量） |
| `DVA_COS_FALLBACK_RULES` | operator 运行环境（可选） | `src/install.js` `fallbackRulesFromEnv()` / `cosFallbackUrl()` | 下载回退规则表，JSON 数组 `[{"hostSuffix":"…","targetPrefix":"…"}]`：hostname 以 `hostSuffix` 结尾（前导点=显式标签边界）→ 回退 `targetPrefix + 原路径`（同源代理供同一对象，sha256 双通道覆盖） | 空表 = 不回退（对任何 URL 返回 null，单通道下载）；**设了但形状坏** = `FALLBACK_RULES_MALFORMED` 人话错（静默丢回退会掩盖跨境故障，故响亮） |

优先级规则：

- `ensureEngineConfig` 显式传 `manifestUrl` 参数 > `DVA_LATEST_MANIFEST_URL` env；
- 组件 profile 的非空 `manifestUrl` > `DVA_COMPONENT_MANIFEST_URL_<NAME>` env；
- `download()` 的显式 `fallbackUrl` 参数（测试注入面）> `DVA_COS_FALLBACK_RULES` 派生。

测试零依赖真凭据：回环 TLS 夹具（`test/helpers/loopback-tls.js`）由 devDependency
`selfsigned` 在测试时内存生成（仓内无静态私钥文件）；规则注入用占位主机名
（`*.example.com`）。
