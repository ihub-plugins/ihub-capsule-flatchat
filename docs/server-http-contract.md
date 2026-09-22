# 标准 GET/PUT 资源契约与数据模型（AbyssChat 服务器模式 v1）

> 本文件是「接口契约规范章节」：规定单 HTML 软件与**通用 HTTP 服务器**之间的资源契约。
> 目标：**服务端零自定义代码**——只需一个支持 `GET`/`PUT` 的普通服务器（WebDAV 类文件服务器、带 dav 模块的 nginx/Apache、`rclone serve webdav` 等）+ 预建目录 + 一个 `index.html`。
>
> 上游依据：`docs/server-mode-network-audit.md`（分支 `wt/t_d124463c`，commit `6cd62a9`）。
> 本文件的所有行为断言都以**真实 HTTP 探测**为据，不能实测的部分显式标注「未实测」。
> 配套可执行件（本目录 `docs/contract/`）：
>
> | 文件 | 作用 |
> |---|---|
> | `contract-merge.js` | 参考实现：URL 布局、状态码映射、合并算法、读-合并-写循环（Node + 浏览器双用） |
> | `test-merge.js` | 一致性测试：合并的代数性质（交换/结合/幂等）+ 状态码映射 + 向量回归，`node docs/contract/test-merge.js` → 39 项 |
> | `merge-vectors.json` | 跨实现的合并回归向量（12 indexed + 12 chat） |
> | `conformance.js` | **部署验收工具**：对任意托管做契约一致性检查，`node docs/contract/conformance.js --base <data-root-url>` |
> | `concurrency-selftest.js` | 真实服务器并发实测：朴素覆盖 vs 合并 vs 合并+校验，`--base ... [--settle-rounds N] [--if-match]` |
> | `race-probe.js` | 撕裂读探测：写入过程中读到的 200 空体/截断体统计 |
> | `size-probe.js` | 体积上限探测：超限必须是 413，且客户端归类为 `too-large` |

规范性关键词（RFC 2119）：**MUST / MUST NOT**（必须/禁止）、**SHOULD**（建议）、**MAY**（可选）。

---

## 1. 范围与术语

| 术语 | 含义 |
|---|---|
| 数据根 `<root>` | 所有资源的 URL 前缀。默认 `./data/`（相对 `index.html` 所在目录，**同源**），可在设置中覆盖为任意绝对 URL |
| 资源（resource） | 一个 HTTP 可寻址的 JSON 文档：`index.json`、`config.json`、`chat/<id>.json`、`chat/<id>.blob/<sha256>.<ext>` |
| 清单（manifest） | 枚举入口，固定为 `<root>/index.json`。**唯一的发现机制** |
| 条目（item） | 清单/文档中的一条记录，用 `id` 标识（会话、消息） |
| 墓碑（tombstone） | 已删除条目的占位记录 `{id, deletedAt}`，用于在多端合并时让删除「胜过」旧副本 |
| 客户端 | 单 HTML 软件本身（`index.html` 内的存储适配层） |
| 托管方 | 承载 `index.html` 与数据目录的通用 HTTP 服务器 |

不在本契约范围内：模型推理接口（Ollama `/api/chat`、OpenAI 兼容 `/v1/chat/completions`，只能 `POST` + 流式，见审计报告 §6）、浏览器本地存储模式、任何需要服务端业务代码的能力（服务端搜索、分页、服务端合并、实时推送、多用户 ACL）。

**核心设计原则**

1. 数据即文件：每个资源是普通目录里的普通文件，内容就是完整 JSON 文档。
2. 只依赖 `GET` 读取、`PUT` 整体写入。删除**不用** `DELETE`（用墓碑），因为「一般 HTTP 服务器」只有只读实现才是最普遍的（§13 实测）。
3. 服务端不承担任何业务逻辑（空值兜底、孤儿清理、合并、认证方案都在客户端或托管方配置里）。
4. 并发正确性**不依赖服务端**：`If-Match` 只能当优化，实测通用 WebDAV 不强制它（§7）。真正的保证来自客户端「读-合并-写-校验-回填」的收敛算法（§8）。
5. 客户端对写响应的**响应体零依赖**（实测 PUT 可以返回空体、`Created` 文本、甚至一页 HTML），只看状态码。

---

## 2. 部署模型

```
<部署目录>/
├── index.html                 ← 单文件应用（可选内联 KaTeX/marked，见审计报告 §4）
└── data/                      ← 数据根（必须预建）
    ├── index.json             ← 库清单（会话索引 + 墓碑），唯一枚举入口
    ├── config.json            ← 共享配置（不含 apiKey）
    └── chat/                  ← 必须预建
        ├── <sessionId>.json           ← 每个会话一个消息文档
        └── <sessionId>.blob/          ← 可选：外置图片/附件（内容寻址）
            └── <sha256>.<ext>
```

- 部署命令：`mkdir -p data/chat`（**MUST**）。实测：向不存在的父集合 `PUT` 会被 WebDAV 拒绝为 `409`（rclone 与 Apache mod_dav 一致）；客户端**不得**依赖自动建目录。
- 数据根默认同源（`new URL('./data/', document.baseURI)`）。**同源是推荐部署**：不需要 CORS，且 `Authorization` 头不受跨源限制。
- 允许把数据根指向另一台服务器（跨源），但此时 CORS 由托管方配置（§11.3），且实测通用 WebDAV 默认**不发**任何 CORS 头（§13），等于跨源不可用。
- 服务器要求（给托管方的能力清单）：
  - **MUST** 支持 `GET`、`PUT`（对 `*.json` 与 `*.jpg|png|webp|gif` 资源）；
  - **MUST** 以 UTF-8 原样存取请求体（不做字符集转换）；
  - **MUST** 接受任意写响应体形态（空体 / `204` / 文本 / HTML 页面都可以，客户端只读状态码）；
  - **SHOULD** 支持 `DELETE`（仅用于空间回收，非契约必需）；
  - **SHOULD** 不对 `data/` 下的 `*.json` 加 `immutable` 长缓存（数据会被覆盖写）；
  - **MUST NOT** 依赖 `If-Match` 之外的自定义头/方法。
