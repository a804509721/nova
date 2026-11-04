# Nova 工作台 · 部署与运行

本文描述**当前代码实际支持的启动方式**。仓库里没有 Dockerfile / docker-compose / 安装器，
本轮也没有在干净环境验证过部署（见文末「验收状态」）。

## 1. 环境要求

| 组件 | 版本 | 用途 |
|---|---|---|
| Node.js | >= 18（实测 22.12） | 外壳：HTTP / WebSocket / 会话 / 模型路由 / 审批 |
| Python | >= 3.10 | 内核：Agent 循环、工具执行、记忆 |
| Git | 任意 | 工作区 diff 与改动摘要 |

内核可执行文件由 `start.js` 在 `kernel/.venv/Scripts/devagent-acp.exe`（Windows）
或 `kernel/.venv/bin/devagent-acp`（POSIX）下查找，找不到会引导安装。

## 2. 首次启动

```bash
# 通用（Node 在 PATH）
npm install          # 仅需前端 vendor 与 ws 等依赖，按 package.json 实际情况
node start.js        # 或 npm start
node start.js --no-open   # 不自动打开浏览器
node start.js --reinstall # 强制重建内核 venv
```

Windows 可双击 `start-nova.bat`。该脚本用 `%~dp0` 定位仓库、从 PATH 找 `node`；
若 node 不在 PATH，设 `NOVA_NODE_BIN` 指向 `node.exe` 绝对路径。

默认监听 `127.0.0.1:53888`，浏览器打开 `http://127.0.0.1:53888/`。

## 3. 配置

完整变量清单在仓库根 `.env.example`。**Nova 不自动加载 `.env`**，
请把需要的项设为系统环境变量，或由 shell / 进程管理器注入：

```bash
# Linux / macOS
export NOVA_PORT=53888
export ZHIXING_TOKEN=<你自己生成的随机串>
node start.js --no-open

# Windows (cmd)
set NOVA_PORT=53888
set ZHIXING_TOKEN=<你自己生成的随机串>
node start.js --no-open
```

关键项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `NOVA_PORT` | `53888` | 服务端口；远程节点用 `NOVA_PORT` 拼回连地址 |
| `LISTEN_HOST` | `127.0.0.1` | 只在可信网络改成 `0.0.0.0`，务必同时设 `ZHIXING_TOKEN` |
| `ZHIXING_TOKEN` | 每次启动随机 | 注入首页，REST/WS 都靠它鉴权；随机 token 重启后失效，旧标签页需刷新 |
| `NOVA_DATA_DIR` | `<repo>/data` | 会话、事件流、用量日志、集成配置 |
| `NOVA_WORKSPACE` | `<repo>/workspace` | 内核文件工具的工作区边界 |
| `GATEWAY_ENABLED` / `GATEWAY_TOKEN` | 关闭 | 对外 LLM 网关，启用必须显式给独立令牌 |
| `NOVA_ALLOWED_ORIGINS` | 同源 | 跨站来源白名单，逗号分隔 |

模型配置在 `apps/shell/models.json`（已 gitignore，从 `models.example.json` 复制）。
按服务商实际值填写 `costPerM` / `costPerMOut` 与 `contextWindow`：
没填单价时成本显示 0 并在 `/api/insights` 标记 `costConfigured:false`，
没配窗口时上下文占比显示「—」，不会用一个写死的 128K 冒充。

## 4. 外部依赖：没配就明说

| 功能 | 配置 | 未配置时 |
|---|---|---|
| 应用中心外部地址 | `NOVA_APP_CENTER_URL` | 页面显示「未配置」+ 配置入口 |
| 书架反代 | `NOVA_BOOKSHELF_URL` / `NOVA_BOOKSHELF_UPSTREAM` | 显示「未配置」；反代条目直接跳过 |
| 小说工作台 / dsh 反代 | `NOVA_NOVEL_UPSTREAM` / `NOVA_DSH_UPSTREAM` | 插件启动时打印「未配置，已跳过」 |
| MCP 服务 | `NOVA_MCP_CONFIG` 或 `~/.hermes/config.yaml` | MCP 页显示「未配置」+ 配置说明 |

MCP 配置文件里 `mcp_servers` 段写 `command`/`args` 或 `url`；
配置后可在 MCP 页点「探测连通性并列出工具」，或调 `POST /api/mcp/probe`。

## 5. 数据与迁移

`data/` 下的文件：

| 文件 | 内容 |
|---|---|
| `conversations.json` | 会话与消息（唯一事实源） |
| `events.jsonl` | append-only 事件流：消息 / 工具 / 状态 / 审批 / 真实用量 |
| `gateway-usage.jsonl` | 网关调用记录（含 `estimated` 标记） |
| `integrations.json` / `mcp-state.json` / `approval-grants.json` | 外部依赖、MCP 启停、审批授权 |

从旧版本升级时跑一次迁移，**只补字段、不改内容**，原会话会先备份：

```bash
npm run migrate                       # 正式执行
node scripts/migrate-conversations.js --dry-run   # 只报告
node scripts/migrate-conversations.js --force    # 重建事件流
```

迁移会按原始时间把历史消息回填成事件流，旧会话因此也能被时间线回放和用量统计。

## 6. 自检与测试

```bash
npm run check   # 全量 JS 语法（外壳 / 插件 / 前端 / 脚本 / 测试）
npm test        # Node 测试 + Python 内核单测（自动找 python / python3 / py -3）
```

## 7. 安全边界

- REST `/api/*` 与 WebSocket 都校验 `ZHIXING_TOKEN`；CORS 默认同源白名单。
- 内核文件工具用 `path_guard` 卡在工作区内，绝对路径 / `..` / `~` / 符号链接逃逸全拦。
- 模型 API key 只在发请求时注入；`.env` 密钥默认只进内存表，不注入 `process.env`。
- 审批分「仅本次 / 本会话 / 永久」三档，授权落盘，每条决定写入事件流做审计。
- 认证与多用户本轮未做：事件 `actor` 恒为 `system`，不要把服务直接暴露到公网。

## 8. 验收状态

本轮交付范围只包含「清掉本机硬编码 + 配置样例 + 文档」。
**未做**：Docker 镜像、安装器、首次启动向导，也**没有在另一台干净机器上从零跑通过**。
验收表中该项明确标注「未做干净环境验证」。
