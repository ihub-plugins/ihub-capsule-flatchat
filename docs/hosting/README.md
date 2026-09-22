# docs/hosting/ — 通用 HTTP 托管工具箱

这个目录是 [`docs/single-html-http-hosting-spec.md`](../single-html-http-hosting-spec.md) 的可执行部分：
把单 HTML 应用放到**任何**支持 `PUT` 的普通 HTTP 服务器上，并在本机把托管方验收（§8.1）与软件侧验收（§8.2）跑完。

不依赖任何 npm 包：脚本是 bash + curl，端到端脚本是 node 内置模块 + 系统 Chromium（CDP）。

## 1. 三步部署（这就是全部）

```bash
docs/hosting/deploy.sh /srv/app                     # 1) 建目录 + 放 index.html（无构建、无服务端代码）
docs/hosting/host.sh start nginx /srv/app 3116      # 2) 起一个托管（kind 见下表）
docs/hosting/smoke.sh http://127.0.0.1:3116/data    # 3) 逐项冒烟，打印实测状态码
```

`deploy.sh` 只做两件事：`mkdir -p <app>/data/chat`（**必须预建**，否则 nginx 上 `PUT` 到子目录是 `500`）和 `cp index.html <app>/`。

## 2. `host.sh` 支持的托管（都是本机实测跑通的）

```bash
docs/hosting/host.sh start <kind> <app-dir> <port> [rundir]
docs/hosting/host.sh stop  <kind> [rundir]
docs/hosting/host.sh list  <kind> [app-dir] [port]   # 只打印生成的配置，不启动
```

| kind | 用的是什么 | 需要认证 | 说明 |
|---|---|---|---|
| `nginx` | Homebrew nginx + `ngx_http_dav_module` | 否 | 配置写到 `<rundir>/nginx.conf`；`autoindex off`、`client_max_body_size 8m`、`Cache-Control: no-store` |
| `apache` | `/usr/sbin/httpd` + `mod_dav` | 否 | 配置写到 `<rundir>/httpd.conf`；`Dav On` 只在 `data/`，枚举方法 `403` |
| `apache-auth` | 同上 + Basic | 是 | 口令文件由 `HOST_USER`/`HOST_PASS` 生成（`openssl passwd -apr1`，因为 macOS 没有 `htpasswd`） |
| `rclone` | `rclone serve webdav` | 否 | 默认会提供目录索引（`200`），只能靠认证兜底 |
| `rclone-auth` | 同上 + `--user/--pass` | 是 | |
| `python` | `python3 -m http.server` | 否 | **反例**：只读，`PUT` → `501`，用来验证客户端的只读降级 |

认证类托管通过环境变量传凭据，脚本里不落任何真实口令：

```bash
HOST_USER=demo HOST_PASS=<口令> docs/hosting/host.sh start apache-auth /srv/app 3118
```

启动前会自检 `index.html` 与 `data/chat` 是否存在，缺了就报错退出，不会给你一个「看起来起来了但一写就 500」的托管。

## 3. `smoke.sh` — §8.1 逐项冒烟

```bash
docs/hosting/smoke.sh <data-root-url> [user:pass]
```

逐项打印**实测状态码**（不是「应该是什么」），最后一行是 `N checks ok, M warning(s), K failed`。

- 只读托管能做的项少，脚本会按能力跳过而不是判失败。
- 枚举/目录列表这类**托管方无法关闭**的项（rclone 的 `PROPFIND 207`、目录索引 `200`）记为 **WARN**，并原样打印结论：`host cannot disable this: deployment MUST require authentication, §6.2`。
- 状态码判定按 §4.5 矩阵：`403|404|405|401|501` 视为「不支持」→ ok；`200|207` 视为「开着」→ WARN。

## 4. `e2e-browser.js` — §8.2 软件侧验收（真浏览器）

驱动一个真实 Chromium（临时 profile + 原生 CDP，不需要 puppeteer/playwright），打开托管上的 `index.html`，
**通过真实 UI 操作**（设置面板、输入框、发送按钮、会话列表的删除按钮），然后回到托管侧读文件核对。

```bash
# 1) 起一个假模型端点（OpenAI 兼容，流式；离线可跑，不需要任何 API Key）
node docs/hosting/stub-model-server.js 3120 &

# 2) 起托管并部署
docs/hosting/deploy.sh /srv/app && docs/hosting/host.sh start nginx /srv/app 3116

# 3) 跑验收（nginx 上 43 项断言，含只读托管与认证托管两个场景）
node docs/hosting/e2e-browser.js --app http://127.0.0.1:3116/index.html \
  --readonly http://127.0.0.1:3119/data \
  --auth http://127.0.0.1:3118/data --auth-cred demo:<口令> \
  --model http://127.0.0.1:3120

# Apache / rclone 上只跑核心流程（错误场景与托管无关，已经覆盖过）
node docs/hosting/e2e-browser.js --app http://127.0.0.1:3117/index.html --no-readonly --no-auth
```

它断言的核心事实（逐条见 `docs/hosting-verification-report.md`）：

1. 页面能起来、能配置服务器模式、数据根能自动探测；
2. 发一条消息 → 会话文档真的落到托管上（`chat/<id>.json`），消息体含 UTF-8 中文，字节级一致；
3. 刷新后从托管读回，内容还在；
4. 清单 `index.json` 只存索引字段，不含消息体；
5. 第二个标签页（第二个客户端）能看到同一个库，且两个客户端并发写**都不丢**；
6. 删除会话 → 清单出现墓碑、会话文件被 `DELETE` 回收；
7. 只读托管（`PUT` → `501`）→ UI 明确报「不支持 PUT」且本地改动保持待同步，**不会**假装保存成功；
8. 认证托管：无凭据 → 角标报认证失败、且**没有**往托管写任何东西；配上凭据 → 同样一次写入成功；
9. 跨源数据根没配 CORS → 报「无法连接」，不会被误当成空库（§3.5）；
10. 全程页面零未捕获异常、零 console error。

## 5. `apache-enum-variants.sh` — 附录 A.2 的枚举加固对照实验

```bash
docs/hosting/apache-enum-variants.sh 3130
```

同一份配置跑三种写法，打印 `PROPFIND`/`OPTIONS`/`PUT` 的实测状态码，说明为什么附录 A.2 用的是
`<Limit GET PUT DELETE>` + **块外**的 `Require all denied`，而不是看起来更直观的 `<LimitExcept>`。

## 6. 实测结果汇总

见 `docs/single-html-http-hosting-spec.md` 附录 C 与 `docs/hosting-verification-report.md`。
一句话：nginx / Apache `mod_dav` / Apache+Basic / rclone WebDAV 四类托管全部通过
冒烟 + 契约一致性 + 并发零丢失 + 真浏览器端到端；`python3 -m http.server` 作为反例只在只读降级路径上通过。