- 客户端**MUST NOT** 使用目录列表、`PROPFIND`（DAV 专有方法）、`OPTIONS` 探测来发现资源。

---

## 3. 资源 URL 布局与命名

### 3.1 规范布局（v1）

| 资源 | URL（相对 `<root>/`） | 体 | 说明 |
|---|---|---|---|
| 清单 | `index.json` | 索引文档 | 会话列表 + 墓碑；唯一枚举入口 |
| 配置（单例） | `config.json` | 配置对象 | 共享设置，**不含 `apiKey`** |
| 会话消息（每条目一文件） | `chat/<id>.json` | 消息文档 | `<id>` 即会话 id |
| 外置二进制（可选） | `chat/<id>.blob/<sha256>.<ext>` | 原始字节 | 图片等，内容寻址（可去重、可 `immutable` 缓存） |

### 3.2 通用化模式（供其它单 HTML 软件复用）

本契约的资源模型只有两种角色，可以搬到任何应用上：

```
<root>/<manifest>.json                  ← 每个「集合」一个固定清单文件（枚举 + 墓碑）
<root>/<collection>/<id>.json           ← 每个条目一个文档
<root>/<collection>/<id>.blob/<sha>.ext ← 可选的大对象外置
```

AbyssChat v1 是它的一个实例：集合名 `chat`，清单名 `index`（同根目录）。**规范只约束名字的意义，不约束名字本身**——其它软件可以叫 `notes/`、`bookmarks/`，规则不变。

### 3.3 id 与文件名规则

- `<id>` **MUST** 匹配 `^[A-Za-z0-9_-]{1,64}$`。客户端在生成与使用前**MUST**校验（现实现 `uid()` 产出 `[0-9a-z]{14}`，满足）。
- 客户端**MUST NOT**把 `..`、`/`、`%2f`、空串或超长 id 拼进 URL；服务端**MUST**拒绝越界路径（路径穿越防护是托管方职责，见 §11.4）。
- 规范**不定义**目录层级嵌套（`chat/<a>/<b>.json`）；需要多级结构时，用 id 里不允许的字符之外的方式编码，或新增集合目录。

### 3.4 扩展名与媒体类型

- 所有 JSON 资源 **MUST** 以 `.json` 结尾，媒体类型 `application/json; charset=utf-8`。
- 外置二进制 **MUST** 使用真实扩展名（`jpg|png|webp|gif`），由内容嗅探或 MIME 决定；服务器按扩展名给 `Content-Type`。
- 客户端**MUST NOT**依赖响应头 `Content-Type` 判断 JSON 可解析性（实测 Apache 的错误页是 `text/html`，rclone 的 `404` 是 `text/plain`）；解析策略见 §5.3。

---

## 4. 方法与语义

| 方法 | 必需性 | 用途 | 契约要求 |
|---|---|---|---|
| `GET` | **MUST** | 读取资源 | 幂等、无副作用；`404` 表示资源不存在（不是错误，见 §6） |
| `PUT` | **MUST** | 创建或整体覆盖资源 | 幂等（同一份体重复 `PUT` 结果一致）；响应体不解析 |
| `DELETE` | MAY（仅空间回收） | 删除资源文件 | 客户端**MUST**能容忍 `405/501`（不支持）并退回墓碑语义 |
| `HEAD` | MAY | 探测存在性 | 客户端**MUST NOT**依赖（实测受认证影响，返回 `401` 也属正常） |
| `OPTIONS` | MAY | CORS 预检由浏览器发起 | 客户端**MUST NOT**用它做能力探测 |
| `POST` / `PATCH` | **MUST NOT** 使用 | — | 实测两个通用服务器都把 `POST` 当 `GET` 处理（返回文件内容），`PATCH` 则 `400`/`405`；语义完全不可控 |

**删除语义（重要）**：删除一条目 = ①从清单/文档中移除条目，②在同一文档的 `deleted[]` 里追加墓碑 `{id, deletedAt}`，③**可选**再 `DELETE` 掉条目文件（仅当托管支持时）。删除**MUST NOT**依赖 `DELETE` 方法成功。

---

## 5. 请求/响应头、编码、体

### 5.1 请求

| 头 | 何时 | 值 |
|---|---|---|
| `Content-Type` | 所有 `PUT` | `application/json; charset=utf-8`（实测服务器不校验，但规范要求发） |
| `Accept` | 所有 `GET` | `application/json` |
| `Cache-Control` | 所有 `GET` | `no-cache`（或 fetch 层 `cache:'no-store'`），避免中间缓存给出陈旧数据 |
| `If-None-Match` | 有上次 ETag 时 MAY | 上次响应的 `ETag`（用于 304 省流量） |
| `If-Match` | 有**强** ETag 时 MAY | 上次 `ETag`；**仅当**服务器强校验时才生效，且**MUST NOT**作为正确性保证（§7） |
| `Authorization` | 托管方要求时 | `Basic <base64(user:pass)>` 或 `Bearer <token>`（§11） |

- 客户端**MUST NOT**把凭据放进 URL、查询串、`config.json` 或日志。
- 请求体 **MUST** 是 UTF-8 JSON（无 BOM），**MUST NOT** 依赖 `Content-Encoding` 压缩。

### 5.2 响应

- 写操作成功码 **MUST** 接受 `200`、`201`、`204` 三种（实测：rclone 一律 `201`，Apache mod_dav 新建 `201` / 覆盖 `204`）。
- 写响应体**MUST NOT**被解析（实测三种形态：空体、`Created` 文本 7 字节、237 字节 HTML 页面 + `Location` 头）。
- 读操作 `200` 体 **MUST** 可被 `JSON.parse`；否则按 §6「撕裂读」处理。
- 服务器**SHOULD**对 `data/` 下 `*.json` 返回 `Cache-Control: no-store`（或 `no-cache, must-revalidate`）；`*.blob/` 内容寻址资源**MAY** `Cache-Control: public, max-age=31536000, immutable`。
- **SHOULD** 提供 `ETag`；客户端**MUST NOT**假定其存在，也**MUST NOT**假定它是强验证器（实测 mod_dav 在快速连续写之后会给出 `W/"..."` 弱 ETag）。
- 错误体（若有）**SHOULD** 为 `{"error":"<code>","message":"<human>"}`，但客户端**MUST NOT**依赖（实测可能是 HTML 错误页、纯文本、甚至无体）。

