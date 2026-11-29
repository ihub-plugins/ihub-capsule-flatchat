# FlatChat 服务器模式网络交互审计

审计对象：`index.html`（单文件客户端，2372 行）+ `server/index.js`（Express 参考服务器，118 行）
审计分支：`wt/t_d124463c`（基线 `a16d88e`）
审计日期：2026-09-23
审计方式：静态通读全部网络调用点 + 对参考服务器 / 裸静态服务器 / 通用 WebDAV 服务器做真实 HTTP 探测（证据见 §7）

---

## 0. 结论摘要

1. 服务器模式下客户端一共只有 **8 处 `fetch` 调用点**（存储 1 处适配器 + 连通性探测 1 处 + 推理 6 处，其中存储适配器背后是 **8 个端点/方法组合**），另有 **3 个 CDN 静态资源**。全部清单见 §2、§3、§4，无 WebSocket / EventSource / sendBeacon / XHR / HTTP/2 推送等其它通道。
2. 存储层（`ServerIO`）已经**极其接近**“纯文件语义”：只有 `GET` / `PUT` 两个方法 + 一个 `DELETE`，请求体就是完整 JSON 且响应体基本是存的原文（外层包了一层 `{sessions:…}` / `{messages:…}` / `{ok:true}`）。改成标准 `GET`/`PUT` 只需**改客户端 30 行左右**，参考服务器可整体删除。
3. 但需求里的前提“一般 http 服务器默认就能支持”**不成立**，实测：
   - `python3 -m http.server`：`GET` 200，`PUT`/`DELETE`/`OPTIONS` → **501 Unsupported method**（完全不可写）。
   - `rclone serve webdav`（通用 WebDAV，零自定义代码）：`GET`/`PUT`/`DELETE` 全部可用，但 **PUT 到父目录不存在 → 409 Conflict**；PUT 响应体只有 `Created`（7 字节）或空，**DELETE 返回 204 空体**。
   - 即：不需要“自己写服务端”，但必须选一个**支持 PUT 的通用服务器**（WebDAV 类 / 对象存储），并且客户端要接受 201/204 空体、处理 409。
4. 已有实现里有两处**必须修**的硬伤（与是否换标准接口无关）：`server/index.js:79` / `:84` 的 `path.join(MSGS_DIR, req.params.id + '.json')` 存在**路径穿越写入**（实测 `PUT /api/v1/sessions/..%2F..%2Fowned/messages` → 200 并写出 `server/owned.json`）；`PUT` 不带 `Content-Type: application/json` 时会 **500 崩溃**（`req.body` 为 `undefined`）。
5. 最大的实际风险不是协议，而是**并发**：客户端每次发消息都 `PUT` 整份会话消息（含 base64 图片，可达数 MB），多设备同时使用是整文件后写覆盖。实测普通 WebDAV 服务器**不强制 `If-Match`**（用过期 ETag PUT 依然 201），所以乐观并发不能依赖服务器，必须在客户端做“重读-合并-重试”，索引里用墓碑记录删除。
6. 交付：§6 是逐条“非标准接口 → 标准替代方案 / 为何不可替代”判定表，§8 是最小标准接口契约草案（可直接作为下一个任务的输入）。

---

## 1. 审计范围与方法

| 类别 | 是否本次审计 |
|---|---|
| 服务器模式存储同步（`ServerIO`，`/api/v1/*`） | ✅ 全量 |
| 模型推理调用（Ollama `/api/chat`、OpenAI 兼容 `/v1/chat/completions`） | ✅ 全量（虽然在四种存储模式下都发生，但服务器模式下同样存在，必须列入清单） |
| 模型列表 / 连通性探测（`/api/tags`、`/v1/models`、`/health`） | ✅ 全量 |
| CDN 静态资源（KaTeX、marked） | ✅ 列入 |
| 浏览器本地能力（File System Access API、localStorage、canvas 压缩、`data:` URL 图片、剪贴板） | 记录但不算网络交互（`index.html:1096-1117`、`:767-769`、`:347`、`:719`） |

方法：
1. `grep -n "fetch(\|XMLHttpRequest\|EventSource\|WebSocket\|sendBeacon\|axios" index.html` — 穷举调用点，再逐个读上下文确认方法/头部/体/状态码处理。
2. 启动 `server/index.js`（`PORT=3111`）对 7 个端点做真实请求，记录状态码与响应体，含异常路径（错误方法、畸形 JSON、无 Content-Type、路径穿越、OPTIONS/HEAD）。
3. 启动 `python3 -m http.server`（`127.0.0.1:3112`）和 `rclone serve webdav`（`127.0.0.1:3113`，`--config /dev/null`）验证“通用服务器”边界，并用纯 `MKCOL`+`PUT`/`GET`/`DELETE` 跑通一次完整客户端存储流程。

---

## 2. 清单 A — 存储层（服务器模式专有，`ServerIO`）

实现位置：`index.html:817-841`（`detectAPIBase` + `ServerIO._fetch` + 6 个方法），调用方 `IO` 门面 `index.html:843-879`。

统一请求构造（`index.html:826-833`）：

