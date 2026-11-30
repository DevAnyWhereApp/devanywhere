# Boundary Contract — what is open, what is not, and why

> This document is a **public commitment**. It describes where DevAnyWhere draws the
> line between its open-source data plane and its closed control plane, and the
> promises we make about that line. It is binding on the project, not on you.
> 简体中文版本见下文。

## 1. The cut: data plane vs control plane

DevAnyWhere follows the Supabase pattern: everything that has meaning for a
**single-tenant, self-hosted instance** is open source; everything that only has
meaning at **multi-tenant, hosted-operation scale** stays closed. The cut runs
between the data plane and the control plane — not between "some code" and
"other code".

### Open (the data plane)

| Repository | License | What it is |
|---|---|---|
| [`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net) | MIT | The transport engine: tunnels, relay, signaling, pairing; the PWA; self-hosted backend package (DDL + protocol Edge Functions); protocol contracts |
| [`DevAnyWhereApp/devanywhere-ui`](https://github.com/DevAnyWhereApp/devanywhere-ui) | AGPL-3.0-or-later | The workbench: coding-agent UI + local server (six provider runtimes, sessions, terminals, files) |
| **`DevAnyWhereApp/devanywhere`** (this repository) | MIT | The desktop host: Tauri shell, component manager, install CLI; product documentation; this boundary contract |

A self-hoster can run a **complete, full-featured, free-only instance** from these
three repositories alone. Self-hosting is not a crippled edition: the free tier of
the hosted service and the self-hosted instance expose the same feature set, and
paid triggers (quotas beyond free, managed relays, white-labeling) are all
server-side concerns of the hosted service — none of them are removed features
of the open code.

### Closed (the control plane)

- **Managed account service operations** — the hosted deployment's billing
  integration, quota operations, and customer support (the billing *interfaces*
  the open code speaks are documented; the hosted implementation is not).
- **The managed update channel** — the publishing operation and commercial
  signing used for managed installs (see §3). The public distribution URLs
  users download or self-update from are public product facts (like an npm
  registry URL) and may appear in source; the channel's operation, credentials,
  and internal topology remain closed.
- **The managed relay fleet** — its topology, credentials, and operations.
- **Franchise / white-label operations** — commercial licensing and tenant
  provisioning.
- **Brand assets and trademark enforcement** — see [TRADEMARK.md](TRADEMARK.md).
- **Commercial signing identities** — code-signing certificates and update-signing
  keys used for commercial builds never appear in open repositories.
- **Operational secrets** — credentials, internal bucket/topology names,
  private production endpoints, machine inventories. Open repositories never
  carry credentials or internal infrastructure facts. Public distribution
  endpoints are product facts and may appear in source; build-time injection
  may provide channel-specific values.

**Why closed:** these exist only to operate *our* hosted service at scale. Openness
there would not help you self-host (there is nothing to self-host — it is our
operations, not a product), while it would hand our hosting business to whoever
wants to run it without building it.

## 2. The four public commitments

1. **The data plane stays open — all of it.** The engine, the workbench, the
   desktop host, the install CLI, the self-hosted backend package, and the
   protocol contracts are open source. There is no "open core" upsell inside
   these layers.
2. **The control plane stays closed — and that is a *service* boundary, not a
   code boundary.** Closed means we do not publish our operations. It does not
   mean the open code secretly depends on closed code: a self-hosted instance
   never phones a closed component to function.
3. **Already-opened code will never be pulled back.** We will not re-license the
   open repositories to a source-available or closed form, and we will not
   retire an open repository in favor of a closed successor. (The industry has
   shown why this promise needs to be explicit; we are making it anyway.)
4. **Licenses will never change.** This repository is and stays MIT;
   `p2p-net` is and stays MIT; `devanywhere-ui` is and stays AGPL-3.0-or-later.
   No escape clause, no "for the next twelve months" wording. If we ever stop
   maintaining a repository, it is archived as-is under its license — not moved
   behind a closed door.

## 3. Two distribution channels, on purpose

- **OSS channel (free):** GitHub Releases of this repository carry
  open-source desktop builds produced by GitHub-hosted CI, with update feeds
  pointing at GitHub Releases. Signature material for these builds is separate
  from any commercial signing identity (see §4).
- **Managed channel (paid operations):** managed installs receive updates from
  the project's hosted update infrastructure. This channel exists because
  download reliability inside certain network environments differs from the
  global one; it is a paid operations surface, not a feature gate. The open
  code does not hardcode either channel: endpoints and signing material are
  injected at build time (see below).

Neither channel is "the real one". They serve different markets; the open
channel is a first-class distribution path, permanently.

## 4. Signing separation

Open-source builds from this repository are produced without a commercial
code-signing identity and without the commercial update-signing key. If/when
open builds ship an updater signature, it uses a dedicated open-source signing
key pair, generated for and scoped to the open channel only. The updater
endpoints and public key embedded in a build are **build-time injections**, not
repository contents — a public checkout contains neither.

## 5. Enforcement

This contract is enforced where it is testable:

- Open repositories are continuously scanned (from the project's private
  operations side) for credential shapes, bucket names, and operational
  identifiers; findings fail loudly.
- Public CI in this repository runs content checks that assert no operational
  secrets or commercial signing material are present (see
  `.github/workflows/`).
- The updater/signing surfaces of the desktop host are asserted by
  `desktop/check-config.mjs` (no embedded endpoints, no embedded public key, no
  signing identity in the repository copy of `tauri.conf.json`).

## 6. History note

The three open repositories were published as **fresh exports**: their git
history starts at the open-sourcing commit and contains no prior history. The
projects' earlier history remains in private archives. This is a deliberate
hygiene decision, documented here so nobody goes looking for a "missing"
past.

---

# 边界契约——什么开、什么不开、为什么

> 本文档是**公开承诺**。它描述 DevAnyWhere 在开源数据面与闭源控制面之间的界线，
> 以及我们对该界线的承诺。它约束项目本身，不约束你。

## 1. 切法：数据面 vs 控制面

DevAnyWhere 采用 Supabase 模式：对**单租户自托管实例**有意义的一切开源；只在
**多租户托管运营**尺度下才有意义的一切闭源。刀口划在数据面与控制面之间——不是
"这些代码"与"那些代码"之间。

### 开（数据面）

| 仓库 | 许可证 | 内容 |
|---|---|---|
| [`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net) | MIT | 传输引擎：隧道、relay、信令、配对；手机 PWA；自托管后端包（DDL+协议 Edge Functions）；协议契约 |
| [`DevAnyWhereApp/devanywhere-ui`](https://github.com/DevAnyWhereApp/devanywhere-ui) | AGPL-3.0-or-later | 工作台：coding agent UI + 本地服务（六家 provider 运行时、会话、终端、文件） |
| **`DevAnyWhereApp/devanywhere`**（本仓） | MIT | 桌面宿主：Tauri 壳、组件 manager、装机 CLI；产品文档；本边界契约 |

自托管者仅凭这三个仓库即可跑起**完整、全功能、free-only** 的实例。自托管不是
阉割版：托管服务免费档与自托管实例暴露同一功能集，收费触发点（超出免费的配额、
托管 relay、白标）全部是托管服务的服务端事务——开源代码里没有"被删掉的功能"。

### 闭（控制面）

- **托管账号服务运营**——托管部署的计费集成、配额运营、客户支持（开源代码
  对接的计费*接口*有文档；托管实现不公开）。
- **托管更新通道**——托管安装所用的发布运营与商业签名（见 §3）。用户下载或
  自更新所用的公读分发 URL 是公开产品事实（性质等同 npm registry URL），可出现在
  源码中；通道的运营、凭据与内部拓扑仍闭。
- **托管 relay 机队**——拓扑、凭据、运营。
- **Franchise / 白标运营**——商业授权与租户开通。
- **品牌资产与商标执法**——见 [TRADEMARK.md](TRADEMARK.md)。
- **商业签名身份**——商业构建的代码签名证书与更新签名私钥永不出现在开源仓。
- **运营秘密**——凭据、内部桶名/拓扑、私有生产端点、机器台账。开源仓永不
  携带凭据或内部基础设施事实。公读分发端点是产品事实，可出现在源码中；构建期
  注入可提供通道专属值。

**为什么闭：** 这些只为运营*我们的*托管服务而存在。开源它们无助于你自托管
（没有可自托管之物——那是我们的运营，不是产品），却会把手中的托管业务拱手
让给不想建设只想运营的人。

## 2. 四条公开承诺

1. **数据面全开——全部。** 引擎、工作台、桌面宿主、装机 CLI、自托管后端包、
   协议契约全部开源。这些层内没有"open core"式的付费解锁。
2. **控制面闭源——且那是*服务*边界，不是代码边界。** 闭源指我们不公开自己的
   运营。不指开源代码暗中依赖闭源代码：自托管实例永不因缺某个闭源组件而
   残废。
3. **已开源层绝不回缩。** 我们不会把开源仓改许可为 source-available 或闭源
   形态，也不会用闭源后继取代已开源仓库。（行业已经演示过为什么这句话必须
   明说；我们照说。）
4. **许可证永不变更。** 本仓是且始终是 MIT；`p2p-net` 是且始终是 MIT；
   `devanywhere-ui` 是且始终是 AGPL-3.0-or-later。没有逃生条款，没有
   "未来十二个月内"措辞。若某仓停止维护，它按原许可证归档——不会被挪到
   闭源门后。

## 3. 两条分发通道，设计如此

- **OSS 通道（免费）：** 本仓 GitHub Releases 承载 GitHub-hosted CI 产出的
  开源桌面构建，更新源指向 GitHub Releases。这些构建的签名材料与任何商业
  签名身份相互独立（见 §4）。
- **托管通道（付费运营）：** 托管安装从项目托管更新基础设施收取更新。该通道
  存在的原因是特定网络环境下的下载可达性与全球通道不同；它是付费运营面，
  不是功能闸门。开源代码不硬编码任何一条通道：端点与签名材料均为构建期
  注入（见下）。

没有哪条通道是"正牌"。它们服务不同市场；开源通道是一等分发路径，永久。

## 4. 签名分离

本仓产出的开源构建不携带商业代码签名身份，不携带商业更新签名钥。开源构建
若携带 updater 签名，使用专为其新生成的开源钥匙对，只作用于开源通道。构建内
嵌的 updater 端点与公钥是**构建期注入**，不是仓库内容——公开检出里两者皆无。

## 5. 执法

本契约在可测处执法：

- 开源仓由项目私有运营侧持续扫描凭据形态、桶名与运营标识；命中响亮失败。
- 本仓公开 CI 运行内容检查，断言运营秘密与商业签名材料不在仓内（见
  `.github/workflows/`）。
- 桌面宿主的 updater/签名面由 `desktop/check-config.mjs` 断言（`tauri.conf.json`
  的仓内副本无内嵌端点、无内嵌公钥、无签名身份）。

## 6. 历史注记

三个开源仓以 **fresh export** 形态发布：git 历史始于开源提交，不含更早历史。
项目更早的历史留在私有归档。这是刻意的卫生决策，在此注明，免得有人寻找
一段"缺失的"过去。