### 5.3 解析规则（客户端）

```
if status in {200, 201, 204} 且 是读操作:
    text = await resp.text()
    if text == ''            → 撕裂读（重试），绝不当作「空库」
    try JSON.parse(text)     → 成功即数据
    catch                    → 撕裂读（重试）
else if status == 304        → 用本地缓存
else if status == 404（读）  → 资源不存在（空对象，不是错误）
else                          → 按 §6 分类处理
写操作: 只看状态码，丢弃响应体
```

---

## 6. 状态码矩阵与客户端行为

「实测」= 本轮真实探测（见 §13/§15）；分类名对应 `contract-merge.js` 抛出的 `ContractError.kind`。

| 状态码 | 读（GET） | 写（PUT） | 客户端 `kind` | 是否可重试 |
|---|---|---|---|---|
| `200` | 正常数据 | 写成功（忽略体） | — / `ok` | — |
| `201` | — | 写成功（实测 rclone 覆盖写也返回 201、Apache 新建 201） | — / `ok` | — |
| `204` | — | 写成功（实测 Apache 覆盖写；`DELETE` 也是 204） | — / `ok` | — |
| `200 + 空体/截断体` | **撕裂读**（实测 rclone 在并发写期间出现：919 次读里 23 次空体、4 次截断） | — | `parse` | **可重试（退避）**；**MUST NOT** 当成空库 |
| `304` | 用本地缓存 | — | `notModified` | — |
| `400` | 请求非法（客户端 bug） | 体不合法 | `http` | 否 |
| `401` / `403` | 认证失败：**MUST** 报错，**MUST NOT** 静默当作空数据（否则会用空文档覆盖远端） | 同上 | `auth` | 否（提示用户改凭据） |
| `404` | 资源不存在 → 空对象（`{}` / 空会话 / 空库） | 路径/资源根错误 → 部署问题 | `missing` / `http` | 否 |
| `405` / `501` | 方法不支持 | **托管不支持写** → 提示换服务器（实测 `python3 -m http.server` 一律 501） | `method-unsupported` | 否 |
| `409` | — | **父目录不存在**（部署未预建）→ 可回退 `MKCOL` 一次（可选），否则报错并提示 `mkdir -p data/chat` | `parent-missing` | 一次（有回退时） |
| `412` | — | 前置条件失败（他人已改）→ 回到读-合并-写循环 | `precondition` | **是** |
| `413` / `431` | — | 体超限（实测 Apache `LimitRequestBody 1MiB` → 413）→ 按 §12 降级（图片外置）后重试一次 | `too-large` | 降级后一次 |
| `415` | — | 媒体类型被拒 → 记录并报错 | `http` | 否 |
| `423` | 资源被锁（实测 rclone 在并发 PUT 下大量返回 423 Locked：8 次并发 PUT 中 6 次） | 同左 | `locked` | **是（退避）** |
| `429` / `5xx` | 服务端瞬时故障 | 同左 | `http` | **是（退避重试，参考实现：150ms×尝试次数 + 随机抖动，最多 5 次）** |
| 网络错误 / CORS 失败 | 不可达 | 同左（可能已写入成功） | `network` | **是**（幂等 `PUT` 可安全重试） |

要点：

1. **`404` 是正常语义**（空会话/空库），**`401/403` 绝不是**。现实现 `index.html:834-838` 用 `catch { return {} }` 把所有错误都降级成空值，这会在认证配置错误时把远端数据清空——本契约明确禁止。
2. **`PUT` 幂等**意味着网络错误后可以无条件重试同一份体。
3. **`409` 与 `413` 是预期状态码而非异常**（部署缺陷与反代默认限制），客户端必须有明确分支。

---

## 7. 缓存与乐观并发（ETag / If-Match）

| 机制 | 实测结论 | 契约要求 |
|---|---|---|
| `ETag` + `If-None-Match` → `304` | rclone 与 Apache 都支持（命中 304、陈旧 200） | 客户端 MAY 用它省流量；**MUST** 能处理 304 空体 |
| ETag 强度 | Apache mod_dav 在连续写后返回值可能是 `W/"..."`（弱） | 客户端**MUST NOT**假定强验证器；弱 ETag **MUST NOT** 用于 `If-Match`（RFC 9110 禁止） |
| `If-Match` 强校验 | rclone **完全不校验**（陈旧/`*` 一律 201）；Apache mod_dav **会校验**（陈旧 → 412，匹配 → 204） | 客户端 MAY 在有强 ETag 时带上做优化；**MUST NOT** 把它当作正确性保证 |
| `If-None-Match: *`（仅新建） | rclone 忽略（已存在也 201）；Apache 校验（已存在 → 412） | 不用于业务判定 |

**结论**：服务端条件写在不同通用实现间行为不一致，**乐观并发必须由客户端算法保证**（§8）。实测数据佐证：即便在会校验 `If-Match` 的 Apache 上，12 写者 × 24 次写、只用 If-Match 而不做「校验+回填」，5 轮中仍有 4 次丢失（§9.3）。

---

## 8. 数据模型（资源体）

### 8.1 `index.json`（库清单）

```json
{
  "schemaVersion": 1,
  "updatedAt": 1790100121000,
  "sessions": [
    { "id": "m1a2b3c4", "title": "新对话", "createdAt": 1790100000000, "updatedAt": 1790100121000 }
  ],
  "deleted": [
    { "id": "old1d2e3f", "deletedAt": 1790100100000 }
  ]
}
```

- `schemaVersion`（MUST）：整数。客户端读到**不认识的更大主版本**时 **MUST** 进入只读模式并提示用户，**MUST NOT** 覆盖写入。
- `updatedAt`（MUST）：毫秒时间戳，写者每次写入前更新。
- `sessions[]`：条目 **MUST** 有 `id`（§3.3 字符集）、`title`、`createdAt`、`updatedAt`。规范排序：`updatedAt` 降序、`id` 升序（客户端渲染顺序）。
- `deleted[]`：墓碑 `{id, deletedAt}`。**MUST** 保留（默认不裁剪，理由见 8.4）。
- 清单**MUST NOT**包含消息正文（避免大文件与写放大）。
- 未知顶层字段 **MUST** 被保留（前向兼容），冲突时的消解规则见 8.5。

