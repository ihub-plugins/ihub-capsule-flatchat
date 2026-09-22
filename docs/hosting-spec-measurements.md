# 实测原始记录：单 HTML 软件通用 HTTP 托管规范（v1）

- 日期：2026-09-23（CST）· 主机：macOS 27.0（Apple Silicon / Homebrew）
- 工具版本：nginx 1.31.6（--with-http_dav_module）/ Apache httpd 2.4.67 + mod_dav / rclone v1.74.3 /
  wsgidav 4.3.5（venv + cheroot）/ python 3.9.6 / node v22.23.2 / curl 8.7.1
- 被测目录（临时）：/Users/yifeitao/.hermes/cache/scratch/hosting-spec/{nginx-root,apache-root,
  apache-auth-root,apache-lockdown-root,rclone-root,wsgidav-root,smoke-app}
- 交付文档：docs/single-html-http-hosting-spec.md（本记录的结论都写进了 §7 与附录 C）

## 1. conformance.js（要求 0 FAIL）

    nginx 1.31.6 + dav          空库 7/7 · 预置清单 10/10 · 0 FAIL
    Apache 2.4.67 + mod_dav     空库 7/7 · 预置清单 10/10 · 0 FAIL
    Apache + Basic + 1MiB 限    7/7 · 0 FAIL（PUT 2MiB → 413 属预期）
    Apache + LimitExcept/局部Dav 7/7 · 0 FAIL（PROPFIND/OPTIONS → 403）
    rclone serve webdav 1.74.3  空库 7/7 · 预置清单 10/10 · 0 FAIL
    rclone serve webdav + Basic 7/7 · 0 FAIL
    wsgidav 4.3.5              7/7 · 0 FAIL
    python3 -m http.server      3 项 FAIL（PUT/DELETE/OPTIONS 一律 501）
    rclone serve http           PUT 一律 405（只读）

## 2. 逐项 curl 结果

