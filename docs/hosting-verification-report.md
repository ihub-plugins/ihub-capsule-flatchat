# 通用 HTTP 托管：端到端验证报告

> 验证对象：`index.html`（单文件 AbyssChat 客户端）+ `docs/single-html-http-hosting-spec.md` 附录 A 的四类托管配置
> 验证日期：2026-09-23（CST）｜主机：macOS 27.0 / Apple Silicon（Homebrew）
> 相关文件：[`docs/single-html-http-hosting-spec.md`](single-html-http-hosting-spec.md)（规范）、[`docs/server-http-contract.md`](server-http-contract.md)（资源契约）、[`docs/hosting/`](hosting/)（可执行工具箱）

## 0. 结论

| 托管 | §8.1 冒烟 | 契约一致性 | 并发零丢失 | §8.2 真浏览器端到端 |
|---|---|---|---|---|
| nginx + `ngx_http_dav_module` | 10 ok / 0 warn / 0 fail | 10/10 | ✅ 24 写 0 丢失 | **45 passed, 0 failed** |
| Apache `mod_dav` | 10 ok / 0 warn / 0 fail | 10/10 | ✅ 24 写 0 丢失 | **30 passed, 0 failed** |
| Apache `mod_dav` + Basic 认证 | 10 ok / 0 warn / 0 fail | 7/7 | — | ✅（认证/失败场景在 nginx 那 45 项里覆盖） |
| rclone `serve webdav` | 8 ok / **2 warn** / 0 fail | 10/10 | ✅ 24 写 0 丢失 | **30 passed, 0 failed** |
| `python3 -m http.server`（反例） | 4 ok / 1 warn / **5 fail** | 1 pass / **3 fail** | — | —（只读，按设计失败） |

- **四类可写托管全部通过**：冒烟逐项实测、契约 0 FAIL、并发 0 丢失、真浏览器端到端 0 failed。
- rclone 的 2 个 WARN 不是失败：它无法关闭目录索引与 `PROPFIND`，按 §6.2 必须配认证，冒烟脚本原样打印该结论。
- `python3 -m http.server` 是**故意**保留的反例（只读托管），它失败是正确的；客户端在它上面的只读降级行为在端到端第 7 步验证通过。
- 本轮在验证中发现并修掉了 **1 个客户端缺陷**（§5）与 **1 处规范配置错误**（§6.1），两者都有回归断言/对照实验兜住。

## 1. 验证是怎么做的

不是「读代码推断」，而是**把应用真部署到真 HTTP 服务器上，用真浏览器点真 UI，再回到服务器侧读文件核对**。

```
deploy.sh  →  host.sh start  →  smoke.sh            （托管方视角：§8.1，curl 逐项）
                             →  conformance.js       （契约视角：0 FAIL）
                             →  concurrency-selftest.js（并发视角：12 写者 24 写，0 丢失）
                             →  e2e-browser.js       （软件视角：§8.2，真 Chromium + 真 UI）
```

- `docs/hosting/deploy.sh`：建 `<app>/data/chat` + 放 `index.html`（部署的全部动作）。
- `docs/hosting/host.sh`：起/停 `nginx`｜`apache`｜`apache-auth`｜`rclone`｜`rclone-auth`｜`python`，配置按托管生成到独立 rundir。
- `docs/hosting/smoke.sh`：§8.1 逐项，打印**实测状态码**，末行 `N checks ok, M warning(s), K failed`。
- `docs/hosting/e2e-browser.js`：临时 profile 启动系统 Chromium，走原生 CDP（无 puppeteer/playwright 依赖），
  通过真实 UI 完成「配置服务器模式 → 发消息 → 刷新 → 第二个标签页并发写 → 删除会话 → 只读托管 → 认证托管 → 跨源数据根」，
  每步回到托管侧用 HTTP 读文件核对。假模型端点 `docs/hosting/stub-model-server.js`（OpenAI 兼容 + 流式，离线可跑）。
- 浏览器侧的方法审计**取自托管自己的访问日志**，不是客户端自报。