### 8.2 `chat/<id>.json`（会话消息文档）

```json
{
  "schemaVersion": 1,
  "sessionId": "m1a2b3c4",
  "updatedAt": 1790100121000,
  "messages": [
    {
      "id": "q1w2e3",
      "role": "user",
      "content": "你好",
      "createdAt": 1790100000000,
      "updatedAt": 1790100000000,
      "images": [
        "data:image/jpeg;base64,/9j/4AAQ...",
        "chat/m1a2b3c4.blob/9f2c8a….jpg"
      ],
      "files": [{ "name": "note.txt", "content": "hello", "size": 5 }]
    },
    { "id": "r4t5y6", "role": "assistant", "content": "…", "createdAt": 1790100050000, "updatedAt": 1790100050000 }
  ],
  "deleted": [
    { "id": "q0deadbeef", "deletedAt": 1790100060000 }
  ]
}
```

- `sessionId`（MUST）：与文件名中的 `<id>` 一致。
- 消息对象：
  - `id`（MUST）：唯一、稳定；客户端生成（现实现 `uid()`），**MUST NOT** 在编辑时改变。
  - `role`（MUST）：`user` | `assistant` | `system`；未知 role **MUST** 保留原文、MAY 不渲染。
  - `content`（MUST）：字符串（Markdown）。
  - `createdAt` / `updatedAt`（**SHOULD**）：毫秒时间戳；`updatedAt` 是**合并的仲裁字段**（§8.5）。缺失时的兼容规则见 §9.2。
  - `images[]`：字符串数组。元素是 `data:<mime>;base64,…`（内联）**或**相对 `<root>` 的资源路径（如 `chat/<id>.blob/<sha256>.jpg`）。客户端**MUST**按「`data:` 前缀 → 内联；否则 → `<root> + 路径`」解析。
  - `files[]`：`{name, size, mime?, content?}`；大文件同样可外置为资源路径。
  - `reasoning`（模型思考过程）：**MUST NOT** 持久化（现实现已在保存前剥离，`index.html:872`）；如需保留，用 `reasoningRef` 指向旁路文件，避免文档体积翻倍。
- 排序：规范顺序为 `(createdAt ?? 0)` 升序、`id` 升序。历史数据没有 `createdAt` 时按 `id` 排序仍近似时间顺序（现 `uid()` 以 `Date.now().toString(36)` 开头，36 进制时间戳在 2059 年前等长，字典序≈时间序）。
- `deleted[]`：消息级墓碑，语义同会话级。

### 8.3 `config.json`（共享配置，单例）

```json
{
  "apiFormat": "ollama",
  "endpoint": "http://127.0.0.1:11434/api/chat",
  "model": "qwen3:8b",
  "systemPrompt": "",
  "temperature": 0.7,
  "maxTokens": 8192,
  "generateTitle": false,
  "ollamaEndpoint": "",
  "openaiEndpoint": ""
}
```

- **MUST NOT** 包含 `apiKey`（现实现会把明文 `apiKey` 整份 `PUT` 到远端，`index.html:1814`——本契约明令禁止）。凭据只存本地（§11.2）。
- 未知字段 **MUST** 被保留；读不到（404）时用内置默认值。

### 8.4 墓碑与保留期

- 删除条目 = 从数组移除 + 追加墓碑，**MUST** 同时做（只移除不写墓碑会让离线副本把它复活）。
- 墓碑判定：条目的 `updatedAt > 墓碑.deletedAt` 才「复活」（即删除后又更新过）；否则删除生效。
- **SHOULD** 永久保留墓碑（每条几十字节）。`pruneTombstones()` 是**可选**优化；裁剪窗口（建议 180 天）内离线过久的副本可能复活已删条目——这是裁剪的固有代价，需要明确接受。
- 清理孤儿文件（`chat/<id>.json` 不在清单里）**MUST NOT** 由客户端自动做（可能是其它设备的会话）；由托管方 cron 或用户显式操作处理。

### 8.5 合并（合并规则与确定性）

`merge(a, b)` 对**整份文档快照**做并集运算（不是差量），规则：

| 字段 | 规则 |
|---|---|
| `schemaVersion` | 取较大值 |
| `updatedAt` | 取 `max` |
| `sessions[]` / `messages[]` | 按 `id` 并集；同 id 取 `updatedAt` 大的一方 |
| `deleted[]` | 按 `id` 并集；同 id 取 `deletedAt` 大的一方 |
| 同时存在条目与墓碑 | 条目 `updatedAt > 墓碑.deletedAt` → 保留条目；否则丢弃（删除胜） |
| 时间戳完全相同 | 取**规范序列化**（键排序、无空白）字典序较大者——任意但确定，保证两个副本独立得出同一结果 |
| 未知顶层字段 | 只有一边有 → 直接采用；两边都有且不同 → 取规范序列化较大者（v1 **不**承诺「新者胜」，因为不知道未来字段的语义） |
| `messages` 中存在无 `id` 的旧数据 | 视为**不可合并** → 整份文档按 `updatedAt` 取大者（LWW 兜底） |

性质（`test-merge.js` 实测：5000 组随机文档 × 交换/结合/幂等，5 随机顺序 × 300 组收敛）：

- **交换**：`merge(a,b) ≡ merge(b,a)`
- **结合**：`merge(merge(a,b),c) ≡ merge(a,merge(b,c))`
- **幂等**：`merge(a,a) ≡ merge(a, empty)`
- ⇒ 副本以**任意顺序**两两合并都收敛到同一状态（join 语义的 CRDT）。这是「多设备同步不丢数据」的数学基础，也是本契约里唯一可以证明的部分。

---

## 9. 并发：写算法（客户端必须实现）

### 9.1 为什么不能靠服务端

实测（§13）：通用 WebDAV **不强制** `If-Match`（rclone 用陈旧 ETag `PUT` 依然 201）；mod_dav 会强制但会给出**弱** ETag；`423 Locked` 在并发写时频繁出现。服务端无法提供「比较并交换」的可靠保证。

### 9.2 规范算法