```
method  : GET | PUT | DELETE
url     : baseURL.replace(/\/+$/,'') + path      // baseURL = state.serverURL || detectAPIBase()
headers : Content-Type: application/json
          Authorization: Bearer <token>          // 仅当 state.serverToken 非空
body    : JSON.stringify(body)                    // 仅 PUT
响应处理 : if (!resp.ok) throw; return resp.json() // ← 无条件解析 JSON，空体必炸
```

| # | 路径（`{API_PREFIX}` 默认 `/api/v1`，`index.html:834-840`） | 方法 | 用途 | 请求体 | 期望响应 | 实测状态码（参考服务器） | 认证 |
|---|---|---|---|---|---|---|---|
| A1 | `/health` | GET | 设置页“测试连接”（`index.html:1613`，非 `ServerIO` 走同一地址） | — | `{status:"ok",version:1}` | 200 | Bearer（可选） |
| A2 | `/config` | GET | 启动/打开设置时读共享配置（`index.html:834`，`init` 于 `:2319`） | — | 配置对象（文件不存在 → `{}`） | 200 `{}` | Bearer（可选） |
| A3 | `/config` | PUT | 保存设置（`index.html:835`，保存于 `:1814`） | 完整配置对象 | `{ok:true}` | 200 | Bearer（可选） |
| A4 | `/sessions` | GET | 读会话索引（`index.html:836`，`init` 于 `:2321`） | — | `{sessions:[{id,title,createdAt,updatedAt}]}` | 200 | Bearer（可选） |
| A5 | `/sessions` | PUT | 写会话索引（新建/重命名/删除都会整体重写，`index.html:837`，调用点 `:970,988,981`） | `{sessions:[…]}` | `{ok:true}` | 200（**副作用：删除所有不在索引里的 `messages/*.json`**，`server/index.js:66-74`） | Bearer（可选） |
| A6 | `/sessions/:id/messages` | GET | 读某个会话的消息（`index.html:838`，`loadAndRenderMessages` `:1026`） | — | `{messages:[…]}`（不存在 → `{messages:[]}`，实测**也是 200**） | 200 | Bearer（可选） |
| A7 | `/sessions/:id/messages` | PUT | 写某个会话的全部消息（`index.html:839`，调用点 `:1281,1387,1856,1880,1968,2072,2160`） | `{messages:[…]}` | `{ok:true}` | 200 | Bearer（可选） |
| A8 | `/sessions/:id` | DELETE | 删除会话消息文件（`index.html:840`，`deleteSession` `:982`、临时会话清理 `:2217`） | — | `{ok:true}` | 200（**只删消息文件，不动索引**；客户端已先 PUT 索引） | Bearer（可选） |

地址推导（`index.html:817-821`）：`window.location.origin + <页面所在目录> + '/api/v1'`；`state.serverManualURL` 为真时用用户手填的 `state.serverURL`（`:1792-1794`）。

数据模型（存储内容）：

- 会话索引条目：`{ id, title, createdAt, updatedAt }`（`index.html:967`，`uid()` = `Date.now().toString(36)+rand`）。
- 消息：`{ id, role, content, images?: string[](data URL), files?: [{name,content,size}], reasoning?: string }`（`:1278`、`:1385`）；保存前会剥离 `reasoning`（`:872`）。
- 配置：`{ apiFormat, endpoint, apiKey, model, systemPrompt, temperature, maxTokens, generateTitle, ollamaEndpoint, openaiEndpoint }`（`:545`、`:1772-1783`）——**注意 `apiKey` 会被明文 PUT 到服务器**（`:1814`）。
- 图片以 base64 data URL 直接内联在消息里（`:1278`、`:1315`），单条消息可达数 MB；`server/index.js:30` 把 JSON 体上限设为 100mb 正说明这一点。

服务器侧（`server/index.js`）：`auth`（`:22-27`，全等比较 `Bearer <TOKEN>`，未设则放行）、CORS 全开 `*`（`:33-39`）、`express.json({limit:'100mb'})`（`:30`）、静态托管 `public/`（`:97`）、SPA 回退（`:100-110`）。

---

## 3. 清单 B — 模型推理层（与存储模式无关，但服务器模式下同样发生）

| # | 目标 | 方法 | 请求格式 | 响应格式 | 位置 | 认证 |
|---|---|---|---|---|---|---|
| B1 | `config.endpoint`（Ollama，默认 `http://127.0.0.1:11434/api/chat`） | POST | `{model,messages:[{role,content,images?:[b64]}],stream:true,options:{temperature,num_predict}}` | NDJSON 逐行，取 `message.content` / `message.thinking` | `index.html:1340-1344`（首次发送）、`:1921-1924`（重发）、`:2113-2116`（编辑后重发） | 无（Ollama 本地默认无鉴权） |
| B2 | 同上（OpenAI 兼容，默认 `http://127.0.0.1:1234/v1/chat/completions`） | POST | `{model,messages:[{role,content:string|[{type:'text'},{type:'image_url'}]}],temperature,max_tokens,stream:true}` | SSE，取 `choices[0].delta.content` / `delta.reasoning_content`，`data: [DONE]` 结束 | 同上 | `Authorization: Bearer <apiKey>`（`:1339`） |
| B3 | 同上，`stream:false`（自动生成标题，`generateTitle`） | POST | 同 B1/B2 但单轮中文提示词 | 单份 JSON，取 `message.content` 或 `choices[0].message.content` | `index.html:1443-1448` | 同上 |
| B4 | `config.endpoint` 去掉 `/api/chat` 换 `/api/tags`（Ollama 模型列表） | GET | — | `{models:[{name}]}` | `index.html:1503-1506` | 无 |
| B5 | endpoint 去掉 `/chat/completions` 换 `/v1/models` | GET | — | `{data:[{id}]}` | `index.html:1508-1513` | `Authorization: Bearer <apiKey>` |

