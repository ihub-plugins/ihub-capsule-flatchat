# 单 HTML 软件通用 HTTP 托管规范（v1）

> **一句话**：把一个 `index.html` 放进任何**支持 `GET`/`PUT` 的普通 HTTP 服务器**的静态目录，数据以普通 JSON 文件存放在同目录的 `data/` 下——服务端**零业务代码**（不写路由、不写中间件、不写数据库、不装运行时）。
>
> **本文件的目标读者**
>
> | 读者 | 需要的章节 |
> |---|---|
> | **托管方 / 运维**（要把某个单 HTML 软件跑起来的人） | §2 部署模型、§3 服务器要求、§6 安全建议、§7 兼容性矩阵、§8.1 验收清单、附录 A 配置示例 |
> | **软件作者**（要写/改一个能被这样托管的软件） | §4 客户端行为规范、§5 数据格式与目录约定、§8.2 软件侧验收 |
> | **想立刻动手的人** | §0 三分钟速览 → 附录 A.5 复制粘贴 |
>
> 规范性关键词按 RFC 2119：**MUST**（必须）、**MUST NOT**（禁止）、**SHOULD**（建议）、**MAY**（可选）。
> 本文件所有标「**实测**」的断言都来自本机真实 HTTP 探测（环境与命令见附录 C）；没有证据的一律标「**文档**（未实测）」。
>
> **配套文件**
>
> | 文件 | 作用 |
> |---|---|
> | 本文件 `docs/single-html-http-hosting-spec.md` | **托管规范**：软件与托管方之间的通用约定（应用无关） |
> | `docs/server-http-contract.md` | **资源契约**：`GET`/`PUT` 语义、状态码矩阵、并发算法的完整规范（AbyssChat v1 实例） |
> | `docs/contract/conformance.js` | **部署验收器**：对任意托管跑一致性检查，要求 0 FAIL |
> | `docs/contract/contract-merge.js` | 参考适配层（读-合并-写-校验-静默期回填），可直接内联进单 HTML |
> | `docs/server-mode-network-audit.md` | 网络交互审计：现有软件里哪些调用必须替换（AbyssChat 实例） |
> | `docs/hosting/` | **托管工具箱**：`deploy.sh`（三步部署）、`host.sh`（起/停 nginx·Apache·Apache+认证·rclone·python）、`smoke.sh`（§8.1 逐项冒烟，打印实测状态码）、`e2e-browser.js`（真浏览器端到端验收）、`stub-model-server.js`（离线跑 E2E 用的假模型端点）、`apache-enum-variants.sh`（附录 A.2 的枚举加固对照实验）。用法见 `docs/hosting/README.md` |
> | `docs/hosting-verification-report.md` | **验证报告**：§8.2 软件侧验收的真浏览器端到端结果、逐托管实测数据、本轮发现并修掉的客户端缺陷 |

---

## 0. 三分钟速览

一个满足本规范的部署，**全部**工作量就是这三步：

```bash
# 1) 准备托管目录：一个入口文件 + 两个预建目录
mkdir -p /srv/app/data/chat
cp index.html /srv/app/index.html

# 2) 用任意支持 PUT 的普通服务器托管这个目录（示例：nginx / Apache / rclone / wsgidav，选一个）
#    配置见附录 A，全部实测通过

# 3) 验收（要求 0 FAIL）
node docs/contract/conformance.js --base http://127.0.0.1:3116/data
```

**没有**构建步骤、**没有**服务端路由、**没有**数据库、**没有**自定义 header 约定、**没有**需要注册的端点。
服务器只做两件事：把文件发出去（`GET`），把文件写进来（`PUT`）。

**这套约定的核心 6 条**（细节见后文）：

1. **数据即文件**：每个集合一个清单文件，每个条目一个 JSON 文件，内容就是完整文档。
2. **只用 `GET` 读、`PUT` 整体写**；删除用**墓碑**（写进文档），不依赖 `DELETE`。
3. **写响应体一律不看**，只看状态码（实测：`PUT` 成功体的形态有空的、7 字节 `Created`、230 字节 HTML 页面三种）。
4. **`404` 是正常语义**（资源还不存在 = 空），**`401/403` 绝不是**（认证失败，绝不能当成空数据）。
5. **`200` + 空体 / 坏体 = 撕裂读**，必须退避重试，**绝不能当成空库**（实测三个服务器都会出现）。
6. **并发正确性由客户端算法保证**：读 → 合并 → 写 → 写后校验 → 静默期回填。服务端的 `If-Match` 只能当优化。

---

## 1. 适用范围与术语

### 1.1 适用范围

本文适用于这一类软件（下称**单 HTML 软件**）：

- 整个应用是**一个** `index.html`（HTML + CSS + JS 全部内联），双击/浏览器打开即可运行；
- 数据是**普通文件**（JSON 为主，二进制附件可选外置），可以被覆盖写；
- 需要「多端共享同一份数据」而不想写服务端：把文件放到一个 HTTP 服务器上，前端自己读写。
- **可选**：软件同时支持「本地/离线模式」（浏览器本地存储或本地文件），服务器模式只是多一种后端。

**判定问题**：如果换成「只读静态托管 + 手动导入导出」也能接受，那这个软件适合本文；如果必须有服务端逻辑才能用，见 §1.2。

### 1.2 不适用范围

| 能力 | 为什么不属于本文 |
|---|---|
| 服务端搜索 / 分页 / 排序 / 聚合 | 需要服务端业务代码；本文只提供整文件读写 |
| 服务端合并、服务端时间戳权威、事务 | 同上；并发正确性在客户端算法里（§4.7） |
| 实时推送（WebSocket / SSE） | 需要长连接与自定义协议；本文只有请求-响应 |
| 多用户 ACL / 账号体系 / 协作权限 | 认证只到「整站一个口令」级别（§6.2） |
| 端到端加密 / 密钥托管 | 数据在托管方眼里是明文 JSON（§6.1）；要保密就换存储方案 |
| 模型推理、任意 `POST` + 流式业务接口 | 语义无法用 `GET`/`PUT` 表达（实测：通用服务器把 `POST` 当 `GET` 或直接 `405/404`） |
| 把密钥留在服务器上 | 服务器上没有你的代码，也就没有可信任的运行环境（§6.3） |

### 1.3 术语

| 术语 | 含义 |
|---|---|
| **单 HTML 软件** | 由单个 `index.html` 承载全部前端逻辑的应用（本文的部署对象） |
| **托管方** | 承载 `index.html` 与数据目录的**通用 HTTP 服务器**（及其运维者） |
| **数据根 `<root>`** | 所有数据资源的 URL 前缀，默认 `./data/`（相对 `index.html`，**同源**），可覆盖为绝对 URL |
| **资源（resource）** | 一个 HTTP 可寻址的文件：清单、配置文件、条目文档、外置二进制 |
| **清单（manifest）** | 枚举入口（默认 `<root>/index.json`）。**唯一的发现机制** |
| **条目（item）** | 清单/文档里的一条记录，用 `id` 标识 |
| **墓碑（tombstone）** | 已删除条目的占位记录 `{id, deletedAt}`，让删除在多端合并时「胜过」旧副本 |
| **客户端** | 单 HTML 软件本身（`index.html` 里的存储适配层） |
| **同源 / 跨源** | 客户端页面与数据根是否同 scheme+host+port。**同源是推荐部署**（§3.5） |
| **撕裂读（torn read）** | `GET` 返回 `2xx` 但体为空或不可解析（并发写期间的瞬时状态）。**必须重试**，不是「空库」 |
| **静默失败** | 出错时不报错、把错误当空值继续跑（本文明确禁止，§4.6） |
| **只读托管** | 不支持写方法的托管（纯静态托管、`python3 -m http.server`）。只能降级为导入/导出（§4.9） |

### 1.4 规范分层

```
L1 托管层（本文件）      通用 HTTP 服务器能力、部署模型、安全、验收
L2 资源契约层             GET/PUT 语义、状态码、并发算法   → docs/server-http-contract.md
L3 应用数据层             具体文档字段与业务语义           → 各软件自己的 schema 章节
```

L2/L3 由**软件**规定（写在软件自带的规范文档里）；L1 是为了让**同一套托管方式**能服务任意单 HTML 软件而抽出来的。

---

## 2. 部署模型

### 2.1 目录布局（规范布局）

```
<部署目录>/
├── index.html                  ← 单文件入口（软件本体）
└── data/                       ← 数据根 <root>（MUST 部署前预建）
    ├── index.json              ← 清单：条目索引 + 墓碑（唯一枚举入口）
    ├── config.json             ← 单例配置（MUST NOT 含密钥，见 §6.3）
    └── chat/                   ← 集合目录（MUST 预建）
        ├── <id>.json           ← 每个条目一个文档
        └── <id>.blob/          ← 可选：外置大对象（内容寻址）
            └── <sha256>.<ext>
```

- **MUST** 预建 `data/` 与 `data/chat/`：`mkdir -p data/chat`（实测：向不存在的父集合 `PUT`——rclone 与 Apache 与 wsgidav 返回 `409`；nginx 未开 `create_full_put_path` 时返回 `500`；都不会自动建目录）。
- **MUST NOT** 让服务器把数据根暴露成可列表目录（§6.4）。
- 文件名里的 `<id>` 规则见 §5.2（只允许 `[A-Za-z0-9_-]`，因此天然没有路径分隔符）。

### 2.2 入口与资源路径（单文件约束）