```
写资源 R（索引或某会话文档），本地意图 want：
  for attempt in 1..5:
      cur = GET R                      # 200→快照；304→本地缓存；404→空文档
                                       # 200但体为空/坏 → 撕裂读，退避重试（不算空库）
      merged = (cur 非空) ? merge(cur, want) : want
      if 有强 ETag: PUT merged (带 If-Match 做优化) else: PUT merged
      若 2xx → 进入校验阶段
      若 412/409/423/429/5xx/网络 → 退避重试（幂等，安全）
      若 413 → 按 §12 降级后重试一次
      若 401/403/405/501/400 → 终止并报错（认证/托管能力/客户端 bug）
      # 校验 + 回填
      after = GET R
      若 merge(after, merged) ≡ after  → 我的改动在里面
      否则（被并发写者覆盖）→ 回退到循环顶部
      校验通过后再进入「静默期」：
        for round in 1..3:
            sleep 250ms
            later = GET R
            若 merge(later, merged) ≡ later → 继续（我的改动仍在）
            否则 → merged = merge(later, merged); PUT merged   # 回填被陈旧写者抹掉的改动
      返回成功
  抛出「写入未收敛」
```

要点：

- **写后校验（verify）是必须的**：合并只保证「并集」，不保证「我的并集活到最后」。
- **静默期回填（settle）** 是针对「已完成的写者被更早读到的陈旧写者覆盖」这一无解竞态的对策。它在实测中把丢失率从 35%（Apache 无静默期）降到 0%（§9.3）。
- 客户端**SHOULD** 在每次成功写入后更新本地快照与 ETag，减少窗口。
- 客户端**MUST NOT** 在 404（库为空）时删除任何既有条目文件（可能是别的设备的会话，只是清单缺失）。

### 9.3 实测丢失率（12 并发写者 × 每写者 2 次 = 24 次会话写入/轮，5 轮，共 120 次写）

| 写策略 | rclone WebDAV | Apache mod_dav | 备注 |
|---|---|---|---|
| 朴素整份覆盖（= 现 `/api/v1` 行为） | 2/2 丢失（必然） | 2/2 丢失（必然） | 后写覆盖前写 |
| 读-合并-写，无校验 | 2/2 丢失（必然） | 2/2 丢失（必然） | 两者基于同一过期快照 |
| 读-合并-写 + 校验（无静默期） | **2/120** | **42/120** | 明显更好，但仍有残留丢失 |
| 读-合并-写 + 校验 + 静默期 3×250ms | **0/120** | **0/120** | 契约推荐配置 |
| 同上 + rclone Basic 认证 | **0/120** | — | 认证不影响算法 |
| 读-合并-写 + `If-Match` CAS（Apache，无静默期） | — | **4/120** | 证明「有 CAS 也不够」（弱 ETag 导致 CAS 被跳过） |

复现：

```bash
rclone serve webdav /path/to/root --addr 127.0.0.1:3113 --config /dev/null
node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3113/data            # 默认带静默期
node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3113/data --settle-rounds 0   # 无静默期基线
```

**诚实边界**：在没有服务端 CAS 的前提下，理论上无法给出「零丢失」的硬保证（两个并发写者 + 无锁 + 整文件写）。静默期把窗口压到实测为零，但客户端**SHOULD**：写入后保留本地「未确认改动」，在下次成功写入时把它们一并并入；并在 UI 上把「同步失败」当作可见状态，而不是静默吞掉（现实现 `index.html:970`、`:1814` 就是静默吞掉）。

---

## 10. 发现与枚举

| 步骤 | 行为 |
|---|---|
| 启动探测 | `GET <root>/index.json`。`2xx`/`304`/`404` 都表示「服务器可达」；`401/403` 表示「可达但认证失败」；网络错误/CORS 失败才是不可达 |
| 枚举会话 | **只能**读 `index.json` 的 `sessions[]`；**禁止** `PROPFIND`/目录列表/`OPTIONS` 探测 |
| 空库 | `index.json` 不存在（404）→ 视为空库，**MUST NOT** 报错，**MUST NOT** 删除任何既有文件 |
| 首次写入 | 客户端**MUST** 写入一份完整合法清单（含 `schemaVersion`、空/实际 `sessions`、`deleted`） |
| 版本协商 | `schemaVersion` 未知主版本 → 只读模式 + 提示（**MUST NOT** 覆盖写） |
| 孤儿文件 | 清单里没有的 `chat/<id>.json` 视为不可达，客户端**MUST NOT** 主动删除 |
| 读单个会话 | `GET <root>/chat/<id>.json`；404 → 空会话（`messages: []`） |

---

## 11. 认证与安全边界

### 11.1 认证由托管方提供（契约只规定客户端如何配合）

| 场景 | 说明 | 实测证据 |
|---|---|---|
| **A. 无认证** | 仅限回环 / 可信内网 / Tailscale。**MUST NOT** 暴露公网（任何能访问该 URL 的人都能读写全部会话） | — |
| **B. HTTP Basic**（htpasswd / WebDAV） | `Authorization: Basic base64(user:pass)`。**MUST** 走 HTTPS（Basic 明文 base64） | rclone `--user/--pass`：无凭据 → `401` + `WWW-Authenticate: Basic realm=""`，`PUT` 无凭据 → `401`；Apache Basic：`401` + `WWW-Authenticate: Basic realm="AbyssChat data"` |
| **C. Bearer**（推荐，反向代理） | Traefik / Authelia / nginx `auth_request` 校验 `Authorization: Bearer <token>` | 现实现已支持；被测的通用服务器都不认 Bearer，必须前置代理 |

客户端设置项应为**认证方式 + 凭据**（无 / Bearer / Basic），而不是只写死一个 Token。

### 11.2 凭据与敏感数据

- 凭据（口令、Token）**MUST** 只存浏览器本地（localStorage 之类），**MUST NOT** 写入 `config.json`、**MUST NOT** 出现在 URL，**MUST NOT** 进日志/错误提示。
- `config.json` **MUST NOT** 含 `apiKey`（会话/配置都是明文 JSON，托管方与同目录任何进程可见）。
- 数据是**明文 JSON**：契约不提供加密、不提供多用户隔离。**SHOULD** 在 UI 里说明「服务器模式数据由托管方保管」。