调用时机：启动时若已配置 endpoint 就拉模型列表（`:2349-2352`）；打开设置时也会拉一次（`:1550`）。流式读取是**手写解析**（`:1347-1382`）：按 `\n` 切行，兼容 `data: ` 前缀与纯 JSON 行，SSE 与 NDJSON 用同一套代码。

客户端对推理响应只做“失败就整段报错”，GET 请求全部带 `mode:'cors'`（`:1344` 等），因此**模型服务器必须允许跨域**（`:1527` 出错时的提示就是让用户检查 CORS）。

---

## 4. 清单 C — 其它网络交互

| # | 目标 | 方法 | 用途 | 位置 |
|---|---|---|---|---|
| C1 | `https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css` | GET | 数学公式样式 | `index.html:349` |
| C2 | `https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js` | GET | KaTeX 渲染 | `index.html:350` |
| C3 | `https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js` | GET | Markdown 渲染 | `index.html:351` |

这 3 个是唯一的外部第三方依赖：**单 HTML 托管场景下它们会因离线/被墙/CDN 抖动而静默降级**（`renderMarkdown` 里有 `window.katex` 存在性判断 `:949,953`，标了 `marked` 则整个渲染都不执行）。若要“无服务端、纯托管”，建议内联进 HTML（与兄弟任务“单 HTML 规范”直接相关）。

明确**没有**出现的通道：`XMLHttpRequest`、`EventSource`、`WebSocket`、`sendBeacon`、Service Worker、`fetch` keepalive、HTTP 长轮询、`<img>`/`<iframe>` 跨站埋点。图片预览用 blob/data URL（`:1126,1136,1990`），本地不用网络。

---

## 5. 服务器模式下一次典型会话的完整网络时序（实测参照）

```
[启动] StorageMode=server
  → GET  /api/v1/config            (读共享配置)
  → GET  /api/v1/sessions          (读会话索引)
  → GET  <推理端点>/api/tags       (拉模型列表，需 CORS)
[新建会话 + 第一条消息]
  → PUT  /api/v1/sessions          (整份索引)
  → PUT  /api/v1/sessions/<id>/messages   (含 base64 图片，整份消息数组)
  → POST <推理端点>/api/chat       (流式 SSE)
  → PUT  /api/v1/sessions/<id>/messages   (把助手回复再整体写一遍)
  → POST <推理端点>/api/chat       (可选：生成标题，stream:false)
  → PUT  /api/v1/sessions          (重命名标题 → 又整份索引)
[每条后续消息] → PUT messages（整份重写）+ POST 推理
[删除会话]     → PUT /api/v1/sessions（索引已不含它）+ DELETE /api/v1/sessions/<id>
[保存设置]     → PUT /api/v1/config + PUT /api/v1/sessions
```

要点：一条消息平均产生 **2 次整份消息文件 PUT + 可能的 2 次整份索引 PUT**；消息文件随对话增长可到 MB 级（base64 图片），这是兼容性风险的主要来源（见 §7.6）。

---

## 6. 非标准 / 自定义依赖判定表（验收项）

判据：该端点能否用「标准 HTTP 方法 + 静态/对象存储资源」实现，且**不需要任何自定义服务端代码**。