### nginx（附录 A.1 配置，端口 3116/3117/3125）
    GET  /data/index.json（不存在）     → 404
    PUT  /data/chat/a.json（新建）      → 201
    PUT  /data/chat/a.json（覆盖）      → 204
    PUT  /data/chat/nodir/x.json        → 500（父目录不存在；开 create_full_put_path on 后 → 201）
    GET  /data/index.json               → 200, Content-Type: application/json, ETag "6ab2c9d5-3c"
    GET  带 If-None-Match=该 ETag        → 304
    DELETE /data/chat/a.json            → 204；二次 → 404
    OPTIONS /data/index.json            → 405（无任何 Access-Control-* 头）
    PROPFIND /data/                     → 405
    GET  /data/（目录）                  → 403（autoindex off）
    PUT  2 MiB（client_max_body_size 1m）→ 413；限 8m → 201
    If-Match（陈旧 ETag）                → 204（不强制）
    PUT  /data/../owned2.json（越界）    → 405，未产生文件
    完整流程：PUT index.json / config.json / chat/<id>.json / <id>.blob/*.jpg 后各自 GET 回读 → 全部成功

### Apache httpd（附录 A.2 配置，端口 3114/3115/3123）
    GET  /data/index.json（不存在）     → 404（236 字节 HTML 错误页）
    PUT  /data/chat/a.json（新建）      → 201 + Location + 230 字节 HTML 体（text/html）
    PUT  /data/chat/a.json（覆盖）      → 204（空体）
    PUT  /data/chat/nodir/x.json        → 409
    DELETE /data/chat/a.json            → 204；二次 → 404
    OPTIONS /data/index.json            → 200, Allow: OPTIONS,MKCOL,PUT,LOCK, DAV: 1,2
    POST /data/index.json               → 404（被当 GET）
    PATCH /data/chat/a.json             → 405, Allow: HEAD,GET,POST,OPTIONS,TRACE
    PROPFIND /data/                     → 207（Dav On）；<LimitExcept GET PUT DELETE>+内层 Require all denied
                                          在目录级已有 Require all granted 时**无效**（仍是 207，见 §6 对照实验）；
                                          换成 <Limit GET PUT DELETE>+块外 Require all denied 后 → 403
    GET  /data/（目录）                  → 404（Options None）
    If-Match（陈旧 ETag）                → 412（强制）；ETag 是弱验证器 W/"b6-65c1…"
    缺 DavLockDB 时：所有 PUT → 500（日志：A lock database was not specified with the DAVLockDB directive）
    把 Dav On 也开在站点根时：PUT /data/../owned2.json → 201，文件落在站点根（整站可写）
    Dav On 只留在 /data/ 后：同一请求 → 405，未产生文件

### Apache + Basic（htpasswd，端口 3115）
    GET /data/index.json（无凭据）      → 401 + WWW-Authenticate: Basic realm="AbyssChat data"
    PUT（无凭据）                       → 401；错凭据 → 401；带凭据 → 201
    GET（带凭据）                       → 200；PUT 2 MiB（LimitRequestBody 1MiB）→ 413
    OPTIONS / PATCH / HEAD（无凭据）     → 401（认证先于方法与授权）

### rclone serve webdav（端口 3113；+Basic 3122）
    GET 不存在 → 404；PUT 新建/覆盖 → 201（体 "Created" 7 字节）；缺父目录 → 409
    DELETE → 204；二次 → 404；OPTIONS → 200, Allow: OPTIONS,LOCK,PUT,MKCOL；POST → 404；PATCH → 400
    If-Match（陈旧）→ 201（不校验）；ETag 强
    并发混合读写 tally：{"200":8,"201":5,"err:locked":3}（423 Locked）
    PROPFIND /data/ → 207；GET /data/ 与 /data/chat/ → 200 + HTML 目录索引（列出文件名）
    加 --user/--pass 后：无凭据 GET /data/ → 401 + Www-Authenticate: Basic realm=""；带凭据 → 200/201
    越界路径 PUT /data/../owned2.json → 409

### wsgidav（端口 3120）
    GET 不存在 → 404；PUT 新建 → 201；覆盖 → 204；缺父目录 → 409；DELETE → 204；二次 → 404
    OPTIONS → 200, Allow: OPTIONS,PUT,MKCOL；PATCH → 405；PROPFIND → 207
    GET /data/ → 200 + HTML 目录索引（WsgiDAV/4.3.5 dir_browser）
    PUT /data/chat/..%2F..%2Fowned.json → 201，生成字面文件名 "..%2F..%2Fowned.json"（未逃出服务根）
    并发混合读写 tally：{"200":6,"204":5,"err:parse":2,"err:network":3}（撕裂读）

### python3 -m http.server（端口 3118，反例）
    GET 200/404；PUT / DELETE / OPTIONS / POST / PATCH → 501；GET /data/ → 200 目录列表

### rclone serve http（端口 3119，反例）
    GET 200/404；PUT / DELETE / OPTIONS → 405（只读下载站点）

## 3. 并发收敛自测（concurrency-selftest.js，本机 nginx）

    1) 朴素整份覆盖               → 客户端 A 静默丢失（契约要修的 bug）
    2) 读-合并-写（无写后校验）    → 并发写者 A 丢失
    3) 读-合并-写 + 校验 + 静默期  → 12 并发写者 / 24 次写：全部成功、丢失 0、无重复条目
    cleanup：自测会话已从清单移除，index.json 复位

## 4. 一致性测试（test-merge.js）

    40 passed, 0 failed（合并的交换/结合/幂等/收敛 + 状态码映射 + 24 组跨实现向量）

## 5. 复现命令

    # nginx：把文档附录 A.1 的配置存成 nginx.conf 后
    nginx -c ./nginx.conf -p "$PWD" -g 'daemon off;'
    # Apache：附录 A.2 配置 + htpasswd -c htpasswd demo demopass
    # rclone
    rclone serve webdav <root> --addr 127.0.0.1:3113 --config /dev/null [--user u --pass p]
    # wsgidav
    python3 -m venv v && v/bin/pip install wsgidav cheroot
    v/bin/wsgidav --host 127.0.0.1 --port 3120 --root <root> --auth anonymous
    # 验证
    node docs/contract/conformance.js --base <data-root-url> [--auth basic:u:p]
    node docs/contract/concurrency-selftest.js --base <data-root-url>
    node docs/contract/test-merge.js

---

## 6. 真浏览器端到端复核（2026-09-23，`docs/hosting/e2e-browser.js`）

同一轮里还跑了 §8.1 逐项冒烟（`docs/hosting/smoke.sh`）与端到端；托管由 `docs/hosting/host.sh` 起。
证据：`evidence/smoke-*.txt`、`evidence/conformance-*.txt`、`evidence/concurrency-*.txt`、
`evidence/e2e-browser-{nginx,apache,rclone}.txt`、`evidence/apache-enum-variants.txt`。

### 6.1 冒烟 + 契约 + 并发（逐托管）

    nginx          smoke 10 ok, 0 warn, 0 fail ｜ conformance 10/10 ｜ 并发 24 写 0 丢失
    apache         smoke 10 ok, 0 warn, 0 fail ｜ conformance 10/10 ｜ 并发 24 写 0 丢失
    apache-auth    smoke 10 ok, 0 warn, 0 fail ｜ conformance 7/7
    rclone         smoke  8 ok, 2 warn, 0 fail ｜ conformance 10/10 ｜ 并发 24 写 0 丢失
    python 反例    smoke  4 ok, 1 warn, 5 fail ｜ conformance 1 pass / 3 fail
    test-merge.js  40 passed, 0 failed ｜ npm test 233 passed / 0 failed ｜ check:inline 一致

rclone 的两个 WARN：

    WARN  GET  <root>/ (directory listing)           200 (host cannot disable this: deployment MUST require authentication, §6.2)
    WARN  PROPFIND <root>/ (enumeration)             207 (host cannot disable this: deployment MUST require authentication, §6.2)

### 6.2 真浏览器端到端

    nginx   45 passed, 0 failed     （含只读托管、认证托管、跨源数据根三个场景）
    apache  30 passed, 0 failed     （--no-readonly --no-auth）
    rclone  30 passed, 0 failed     （--no-readonly --no-auth）

从托管访问日志读出的浏览器方法（`HeadlessChrome`）：

    nginx   GET 339 / PUT 60 / DELETE 6；/data/ 下零 POST/PATCH/PROPFIND/OPTIONS
    apache  GET  79 / PUT 15 / DELETE 1；同上

### 6.3 Apache 枚举加固对照实验（`docs/hosting/apache-enum-variants.sh 3130`）

    A  <LimitExcept GET PUT DELETE> + Require all denied，目录级 Require all granted
       GET-404=404  PUT=201  PROPFIND=207  OPTIONS=200     ← 加固失败
    B  <LimitExcept GET PUT DELETE> + Require all denied，目录级不写 Require
       GET-404=404  PUT=201  PROPFIND=403  OPTIONS=403     ← 有效，但带不了 Basic 认证
    C  <Limit GET PUT DELETE> + 块外 Require all denied    ← 现行附录 A.2
       GET-404=404  PUT=201  PROPFIND=403  OPTIONS=403

### 6.4 Apache + Basic 加固后的方法矩阵（curl，端口 3118）

    无凭据：GET 401 ｜ PUT 401 ｜ DELETE 401 ｜ PROPFIND 403 ｜ OPTIONS 403 ｜ 错口令 401
    有凭据：GET 404（不存在）｜ PUT 201 ｜ DELETE 204
            PROPFIND 403 ｜ OPTIONS 403 ｜ MKCOL 403 ｜ LOCK 403 ｜ POST 403 ｜ PATCH 403
            目录 GET /data/ → 404（不列目录）｜ PROPFIND /data/（集合）→ 403

### 6.5 本轮修掉的客户端缺陷（回归断言）

启动期失败（认证/连通性）此前只弹一次性 toast，角标不显示异常 —— 修后：

    PASS  an unauthorized host is visible on the badge right after load, not only in a fading toast
          [{"cls":"server sync-error","text":"服务器模式 · 同步异常",
            "title":"同步失败：认证被拒，请检查认证方式与凭据（本地改动已保留）"}]

### 6.6 本轮复现命令

    npm ci && npm test && npm run check:inline
    node docs/hosting/stub-model-server.js 3120 &
    docs/hosting/deploy.sh /tmp/app && docs/hosting/host.sh start nginx /tmp/app 3116 /tmp/run
    docs/hosting/smoke.sh http://127.0.0.1:3116/data
    node docs/contract/conformance.js --base http://127.0.0.1:3116/data
    node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3116/data
    node docs/hosting/e2e-browser.js --readonly http://127.0.0.1:3119/data \
        --auth http://127.0.0.1:3118/data --auth-cred demo:<口令>
    docs/hosting/apache-enum-variants.sh 3130