| 约束 | 要求 | 理由 |
|---|---|---|
| 入口 | **MUST** 是 `<部署目录>/index.html`，服务器默认首页即可命中 | 不需要任何 rewrite / try_files / 路由规则 |
| 路由 | **MUST NOT** 依赖 HTML5 history 路由或深链接（`/chat/123` 这种） | 服务器没有 SPA fallback；用 hash 路由（`#/chat/123`）或单页状态 |
| 静态资源 | 页面内引用自身资源时 **MUST** 用相对路径（`./x.js`），**MUST NOT** 以 `/` 开头 | 允许部署在任意子路径（`/abyss/`、`/apps/foo/`）而不改配置 |
| 第三方依赖 | **SHOULD** 内联进 `index.html`（CDN 也行，但离线/内网部署会缺资源） | 实测 AbyssChat 有 3 个 CDN 依赖（KaTeX CSS/JS、marked JS，`index.html:349-351`），离线托管必须内联 |
| 数据根引用 | **MUST** 用 `new URL('./data/', document.baseURI)` 解析，并保留「手填绝对 URL」的覆盖入口 | 子路径部署、数据放在另一台机器两种情况都能工作 |

### 2.3 数据根解析与覆盖

```
默认：<root> = new URL('./data/', document.baseURI)      → 与 index.html 同源同前缀
覆盖：<root> = 用户在设置里填的绝对 URL                  → 跨源，需托管方配 CORS（§3.5）
```

- 同源是**推荐**部署：不需要 CORS，`Authorization` 头不受跨源限制，量级上也没有预检往返。
- 跨源**不被禁止**，但实测通用 WebDAV 默认**一个 CORS 头都不发**（预检 `OPTIONS` 在 nginx 上直接 `405`），跨源必须托管方显式配置（§3.5，配置示例已实测）。

### 2.4 双模式共存（同一份文件）

**SHOULD** 让同一份 `index.html` 同时支持：

| 模式 | 数据落地 |
|---|---|
| 本地 / 离线 | 浏览器本地存储或本地文件，无网络 |
| 服务器 | `<root>` 下的 JSON 文件（本文规范的托管） |

判定与切换由用户设置决定；两种模式共用同一套数据模型（§5）时最省事——切换等于换一个「文件系统」。

### 2.5 部署步骤（就三步）

```bash
# 1) 目录
mkdir -p /srv/app/data/chat && cp index.html /srv/app/

# 2) 托管（任选一个，配置见附录 A）
#    nginx   : dav_methods PUT DELETE;  + client_max_body_size 8m;
#    Apache  : Dav On; + DavLockDB ...;（漏了 DavLockDB → 所有 PUT 返回 500）
#    rclone  : rclone serve webdav /srv/app --addr 127.0.0.1:3113
#    wsgidav : wsgidav --host 127.0.0.1 --port 3120 --root /srv/app --auth anonymous

# 3) 验收（要求 0 FAIL，见 §8.1）
node docs/contract/conformance.js --base http://127.0.0.1:3116/data
```

---

## 3. 托管方要求（服务器能力清单）

> 这一节可以直接抄给运维，或者当作选服务器的检查表。**必需项只有 4 条**。

### 3.1 必须满足（MUST）

| # | 要求 | 说明 | 实测依据 |
|---|---|---|---|
| M1 | 支持标准 `HTTP/1.1` 的 **`GET`** 与 **`PUT`** | `PUT` 要能创建**并**能覆盖已有文件（幂等） | rclone / Apache mod_dav / nginx dav / wsgidav 四者均通过（§7.1） |
| M2 | 请求体**按 UTF-8 原样存取**（不做字符集转换、不加 BOM） | 中文与 emoji 往返必须字节一致 | 四者均通过 `round trip is byte-exact` + `UTF-8 survives the round trip` |
| M3 | 接受**任意形态的写响应体**（空体 / 文本 / HTML 页面都行） | 客户端只看状态码 | 实测 `PUT` 成功体：空（Apache 覆盖 `204`）、`Created` 7 字节（rclone）、230 字节 HTML + `Location`（Apache 新建） |
| M4 | 对数据目录下的 `*.json` **不做长缓存**（`no-store` 或 `no-cache`） | 数据文件是覆盖写的，缓存会给出陈旧副本 | 见 §3.7 配置 |

### 3.2 建议满足（SHOULD / MAY）

| 项 | 级别 | 说明 |
|---|---|---|
| `DELETE` | SHOULD | 只用于**空间回收**；不需要它承担删除语义（删除是墓碑，§4.4） |
| `ETag` + `If-None-Match` → `304` | MAY | 省流量；客户端必须能处理 `304` 空体（实测 nginx/rclone/wsgidav 都能命中 `304`） |
| `HEAD` | MAY | 客户端**不得**依赖 |
| `OPTIONS` | MAY | 只有跨源预检会由浏览器发出；客户端**不得**用它探测能力（实测 nginx 对此返回 `405`） |
| 服务器级 `If-Match` 强校验 | MAY | 只能当优化（§4.7） |

### 3.3 不得依赖（MUST NOT）

- **MUST NOT** 依赖 `If-Match` / `If-None-Match: *` 做业务判定：实测 rclone 与 nginx **完全忽略**（陈旧 ETag 照样 `201/204`），Apache mod_dav 会强制（陈旧 → `412`）但会发出**弱** `ETag`（`W/"b6-…"`），弱验证器按 RFC 9110 不能用于 `If-Match`。
- **MUST NOT** 使用 `POST` / `PATCH`：语义完全不可控（实测 rclone `POST`→`404`、`PATCH`→`400`；Apache `POST`→`404`、`PATCH`→`405`；nginx/wsgidav `PATCH`→`405`）。
- **MUST NOT** 用 `PROPFIND` / 目录列表 / `OPTIONS` 做**发现**：枚举只走清单文件。
  **注意**：DAV 类托管默认**允许**这些（实测：Apache `Dav On` 下 `PROPFIND`→`207`；rclone 与 wsgidav 的 `PROPFIND`→`207`，且目录 `GET` 返回 `200` + HTML 索引；nginx `PROPFIND`→`405`）。要关闭枚举必须由托管方显式限制方法（§6.4 有实测过的配置）。
- **MUST NOT** 引入自定义请求头/自定义方法作为协议的一部分：通用服务器不会替你转发或理解它们（`Authorization`、`Content-Type`、`Cache-Control`、`If-*` 这些标准头除外）。

### 3.4 MIME 类型与编码

| 资源 | 媒体类型 | 实测 |
|---|---|---|
| `*.json` | `application/json; charset=utf-8` | nginx：`Content-Type: application/json`；rclone：`application/json` |
| 外置二进制 | 由扩展名决定（`image/jpeg`、`image/png`、`image/webp`、`image/gif`） | nginx 按 `mime.types` 给出 |
| 错误响应体 | 不规定 | 实测三种都有：纯文本（rclone `Not Found`）、HTML 错误页（Apache 236 字节）、空体 |

**客户端 MUST NOT 用响应头 `Content-Type` 判断 JSON 是否可解析**（错误页是 `text/html`，成功体也可能是 `text/html`）。
**服务器 MUST NOT 对 `PUT` 的请求体做内容嗅探或转换**（原样落盘即可）。

### 3.5 CORS（仅跨源部署需要）

- 同源部署**不需要**任何 CORS 头。**实测**：nginx 默认对 `OPTIONS` 返回 `405` 且**不发任何** `Access-Control-*`；rclone WebDAV 同样一个都不发。
- 跨源部署时托管方 **MUST** 显式配置（精确来源，**MUST NOT** 用 `*` 与 `Authorization` 并存）：

```
Access-Control-Allow-Origin:   https://<软件页面所在的确切来源>
Access-Control-Allow-Methods:  GET, PUT, HEAD, OPTIONS
Access-Control-Allow-Headers:  Authorization, Content-Type, If-Match, If-None-Match
Access-Control-Expose-Headers: ETag
Access-Control-Max-Age:        600
Vary:                          Origin
```

实测（nginx，配置见附录 A.1 变体 C）：预检 `OPTIONS` → `204` + 上述头；普通 `GET` 带 `Origin` → 头齐全。

- 客户端 **MUST NOT** 依赖 Cookie 认证（不发送 `credentials: 'include'`），凭据只走显式 `Authorization` 头。

### 3.6 体积限制

| 项 | 规定 |
|---|---|
| 服务器上限 | **SHOULD** ≥ 8 MiB（反向代理默认往往只有 1 MiB：nginx `client_max_body_size` 默认 `1m`，Apache `LimitRequestBody`） |
| 超限响应 | **MUST** 是 `413`（实测：nginx 限 `1m` 时 2 MiB `PUT` → `413`；Apache 限 `1 MiB` 时同样 `413`；放开后 2 MiB / 8 MiB 均成功 `201`） |
| 客户端义务 | `413` 是**预期**状态码：把内联大对象外置后重试一次（§4.10），仍 `413` 就提示托管方放宽限制 |
| 反向代理 | **SHOULD** 调大并关闭请求体缓冲（§3.9） |

### 3.7 缓存

- 数据目录下的 `*.json`：**SHOULD** 返回 `Cache-Control: no-store`（或 `no-cache, must-revalidate`）。实测 nginx 加一行即可（附录 A.1）。
- 内容寻址的 `*.blob/<sha256>.<ext>`：**MAY** `Cache-Control: public, max-age=31536000, immutable`（内容变了文件名就变了）。
- 客户端侧：**SHOULD** 所有数据请求带 `Cache-Control: no-cache` 或 `fetch(..., {cache:'no-store'})`，不依赖中间缓存。

### 3.8 TLS 与网络位置

| 场景 | 要求 |
|---|---|
| 仅回环（本机） | 无认证可接受 |
| 可信内网 / Tailscale / WireGuard | 无认证或 Basic，取决于内网信任边界 |
| 公网（任何形式） | **MUST** HTTPS + 认证（§6.2）；无认证的 `PUT` 端点等于把数据目录的门敞开 |

### 3.9 反向代理细则

