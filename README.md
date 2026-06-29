# AbyssChat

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
| **服务器模式** | 远程 REST API | 持久保留 | 跨设备同步，托管部署 |

## 快速开始

直接打开 `index.html`：

```bash
open index.html
```

在设置中配置 Ollama 或 OpenAI 兼容端点即可使用。

## 服务器模式

将数据存储在远程服务器上，支持跨设备同步。

### 启动参考服务器

```bash
cd server
npm install
```

### 部署 index.html

将 `index.html` 复制到 `server/public/` 下（两种方式选一）：

**方式一：根路径（推荐）**

```bash
cp index.html server/public/
node server/index.js
# 浏览器打开 http://localhost:3000/
```

**方式二：子目录**

```bash
mkdir -p server/public/chat
cp index.html server/public/chat/
API_PREFIX=/chat/api/v1 node server/index.js
# 浏览器打开 http://localhost:3000/chat/
```

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | HTTP 端口 |
| `API_PREFIX` | `/api/v1` | API 路由前缀，需与 auto-detect 路径一致 |
| `STORAGE_TOKEN` | `''`（不鉴权） | Bearer Token，设置后客户端需配置相同 Token |

### 自动检测 API 地址

```
部署结构 (子目录):
server/
  index.js
  abysschat-data/         ← 数据目录
  public/
    chat/index.html        ← 单页应用

启动:
  API_PREFIX=/chat/api/v1 node server/index.js

客户端自动检测:
  页面: http://example.com/chat/index.html
  API:  http://example.com/chat/api/v1/       ← 自动推导，与 API_PREFIX 一致
```

如果部署路径非标准，在设置中手动输入服务器地址即可。

### REST API 契约

所有端点以 `{API_PREFIX}` 为前缀，可选 Bearer Token 鉴权。

```
GET    /health                      → { status: "ok", version: 1 }

GET    /config                      → { apiFormat, endpoint, model, ... }
PUT    /config                      ← 配置对象 → { ok: true }

GET    /sessions                    → { sessions: [{ id, title, createdAt, updatedAt }] }
PUT    /sessions                    ← { sessions: [...] } → { ok: true }

GET    /sessions/:id/messages       → { messages: [{ role, content, images?, files?, id }] }
PUT    /sessions/:id/messages       ← { messages: [...] } → { ok: true }
DELETE /sessions/:id                → { ok: true }
```

## 开发

```bash
# 安装依赖
npm install

# 运行测试
npm test
```

测试覆盖：Markdown 渲染、LaTeX、代码块、列表、表格、HTML 安全性。

## 技术栈

- 纯原生 JavaScript，零框架依赖
- [marked](https://marked.js.org/) — Markdown 解析
- [KaTeX](https://katex.org/) — LaTeX 渲染
- [Express](https://expressjs.com/) — 参考服务器实现