| 端点 | 自定义点 | 标准替代方案 | 结论 |
|---|---|---|---|
| A1 `GET /health` | 只为探测服务端在不在 | 换成 `GET ./data/index.json`（或托管一个静态 `data/health.json`）；连通性判定 = 返回 2xx 或 404（404 表示“服务器在、数据未初始化”），只有网络错误/CORS 失败才算不通 | **可替代** |
| A2 `GET /config` | 包装成 `{}` 缺省 | `GET ./data/config.json`，404 视为 `{}` | **可替代** |
| A3 `PUT /config` | 无（就是整份覆盖写） | `PUT ./data/config.json`，接受 200/201/204 空体 | **可替代** |
| A4 `GET /sessions` | 服务端做「文件缺失 → 空数组」兜底和一层包装 | `GET ./data/index.json`（固定索引文件即“发现/枚举”约定，不依赖目录列表） | **可替代（需固定索引文件）** |
| A5 `PUT /sessions` | **副作用**：自动删掉索引里没有的 `messages/*.json` | 客户端改成写墓碑（索引内 `deleted:[{id,deletedAt}]`）后再 PUT 索引；清理孤儿文件交给托管方 cron 或干脆不清理 | **可替代**（副作用必须去掉，否则会误删其它设备的会话） |
| A6 `GET /sessions/:id/messages` | 「不存在也返回 200 + 空数组」，掩盖了 404 | `GET ./data/chat/<id>.json`，404 视为空会话 | **可替代** |
| A7 `PUT /sessions/:id/messages` | 无（整份覆盖写） | `PUT ./data/chat/<id>.json`；**注意父目录必须已存在**（实测 WebDAV 对不存在的父集合 PUT → 409） | **可替代（需预建目录或客户端回退 MKCOL）** |
| A8 `DELETE /sessions/:id` | 无 | `DELETE ./data/chat/<id>.json`（标准方法；若托管只支持 GET/PUT，则退化为「墓碑 + 保留文件」）；必须接受 204 空体与 404 幂等 | **可替代** |
| A9 `OPTIONS` 预检（CORS） | 服务端全开 `*` | 同源托管时**根本不需要 CORS**（index.html 与 data 同一服务器）；跨源时必须由托管方配 CORS，且不能带 `Authorization` 的 wildcard 冲突 | **可省略** |
| B1/B2/B3 推理 POST | 请求体 + 流式 SSE/NDJSON | **无法替代**：① 请求体（system prompt + 全量历史 + base64 图片）远超 URL 长度上限（常见 2–8KB），必须走请求体 → 必须 POST；② `GET` + `EventSource` 无法携带请求体，且 SSE 需服务端持续推送；③ 这是推理服务（Ollama / OpenAI 兼容）的既有接口，不是存储服务器职责，通用静态服务器无法执行推理 | **不可替代（明确保留 POST + SSE）** |
| B4/B5 模型列表 GET | 无 | 无 | 已是标准 GET |
| C1–C3 CDN | 第三方域名 | 内联进 HTML（`<style>` + `<script>`），彻底消除网络依赖 | **可替代（推荐）** |

"不可替代"清单只有一条：**推理接口**（B1/B2/B3）。其余全部可以落到“标准 GET/PUT/DELETE + 固定文件布局”。

---

## 7. 实测证据、阻碍点与兼容风险

### 7.1 参考服务器实测（`PORT=3111`，`node server/index.js`）

| 请求 | 状态码 | 响应体（截断） |
|---|---|---|
| `GET /api/v1/health` | 200 | `{"status":"ok","version":1}` |
| `GET /api/v1/config`（无文件） | 200 | `{}` |
| `PUT /api/v1/config` | 200 | `{"ok":true}` |
| `GET /api/v1/sessions`（无文件） | 200 | `{"sessions":[]}` |
| `PUT /api/v1/sessions` | 200 | `{"ok":true}` |
| `GET /api/v1/sessions/nope/messages` | 200 | `{"messages":[]}`（**缺失资源返回 200**） |
| `PUT /api/v1/sessions/s1/messages` | 200 | `{"ok":true}` |
| `GET /api/v1/sessions/s1/messages` | 200 | `{"messages":[{"role":"user","content":"hi","id":"m1"}]}` |
| `DELETE /api/v1/sessions/s1` | 200 | `{"ok":true}` |
| `GET /api/v1/sessions`（删除后） | 200 | 仍含 `s1` → **DELETE 不动索引**，索引一致性靠客户端保证 |
| `GET /api/v1/nonexistent` | 404 | `{"error":"Not found"}` |
| `POST /api/v1/sessions` | 404 | `{"error":"Not found"}` → **错误方法返回 404 而非 405，且无 `Allow` 头** |
| `PATCH /api/v1/config` | 404 | 同上 |
| `PUT /api/v1/config`（畸形 JSON） | 400 | **`text/html`**（Express 默认错误页），不是 JSON |
| `PUT /api/v1/sessions`（`Content-Type: text/plain`） | 500 | **`text/html`**，`TypeError: Cannot read properties of undefined` → `req.body` 未定义即崩溃 |
| `OPTIONS /api/v1/config` | 204 | 带 `Access-Control-Allow-*`（全开 `*`） |
| `HEAD /api/v1/health` | 200 | Express 自动支持，无体 |
| `GET /` | 200 | `index.html`（128368 B，`text/html`） |
| `GET /nope` | 404 | `text/html`（SPA 回退没命中） |

### 7.2 路径穿越（安全，必须修）

`server/index.js:79/84/89` 直接 `path.join(MSGS_DIR, req.params.id + '.json')`，Express 会把 `%2F` 解码进 `:id`：

| 攻击 | 实测结果 |
|---|---|
| `PUT /api/v1/sessions/..%2F..%2Fowned/messages` | **200**，目录外写出 `server/owned.json`（已清理）→ **任意 `.json` 文件写入（限于 `server/` 子树）** |
| `GET /api/v1/sessions/..%2Fconfig/messages` | 200 `{"messages":[]}` → 读到 `flatchat-data/config.json` 但只暴露 `.messages` 字段（信息泄露有限，但说明路径未校验） |

### 7.3 “一般 HTTP 服务器默认支持”这一前提的实测反例