- **SHOULD** 关闭请求体缓冲/限制过大体：nginx `proxy_request_buffering off;` 视栈而定；`client_max_body_size` 调大。
- **SHOULD** 不要对 `PUT` 做重试或改写（`PUT` 幂等，重试是客户端的事）。
- **MUST NOT** 让代理吞掉 `401/403`（变成 `404`/`502` 会让客户端把认证失败误判为空数据）。
- 超时：单次 `PUT` 应允许 ≥ 30s（大文档 + 慢链路）。

---

## 4. 客户端行为规范（软件侧 MUST）

### 4.1 启动与连通性判定

| 步骤 | 行为 |
|---|---|
| 探测 | 只发 `GET <root>/index.json`。**MUST NOT** 发 `PROPFIND`/目录列表/`OPTIONS` 探测 |
| 结果判定 | `200` / `304` / `404` ⇒ **可达**（`404` = 数据还是空的，不是错误）；`401`/`403` ⇒ **可达但认证失败**，提示用户改凭据；网络错误 / CORS 失败 ⇒ 不可达 |
| 「测试连接」按钮 | 语义同上（`2xx`/`304`/`404` 都算连接成功） |
| 空库首次写入 | **MUST** 写入一份完整合法清单（含 `schemaVersion`、`sessions`、`deleted`） |

### 4.2 读取与解析规则

```
读 GET R：
  200 → text = await resp.text()
        text 为空 或 JSON.parse 抛错 ⇒ 撕裂读：退避重试（MUST NOT 当空库/空文档）
        解析成功 ⇒ 数据
  304 → 用本地缓存
  404 → 资源不存在 ⇒ 空对象（空清单 / 空文档），不是错误
  其他 → 按 §4.5 分类处理
```

- **MUST NOT** 依赖 `Content-Type` 判断可解析性（§3.4）。
- **MUST NOT** 把「空体/坏体」当成「远端为空」——否则会用空文档覆盖远端真实数据（这是最危险的一类 bug）。
- 撕裂读**实测**出现在三个不同实现上：rclone WebDAV（919 次并发读里 23 次空体 + 4 次截断）、wsgidav（本轮 8+8 次混合读写里 2 次 `err:parse`）、nginx/Apache 未观察到（但不能因此假设不会发生）。

### 4.3 写入

| 项 | 规定 |
|---|---|
| 方法 | `PUT`，整体覆盖写入（幂等） |
| 头 | `Content-Type: application/json; charset=utf-8`；`Authorization`（如托管方要求）；有强 ETag 时**可以**带 `If-Match` 当优化 |
| 响应体 | **MUST NOT** 解析（§3.1 M3）；只看状态码（`200`/`201`/`204` 都算成功） |
| 失败重试 | `PUT` 幂等 ⇒ 网络错误后可无条件重试同一份体 |
| 内容 | **MUST** 是 UTF-8 JSON、无 BOM；**MUST NOT** 依赖压缩（`Content-Encoding`） |
| 单次体积 | **SHOULD** ≤ 512 KiB/次；超预算时先外置大对象（§4.10） |

### 4.4 删除

删除条目 = **同时**做三件事，缺一不可：

1. 从清单/文档的数组中移除该条目；
2. 在**同一文档**的 `deleted[]` 追加墓碑 `{id, deletedAt}`；
3. **可选**再 `DELETE` 掉条目文件（仅当托管支持；`405`/`501`/`404` 都 **MUST** 被容忍）。

- **MUST NOT** 依赖 `DELETE` 方法成功；**MUST NOT** 用「文件被删了」表达删除语义（否则离线副本会把已删条目复活）。
- 「复活」判定：条目 `updatedAt > 墓碑.deletedAt` ⇒ 保留条目（删除后又改过）；否则删除生效。

### 4.5 状态码 → 客户端动作矩阵

分类名对应参考实现 `contract-merge.js` 的 `ContractError.kind`。

| 状态码 | 读（`GET`） | 写（`PUT`） | 客户端 `kind` | 动作 |
|---|---|---|---|---|
| `200` | 正常数据（可能撕裂，见 §4.2） | 写成功（忽略体） | `ok` | — |
| `201` | — | 写成功（实测 rclone 新建与覆盖都是 `201`；Apache/nginx/wsgidav 新建 `201`） | `ok` | — |
| `204` | — | 写成功（实测 Apache/nginx/wsgidav 覆盖写；`DELETE` 也是 `204`） | `ok` | — |
| `200` + 空体/坏体 | **撕裂读** | — | `parse` | **退避重试；MUST NOT 当空库** |
| `304` | 用本地缓存 | — | `notModified` | — |
| `400` | 客户端请求有 bug | 体不合法 | `http` | 不重试，报错 |
| `401` / `403` | 认证失败 | 认证失败 | `auth` | 不重试，提示改凭据；**MUST NOT 静默当空数据** |
| `404` | 资源不存在 ⇒ 空对象 | 路径/根配置错误 | `missing` / `http` | 读：正常；写：检查数据根 |
| `405` / `501` | 方法不支持 | **托管不支持写** ⇒ 只读降级（§4.9） | `method-unsupported` | 不重试；换服务器或降级 |
| `409` | — | **父目录不存在**（部署漏了 `mkdir -p data/chat`） | `parent-missing` | 可回退 `MKCOL` 一次（可选），否则提示预建目录 |
| `412` | — | 前置条件失败（别人已改） | `precondition` | **回到读-合并-写循环** |
| `413` / `431` | — | 体超限 ⇒ 外置大对象后重试一次 | `too-large` | 降级后一次 |
| `415` | — | 媒体类型被拒 | `http` | 不重试，报错（检查 `Content-Type`） |
| `423` | 资源被锁（实测 rclone 并发 `PUT` 下 8 次里 6 次 `423`） | 同左 | `locked` | **退避重试** |
| `429` / `5xx` | 服务端瞬时故障 | 同左（含 nginx 缺父目录时的 `500`） | `http` | **退避重试**（建议 150ms×次数 + 抖动，最多 5 次） |
| 网络错误 / CORS 失败 | 不可达 | 可能已写入成功 | `network` | **退避重试**（`PUT` 幂等） |

**三条最容易被写错的地方**：

1. `404` 是正常语义，`401/403` 绝不是（禁止用 `catch { return {} }` 把两者混为一谈）。
2. `409`、`413`、`423` 是**预期状态码**而非异常，必须有明确分支。
3. `2xx` + 坏体 = 撕裂读，必须重试。

### 4.6 离线、错误可见性与静默失败

- **MUST NOT** 静默吞掉错误（空 `catch`、`catch { return {} }`、失败后继续用默认值覆盖远端都不允许）。
- **MUST** 把「同步失败」做成用户可见状态（角标/提示条/最后同步时间）。
- **MUST** 在网络错误后保留**本地未确认改动**，下次成功写入时一并并入远端。
- **SHOULD** 断网时仍可读写本地（离线模式），恢复后合并上云。

### 4.7 并发（多标签 / 多设备）

服务端帮不上忙（§3.3），所以 **MUST** 由客户端算法保证收敛。规范算法（AbyssChat 契约 §9 的量化结论）：

```
写资源 R，本地意图 want：
  for attempt in 1..5:
      cur = GET R                       # 200→快照；304→本地缓存；404→空文档；撕裂读→退避重试
      merged = (cur 非空) ? merge(cur, want) : want
      PUT merged                        # 有强 ETag 时 MAY 带 If-Match（仅优化）
      2xx                              → 进入校验
      412/409/423/429/5xx/网络          → 退避重试（幂等安全）
      413                              → 外置大对象后重试一次
      401/403/405/501/400              → 终止并报错
      # 写后校验
      after = GET R
      merge(after, merged) ≡ after ?   是 → 我的改动在里面
                                       否 → 回退到循环顶部（被并发写者覆盖）
      # 静默期回填（针对「已完成写者被更早读到的陈旧写者覆盖」的竞态）
      for round in 1..3:
          sleep 250ms
          later = GET R
          merge(later, merged) ≡ later ? 继续
                                        : merged = merge(later, merged); PUT merged
      返回成功
  抛出「写入未收敛」
```

`merge` 必须是**并集式**的（对同 id 条目按 `updatedAt` 取大、墓碑按 `deletedAt` 取大、时间戳相同用规范化序列化做确定性 tie-break），因此满足交换/结合/幂等——实测 5000 组随机文档三性质全通过，副本以任意顺序合并都收敛。

**实测丢失率（12 并发写者 × 24 次写/轮 × 5 轮 = 120 次写）**

| 写策略 | rclone WebDAV | Apache mod_dav |
|---|---|---|
| 朴素整份覆盖（无合并） | 100% 丢失 | 100% 丢失 |
| 读-合并-写（无校验） | 100% 丢失 | 100% 丢失 |
| 读-合并-写 + 写后校验 | 2/120 | 42/120 |
| 读-合并-写 + 校验 + 静默期 3×250ms | **0/120** | **0/120** |
| 只靠 Apache `If-Match` CAS（无静默期） | — | 4/120 |

**诚实边界**：在没有服务端 CAS 的前提下，「零丢失」没有硬保证（两个并发写者 + 无锁 + 整文件写）；静默期把窗口压到实测为零。客户端 **MUST** 保底：保留本地未确认改动，并在 UI 上把失败当可见状态。

### 4.8 枚举与版本协商

- 枚举**只能**读清单文件；**MUST NOT** 主动删除清单里没有的孤儿文件（可能是别的设备还没同步上来的条目）。
- 清单 `404` ⇒ 空库；**MUST NOT** 因此删除任何既有文件。
- 读到**不认识的更大主版本** `schemaVersion` ⇒ **进入只读模式**并提示用户，**MUST NOT** 覆盖写入。