## 2. 逐托管实测（§8.1 冒烟，含实测状态码）

nginx（`docs/hosting/smoke.sh http://127.0.0.1:3116/data`）：

```
1. read / write
  ok    GET  index.json (empty store)              200
  ok    PUT  chat/probe1790106032.json (create)    201
  ok    GET  chat/probe1790106032.json (round trip) 200
2. byte fidelity (UTF-8 + emoji survive the round trip)
  ok    GET body is byte-identical to the PUT body (160 bytes)
3. overwrite
  ok    PUT  chat/probe1790106032.json (overwrite) 204
4. expected failure modes (not bugs)
  ok    PUT  chat/nodir/x.json (no parent)         500
  ok    GET  chat/absent.json                      404
5. optional capabilities
  ok    DELETE chat/probe1790106032.json           204
  ok    GET  <root>/ (directory listing)           403
  ok    PROPFIND <root>/ (enumeration)             405
6. headers on GET chat/probe1790106032.json
  Content-Type: application/json
  Cache-Control: no-store
  ETag: "6ab2d9b0-a6"
10 checks ok, 0 warning(s), 0 failed
```

Apache `mod_dav`：`10 checks ok, 0 warning(s), 0 failed`（同表，另测枚举加固后 `PROPFIND`/`OPTIONS` → `403`）。
Apache + Basic：`10 checks ok, 0 warning(s), 0 failed`。rclone：`8 checks ok, 2 warning(s), 0 failed`。
python 反例：`4 checks ok, 1 warning(s), 5 failed`（`PUT` 全 `501`、`OPTIONS`/`PROPFIND`/`MKCOL` 全 `501`、目录列表 `200`）。

Apache + Basic 的认证/加固矩阵（curl 实测，`-u demo:<口令>`）：

| 方法 | 无凭据 | 有凭据 | 说明 |
|---|---|---|---|
| `GET`（不存在的 `index.json`） | `401` | `404` | 认证先于资源解析 |
| `PUT`（新建） | `401` | `201` | |
| `DELETE` | `401` | `204` | |
| `PROPFIND` | `403` | `403` | 枚举被拒 |
| `OPTIONS` | `403` | `403` | |
| `MKCOL` / `LOCK` / `POST` / `PATCH` | `403` | `403` | 非契约方法一律拒绝 |
| `GET /data/`（目录） | `401` | `404` | 不列目录 |
| `GET`（错口令） | `401` | — | |

## 3. 软件侧验收（§8.2）——45 项断言，0 failed

`node docs/hosting/e2e-browser.js`（nginx 上；Apache/rclone 上跑同一脚本的核心 30 项）。

**1) 页面从托管起来、契约存储在单文件里**
- 页面确实由被测托管提供；应用渲染出 `AbyssChat`；契约存储内联在单文件里；数据根自动探测到部署目录（`http://127.0.0.1:3116/data/`）。

**2) 通过设置面板配置服务器模式（不碰任何内部接口）**
- 设置面板自动填出部署数据根；角标切到「服务器模式」；保存后 `<root>/index.json` 真的出现（`schemaVersion:1, sessions:0, deleted:0`）；`config.json` 写入成功；**`config.json` 里没有 API Key**（字段只有 `apiFormat/endpoint/model/systemPrompt/temperature/maxTokens/generateTitle/ollamaEndpoint/openaiEndpoint`）。

**3) UI 里发一条消息 → 通过契约落盘**
- 会话出现在清单里；`chat/<id>.json` 存在；带契约信封（`sessionId`/`updatedAt`/`deleted`）；用户消息与模型回复**都在**（`[user, assistant]`）；每条消息都带仲裁时间戳；用户消息**字节级一致**（`端到端验证：第一条消息`）；助手回复确实来自模型端点；**清单里只有索引字段**（`id,title,createdAt,updatedAt`），不含消息体。

**4) 刷新后从托管重新读回（没有任何东西活在标签页里）**
- 会话仍在列表里；消息是从托管读回的；文本完好。