| 服务器 | `GET` | `PUT` | `DELETE` | `OPTIONS` | 说明 |
|---|---|---|---|---|---|
| `python3 -m http.server 3112` | 200 | **501 Unsupported method** | **501** | **501** | `GET`/`HEAD` 之外一律 501 → **不能承载写操作** |
| `rclone serve webdav :3113`（零自定义代码） | 200 / 304 / 404 | 201（创建与覆盖都是 201，体 7 B） | 204（空体） | 200 + `Allow: …, PROPFIND`、`Dav: 1, 2` | 可用，但有下面 7.4 的约束 |

结论（修正需求前提）：**“不需要开发服务端”成立；“普通静态服务器开箱即用”不成立**。要跑服务器模式，托管方至少得是支持写方法的一种：WebDAV（nginx `--with-http_dav_module` / Apache `mod_dav` / Caddy `webdav` 插件 / `rclone serve webdav` / `wsgidav`）、对象存储（S3 预签名 PUT）、或一个反向代理后的持久化后端。

### 7.4 通用 WebDAV 的具体行为约束（实测）

| 观察 | 实测 | 对契约的影响 |
|---|---|---|
| PUT 到父集合不存在 | **409 Conflict**（`PUT /data/sessions/sNEW/messages.json` 未 MKCOL → 409；先 `MKCOL` → 201） | 契约必须**预建目录**（`data/`、`data/chat/`），或在客户端对 409 回退 `MKCOL` |
| PUT 响应体 | 7 字节（`Created`），DELETE **0 字节 204** | 客户端**不能无条件 `resp.json()`**（当前 `index.html:832` 就会在这里抛 `SyntaxError`） |
| `If-Match` 带过期 ETag | 仍 **201**（未强制） | 乐观并发**不能依赖服务器 412**，必须在客户端做重读-合并-重试 |
| `If-None-Match` / `If-Modified-Since` | 支持，命中 → **304** | 可做缓存；客户端要能接受 304 空体 |
| `PROPFIND` | 支持，207 Multi-Status，可列目录 | **不要用**：DAV 专有方法，非“标准 GET”；发现/枚举一律走固定索引文件 |
| 读不存在资源 | 404 `Not Found` | 客户端要把 404 当“空”而不是错误 |
| 目录删除 | `DELETE /data/sessions/s_new/` → 204 | 删除会话目录可用（但语义依赖实现，属可选） |

### 7.5 认证与安全边界

- 现状：客户端发 `Authorization: Bearer <token>`（`index.html:828`），token 存在 localStorage（`:1797`，`flatchat_serverToken` 明文）。参考服务器做**全等字符串比较**（`server/index.js:25`，非恒定时间，且 token 为空即完全不鉴权）。
- 静态/WebDAV 服务器普遍用 **Basic/Digest**（htpasswd），不认 `Bearer`。要么客户端支持可配置的认证方案，要么前置反向代理（Traefik/Authelia 之类）来认 `Bearer` —— 后者正是这套自托管栈已有的能力。
- CORS：当前全开 `*` 且允许 `Authorization` 头。**同源托管时不需要 CORS**，反而更安全；若坚持跨源（页面在一处、数据在 WebDAV 另一处），`Access-Control-Allow-Origin: *` 与 `Authorization` 头在浏览器里不能共存（需要具体 Origin 回显 + `Vary: Origin`）。
- `config.json` 里含 **`apiKey` 明文**（`:1772-1783`）；建议标准契约里把 `apiKey` 排除在远端配置之外（只存本地）。WebDAV Basic 走明文 HTTP 等于泄露口令，必须 HTTPS。

### 7.6 体积与性能（整份覆盖写的代价）

实测/估算依据：`server/index.js:30` 上限 100mb；消息内联 base64 图片（`:1278`）；每次发消息 **2 次整份消息 PUT**（`:1281` 用户消息、`:1387` 助手消息）+ 标题/重命名时 1–2 次整份索引 PUT。

| 风险 | 说明 |
|---|---|
| 反向代理默认体积限制 | nginx `client_max_body_size` 默认 **1m**，超限 → **413**（已核对 nginx 官方文档默认值）；对话中带几张图就会触发。契约必须定义 413 的分处理（外置图片 / 单消息文件） |
| 每次写整份文件 | 1 万 token 的会话约数百 KB，每次发消息重传两遍；移动网络下浪费明显 |
| 无重试/无离线队列 | `createSession` 里的 `IO.saveSessions(...)` 未 await 也未 catch（`:970`），`settings-save` 里 `ServerIO.saveConfig` 被空 catch 吞掉（`:1814-1815`）→ **网络失败时静默丢数据**，UI 只显示成功 toast |
| 无版本/时间戳校验 | 服务器不返回 ETag 到写路径，客户端也不读，多设备并发 = 后写覆盖（实测 WebDAV 也不拦） |

### 7.7 其它一致性/健壮性问题