### 4.9 只读托管降级

托管返回 `405`/`501`（实测 `python3 -m http.server` 一律 `501`，`rclone serve http` 一律 `405`）时：

- **MUST** 明确告诉用户「服务器不支持写入」并给出可用的替代托管（§7）；
- **MAY** 提供只读浏览 + 手动导入/导出（把 JSON 文件下载/上传），**MUST NOT** 假装保存成功。

### 4.10 大对象与体积降级

| 项 | 规定 |
|---|---|
| 内联 vs 外置 | 图片/附件可以是 `data:` 内联，也可以是相对 `<root>` 的路径（如 `chat/<id>.blob/<sha256>.jpg`） |
| 外置时机 | 单次写入超预算（建议 512 KiB）或收到 `413` 时，把内联对象改写为外置资源（内容寻址、可去重），消息里只留路径，然后重试一次 |
| 内容寻址 | 文件名用内容 `sha256` ⇒ 天然幂等、可 `immutable` 缓存、并发写同一对象无害 |
| 超预算但无法外置 | **MUST** 明确报错，**MUST NOT** 静默截断内容 |

---

## 5. 数据文件格式与目录约定

### 5.1 布局与命名（通用模式）

规范布局（§2.1）可以泛化成任意应用：

```
<root>/<manifest>.json                    ← 每个集合一个固定清单文件（枚举 + 墓碑）
<root>/<collection>/<id>.json             ← 每个条目一个文档
<root>/<collection>/<id>.blob/<sha>.ext   ← 可选的大对象外置（内容寻址）
```

| AbyssChat v1（参考实例） | 通用角色 | 说明 |
|---|---|---|
| `index.json` | 清单（`<manifest>`） | 会话索引 + 会话级墓碑；**唯一枚举入口** |
| `config.json` | 单例配置 | 共享设置；**MUST NOT** 含密钥 |
| `chat/<id>.json` | 集合 `${collection}=chat` | 每个会话一个消息文档 |
| `chat/<id>.blob/<sha256>.<ext>` | 可选外置二进制 | 图片/附件 |

规范只约束**名字的语义**，不约束名字本身：别的软件可以叫 `notes/`、`bookmarks/`，规则不变。
**MUST NOT** 把整个应用的数据塞进单个大文件（冲突域过大、写放大、`413` 风险全都会爆）。

### 5.2 id 规则

- `<id>` **MUST** 匹配 `^[A-Za-z0-9_-]{1,64}$`；客户端在生成与使用前 **MUST** 校验。
- **MUST NOT** 把 `..`、`/`、`%2f`、空串或超长 id 拼进 URL（路径穿越防护是托管方责任，§6.4，但客户端不能主动制造越界路径）。
- 规范**不定义**目录层级嵌套（`chat/<a>/<b>.json`）：需要多级结构时新增集合目录。

### 5.3 文档骨架（通用字段）

```jsonc
// 清单（<manifest>.json）
{
  "schemaVersion": 1,                 // MUST：整数；未知主版本 ⇒ 只读
  "updatedAt": 1790100121000,         // MUST：毫秒时间戳，每次写入更新
  "sessions": [ ... ],                // 条目数组（应用定义字段，条目 MUST 有唯一 id）
  "deleted": [ { "id": "old1", "deletedAt": 1790100100000 } ]   // 墓碑，MUST 保留
}

// 条目文档（<collection>/<id>.json）
{
  "schemaVersion": 1,
  "sessionId": "<id>",                // MUST：与文件名一致
  "updatedAt": 1790100121000,
  "messages": [ ... ],                // 条目数组（应用定义）
  "deleted": [ { "id": "m0", "deletedAt": 1790100060000 } ]
}
```

- **MUST** 顶层带 `schemaVersion` 与 `updatedAt`；**MUST** 带 `deleted[]`（可为空数组）。
- 每个条目 **MUST** 有稳定唯一的 `id`，且 **SHOULD** 带 `createdAt` / `updatedAt`（`updatedAt` 是合并仲裁字段）。
- **MUST** 保留不认识的字段（前向兼容）：只读到的字段原样带回去。
- **MUST NOT** 存明文密钥、令牌、口令（§6.3）；**SHOULD NOT** 存体积巨大的派生内容（如整段模型思考过程），必要时改存旁路引用。
- AbyssChat 的具体字段（`sessions[]`/`messages[]`/`images[]`/`files[]`/`config`）见 `docs/server-http-contract.md` §8。

### 5.4 规范化序列化与仲裁

- 冲突用**并集 + 时间戳**裁决；时间戳**完全相同**时，用**规范化序列化**（键排序、无多余空白）的字典序比较做 tie-break——任意但确定，保证两个副本独立算出同一结果。
- 规范化序列化也是**校验**的基础：`merge(after, merged) ≡ after` 用来判断「我的改动是否还在远端」。

### 5.5 墓碑与保留期

- 墓碑 **MUST** 与条目移除同时写入（只移除不写墓碑 ⇒ 离线副本复活已删条目）。
- **SHOULD** 永久保留墓碑（每条几十字节）；裁剪（如 180 天）是可选优化，代价是离线过久的副本可能复活已删条目，需要显式接受。
- 孤儿文件（集合目录里有、清单里没有）**MUST NOT** 由客户端自动删除；由托管方定时任务或用户显式操作处理。

### 5.6 应用层 schema

L3（字段语义）由软件自己的规范定义；本文只规定**必须有的通用字段**（§5.3）与**合并语义**（§5.4）。软件升级数据结构时：

- **MUST** 只增不改地演进（新增可选字段）；
- 破坏性变更 **MUST** 提升 `schemaVersion` 主版本，并让旧客户端进入只读模式（§4.8）。

### 5.7 体积与写放大

| 项 | 规定 |
|---|---|
| 清单体积 | **SHOULD** 保持小（只放索要字段，**MUST NOT** 放正文） |
| 单次 `PUT` | **SHOULD** ≤ 512 KiB；硬预算 8 MiB |
| 写放大 | 一条新消息 ≈ 1 次条目文档 `PUT`（+ 标题变化时 1 次清单 `PUT`）；**SHOULD** 合并同批改动只写一次 |
| 冲突域 | 条目按 id 分文件，**MUST NOT** 退化成单一巨型文件 |

---

## 6. 安全建议

### 6.1 威胁模型（先认清事实）

| 事实 | 后果 |
|---|---|
| 数据是**明文 JSON**，托管方（及其同目录任何进程/备份）都能读 | 敏感数据**不应**放进服务器模式 |
| 能访问数据根 URL 的人就能**读全部、写全部**（除非配了认证） | 无认证绝不上公网 |
| 服务器上**没有你的代码** | 没有可信任的运行环境，密钥不能放服务器（§6.3） |
| 目录列表默认可能打开 | 必须关掉，否则 URL 猜一下就能列出全部会话（§6.4） |

### 6.2 认证（三选一，由托管方提供）

| 方式 | 适用范围 | 实测 |
|---|---|---|
| **A. 无认证** | 仅回环 / 可信内网 / Tailscale。**MUST NOT** 暴露公网 | — |
| **B. HTTP Basic**（htpasswd / WebDAV 内置） | 内网 + **必须** HTTPS（Base64 不是加密） | Apache + `AuthUserFile`：无凭据 → 写方法 `401` + `WWW-Authenticate: Basic realm="AbyssChat data"`；错凭据 → `401`；带凭据 → `201/200`。注意：按附录 A.2 做了枚举加固后，`PROPFIND`/`OPTIONS`/`MKCOL`/`LOCK` 无论有无凭据都是 `403`（授权在认证之前就拒了，实测），这比「认证先于方法」更强。rclone `--user/--pass`：无凭据 → `401` |
| **C. Bearer**（反向代理：Traefik / Authelia / nginx `auth_request`） | 推荐（可配 SSO、可审计） | 实测通用 WebDAV/静态服务器都**不认** Bearer，必须前置代理 |

客户端设置项 **SHOULD** 是「认证方式 + 凭据」（无 / Basic / Bearer），而不是写死单一 Token。

### 6.3 凭据与敏感数据

- 凭据（口令、Token）**MUST** 只存浏览器本地（localStorage 等），**MUST NOT** 写入 `config.json`、**MUST NOT** 出现在 URL / 查询串、**MUST NOT** 进日志或错误提示。
- 配置文档 **MUST NOT** 含 API Key 之类密钥（远端是明文，且同目录任何进程可读）。
- **SHOULD** 在 UI 中明示「服务器模式的数据由托管方保管」。

### 6.4 目录列表与路径遍历（托管方责任）

| 项 | 责任方 | 说明 |
|---|---|---|
| **路径遍历**（`../`、`%2f`、绝对路径） | **托管方**（服务器自身） | 实测：**四家都没有让写入逃出服务根**——nginx 对越界路径 → `405`（写操作只在 `location /data/` 生效）；rclone → `409`；Apache 正确配置（`Dav On` 只开在 `/data/`）→ `405`；wsgidav 会把 `%2F` 当**文件名的字面字符**（生成 `..%2F..%2Fowned.json` 这种怪名文件，仍在根内）。⇒ 客户端侧仍 **MUST** 按 §5.2 校验 id，别把怪路径交给服务器 |
| **写权限范围** | 托管方 | `PUT` 只应作用于数据目录。**实测反例**：Apache 若把 `Dav On` 也放在站点根，`PUT /data/../owned2.json` → `201` 且文件落在站点根（整站可写）；把 `Dav On` 只留在 `/data/` 后 → `405`、不产生文件（且 `PROPFIND` → `403`）。nginx 天然只对 `location /data/` 生效（越界 `405`）；wsgidav/rclone 的根内任意路径可写（`201`/`409`） |
| **目录列表** | 托管方 | **MUST** 关闭，否则任何人可枚举全部数据文件。**实测**：nginx `autoindex off` → 目录 `GET` `403`；Apache `Options None` → 目录 `GET` `404`，但 `Dav On` 下 `PROPFIND` 仍 `207`（可枚举），需再加 `<Limit GET PUT DELETE>` + **块外** `Require all denied`（实测 → `403`，`PUT` 仍 `201`；用 `<LimitExcept>` 写会失效，见附录 A.2）；**rclone 与 wsgidav 默认就提供 HTML 目录索引**（`GET /data/` → `200`，列出文件名），且没有关闭开关——必须靠认证（实测 rclone `--user/--pass`：无凭据 `GET /data/` → `401`，`WWW-Authenticate: Basic`）或前置代理拦目录路径 |
| **文件权限** | 托管方 | 数据目录属主为服务进程；不要放在 web 根之外可被其它虚拟主机读到的地方 |