### 11.3 跨源（CORS）

- 推荐**同源**部署（`index.html` 与 `data/` 同服务器同目录），此时**不需要**任何 CORS 头，且更安全。
- 实测：rclone 与 Apache mod_dav 对普通 `GET` 与预检 `OPTIONS` **都不发** `Access-Control-Allow-Origin`；带认证的 Apache 上预检直接 `401`。⇒ 跨源必须由托管方显式配置。
- 跨源部署时托管方**MUST**：
  - `Access-Control-Allow-Origin: <具体来源>`（**MUST NOT** 用 `*` 与 `Authorization` 并存）；
  - `Access-Control-Allow-Methods: GET, PUT, DELETE, OPTIONS`；
  - `Access-Control-Allow-Headers: Authorization, Content-Type, If-Match, If-None-Match`；
  - `Access-Control-Expose-Headers: ETag`；
  - `Vary: Origin`。
- 客户端 **MUST NOT** 在跨源场景发送 `credentials: 'include'` 依赖 Cookie 认证（契约只用显式 `Authorization` 头）。

### 11.4 安全边界与责任划分

| 项 | 责任 |
|---|---|
| 路径穿越（`../`、`%2f`） | **托管方**必须拒绝越界路径；客户端只保证不发送非法 id（§3.3）。审计报告 §7.2 实测了参考服务器的穿越写漏洞——那正是「自定义服务端代码」才有的问题，用通用 WebDAV 时由服务器自身处理 |
| 认证与会话 | 托管方（htpasswd / 反代） |
| TLS | 托管方，**MUST**（非回环场景） |
| 数据加密 | **无**（明文 JSON）；敏感数据**不应**存入服务器模式 |
| 客户端凭据保管 | 客户端（本地存储，不入数据文件） |
| 体积限制 | 托管方（反代需放宽 `client_max_body_size`）+ 客户端降级（§12） |

---

## 12. 体积与性能策略

| 项 | 规定 |
|---|---|
| 单次 `PUT` 目标体积 | **SHOULD** ≤ 512 KiB（单会话文档）；硬预算 8 MiB（可配置） |
| 超预算处理 | 把内联 `data:` 图片改写成外置资源 `chat/<id>.blob/<sha256>.<ext>`（`PUT` 一次，内容寻址去重），消息里只留相对路径；然后重试原写入 |
| `413` | **预期**状态码：降级后重试**一次**；仍 413 → 终止并提示托管方放宽限制（实测：Apache `LimitRequestBody 1048576` 时 2 MiB `PUT` → `413`，客户端归类 `too-large`；无限制时 2 MiB / 8 MiB 均成功） |
| 反向代理 | nginx `client_max_body_size` 默认 1m（官方文档默认值，未实测），部署文档**SHOULD**提示调大 |
| 写放大 | 每条消息至少 1 次整份会话文档 `PUT` + 至多 1 次清单 `PUT`（标题变化）；**SHOULD** 合并同一批次的多处改动后只写一次 |
| 冲突域 | 会话文档按会话分文件（现实现如此），**MUST NOT** 退化成「所有会话一个大文件」 |
| 演进（v2 备选，本次不做） | 会话超大（>512 KiB）时按消息分文件 `chat/<sid>/<seq>-<msgid>.json`，代价是请求数上升 |

---

## 13. 兼容性矩阵（实测 vs 未实测）

| 托管方案 | `GET` | `PUT` | `DELETE` | 支持本契约 | 证据 |
|---|---|---|---|---|---|
| `rclone serve webdav` v1.74.3（零自定义代码） | 200 / 404 / 304 | 201（新建与覆盖都是 201，体 `Created` 7B） | 204（空体），二次 404 | ✅ **实测通过**（conformance 10/10） | 本文件 §15、`logs/probe-rclone.txt` |
| Apache httpd 2.4.67 + `mod_dav`（零自定义代码） | 200 / 404（HTML 错误页）/ 304 | 新建 201（HTML 体 237B + `Location`）、覆盖 **204** | 204，二次 404 | ✅ **实测通过**（conformance 10/10） | §15、`logs/probe-apache.txt` |
| 同上 + Basic 认证（htpasswd） | 无凭据 401 + `WWW-Authenticate` | 无凭据 401 | — | ✅ 实测通过（conformance 10/10） | `logs/probe3-apache-auth.txt` |
| Apache + `LimitRequestBody`（模拟反代 1 MiB 限制） | — | >1 MiB → **413** | — | ✅ 客户端按 `too-large` 处理 | `logs/size-probe-limit-1m.txt` |
| `python3 -m http.server` | 200 | **501**（`DELETE`/`OPTIONS` 也 501） | 501 | ❌ **只读**，不能承载（conformance 3 项 FAIL） | `logs/probe2*.txt`、`logs/conformance-python-httpserver.txt` |
| nginx `ngx_http_dav_module` | 文档 | 需要编译 `--with-http_dav_module` | 支持 | 理论上 ✅，**未实测**（本机无 nginx） | nginx 官方文档 |
| Caddy `webdav` 插件 / `wsgidav` | — | — | — | 理论上 ✅，**未实测** | — |
| S3 兼容对象存储（预签名 `PUT`） | — | ✅ | — | 需客户端签名逻辑，**未实测** | — |
| 纯静态托管（GitHub Pages / `python -m http.server`） | 200 | 501 | 501 | ❌ 只读，只能「导出/导入」不支持同步 | 实测 |
| 参考 Express 服务器 `server/index.js` | — | — | — | ❌ 自定义服务端代码，本契约的目标是**删掉它** | 审计报告 §7.1 |

版本注记（实测）：rclone v1.74.3 / Apache 2.4.67 (Unix) / macOS 27.0（darwin 27.0）/ node v22.23.2 / curl 8.7.1 / Python 3.9.6（`http.server` 反例）。

---

## 14. 与现有实现的映射（给客户端重构的输入）