**5) 第二个客户端（第二个标签页）与并发写**
- 第二个客户端枚举到同一个库；两个客户端各自的会话**都在**（`["mud2s9in3jqz3o","mud2savi80vktm"]`，无丢失更新）；第一个客户端刷新后能看到另一个客户端的会话。

**6) 删除 = 墓碑 + 回收文件**
- 删对了行；被删会话从清单消失；清单出现墓碑 `[{id, deletedAt}]`（离线副本无法复活它）；**会话文件被 `DELETE` 回收**（再次 `GET` → `404`）；另一个会话未受影响。

**7) 只读托管（`PUT` → `501`）**
- 页面照常起来、数据根自动探测；读仍是「空库」而不是报错；发送后 UI 明确报 **`同步失败：服务器不支持 PUT，需要一个可写的通用 HTTP 服务器`**；托管上**什么都没写**（`404`）；本地改动保持「待同步 3」而不是被丢掉。

**8) 认证托管**
- 无凭据加载后，角标立刻是 `server sync-error · 同步异常`，tooltip `同步失败：认证被拒，请检查认证方式与凭据（本地改动已保留）`（**这是本轮修掉的缺陷，见 §5**）；
- 发送后仍是认证失败而不是空库；**未认证客户端没往托管写任何东西**（`401`）；
- 配上 Basic 凭据并刷新后，同样一次写入成功（清单出现会话、会话文档 `[user, assistant]` 落盘）；
- 凭据没有进入任何被上传的文档。

**9) 跨源数据根（没配 CORS）**
- 报 `同步失败：无法连接服务器（本地改动已保留，联网后自动重试）`，**不会**被误当成空库（§3.5）；
- 另一源上的库没有被覆盖；
- 手填的数据根**在刷新后仍然生效**，刷新后依旧报「无法连接」而不是显示空库。

**10) 页面自身干净**
- 所有标签页**零未捕获异常、零 console error**。

## 4. 托管侧方法审计（从服务器访问日志读）

| 托管 | 日志来源 | 浏览器（`HeadlessChrome`）发出的方法 | 结果 |
|---|---|---|---|
| nginx | `run-nginx/nginx-access.log` | `GET` 339 / `PUT` 60 / `DELETE` 6 | `/data/` 下 **零** `POST`/`PATCH`/`PROPFIND`/`OPTIONS` |
| Apache | `run-apache/httpd-access.log` | `GET` 79 / `PUT` 15 / `DELETE` 1 | 同上；非 `/data/` 的请求只有 `GET /index.html`、`GET /favicon.ico` |

即 §8.2 第 1 项「只用 `GET`/`PUT`（+可选 `DELETE`）」在**同源部署**下由托管自己的日志证明。

> 补充实测：跨源部署时浏览器会为写请求发 CORS 预检 `OPTIONS`（在只读托管的日志里能看到 `OPTIONS /data/index.json`），
> 所以跨源场景下托管必须允许 `OPTIONS` —— 附录 A.1 的 CORS 片段里的 `if ($request_method = OPTIONS) { return 204; }` 正是为此。

## 5. 本轮发现并修掉的客户端缺陷

**现象（修之前）**：在一个拒绝所有请求的托管上（错口令 / 需要认证 / 跨源无 CORS），页面加载后角标看起来**一切正常**——
只有一条 3 秒后消失的 toast，角标本身不显示任何异常状态。

**为什么是缺陷**：§4.6 要求同步失败必须是**用户可见的状态**（角标/提示条/最后同步时间），而启动期的失败
（`loadConfig`、`loadSessions`、连通性 `probe`）**不经过 store 的状态机**，`reportSyncFailure()` 只弹 toast，
`state.syncState.lastError` 始终是 `null`，角标自然没有异常；用户刷新页面后看到的界面「像没配过认证一样正常」，
这正是 §7.3 坑 8「把 `401/403` 当空数据」的用户侧前兆。

**修法**（`index.html`，两处 + 两个 i18n 词条）：