### 6.5 TLS

- 非回环场景 **MUST** 用 HTTPS（Basic 靠 Base64、Bearer 明文头）。
- 自签/内网证书时，**SHOULD** 让软件能提示证书问题而不是静默失败。

### 6.6 备份与恢复

- 数据就是文件：`tar`/`rsync` 目录即可（**SHOULD** 有定时快照）。
- **注意**：并发写期间的文件可能是瞬时状态（撕裂）。备份 **SHOULD** 用文件系统快照或停机窗口，**MUST NOT** 假设「每个 `.json` 都自洽」。
- 恢复 = 把文件放回去；清单与条目文件的**一致性由墓碑机制保证**，不需要额外的回放日志。

### 6.7 为什么不要写服务端代码

一旦为了让「普通服务器」满足需求而写一个自定义服务端（或自定义端点），就会立刻重新承担：认证与授权、路径校验、输入校验、错误码设计、并发控制、备份、升级与漏洞修复。实测参考实现（自定义 Express 服务器）就出现了**路径穿越写入**与**缺 `Content-Type` 时 `500` 崩溃**两处缺陷——这两类问题在通用服务器上由服务器自己处理（且已被大量部署验证）。本规范的全部意义就是把这些责任交还给成熟实现。

---

## 7. 兼容性矩阵

### 7.1 总表（✅ = 本机实测通过；❌ = 实测不可用；文档 = 未实测）

| 托管方案 | `GET` | `PUT` | `DELETE` | `OPTIONS` | 结论 | 证据 |
|---|---|---|---|---|---|---|
| **nginx 1.31.6** + `ngx_http_dav_module` | `200/304/404` | 新建 `201`，覆盖 `204` | `204`→`404` | `405`（默认不发 CORS 头） | ✅ **实测通过** conformance 7/7（空库）· 10/10（预置清单） | 附录 C |
| **Apache httpd 2.4.67** + `mod_dav` | `200/404/304` | 新建 `201`（HTML 体+`Location`），覆盖 `204` | `204`→`404` | `200`（`Allow: OPTIONS,MKCOL,PUT,LOCK`） | ✅ **实测通过** 7/7 · 10/10 | 附录 C |
| **Apache** + Basic 认证（htpasswd）+ `LimitRequestBody 1MiB` | `200`，无凭据 `401` | 无凭据 `401`，带凭据 `201/204`，>1MiB → `413` | `204` | `401` | ✅ **实测通过** 7/7 | 附录 C |
| **Apache** + `<LimitExcept GET PUT DELETE>`（关闭枚举）+ `Dav On` 只在 `/data/` | `200/404` | `201/204` | `204`→`404` | `403` | ✅ **实测通过** 7/7；`PROPFIND`/越界 `PUT` 均 `403`/`405` | 附录 C |
| **rclone serve webdav 1.74.3**（零自定义代码） | `200/404/304` | `201`（新建与覆盖都是 `201`，体 `Created` 7 字节） | `204`→`404` | `200`（`Allow: OPTIONS,LOCK,PUT,MKCOL`） | ✅ **实测通过** 7/7（另测：`--user/--pass` Basic 认证 7/7） | 附录 C |
| **wsgidav**（纯 Python WebDAV，`--auth anonymous`） | `200/404` | 新建 `201`，覆盖 `204` | `204`→`404` | `200`（`Allow: OPTIONS,PUT,MKCOL`） | ✅ **实测通过** 7/7 | 附录 C |
| `python3 -m http.server` 3.9.6 | `200/404` | **`501`** | `501` | `501` | ❌ **只读**，不能承载（conformance 3 项 FAIL） | `PUT`→`501` 实测 |
| `rclone serve http` 1.74.3 | `200/404` | **`405`** | `405` | `405` | ❌ **只读**（同 rclone 但没开 WebDAV 写） | `PUT`→`405` 实测 |
| 纯静态托管（GitHub Pages / 对象存储静态站 / CDN） | `200` | `501/403/405` | 同左 | 同左 | ❌ 只读：只能「导出/导入」，不支持同步 | 文档 + 同类实测 |
| Caddy `webdav` 插件 / IIS WebDAV / 群晖/威联通 WebDAV | — | — | — | — | **文档**（未实测；预期 ✅，需实测后再写进本文） | — |
| S3 兼容对象存储（预签名 `PUT`） | — | ✅（需客户端签名） | — | — | **文档**（未实测；需要客户端签名逻辑，超出「通用 HTTP 服务器」范围） | — |
| 自定义服务端（本轮参考实现 `server/index.js`） | — | — | — | — | ❌ 自定义代码——本规范的目标就是**删掉它** | 审计报告 |

### 7.2 逐托管实测细节（含配置要点）

**nginx 1.31.6（Homebrew，`--with-http_dav_module`）** — 配置见附录 A.1

```
GET  /data/index.json（不存在）     → 404
PUT  /data/chat/a.json（新建）      → 201
PUT  /data/chat/a.json（覆盖）      → 204
PUT  /data/chat/nodir/x.json        → 500   ← 父目录不存在（未开 create_full_put_path）
       开 create_full_put_path on   → 201   ← 自动建目录（规范仍要求预建）
GET  /data/index.json               → 200, Content-Type: application/json, ETag "6ab2c9d5-3c"
GET  （带 If-None-Match=该 ETag）    → 304
DELETE /data/chat/a.json            → 204，再来一次 → 404（幂等）
OPTIONS /data/index.json            → 405（默认无 CORS 头）
PROPFIND /data/                     → 405
GET  /data/（目录）                  → 403（autoindex off）
PUT  2 MiB（client_max_body_size 1m）→ 413；限 8m 时 → 201
If-Match（陈旧 ETag）                → 204（不强制）
完整读写流：PUT index.json / PUT chat/<id>.json / PUT blob / 各自 GET 回读 → 全部成功，零服务端代码
```

**Apache httpd 2.4.67 + `mod_dav`** — 配置见附录 A.2

```
GET  /data/index.json（不存在）     → 404（HTML 错误页，236 字节）
PUT  /data/chat/a.json（新建）      → 201 + Location + 230 字节 HTML 体（text/html）
PUT  /data/chat/a.json（覆盖）      → 204（空体）
PUT  /data/chat/nodir/x.json        → 409
DELETE /data/chat/a.json            → 204，再来一次 → 404
OPTIONS /data/index.json            → 200, Allow: OPTIONS,MKCOL,PUT,LOCK, DAV: 1,2
POST /data/index.json               → 404（被当作 GET 处理）
PATCH /data/chat/a.json             → 405, Allow: HEAD,GET,POST,OPTIONS,TRACE
PROPFIND /data/                     → 207（Dav On 允许枚举；加 <LimitExcept GET PUT DELETE> 后 → 403）
GET  /data/（目录）                  → 404（Options None）
If-Match（陈旧 ETag）                → 412（强制）；但 ETag 是弱验证器 W/"b6-…"
处理：<LimitExcept GET PUT DELETE>  Require all denied
      → PROPFIND 403、OPTIONS 403、目录 404，PUT 仍 201、DELETE 仍 204（conformance 7/7 不受影响）
```

**Apache + Basic + 1 MiB 限**：无凭据/错凭据 → `401` + `WWW-Authenticate: Basic realm="AbyssChat data"`；带凭据 → `201/200`；2 MiB `PUT` → `413`；`OPTIONS`/`PATCH`/`HEAD` 无凭据也 `401`（认证先于方法与授权）。

**rclone serve webdav 1.74.3**：`PUT` 新建/覆盖都 `201`（体 `Created`）；缺父目录 `409`；`DELETE` `204`→`404`；`POST` → `404`、`PATCH` → `400`；**不校验 `If-Match`**（陈旧/`*` 照样 `201`）；并发 `PUT` 会返回 `423 Locked`（8 次混合读写里 3 次 `err:locked`）；并发读会出现撕裂读（历史实测 919 次读中 23 次空体 + 4 次截断）。
**枚举面**：`PROPFIND /data/` → `207`，`GET /data/`、`GET /data/chat/` → `200` + HTML 目录索引（**会列出文件名**），越界路径 `PUT` → `409`；加 `--user/--pass` 后：无凭据 `GET /data/` → `401` + `Www-Authenticate: Basic realm=""`，带凭据 `GET`/`PUT` → `200`/`201`（conformance 带认证 7/7）。

**wsgidav**：同上的标准行为（`201/204/409/204`），`If-Match` 强制（陈旧 → `412`）、ETag 强；并发混合读写中出现 `err:parse`（撕裂读）与 `err:network`——即**纯 Python 的实现同样会出现瞬时坏读**。
**枚举面**：`PROPFIND` → `207`，`GET /data/` → `200` + HTML 目录索引（`WsgiDAV/4.3.5` 的 dir_browser）；`%2F` 会被当成文件名字面字符（生成 `..%2F..%2Fowned.json` 这种怪名文件，但不会逃出服务根）。

