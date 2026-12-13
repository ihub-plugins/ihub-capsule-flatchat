# FlatChat

一个单 HTML 文件的 AI 聊天客户端，支持 Ollama 和 OpenAI 兼容 API，提供四种数据存储模式。

## 功能

- **单文件架构** — 所有代码在 `index.html` 中，开箱即用
- **双 API 格式** — Ollama + OpenAI 兼容 API
- **流式输出** — SSE 实时显示 Token
- **Markdown 渲染** — 代码块（带复制按钮）、表格、任务列表、引用
- **LaTeX 支持** — 行内 `$...$` 和块级 `$$...$$`
- **图片上传** — 自动压缩为 JPEG，支持粘贴和拖拽
- **文件上传** — 文本文件自动附加到上下文
- **分支对话** — 从任意助手消息创建分支
- **对话管理** — 创建、重命名、删除、自动生成标题

## 四种存储模式

| 模式 | 存储位置 | 持久化 | 适用场景 |
|---|---|---|---|
| **隐私模式** | 仅内存 | 关闭后消失 | 临时对话，不留痕迹 |
| **浏览器缓存** | localStorage | 持久保留 | 单设备使用，最简单 |
| **工作空间模式** | 本地文件夹 (File System API) | 持久保留 | 本地优先，数据文件直读 |
| **服务器模式** | 通用 HTTP 文件服务器 | 持久保留 | 跨设备同步，托管部署 |

## 快速开始

直接打开 `index.html`：

```bash
open index.html
```

在设置中配置 Ollama 或 OpenAI 兼容端点即可使用。

## 服务器模式

服务器模式**不需要任何专属服务端程序**：它把数据当作普通静态文件，通过标准 `GET` / `PUT`
存放在一个「数据根」目录里。只要能 `GET` 又能 `PUT` 的通用 HTTP 文件服务器都可以承载
（WebDAV、Apache `mod_dav`、nginx + `dav` 模块、rclone `serve webdav`、Caddy `webdav`
等），规范见 [`docs/server-http-contract.md`](docs/server-http-contract.md)。

部署方（想托管这个软件，或者任何同类单 HTML 软件的人）看
[`docs/single-html-http-hosting-spec.md`](docs/single-html-http-hosting-spec.md)：
托管方能力清单、客户端行为规范、可抄的 nginx / Apache / rclone / wsgidav 配置、
验收清单都在里面；配套的可执行工具（一键部署、起服、冒烟、真浏览器端到端）见
[`docs/hosting/README.md`](docs/hosting/README.md)，全部文档的索引见
[`docs/README.md`](docs/README.md)。

### 数据根与目录布局

数据根默认就是 `index.html` 所在的目录（同源，不触发 CORS）：

```
<数据根>/
  index.html            ← 应用本体（由托管方部署）
  data/                 ← 数据根（默认值见下）
    index.json          ← 库清单：会话列表 + 墓碑（唯一枚举入口）
    config.json         ← 共享配置（不含 apiKey）
    chat/<id>.json      ← 每个会话一个消息文档
    chat/<id>.blob/<sha256>.<ext>  ← 外置图片等大对象（内容寻址，可选）
```

客户端按 `./data/` 相对 `index.html` 自动推导数据根；部署路径不标准时，可在设置里手动
填写完整地址（例如 `https://example.com/flatchat/data`）。设置页的「数据根地址」支持
「自动检测」按钮回到默认值。

### 部署示例

```bash
# 以 rclone 的 WebDAV 模式承载（本仓库实测通过的通用服务器之一）
mkdir -p /srv/flatchat/data/chat
cp index.html /srv/flatchat/
rclone serve webdav /srv/flatchat --addr :8080
# 浏览器打开 http://localhost:8080/index.html
```

```bash
# 或 Apache mod_dav（需 Dav On，并预先建好目录）
cp index.html /var/www/flatchat/
# 把 /var/www/flatchat 设为 Dav On，然后访问 http://host/flatchat/index.html
```

> 只读静态托管（`PUT` 返回 `501`）**不能**承载服务器模式，此时会明确报错而不是静默失败。
> 缺少 `data/chat/` 目录时，客户端会尝试 `MKCOL` 建目录；托管方也可以预先建好。

### 认证

认证由托管方提供，客户端支持三种方式（凭据只保存在本机浏览器，不写入 `data/` 下任何文件）：

| 设置项 | 发送的头部 | 说明 |
|---|---|---|
| 无认证 | — | 仅限回环地址或可信内网 |
| Bearer Token | `Authorization: Bearer <token>` | 反向代理 / API 网关校验 |
| Basic | `Authorization: Basic <base64(user:pass)>` | WebDAV 常见形式，在设置里填 `用户名:密码` |

跨源部署（数据根与页面不同源）时，托管方需要放开 `GET, PUT, DELETE, MKCOL, OPTIONS`
与 `Authorization` 头，并暴露 `ETag`。

### 客户端行为要点

- **写入合并**：写入前先 `GET` 当前资源，按契约 §9 做确定性合并后再 `PUT`，避免并发写丢数据。
- **删除**：删除条目 = 从清单/文档移除 + 追加墓碑；`DELETE` 仅是可选的空间回收，不支持时自动降级。
- **失败可见**：读失败**不会**当成「空库」；写失败进入待同步队列，顶部存储徽章变红并给出原因，
  联网后自动重试（也可点徽章手动重试）。
- **体积**：单个资源超过约 512 KiB 时，内联图片会被外置为 `chat/<id>.blob/<sha256>.<ext>` 后再写。
- **隐私**：`reasoning` 内容不落盘（契约 §8.2）。

## 开发

```bash
npm install          # 仅测试需要（jsdom）
npm test             # 全部测试
npm run test:unit    # 存储层单元测试（纯 Node，无 jsdom）
npm run test:integration  # 对真实 HTTP 服务器跑集成测试
npm run test:app     # index.html 接线测试（jsdom）
npm run check:inline # 校验 index.html 内联副本与 src/server-store.js 一致
```

修改 `src/server-store.js` 后必须执行 `npm run build:inline` 把它同步进 `index.html`
（应用仍然只依赖单个 HTML 文件，`src/server-store.js` 只是它的可测试源）。

## 技术栈

- 纯原生 JavaScript，零框架依赖
- [marked](https://marked.js.org/) — Markdown 解析
- [KaTeX](https://katex.org/) — LaTeX 渲染
- 服务器模式：任何支持 `GET` / `PUT` 的通用 HTTP 文件服务器（无专属服务端代码）

## 许可

MIT —— 版权归 [Ink & Coin Studio](https://inkandcoin.com) 所有，详见 `LICENSE`。