1. `reportSyncFailure(err)` 把错误也记进 `state.syncState.lastError`（`status:'error'`），让 toast 之外还有持久状态；
2. `updateStorageBadge()` 增加一条分支：没有待同步写、但 `lastError` 存在时，角标也进入 `sync-error` 并显示「同步异常 / sync error」；
3. `I18N` 新增 `syncErrorShort`（zh-CN / en）。

**回归断言**（`docs/hosting/e2e-browser.js` 第 8 步，修之前必失败）：

```
PASS  an unauthorized host is visible on the badge right after load, not only in a fading toast
      [{"cls":"server sync-error","text":"服务器模式 · 同步异常",
        "title":"同步失败：认证被拒，请检查认证方式与凭据（本地改动已保留）"}]
```

**副作用检查**：`npm test` 233 passed / 0 failed（30+94+60+49），`npm run check:inline` 通过（只改了内联块之外的应用代码，`src/server-store.js` 未动）。

**一处已知的边角（未修，记录在此）**：手填的数据根是由一个 5 秒定时器刷进 `localStorage` 的——
保存后**立刻**读 `localStorage` 仍是旧值（实测），满 5 秒后才变成新值并在刷新后生效（实测）。
也就是说「改完数据根 5 秒内刷新页面」有回到旧根的风险。端到端脚本按此等待一个 tick 后再断言；
是否改成保存时立即落盘属于产品取舍，留给作者决定。

## 6. 本轮对规范的修正

### 6.1 附录 A.2 的 Apache 枚举加固写法是错的（已修）

原附录 A.2 用 `<LimitExcept GET PUT DELETE>` 里放 `Require all denied`，并声称实测 `PROPFIND`/`OPTIONS` → `403`。
本轮复测发现：**当目录级还有一句 `Require all granted`（或 `Require valid-user`）时，这个写法不生效**——
Apache 把同一请求上的多条 `Require` 按 OR 合并（等价于自动套了一层 `<RequireAny>`），目录级那句被 OR 回来，
`PROPFIND` 仍是 `207`，枚举照旧。对照实验（`docs/hosting/apache-enum-variants.sh`，Apache/2.4.67）：

```
A  <LimitExcept GET PUT DELETE> + Require all denied，目录级 Require all granted
   GET-404=404  PUT=201  PROPFIND=207  OPTIONS=200     ← 加固失败（陷阱）
B  <LimitExcept GET PUT DELETE> + Require all denied，目录级不写 Require
   GET-404=404  PUT=201  PROPFIND=403  OPTIONS=403     ← 有效，但这样带不了 Basic 认证
C  <Limit GET PUT DELETE> + 块外 Require all denied    ← 现在附录采用
   GET-404=404  PUT=201  PROPFIND=403  OPTIONS=403
```

已改：附录 A.2 换成形状 C（并说明「不认证时把 `valid-user` 改成 `all granted`，块外那句保持不动」），
§7.3 坑 13 的处置改为形状 C 并点名 `<LimitExcept>` 这个陷阱，附录 C 的旧行标注了「旧配置形状有陷阱」。
形状 C 在**带认证**（`apache-auth`）与**不带认证**（`apache`）两种配置下都实测 `403`。

### 6.2 附录 A.2 缺 `Cache-Control: no-store`（已补）

§8.1 第 7 项要求「按 §3.7 配置后带 `Cache-Control: no-store`」，但原 A.2 配置里没有任何指令能产生该响应头
（实测 Apache 默认不带）。已补 `LoadModule headers_module` + `Header always set Cache-Control "no-store"`，
冒烟第 6 组现在实测到 `Content-Type: application/json` + `Cache-Control: no-store`。

### 6.3 新增/更新的验收入口

- §7.5 与 §8.3 加入 `docs/hosting/smoke.sh`、`docs/hosting/e2e-browser.js` 的用法（原来只写了 conformance/并发自测）。
- 配套文件表加入 `docs/hosting/` 与本报告。
- §8.2 表下补了一行：哪些项已由真浏览器端到端实测通过（1–5、7、8、10、12），第 6 项由并发自测覆盖，第 9、11 项未做端到端。