1. `DELETE /config`、批量删除、分页均不存在（不影响，但契约里要明确“不做”）。
2. 参考服务器错误响应格式不统一：业务错误 JSON `{error}`，框架错误 HTML（400/500），错误方法 404 而非 405 —— 客户端只按 `resp.ok` 判断，看不出来，但标准契约要定死 JSON 错误体。
3. `server/index.js:112` 的 `publicPath` 仅用于日志，实际静态根是 `server/public`；`API_PREFIX` 改成非 `/api/v1` 时 `detectAPIBase()`（`index.html:820`）推导出的地址必然不匹配 → 只能手填（README §自动检测 已说明，但这是易踩的坑）。

---

## 8. 最小标准接口契约草案（可直接用通用 GET/PUT 服务器实现）

设计目标：**服务端零自定义代码**，客户端只改适配层；数据落在普通目录里，任何 WebDAV / 支持 PUT 的静态托管 / 对象存储都能承载。

### 8.1 根与布局

```
<data-root>/                     ← 部署时预建，禁止依赖自动建目录
├── index.json                   ← 会话索引（唯一枚举入口）
├── config.json                  ← 共享配置（不含 apiKey）
└── chat/                        ← 部署时预建
    ├── <sessionId>.json         ← 每个会话一个消息文件
    └── <sessionId>.blob/<sha256>.jpg   ← 可选：外置图片（推荐，见 8.6）
```

- `sessionId` 必须匹配 `^[A-Za-z0-9_-]{1,64}$`（现状 `uid()` 产出 `[0-9a-z]`，满足）。
- `<data-root>` 默认 `./data/`（相对 index.html 所在目录，同源），可在设置中覆盖为绝对 URL（跨源时按 8.5 处理 CORS）。
- **不得**使用目录列表、`PROPFIND`、`OPTIONS` 探测来发现资源：枚举一律读 `index.json`。

### 8.2 方法、媒体类型、状态码

| 操作 | 方法 + URI | 请求 | 成功响应 | 允许/期望的其它状态码 |
|---|---|---|---|---|
| 读索引 | `GET <root>/index.json` | 头：`Accept: application/json`，可带 `If-None-Match` | 200，`application/json; charset=utf-8` | 304（未修改，空体）、404（视为“空库” → `{sessions:[],deleted:[]}`） |
| 写索引 | `PUT <root>/index.json` | `Content-Type: application/json`，体为完整索引对象 | 200 / 201 / 204任意一种，**体可能为空** | 409（父不存在）、412（服务端实现了前置条件且失败）、413（体积）、401/403 |
| 读配置 | `GET <root>/config.json` | 同上 | 200 JSON 对象 | 304 / 404（→ `{}`） |
| 写配置 | `PUT <root>/config.json` | 完整配置对象（**不含 apiKey**） | 200/201/204（可能空体） | 同上 |
| 读会话消息 | `GET <root>/chat/<id>.json` | 同上 | 200 `{"version":1,"updatedAt":<ms>,"messages":[…]}` | 304 / 404（→ 空会话） |
| 写会话消息 | `PUT <root>/chat/<id>.json` | 完整消息对象 | 200/201/204（可能空体） | 409 / 412 / 413 / 5xx |
| 删会话消息 | `DELETE <root>/chat/<id>.json` | — | 200/204（**空体**） | 404（幂等，视为成功） |
| 连通性探测 | `GET <root>/index.json`（可选 `HEAD`） | — | 2xx 或 404 都算“可达” | 网络错误/CORS 失败才算不通 |

统一要求：

- 客户端**必须**接受空响应体（`201`/`204`/`304`）。判定成功看状态码，不解析体。
- 客户端**必须**接受 `200` 与 `201` 两种 PUT 成功码（实测 WebDAV 覆盖写也返回 201）。
- 服务端错误体若存在，统一 `{"error":"<code>","message":"<human>"}`；但**客户端不得依赖**（框架错误页是 HTML）。
- 响应头建议：`Cache-Control: no-store`（数据目录）；`ETag`（若有，客户端只做缓存提示，不做并发保证）。
- 字符编码固定 UTF-8；消息体建议 `messages` 内不保留 `reasoning`（现状已剥离，`index.html:872`）；如需保留，用 `reasoningRef` 指向旁路文件，避免体积翻倍。

### 8.3 数据模型（资源体）

`index.json`：

```json
{
  "version": 1,
  "updatedAt": 1790100121000,
  "sessions": [
    { "id": "m1a2b3c4", "title": "新对话", "createdAt": 1790100000000, "updatedAt": 1790100121000 }
  ],
  "deleted": [ { "id": "old1d2e3f", "deletedAt": 1790100100000 } ]
}
```

`chat/<id>.json`：

```json
{
  "version": 1,
  "updatedAt": 1790100121000,
  "messages": [
    { "id": "q1w2e3", "role": "user", "content": "你好", "images": ["chat/<sid>.blob/9f2c….jpg"], "files": [{"name":"a.txt","content":"…","size":12}] },
    { "id": "r4t5y6", "role": "assistant", "content": "…" }
  ]
}
```

`config.json`：`{ "apiFormat", "endpoint", "model", "systemPrompt", "temperature", "maxTokens", "generateTitle", "ollamaEndpoint", "openaiEndpoint" }` —— **不含 `apiKey`**（本地留存）。

### 8.4 并发与冲突处理（关键，服务器不能替我们做）