| 现状（`index.html`） | 契约资源 | 迁移要点 |
|---|---|---|
| `GET /api/v1/health`（`:1613` 测试连接） | `GET <root>/index.json` | 2xx/304/404 都算「已连接」；401/403 提示凭据；网络/CORS 失败才提示不通 |
| `GET/PUT /api/v1/config`（`:834-835`） | `GET/PUT config.json` | 写入时**剥离 `apiKey`**；404 → 默认值 |
| `GET/PUT /api/v1/sessions`（`:836-837`） | `GET/PUT index.json` | 去掉 `{sessions:[…]}` 外层包装；删除改为墓碑；写入改为 §9.2 算法 |
| `GET/PUT /api/v1/sessions/:id/messages`（`:838-839`） | `GET/PUT chat/<id>.json` | 去掉 `{messages:[…]}` 包装；新增 `schemaVersion`/`sessionId`/`updatedAt`/`deleted`；消息补 `createdAt`/`updatedAt` |
| `DELETE /api/v1/sessions/:id`（`:840`） | 墓碑 + 可选 `DELETE chat/<id>.json` | **不得**依赖 `DELETE` 成功；404 幂等 |
| `detectAPIBase()`（`:817-821`） | `detectDataRoot()` = `new URL('./data/', document.baseURI)` | 保留手填覆盖（`:1790-1799`） |
| `_fetch` 无条件 `resp.json()`（`:832`） | §5.3 解析规则 | 否则在 rclone（201 空/文本体）与 204 上必然抛 `SyntaxError` |
| `apiKey` 明文远端存储（`:1814`） | 禁止 | 只存本地 |
| 静默失败：`:970`、`:1814` 空 `catch` | 必须上报 | UI 显示同步失败，保留本地未确认改动 |
| 3 个 CDN 依赖（`:349-351`） | 内联进 HTML | 与「单 HTML 托管规范」任务衔接 |

删除 `server/index.js` 后失去的两个「自定义职责」分别由以下替代：文件不存在 → **客户端 404 语义**；索引外孤儿清理 → **墓碑机制**（不再删除文件）。

---

## 15. 示例请求/响应（真实抓取）

以下为对真实服务器抓取的原文（`curl -i`，节选）。完整记录见 §16 的复现脚本。

### 15.1 读清单：命中缓存

```
GET /data/index.json
→ HTTP/1.1 200 OK
  Accept-Ranges: bytes
  Content-Length: 437
  Content-Type: application/json
  Etag: "18d7b70f57d749a51b5"
  Last-Modified: Tue, 22 Sep 2026 18:10:53 GMT
  Server: rclone/v1.74.3

  {"schemaVersion":1,"updatedAt":1790100121000,"sessions":[{"id":"mtest1234abc","title":"契约验证会话",…}],"deleted":[{"id":"mgone0001","deletedAt":1790100100000}]}

GET /data/index.json
  If-None-Match: "18d7b70f57d749a51b5"
→ HTTP/1.1 304 Not Modified          （空体，客户端用本地缓存）
```

### 15.2 写资源：三种成功码，响应体不可依赖

```
PUT /data/chat/<id>.json
Content-Type: application/json
{"schemaVersion":1,"sessionId":"<id>","updatedAt":1790100200000,"messages":[…],"deleted":[]}

→ rclone : HTTP/1.1 201 Created            （新建与覆盖都是 201）
           Content-Length: 7
           Content-Type: text/plain; charset=utf-8
           Created

→ Apache : HTTP/1.1 201 Created            （新建）
           Location: http://127.0.0.1:3114/data/chat/mprobe01.json
           Content-Length: 237
           Content-Type: text/html; charset=ISO-8859-1
           <!DOCTYPE HTML …><title>201 Created</title>…

→ Apache : HTTP/1.1 204 No Content         （覆盖写；配置文件的覆盖写实测同样是 204）
```

⇒ 客户端**只看状态码**，写响应体一律丢弃（否则会在 rclone 的 `Created` 文本或 Apache 的 HTML 页上抛 `SyntaxError`）。

### 15.3 空库、缺失资源、父目录缺失

```
GET /data/index.json         → 404 Not Found      （库为空：客户端按 {sessions:[],deleted:[]} 处理）
GET /data/chat/nope.json     → 404 Not Found      （rclone 体 "Not Found"；Apache 体是 HTML 错误页）
GET /data/nope.json          → 404
PUT /data/chat/nodir/x.json  → 409 Conflict       （父目录不存在；rclone 与 Apache 一致）
```

### 15.4 删除（可选能力）与幂等

```
DELETE /data/chat/mprobe01.json   → 204 No Content    （rclone 与 Apache 一致，空体）
DELETE /data/chat/mprobe01.json   → 404 Not Found     （幂等：客户端视为成功）
```

### 15.5 认证

```
GET /data/index.json                                  → 401 Unauthorized
                                                        Www-Authenticate: Basic realm=""        (rclone)
                                                        WWW-Authenticate: Basic realm="AbyssChat data"  (Apache)
GET /data/index.json  -u demo:demopass                → 200 OK
PUT /data/chat/…                                      → 401 Unauthorized   （无凭据）
PUT /data/chat/…  -u demo:demopass                    → 201 Created
OPTIONS /data/index.json  Origin: https://example.com（跨源预检）
                                                      → 200/401，无任何 Access-Control-Allow-* 头
```

### 15.6 并发：423 与撕裂读（真实观测）

```
# 8 个并发 PUT 打同一文件（rclone）：
{"200":8,"201":2,"err:locked":6}                     ← 6 次 423 Locked
# 40 次 PUT 期间 6 个读者持续 GET（rclone）：919 次成功读中
{"200 ok":892,"200 EMPTY body (torn)":23,"200 TRUNCATED body (torn)":4,"network error":3}
# 同一实验在 Apache mod_dav 上：1002 次读，0 次撕裂
```

结论性规则：**200 + 空体/坏体 = 撕裂读，必须退避重试；绝不可当成「库为空」后写入空文档**。

### 15.7 超限

```
PUT 2.00 MiB → Apache(LimitRequestBody 1MiB): 413 Request Entity Too Large → kind=too-large
PUT 2.00 MiB → rclone:                        201 Created
PUT 8.00 MiB → Apache(无限制):                201 Created
```

---

## 16. 验收测试清单

### 16.1 部署验收（托管方 / 三方按本文件部署时）