## 7. 未验证 / 不背书的范围

- **wsgidav**：本轮的托管工具箱没有 `wsgidav` kind（`docs/hosting/host.sh` 只覆盖 nginx/Apache/rclone/python），
  规范附录 C 里 wsgidav 的历史数据沿用上一轮，本轮**没有**复测。
- **跨源 + CORS 正常工作的部署**：只验证了「没配 CORS → 客户端报无法连接」这一侧；配上正确 CORS 头后的成功路径未端到端验证。
- **TLS / 反向代理 / 子路径部署（`/apps/foo/`）**：未端到端验证。
- **§8.2 第 9 项（大对象 `413` 后外置到 `*.blob/` 降级重试）与第 11 项（`schemaVersion` 版本协商 → 只读 + 提示）**：本轮未做端到端。
- **移动端浏览器、Safari/Firefox**：只测了 Chromium（`Chrome/153.0.8010.53`）。
- **真实模型服务**：端到端用的是假模型端点（OpenAI 兼容 + 流式），验证的是「写入链路」，不是「模型质量」。

## 8. 复现命令（本机）

```bash
cd <repo>
npm ci && npm test                                    # 233 passed / 0 failed
npm run check:inline                                  # 单文件内联块与 src/server-store.js 一致

# 假模型端点（离线可跑，不需要 API Key）
node docs/hosting/stub-model-server.js 3120 &

# nginx：部署 + 起服 + 三层验收
docs/hosting/deploy.sh /tmp/app-nginx
docs/hosting/host.sh start nginx /tmp/app-nginx 3116 /tmp/run-nginx
docs/hosting/smoke.sh http://127.0.0.1:3116/data
node docs/contract/conformance.js --base http://127.0.0.1:3116/data
node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3116/data
node docs/hosting/e2e-browser.js                      # 45 passed, 0 failed

# Apache（含认证）与 rclone
docs/hosting/deploy.sh /tmp/app-apache
docs/hosting/host.sh start apache /tmp/app-apache 3117 /tmp/run-apache
node docs/hosting/e2e-browser.js --app http://127.0.0.1:3117/index.html --no-readonly --no-auth

HOST_USER=demo HOST_PASS=<口令> docs/hosting/deploy.sh /tmp/app-auth
HOST_USER=demo HOST_PASS=<口令> docs/hosting/host.sh start apache-auth /tmp/app-auth 3118 /tmp/run-apache-auth
docs/hosting/smoke.sh http://127.0.0.1:3118/data demo:<口令>
node docs/contract/conformance.js --base http://127.0.0.1:3118/data --auth basic:demo:<口令>

docs/hosting/deploy.sh /tmp/app-rclone
docs/hosting/host.sh start rclone /tmp/app-rclone 3113 /tmp/run-rclone
node docs/hosting/e2e-browser.js --app http://127.0.0.1:3113/index.html --no-readonly --no-auth

# 只读反例 + 附录 A.2 的枚举加固对照实验
docs/hosting/host.sh start python /tmp/app-ro 3119 /tmp/run-python
docs/hosting/smoke.sh http://127.0.0.1:3119/data
docs/hosting/apache-enum-variants.sh 3130
```

> 端到端脚本第 7/8/9 步需要额外两个托管：`--readonly <url>`（只读托管的数据根，页面必须由**同一个源**提供）与
> `--auth <url> --auth-cred <user:pass>`（认证托管）；不传就跳过对应步骤（`--no-readonly` / `--no-auth`）。

## 9. 原始证据

本轮所有原始输出（每个托管的 `smoke-*.txt`、`conformance-*.txt`、`concurrency-*.txt`、
`e2e-browser-{nginx,apache,rclone}.txt`、`apache-enum-variants.txt`、`test-merge.txt`）
保存在验证时的 scratch 工作目录 `<scratch>/evidence/`，与 `docs/hosting-spec-measurements.md` 里的历史记录对应。