前提（实测）：通用 WebDAV **不强制 `If-Match`**，所以不能指望 412 保护数据。

客户端算法（伪码）：

```
读：GET 资源
    200 → 用；304 → 用本地缓存；404 → 空对象
写：for attempt in 1..3:
      cur = GET 资源（同时记下 ETag，若服务器给了就带 If-Match 作“尽力而为”）
      merged = merge(cur, localDelta)
      resp = PUT merged
      200/201/204 → done
      409 → 父目录缺失：MKCOL 后重试（仅允许一次，属于部署缺陷的兜底）
      412 → 回到循环顶部（重新 GET 再合并）
      413 → 按 8.6 降级（外置图片 / 拆分）后重试
      5xx/网络错误 → 指数退避（0.5s, 1.5s, 4s）重试
合并规则：
  - sessions：以 id 为键，updatedAt 大者胜；本地删除 → 追加/更新 deleted 墓碑（不直接消失）
  - deleted：并集，取最大 deletedAt；已删除 id 在有更新的 updatedAt 之前不得复活
  - deleted 超过 7 天（可配置）的墓碑在下次写索引时裁剪
  - chat/<id>.json：按消息 id 并集 + 顺序以各自 content 的 updatedAt/序号为准；整文件 LWW 仅在 id 集无法对齐时兜底
```

冲突域收敛建议：**会话消息按会话分文件**（现状已如此），不要退到“所有会话一个大文件”；更大的会话（>512KB）再考虑每消息一个文件（`chat/<sid>/<seq>-<msgid>.json`），代价是 PUT 次数上升。

### 8.5 认证与安全

- 契约本身不定义认证机制，**由托管方提供**：WebDAV/htpasswd 的 `Basic`，或前置反向代理的 `Bearer`（推荐，避免明文 Basic）。
- 客户端设置项从“Token”改为“认证方式（无 / Bearer / Basic）+ 凭据”，请求头按选择生成；凭据**只存本地存储**，绝不写进 `config.json`，也绝不放进 URL。
- 必须 HTTPS；同源部署可省去 CORS（推荐）。
- 跨源部署要求：`Access-Control-Allow-Origin: <具体来源>`（不用 `*`）+ `Access-Control-Allow-Headers: Authorization, Content-Type, If-Match, If-None-Match` + `Access-Control-Expose-Headers: ETag` + `Vary: Origin`；`PUT`/`DELETE` 需预检通过。

### 8.6 体积策略

- 单会话消息文件建议上限 512 KB；超过则把内联 `data:` 图片改写成 `chat/<sid>.blob/<sha256>.jpg`（`PUT` 上传，`<img src="<root>/chat/<sid>.blob/…">` 直接由静态服务器 GET），消息里只留相对路径。
- 413 是**预期**状态码而非异常：客户端按上一条降级后重试一次。
- 反向代理需放宽 `client_max_body_size`（nginx 默认 1m，实测依据为官方文档）。

### 8.7 示例请求/响应

```
GET /data/index.json
→ 404 Not Found                       （库为空，客户端按空库处理）

PUT /data/index.json
Content-Type: application/json
{"version":1,"updatedAt":1790100121000,"sessions":[{"id":"m1a2b3c4","title":"新对话","createdAt":1790100000000,"updatedAt":1790100121000}],"deleted":[]}
→ 201 Created                        （体可能为空；Rclone WebDAV 实测体为 "Created"）

GET /data/index.json
→ 200 OK
 ETag: "18d7b6b3259dfe7023"
{"version":1,"updatedAt":1790100121000,"sessions":[…],"deleted":[]}

GET /data/index.json   （带 If-None-Match: "18d7b6b3259dfe7023"）
→ 304 Not Modified                   （空体，客户端用本地缓存）

PUT /data/chat/m1a2b3c4.json
{"version":1,"updatedAt":1790100121000,"messages":[{"id":"q1w2e3","role":"user","content":"你好"}]}
→ 201 Created

PUT /data/chat/newSession123.json    （chat/ 未预建时）
→ 409 Conflict                       （客户端 MKCOL 后重试一次）

DELETE /data/chat/m1a2b3c4.json
→ 204 No Content
DELETE /data/chat/m1a2b3c4.json      （再次删除）
→ 404 Not Found                      （幂等：客户端视为成功）

GET /data/chat/m1a2b3c4.json
→ 200 OK   {"version":1,"updatedAt":…,"messages":[…]}
```

### 8.8 客户端改造清单（对齐 `index.html` 行号）