1. `mkdir -p <root>/chat`（目录必须预建）。
2. 用支持 `PUT` 的服务器托管该目录（§13 正例）。
3. 运行 `node docs/contract/conformance.js --base <data-root-url> [--auth basic:u:p] [--stress]`：**要求 0 FAIL**。它检查：可达性、`index.json` schemaVersion、`PUT` 支持、UTF-8 往返字节一致、`chat/` 可写、缺失资源 404、缺失父目录 409、以及 `DELETE`/`ETag`/`If-Match`/`HEAD`/`OPTIONS` 的实测值（信息项）。
4. 运行 `node docs/contract/test-merge.js`：**要求 39/39 通过**（合并性质 + 状态码映射 + 向量回归）。
5. 可选：`node docs/contract/concurrency-selftest.js --base <url>` → **要求 0 丢失**（12 写者 × 2 次写）。

### 16.2 客户端验收（重构完成后）

| # | 项 | 通过标准 |
|---|---|---|
| 1 | 仅用 `GET`/`PUT`（+可选 `DELETE`） | 抓包/日志里没有 `POST`/`PATCH`/`PROPFIND` 打到数据根 |
| 2 | 无自定义服务端代码 | 删除 `server/index.js` 后功能完整 |
| 3 | 空体/HTML 写响应 | 在 rclone（201+文本）与 Apache（201+HTML / 204 空）上都不报错 |
| 4 | 401 不吞 | 错误凭据时提示认证失败，且**不**写空文档覆盖远端 |
| 5 | 404 = 空库 | 首次启动在空目录上正常工作 |
| 6 | 多端并发 | 两台设备同时改会话/索引，刷新后改动都在（无静默丢失） |
| 7 | 静默失败消除 | 断网时 UI 明确提示失败；恢复后本地未确认改动被并入 |
| 8 | 体积 | 带图会话超预算时图片外置到 `chat/<id>.blob/`，`413` 后自动降级重试成功 |
| 9 | `apiKey` | `PUT config.json` 的体里**没有** `apiKey` |
| 10 | schemaVersion | 手工把远端 `index.json` 改成 `schemaVersion: 2` → 客户端进入只读并提示 |

### 16.3 复现脚本

```bash
# 正例 1：零自定义代码的 WebDAV（本机实测）
rclone serve webdav /path/to/root --addr 127.0.0.1:3113 --config /dev/null
node docs/contract/conformance.js --base http://127.0.0.1:3113/data

# 正例 2：Apache mod_dav（本机实测，Dav On + 预建目录）
#   见审计/契约实测：PUT 新建 201 / 覆盖 204 / 父目录缺失 409 / If-Match 强制 412

# 反例：只读静态服务器（PUT → 501，不能承载）
python3 -m http.server 3118 --bind 127.0.0.1
node docs/contract/conformance.js --base http://127.0.0.1:3118/data     # → 3 项 FAIL
```

---

## 17. 明确不做（Non-goals）

1. 不使用 `DELETE` 作为删除语义（仅可选空间回收）；不做批量删除。
2. 不做分页、服务端搜索、服务端合并、服务端时间戳权威。
3. 不做实时推送（WebSocket/SSE）；同步靠「写时合并 + 定时/手动刷新」。
4. 不做多用户 ACL、不加密数据、不做服务端鉴权实现（托管方负责）。
5. 不做目录列表/`PROPFIND` 发现。
6. 不支持推理接口（`POST` + 流式），那是模型服务，不属于数据托管。
7. v1 不做按消息分文件（作为 v2 演进备注保留）。

---

## 附录 A：参考实现

`docs/contract/contract-merge.js`（无依赖，Node `require` 与浏览器 `<script>` 双用）导出：

- `LAYOUT`：资源路径构造（`index.json` / `config.json` / `chat/<id>.json` / `chat/<id>.blob/<sha>.<ext>`）
- `isValidId` / `canonical` / `emptyIndex` / `emptyChat`
- `mergeIndex` / `mergeChat` / `pruneTombstones`
- `createFileStore({baseURL, auth, fetch, useIfMatch, settleRounds, settleMs, maxWriteAttempts})`：按本契约实现的完整适配层（状态码映射 + 读-合并-写-校验-静默期回填），可直接作为客户端 `ServerIO` 的实现蓝本。

`ContractError.kind` ∈ `auth | parent-missing | precondition | too-large | locked | http | parse | network | method-unsupported`，并带 `retryable` 标志，供上层决定重试或提示。

## 附录 B：合并测试向量与工具

- `docs/contract/merge-vectors.json`：24 组（12 索引 + 12 会话文档）输入/期望输出，用于**其它实现**（例如客户端内联的实现、或另一种语言）回归对齐。向量由参考实现生成，规则本身的正确性由性质测试独立保证。
- `node docs/contract/test-merge.js --emit-vectors <path>` 可重新生成向量。
- 性质测试（5000 组随机文档）覆盖：交换 / 结合 / 幂等 / 随机合并顺序收敛 / 墓碑语义 / 消息级合并 / 未知字段保留 / 不可合并兜底 / 状态码映射 / 静默期与 423 重试。

## 附录 C：与审计报告的关系

- 本契约采纳审计报告（`6cd62a9`）的结论与 `contract_decisions`，并做了三处**收敛与加强**：
  1. **并发算法**：审计建议「重读-合并-重试」；本轮实测证明**仅有合并不够**（无校验时 Apache 上 24 次写丢 42/120），因此契约把它细化为「读-合并-写-校验-静默期回填-退避重试」，并给出量化对比。
  2. **撕裂读**：新增规则（200 + 空/坏体 = 瞬时错误，必须重试，禁止当空库）——来自实测（rclone 919 次读中 27 次撕裂）。
  3. **423 Locked**：新增为可重试状态码——来自实测（rclone 并发写）。
- 审计报告的遗留项（nginx/Apache/Caddy 未实测）中，**Apache `mod_dav` 已在本轮实测通过**（含 Basic 认证与体积上限）；nginx/Caddy/S3 仍未实测，已在 §13 标注。
- 审计报告发现的两处参考服务器缺陷（路径穿越、无 `Content-Type` 时 500）在本契约下**自然消失**：客户端不再写自定义端点，服务端也不再有自定义代码。