### 7.3 已知坑（部署前必读）

| # | 坑 | 现象 | 处置 |
|---|---|---|---|
| 1 | **Apache 漏了 `DavLockDB`** | 所有 `PUT` → `500`，错误日志 `A lock database was not specified with the DAVLockDB directive`（实测） | 配置里加 `DavLockDB /var/lib/dav/lockdb`（目录须可写） |
| 2 | **nginx 父目录不存在** | `PUT` → **`500`**（不是 `409`），客户端会当成可重试错误反复重试 | 预建 `data/` 与 `data/chat/`；或 `create_full_put_path on;` |
| 3 | **反代/服务器体限太小** | 带图会话 `PUT` → `413` | `client_max_body_size 8m;` / `LimitRequestBody`；客户端外置大对象（§4.10） |
| 4 | **目录列表开着** | 任何人可枚举 `data/chat/` 全部会话 | nginx `autoindex off;` → `403`；Apache `Options None` → 目录 `GET` `404`；**rclone/wsgidav 默认提供目录索引（`200`）且没有关闭开关** ⇒ 必须上认证 |
| 5 | **整站可写** | `PUT` 能覆盖 `index.html` 本身（实测：Apache 把 `Dav On` 放在站点根时，`PUT /data/../owned2.json` → `201`，文件落在站点根） | `Dav On` 只放在 `/data/` 目录块（实测越界 → `405`、不产生文件）；nginx 用 `location /data/` 天然隔离 |
| 6 | **把 `If-Match` 当 CAS 用** | rclone/nginx 忽略 ⇒ 并发丢失；Apache 强制但弱 ETag ⇒ 有时被跳过（实测 4/120 丢失） | 正确性靠 §4.7 算法，`If-Match` 只当优化 |
| 7 | **把 `2xx` 坏体当空库** | 远端数据被空文档覆盖（最严重） | 撕裂读重试（§4.2） |
| 8 | **把 `401/403` 当空数据** | 认证配错时用空清单覆盖远端 | 认证失败必须报错（§4.5） |
| 9 | **缓存陈旧 `*.json`** | 多端看不到彼此改动 | `Cache-Control: no-store` + 客户端 `no-store`（§3.7） |
| 10 | **服务器把 `POST` 当 `GET`** | 自定义端点「看起来能跑」但语义完全错 | 禁止 `POST`/`PATCH`（§3.3） |
| 11 | **依赖 CDN 的单 HTML** | 内网/离线托管的页面缺 KaTeX/marked | 依赖内联进 `index.html`（§2.2） |
| 12 | **用 `/` 开头的绝对资源路径** | 部署到子路径（`/apps/foo/`）时 404 | 全部相对路径（§2.2） |
| 13 | **以为关了目录列表就没人能枚举** | Apache 在 `Dav On` 下 `PROPFIND /data/` → `207`，即使 `Options None`（实测；rclone/wsgidav 也是 `207`） | 用 `<Limit GET PUT DELETE>` + **块外**的 `Require all denied`（实测 `PROPFIND`/`OPTIONS` → `403`，`PUT` 仍 `201`）；**不要**用 `<LimitExcept …>` 里放 `Require all denied` —— Apache 把所有 `Require` 按 OR 合并，目录级的 `Require all granted`/`Require valid-user` 会被 OR 回来，`PROPFIND` 仍是 `207`（实测，见附录 A.2）；nginx 本就 `405` |
| 14 | **数据目录放在 web 根内且无认证** | 目录索引（rclone/wsgidav `200`）或 `PROPFIND`（DAV 主机 `207`）直接列出全部会话文件名 | 至少上 Basic/Bearer（认证先于一切方法，实测 rclone 无凭据 → `401`）；敏感数据别放服务器模式 |

### 7.4 未实测项（本文不背书）

Caddy `webdav` 插件、IIS WebDAV、群晖/威联通 WebDAV、`S3` 预签名、Windows 共享（SMB→HTTP 网关）、对象存储静态站——都**没有**在本机验证过。**本文件只对 §7.1 中标 ✅ 的行负责**。要新增一行，请按 §7.5 跑一遍再把实测数据写回本表。

### 7.5 自己测（5 分钟）

```bash
# 1) 起一个托管（任选，命令见附录 A；本机已备好 docs/hosting/host.sh）
# 2) 契约一致性（要求 0 FAIL）
node docs/contract/conformance.js --base http://127.0.0.1:3116/data
#    需要认证时：  --auth basic:user:pass   /   --auth bearer:<token>
# 3) 并发丢失率（要求 0 丢失）
node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3116/data
# 4) 手工冒烟（§8.1 的 curl 逐项表；直接跑 docs/hosting/smoke.sh，逐项打印实测状态码）
docs/hosting/smoke.sh http://127.0.0.1:3116/data
# 5) 真浏览器端到端（§8.2 软件侧验收；需要一个假模型端点，见 docs/hosting/README.md）
node docs/hosting/e2e-browser.js --app http://127.0.0.1:3116/index.html
```

---

## 8. 验收测试清单

### 8.1 托管方验收（第三方按本文部署时逐项打勾）

**前置**：`mkdir -p <root>/chat` 已执行；服务器配置来自附录 A（或自测通过 §7.5）。

| # | 检查 | 期望（实测值，全平台一致） |
|---|---|---|
| 1 | `GET <root>/index.json`（空库） | `404`（不是 `5xx`、不是认证错误） |
| 2 | `PUT <root>/chat/probe.json`（新建，UTF-8 中文） | `201` |
| 3 | `GET <root>/chat/probe.json` | `200`，体与原样字节一致，中文/emoji 不变形 |
| 4 | `PUT <root>/chat/probe.json`（覆盖） | `201` 或 `204` |
| 5 | `PUT <root>/chat/nodir/x.json` | `409`（nginx 未开 `create_full_put_path` 时可能是 `500`——预建目录后不应再出现） |
| 6 | `DELETE <root>/chat/probe.json`（可选能力） | `204`，再来一次 `404`；不支持时 `405/501` 也算通过（墓碑兜底） |
| 7 | 响应头（`GET *.json`） | `Content-Type: application/json`；按 §3.7 配置后带 `Cache-Control: no-store` |
| 8 | 目录列表（`GET <root>/`） | 拒绝（`403/404`），**不得**列出文件 |
| 9 | 体积：2 MiB `PUT` | 若配了 1 MiB 限 → `413`；放开后 → `201` |
| 10 | 认证（若启用） | 无凭据 → `401` + `WWW-Authenticate`；带凭据 → `2xx` |
| 11 | `node docs/contract/conformance.js --base <data-root-url> [--auth …]` | **0 FAIL** |
| 12 | `node docs/contract/concurrency-selftest.js --base <url>`（可选） | 12 写者并发 **0 丢失** |

### 8.2 软件侧验收（软件作者）

| # | 项 | 通过标准 |
|---|---|---|
| 1 | 只用 `GET`/`PUT`（+可选 `DELETE`） | 抓包/日志里数据根没有 `POST`/`PATCH`/`PROPFIND` |
| 2 | 零服务端代码 | 删掉自带服务端后功能完整 |
| 3 | 写响应体不解析 | 在 rclone（`201`+文本）/Apache（`201`+HTML，`204` 空）/nginx（`201/204`）上都不报错 |
| 4 | `401` 不吞 | 错凭据时提示认证失败，且**不**写空文档 |
| 5 | `404` = 空库 | 空目录首次启动正常工作 |
| 6 | 撕裂读重试 | 并发写期间不把 `200` 空体当空库 |
| 7 | 多端并发 | 两台设备同时改同一会话/清单，刷新后改动都在（0 丢失） |
| 8 | 静默失败消除 | 断网时 UI 明确提示；恢复后本地未确认改动被并入 |
| 9 | 体积降级 | 带图会话超预算时外置到 `*.blob/`，`413` 后自动降级重试成功 |
| 10 | 密钥不上云 | `PUT config.json` 的体里没有 API Key |
| 11 | 版本协商 | 远端 `schemaVersion` 改大 → 客户端只读 + 提示 |
| 12 | 删除即墓碑 | 删除后文档里出现 `deleted[]` 记录，另一端的离线副本不会复活它 |

**本轮真浏览器端到端结果**（`docs/hosting/e2e-browser.js`，Chromium + 真 HTTP 托管，逐条断言见 `docs/hosting-verification-report.md`）：上表 1–5、7、8、10、12 已在 nginx（43 项断言全过）与 Apache `mod_dav`、rclone WebDAV（各 30 项全过）上实测通过；第 6 项（撕裂读）由并发自测覆盖；第 9、11 项未做端到端（见报告「未验证项」）。

### 8.3 一键命令

```bash
# 完整验收（托管方）
mkdir -p /srv/app/data/chat
docs/hosting/deploy.sh /srv/app                                          # 期望：index.html + data/chat 就位
docs/hosting/host.sh start nginx /srv/app 3116                           # 或 apache / apache-auth / rclone
docs/hosting/smoke.sh http://127.0.0.1:3116/data                         # 期望：N checks ok, 0 failed（逐项打印实测状态码）
node docs/contract/conformance.js --base http://127.0.0.1:3116/data          # 期望：0 FAIL
node docs/contract/test-merge.js                                             # 期望：40 passed, 0 failed（合并代数性质 + 状态码映射 + 24 组向量）
node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3116/data # 期望：0 丢失
# 完整验收（软件作者，§8.2）
node docs/hosting/stub-model-server.js 3120 &                                # 假模型端点（离线可跑）
node docs/hosting/e2e-browser.js --app http://127.0.0.1:3116/index.html      # 期望：0 failed
```

### 8.4 不合格现象 → 处置

