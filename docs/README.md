# docs/ — 服务器模式与通用 HTTP 托管文档集

这个目录回答两个问题，一共 5 份文档 + 2 个可执行工具箱：

1. **软件侧**：AbyssChat 的服务器模式如何只依赖标准 `GET` / `PUT` 这类通用接口，
   不要求任何专属服务端程序；
2. **托管侧**：一个「单 HTML 软件 + 普通 HTTP 服务器」的**规范性文件**——
   部署方照着做就能托管，无需为软件写一行服务端代码。

## 1. 读哪一份

| 文档 | 回答什么 | 读者 |
|---|---|---|
| [`server-mode-network-audit.md`](server-mode-network-audit.md) | 审计：改造前服务器模式到底打了哪些请求、哪些是自定义接口、哪些能映射成标准 `GET`/`PUT` | 想知道「为什么改」的人 |
| [`server-http-contract.md`](server-http-contract.md) | 契约：资源 URL 布局、方法语义、状态码矩阵、数据模型、并发写算法、体积策略 | 客户端实现者 / 托管方自检 |
| [`single-html-http-hosting-spec.md`](single-html-http-hosting-spec.md) | **规范正文**：托管方能力清单、客户端行为 MUST、目录与文件格式、安全建议、兼容性矩阵、验收清单、可抄的 nginx / Apache / rclone / wsgidav 配置 | 任何想托管单 HTML 软件的人 |
| [`hosting-verification-report.md`](hosting-verification-report.md) | 验证：四类托管逐项实测状态码、45 条软件侧断言、从服务器访问日志读出的方法审计、本轮修掉的客户端缺陷与规范修正 | 想知道「凭什么是真的」的人 |
| [`hosting-spec-measurements.md`](hosting-spec-measurements.md) | 原始记录：规范编写期逐条 `curl` 输出，方便复核 | 复核者 |

最短路径：只想部署 → 直接看规范正文的 §0 三分钟速览 + 附录 A；
想自建实现 → 契约 + 工具箱。

## 2. 两个可执行工具箱

**`contract/` — 契约一致性工具（部署方 / 实现方自检）**

```bash
node docs/contract/conformance.js --base http://127.0.0.1:3116/data        # 要求 0 FAIL
node docs/contract/conformance.js --base https://host/data --auth basic:user:pass
node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3116/data   # 12 写者，要求 0 丢失
node docs/contract/test-merge.js                                           # 40 组合并向量回归
node docs/contract/contract-merge.js                                       # 参考适配层（合并算法 + 状态码映射）
```

**`hosting/` — 托管工具箱（本机起一个托管并跑完三层验收）**

```bash
docs/hosting/deploy.sh /srv/app                     # mkdir data/chat + cp index.html（这就是全部部署）
docs/hosting/host.sh start nginx /srv/app 3116      # nginx | apache | apache-auth | rclone | rclone-auth | python(只读反例)
docs/hosting/smoke.sh http://127.0.0.1:3116/data    # 规范 §8.1，逐项打印实测状态码
node docs/hosting/e2e-browser.js --app http://127.0.0.1:3116/index.html \
  --readonly http://127.0.0.1:3121/data --auth http://127.0.0.1:3118/data --auth-cred demo:pass \
  --model http://127.0.0.1:3120                     # 规范 §8.2，真 Chromium 端到端
```

细节见 [`hosting/README.md`](hosting/README.md)。

> 端到端脚本第 7/8/9 步用的只读托管与认证托管必须是**独立的部署目录**：
> 只读步骤断言「托管上没有被写入任何东西」，与主托管共用同一个 `data/` 会让该断言假失败。

## 3. 合并到本分支后的复验结果（2026-09-23）

上面五份产物此前在各自的子任务分支上完成；本分支把五条分支合并后，在同一棵树上重跑了一遍全部验收：

| 检查 | 结果 |
|---|---|
| `npm test` | 233 passed, 0 failed（30 + 94 + 60 + 49） |
| `npm run check:inline` | `index.html` 内联块与 `src/server-store.js` 一致 |
| `docs/contract/test-merge.js` | 40 passed, 0 failed |
| `conformance.js` | nginx 10/10 · Apache 10/10 · Apache+Basic 10/10 · rclone 10/10；`python3 -m http.server` 1 pass / 3 fail（只读反例，符合预期） |
| `concurrency-selftest.js`（12 写者 × 2 写） | nginx / Apache / rclone 均 **lost: 0** |
| `smoke.sh` | nginx 10 ok · Apache 10 ok · Apache+Basic 10 ok · rclone 8 ok / 2 warn · python 4 ok / 5 fail（反例） |
| `e2e-browser.js`（真 Chromium） | nginx 45 passed / 0 failed（含只读与认证场景）· Apache 30/0 · rclone 30/0 |

测试托管已全部停止；本机只用到已有的 nginx 1.31.6、Apache httpd 2.4.67、rclone 1.74.3、python3，
未安装任何新软件。

## 4. 产物来源

| 产物 | 来源任务 |
|---|---|
| `server-mode-network-audit.md` | t_d124463c |
| `server-http-contract.md` + `contract/` | t_a6a98c3d |
| `single-html-http-hosting-spec.md` + `hosting-spec-measurements.md` | t_9eb5f576 |
| `index.html` / `src/server-store.js` 服务器模式重构 + 测试 | t_af58ab74 |
| `hosting/` 工具箱 + `hosting-verification-report.md` + 规范修正 + 角标缺陷修复 | t_d426ea44 |

本文件由根任务 t_ed8bb1d2 在合并后整理，验收数字为上表所列的合并后复跑结果。