| # | 位置 | 改造 |
|---|---|---|
| 1 | `:817-821` `detectAPIBase` | 改为 `detectDataRoot()`：`new URL('./data/', document.baseURI).href`；仍保留手填覆盖（`:1790-1799`） |
| 2 | `:826-833` `ServerIO._fetch` | 分支：`resp.status` 为 2xx/304/404 时**按需**解析（先 `text()`，非空且 `content-type` 含 json 才 `JSON.parse`）；非 2xx 抛结构化错误；`fetch` 加 `cache:'no-store'` |
| 3 | `:834-840` 端点映射 | `/config`→`config.json`、`/sessions`→`index.json`、`/sessions/:id/messages`→`chat/<id>.json`、`DELETE /sessions/:id`→`DELETE chat/<id>.json`；删除语义改为墓碑 + 幂等 DELETE |
| 4 | `:1613` 测试连接 | 改为 `GET <root>/index.json`，2xx/404 均提示“已连接” |
| 5 | `:1694` `ServerIO.saveSessions` 调用点 | 加合并/重试（8.4）；同时把 `:970`、`:988`、`:981` 的 fire-and-forget 改成 `await`/`catch` 并给 UI 失败提示（消除静默丢数据） |
| 6 | 新增 | 认证方式选择（无 / Bearer / Basic）、`apiKey` 不写入远端 `config.json` |
| 7 | 可选 | 图片外置为 `.blob/` 资源（8.6） |
| 8 | `:349-351` | 若要“纯托管无外网”，把 KaTeX/marked 内联 |

改完之后，服务端只需一个支持 `GET`/`PUT`/`DELETE` 的通用服务器 + 预建的 `data/`、`data/chat/` 目录，参考服务器 `server/index.js` 可以整体删除（其两个“自定义”职责——空值兜底与孤儿清理——分别改为客户端 404 处理和墓碑机制）。

---

## 9. 与“单 HTML 托管规范”的衔接（给兄弟任务的输入）

- 单 HTML 文件 + 一个支持 PUT 的通用服务器即可自托管；**唯一的外部依赖是 3 个 CDN 资源**（§4），内联后可完全离线。
- 承载数据的目录只要 `data/` 与 `data/chat/` 预建好（部署脚本 `mkdir -p`），就不需要客户端建目录、不需要任何服务端脚本。
- 页面与数据同源是默认路径（`detectDataRoot` 用 `document.baseURI`），因此规范文档里应写明：「把 index.html 放到任意目录，同目录下建 `data/` 与 `data/chat/`，用支持 PUT 的服务器托管该目录」。
- 需要明确写进规范的托管方能力清单：支持 `GET`/`PUT`/`DELETE`、UTF-8、允许空体响应、允许 `.json` 媒体类型写入、无体积拦截（或 ≥16MB）、可选 Basic 认证、HTTPS。

---

## 10. 验收对照与遗留

| 验收项 | 状态 |
|---|---|
| 清单覆盖代码中全部网络调用 | ✅ 8 处 `fetch` 调用点（存储适配器 1 + 连通性探测 1 + 推理 6）+ 3 个 CDN；无其它通道 |
| 每个自定义接口都有标准 HTTP 替代方案或说明为何不可替代 | ✅ §6：仅推理 POST+SSE 不可替代（理由充分），其余全部给出替代与迁移方式 |
| 交付物（Markdown 审计报告，含清单 + 契约草案） | ✅ 本文件 |

遗留 / 未做（明确留给后续任务）：

1. 本报告只审计与设计，**未修改任何客户端代码**（改造清单见 §8.8）。
2. 未实测 nginx/Apache/Caddy 三种主流托管组合（本机无 nginx/caddy）。已验证的是：参考 Express 服务器、`python3 -m http.server`（反例）、`rclone serve webdav`（正例）。nginx 的 DAV 结论来自官方文档（`ngx_http_dav_module` 默认不编译，需 `--with-http_dav_module`；`client_max_body_size` 默认 1m）。
3. 未做多设备并发丢包的真实压测（结论基于实现与实测行为推断：WebDAV 不强制 `If-Match`）。
4. 路径穿越与空体 500 是参考服务器的现存缺陷，本报告只记录并给出标准契约中的正确做法，未改代码。
5. 顺带发现（与网络审计无关，未修）：`npm test` 在基线提交 `a16d88e` 上**已经失败**（`exit=1`，`TypeError: window.matchMedia is not a function`，来自主题切换代码 `index.html:347` / `:2285`，jsdom 未提供 `matchMedia`）。本次改动只新增本文件，未触碰任何代码。

复现命令：

```bash
# 参考服务器
cd server && npm install && PORT=3111 node server/index.js
curl -i http://localhost:3111/api/v1/health
curl -i -X PUT http://localhost:3111/api/v1/config -H 'Content-Type: application/json' --data '{"a":1}'
curl -i -X PUT http://localhost:3111/api/v1/sessions/..%2F..%2Fowned/messages -H 'Content-Type: application/json' --data '{"messages":[]}'

# 裸静态服务器（反例：PUT 501）
python3 -m http.server 3112 --bind 127.0.0.1
curl -i -X PUT http://127.0.0.1:3112/data/config.json -H 'Content-Type: application/json' --data '{}'

# 通用 WebDAV（正例，零自定义代码）
rclone serve webdav /tmp/flatchat-dav --addr 127.0.0.1:3113 --config /dev/null
curl -i -X PUT http://127.0.0.1:3113/config.json -H 'Content-Type: application/json' --data '{}'
curl -i -X MKCOL http://127.0.0.1:3113/data
curl -i -X PUT http://127.0.0.1:3113/data/sessions/missing-parent.json -H 'Content-Type: application/json' --data '{}'   # → 409
```