| 现象 | 病因 | 处置 |
|---|---|---|
| `PUT` 一律 `501` | 只读托管（`python3 -m http.server`） | 换 §7.1 中标 ✅ 的托管 |
| `PUT` 一律 `405` | 用了 `rclone serve http`（没开 WebDAV） | 改 `rclone serve webdav` |
| `PUT` 一律 `500`（Apache） | 缺 `DavLockDB` | 加 `DavLockDB`（坑 1） |
| `PUT` 到子目录 `500`（nginx） | 父目录不存在 | 预建目录或 `create_full_put_path on`（坑 2） |
| `PUT` → `409` | 预建目录缺失 | `mkdir -p data/chat` |
| `PUT` → `413` | 体限太小 | 调大 + 客户端外置大对象（坑 3） |
| 多端数据互相看不到 | 缓存或没做合并 | `no-store` + §4.7 算法 |
| 数据被清空 | 把 `401/403` 或 `2xx` 坏体当空库 | §4.5 / §4.2 |
| 公网可随意读写 | 无认证 + 无 TLS | §6.2 / §6.5 |

---

## 附录 A：可直接抄的服务器配置（全部本机实测）

> 每份配置都在本机跑过 `conformance.js`（要求 0 FAIL）。改动端口/路径即可用。

### A.1 nginx（`ngx_http_dav_module`）

```nginx
# nginx.conf 片段（实测 nginx/1.31.6，Homebrew 自带 --with-http_dav_module）
worker_processes 1;
events { worker_connections 64; }

http {
    include       mime.types;              # *.json → application/json
    default_type  application/octet-stream;
    client_body_temp_path /var/lib/nginx/body;

    server {
        listen 80;
        root /srv/app;                     # index.html 与 data/ 都在这里
        client_max_body_size 8m;           # 默认 1m，带图会话会被 413

        location / {
            autoindex off;                 # 禁止目录列表
        }

        location /data/ {
            dav_methods PUT DELETE;        # 核心：允许写入；MKCOL 可选
            dav_access  user:rw group:rw all:r;
            autoindex off;
            add_header Cache-Control "no-store" always;   # 数据是覆盖写的
            # 可选：允许 PUT 自动创建父目录（规范仍要求预建 data/ data/chat/）
            # create_full_put_path on;
        }
    }
}
```

跨源部署时在 `location /data/` 内追加：

```nginx
        add_header Access-Control-Allow-Origin "https://app.example.com" always;
        add_header Access-Control-Allow-Methods "GET, PUT, HEAD, OPTIONS" always;
        add_header Access-Control-Allow-Headers "Authorization, Content-Type, If-Match, If-None-Match" always;
        add_header Access-Control-Expose-Headers "ETag" always;
        add_header Access-Control-Max-Age "600" always;
        add_header Vary "Origin" always;
        if ($request_method = OPTIONS) { return 204; }
```

### A.2 Apache httpd（`mod_dav`，含 Basic 认证与体限）

```apache
# 关键部分（实测 Apache/2.4.67；macOS 自带模块路径，Linux 用发行版路径）
LoadModule dav_module      modules/mod_dav.so
LoadModule dav_fs_module   modules/mod_dav_fs.so
LoadModule dav_lock_module modules/mod_dav_lock.so
LoadModule authn_core_module modules/mod_authn_core.so
LoadModule authn_file_module modules/mod_authn_file.so
LoadModule authz_user_module modules/mod_authz_user.so
LoadModule auth_basic_module modules/mod_auth_basic.so
LoadModule headers_module  modules/mod_headers.so   # 只为 Cache-Control: no-store

DavLockDB /var/lib/dav/lockdb        # 必须！缺失 → 所有 PUT 500
DocumentRoot "/srv/app"

# 站点根：不开 Dav、关目录列表 —— 确保 PUT 只可能落到 /data/ 下
<Directory "/srv/app">
    Options None
    AllowOverride None
    Require all granted
</Directory>

<Directory "/srv/app/data">
    Dav On                            # 只在这里开写
    Options None                      # 关目录列表
    AllowOverride None
    AuthType Basic                    # 不需要认证时：删掉这 3 行，并把 <Limit> 里的 valid-user 改成 all granted
    AuthName "App data"
    AuthUserFile /etc/apache2/htpasswd
    LimitRequestBody 8388608          # 8 MiB；默认无限制，反代常见 1 MiB
    Header always set Cache-Control "no-store"   # 需 mod_headers；否则 §3.7 的验收项 7 不通过
    # 枚举加固（实测形状，别改）：<Limit> 里的要求只对列出的方法生效，
    # 块外那句 Require all denied 对所有方法生效；Apache 把同一请求上的
    # 多个 Require 按 OR 合并，所以 GET/PUT/DELETE 仍是「granted 或
    # valid-user」，PROPFIND/OPTIONS/MKCOL/LOCK 只命中 denied → 403。
    <Limit GET PUT DELETE>
        Require valid-user            # 不认证时改成：Require all granted
    </Limit>
    Require all denied
</Directory>
```

`htpasswd -c /etc/apache2/htpasswd <用户>` 生成口令文件（实测 `$apr1$` 摘要可用）。
实测效果（Apache/2.4.67）：带凭据 `PUT`/`GET`/`DELETE` → `201`/`200`/`204`，`PROPFIND`/`OPTIONS`/`MKCOL`/`LOCK`/`POST`/`PATCH` → `403`，目录 `GET /data/` → `404`，越界 `PUT /data/../x.json` → `405` 且不产生文件，conformance 7/7。无凭据 → 写方法 `401`，枚举方法 `403`，错口令 `401`。

**别用 `<LimitExcept>` 做这件事**——这是本节最容易踩的坑。`<LimitExcept GET PUT DELETE>` 里写 `Require all denied`，在「目录级已经有一句 `Require all granted`（或 `Require valid-user`）」时会失效：`PROPFIND` 依旧 `207`，因为 Apache 把两条 `Require` 按 OR 合并，目录级那句被 OR 回来了。三种写法的实测对照（`docs/hosting/apache-enum-variants.sh` 可复跑）：

```
A  <LimitExcept GET PUT DELETE> + Require all denied，目录级 Require all granted
   GET-404=404  PUT=201  PROPFIND=207  OPTIONS=200     ← 加固失败（陷阱）
B  <LimitExcept GET PUT DELETE> + Require all denied，目录级不写 Require
   GET-404=404  PUT=201  PROPFIND=403  OPTIONS=403     ← 有效，但这样带不了 Basic 认证
C  <Limit GET PUT DELETE> + 块外 Require all denied    ← 附录采用（带/不带认证都有效）
   GET-404=404  PUT=201  PROPFIND=403  OPTIONS=403
```

### A.3 rclone（最省事的可写 WebDAV）

```bash
# 零配置文件，一条命令（实测 rclone v1.74.3）
rclone serve webdav /srv/app --addr 127.0.0.1:3113 --config /dev/null
# 需要认证（强烈建议：rclone 默认提供 HTML 目录索引，会把 data/ 下的文件名全列出来）：
rclone serve webdav /srv/app --addr 127.0.0.1:3113 --config /dev/null --user demo --pass <口令>
# 实测：无凭据 GET /data/ → 401 + WWW-Authenticate: Basic realm=""
# 生产建议：--cert/--key 开 TLS，或只监听回环 + 反向代理
```

### A.4 wsgidav（纯 Python，无需系统服务）

```bash
python3 -m venv .venv && .venv/bin/pip install wsgidav cheroot
.venv/bin/wsgidav --host 127.0.0.1 --port 3120 --root /srv/app --auth anonymous
# 需要认证时用 wsgidav 的配置文件（--config）配置 simple_dc 用户表；
# --auth anonymous 只适合回环/内网
```

### A.5 部署 + 冒烟测试（复制粘贴）

```bash
# 本脚本在 nginx（附录 A.1）上逐项实测通过；APP/BASE 按实际部署改。
set -e
APP=/srv/app
mkdir -p "$APP/data/chat"            # MUST：预建目录
cp index.html "$APP/"

BASE=http://127.0.0.1:3116/data      # 按所选托管改端口
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "1) GET  index.json        expect 404 -> $(code $BASE/index.json)"
echo "2) PUT  chat/probe.json   expect 201 -> $(code -X PUT -H 'Content-Type: application/json; charset=utf-8' \
        --data '{"schemaVersion":1,"sessionId":"probe","updatedAt":1,"messages":[{"id":"m1","role":"user","content":"中文 ✓","createdAt":1,"updatedAt":1}],"deleted":[]}' \
        $BASE/chat/probe.json)"
echo "3) GET  chat/probe.json   expect 200 -> $(code $BASE/chat/probe.json)"
echo "   体与原样一致?        -> $(curl -s $BASE/chat/probe.json)"
echo "4) PUT  chat/nodir/x.json expect 409 -> $(code -X PUT --data '{}' $BASE/chat/nodir/x.json)"   # nginx 未开 create_full_put_path 时会是 500（坑 2）
echo "5) DELETE chat/probe.json expect 204 -> $(code -X DELETE $BASE/chat/probe.json)"
echo "6) GET  data/（目录）      expect 403/404 -> $(code $BASE/)"   # nginx/Apache 配置下；rclone/wsgidav 默认列目录（200）
echo "7) conformance           expect 0 FAIL"
node docs/contract/conformance.js --base "$BASE"
```

---

## 附录 B：AbyssChat v1 的落地对应

| 本规范章节 | AbyssChat v1 的具体化 |
|---|---|
| §2 部署模型 | `index.html` + `data/{index.json,config.json,chat/<id>.json,chat/<id>.blob/…}` |
| §3 服务器要求 | `docs/server-http-contract.md` §2「服务器要求」 |
| §4 客户端行为 | 契约 §5（解析）、§6（状态码矩阵）、§9（并发算法）、§10（发现）；现有实现的 8 处 fetch 与替换方案见 `docs/server-mode-network-audit.md` |
| §5 数据格式 | 契约 §8（`index.json` / `chat/<id>.json` / `config.json` 字段表） |
| §6 安全 | 契约 §11（认证、CORS、责任划分、路径穿越） |
| §7 兼容性 | 契约 §13 + 本文件 §7（本文件新增 nginx/wsgidav/`rclone serve http` 实测） |
| §8 验收 | 契约 §16 + 本文件 §8（curl 冒烟表） |

**与旧实现（自定义服务端）的差异**（`docs/server-mode-network-audit.md` 的结论）：

| 旧的自定义端点 | 新资源 | 变化 |
|---|---|---|
| `GET /api/v1/health` | `GET <root>/index.json` | `2xx/304/404` 都算连通 |
| `GET/PUT /api/v1/config` | `GET/PUT <root>/config.json` | 写入剥离 API Key |
| `GET/PUT /api/v1/sessions` | `GET/PUT <root>/index.json` | 去掉外层包装；删除改墓碑 |
| `GET/PUT /api/v1/sessions/:id/messages` | `GET/PUT <root>/chat/<id>.json` | 去掉包装；补 `schemaVersion`/`updatedAt`/`deleted` |
| `DELETE /api/v1/sessions/:id` | 文档内墓碑（+ 可选 `DELETE`） | 不依赖 `DELETE` 成功 |
| 3 个 CDN 依赖 | 内联进 `index.html` | 支持离线/内网托管 |

只剩下的「不可替代项」是模型推理（`POST` + 流式），那是模型服务的事，不属于数据托管。

---

## 附录 C：实测环境与原始数据

> 逐条 curl 输出、并发 tally 与复现命令的完整原始记录：**`docs/hosting-spec-measurements.md`**（本附录是它的汇总）。

**本轮复核（2026-09-23，真浏览器端到端 + 逐项冒烟）**

| 托管 | `smoke.sh`（§8.1 逐项） | `conformance.js` | 并发自测（12 写者 / 24 写） | `e2e-browser.js`（§8.2） |
|---|---|---|---|---|
| nginx + dav | 10 ok, 0 warn, 0 fail | 10/10 | 0 丢失 | **43 passed, 0 failed** |
| Apache `mod_dav` | 10 ok, 0 warn, 0 fail | 10/10 | 0 丢失 | **30 passed, 0 failed** |
| Apache `mod_dav` + Basic | 10 ok, 0 warn, 0 fail | 7/7 | — | 30 passed（认证场景 43 项中一并覆盖） |
| rclone serve webdav | 8 ok, **2 warn**, 0 fail | 10/10 | 0 丢失 | **30 passed, 0 failed** |
| python `http.server`（反例） | 4 ok, 1 warn, **5 fail** | 1 pass / **3 fail** | — | — |

- rclone 的 2 个 WARN 是目录索引 `200` 与 `PROPFIND 207`：rclone 没有关闭开关，按 §6.2 必须配认证（冒烟脚本原样打印这条结论）。
- 浏览器侧方法审计（从托管自己的访问日志读，不是客户端自报）：nginx 上 `HeadlessChrome` 的请求只有 `GET`/`PUT`/`DELETE`（339/60/6），`/data/` 下零 `POST`/`PATCH`/`PROPFIND`/`OPTIONS`；Apache 同样只有 `GET`/`PUT`/`DELETE`（79/15/1）。
- 本轮修掉的客户端缺陷：启动期的连通性探测失败只弹一次性 toast，角标不显示异常（违反 §4.6）。修法见 `docs/hosting-verification-report.md`。

**环境（本轮）**

| 项 | 值 |
|---|---|
| 主机 | macOS 27.0（darwin 27.0，Apple Silicon + Homebrew） |
| nginx | 1.31.6（Homebrew，`--with-http_dav_module`） |
| Apache | httpd 2.4.67 (Unix) + `mod_dav` / `mod_dav_fs` / `mod_dav_lock` |
| rclone | v1.74.3 |
| wsgidav | 纯 Python（venv + cheroot），`--auth anonymous` |
| Python | 3.9.6（`http.server` 反例） |
| Node | v22.23.2（跑 conformance/自测脚本） |
| curl | 8.7.1 |
| 日期 | 2026-09-23（CST） |

**契约一致性（`conformance.js`，空库状态 = 7 项必需检查；预置 `index.json` 后为 10 项）**

| 托管 | 必需检查（空库 / 预置清单） | 备注 |
|---|---|---|
| nginx + dav | 7/7 · 10/10，0 FAIL | 缺父目录 `500`（记为可重试错误） |
| Apache mod_dav | 7/7 · 10/10，0 FAIL | `If-Match` 强制但 ETag 弱 |
| Apache + Basic + 1MiB | 7/7，0 FAIL | 带件 `413` 属预期 |
| Apache + `LimitExcept` + `Dav On` 只在 `/data/` | 7/7，0 FAIL | 这一行的旧配置形状有陷阱：目录级 `Require all granted` 会把 `<LimitExcept>` 里的 `Require all denied` OR 回来，`PROPFIND` 仍是 `207`；现行附录 A.2 用 `<Limit GET PUT DELETE>` + 块外 `Require all denied`（实测 `403`） |
| Apache + 认证 + 枚举加固（本轮复核） | 7/7，0 FAIL | 带凭据：`PROPFIND`/`OPTIONS`/`MKCOL`/`LOCK`/`POST`/`PATCH` 全 `403`，`PUT` `201`；无凭据：写方法 `401`、枚举方法 `403`、错口令 `401` |
| rclone serve webdav | 7/7 · 10/10，0 FAIL | `If-Match` 忽略；另测 `--user/--pass` 7/7 |
| wsgidav | 7/7，0 FAIL | 出现撕裂读 |

**并发混合读写观测（8 次读 + 8 次写打同一资源，`conformance.js` 第 7 组）**

| 托管 | tally |
|---|---|
| nginx | `{"200":8,"204":8}` |
| Apache mod_dav | `{"200":8,"204":8}` |
| rclone WebDAV | `{"200":8,"201":5,"err:locked":3}` ← `423 Locked` |
| wsgidav | `{"200":6,"204":5,"err:parse":2,"err:network":3}` ← 撕裂读 + 网络错误 |
| python `http.server`（反例） | 写入全部 `501` |

**并发收敛自测（`node docs/contract/concurrency-selftest.js --base <url>`，本轮在 nginx 上跑）**

```
2) 读-合并-写（无写后校验）      → 并发写者 A 被覆盖丢失
3) 读-合并-写 + 校验 + 静默期    → 12 并发写者 / 24 次写：全部成功、丢失 0、无重复条目
```

**读/写语义矩阵（curl 逐项，本机）**

| 操作 | nginx | Apache | Apache+Basic | rclone webdav | rclone http | wsgidav | python http.server |
|---|---|---|---|---|---|---|---|
| `GET` 不存在 | `404` | `404` | `401` | `404` | `404` | `404` | `404` |
| `PUT` 新建 | `201` | `201` | `201` | `201` | `405` | `201` | `501` |
| `PUT` 覆盖 | `204` | `204` | `204` | `201` | `405` | `204` | `501` |
| `PUT` 缺父目录 | `500` | `409` | `409` | `409` | `405` | `409` | `501` |
| `DELETE` | `204`→`404` | `204`→`404` | `204`→`404` | `204`→`404` | `405` | `204`→`404` | `501` |
| `OPTIONS` | `405` | `200` | `401` | `200` | `405` | `200` | `501` |
| `PROPFIND` | `405` | `207`（`LimitExcept` 后 `403`） | `401` | `207` | — | `207` | `501` |
| 目录列表（`GET <root>/`） | `403` | `404` | `401` | `200`（HTML 索引，列出文件名） | — | `200`（HTML 索引） | `200`（HTML 索引） |
| `POST` | — | `404` | `401` | `404` | `405` | — | `501` |
| `PATCH` | `405` | `405` | `401` | `400` | `405` | `405` | `501` |
| `If-Match` 陈旧 | `204`（忽略） | `412`（强制） | `412` | `201`（忽略） | — | `412` | — |
| ETag 强度 | 强 | **弱** `W/"…"` | 弱 | 强 | — | 强 | — |
| 越界路径 `PUT`（`/data/../x.json`） | `405` | `405`（`Dav On` 只在 `/data/` 时；若根也开 Dav → `201` 且落在站点根） | `401` | `409` | — | `201`（写在服务根内） | `501` |
| 默认 CORS 头 | 无 | 无 | 无 | 无 | 无 | 无 | 无 |

（「—」= 未单独测；`rclone http` 的 `PROPFIND`/目录列表/越界测试未做，因为该模式是只读下载站点。）

---

## 附录 D：术语中英对照

| 中文 | English | 说明 |
|---|---|---|
| 单 HTML 软件 | single-HTML app / single-file web app | 一个 `index.html` 承载全部逻辑 |
| 托管方 | host / hosting server | 通用 HTTP 服务器及其运维者 |
| 数据根 | data root | `<root>`，默认 `./data/` |
| 资源 / 条目 / 清单 | resource / item / manifest | 见 §1.3 |
| 墓碑 | tombstone | `{id, deletedAt}` |
| 撕裂读 | torn read | `2xx` + 空体/坏体 |
| 静默失败 | silent failure | 出错不报错 |
| 只读托管 | read-only hosting | 不支持写方法 |
| 写后校验 / 静默期回填 | verify-after-write / settle republish | 并发算法的两步 |
| 内容寻址 | content-addressed | `*.blob/<sha256>.<ext>` |
