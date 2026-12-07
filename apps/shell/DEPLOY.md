# Nova 工作台 · 部署与运行

本文描述**当前代码实际支持的启动方式**。

两种给别人的形态：

| 形态 | 对方要装什么 | 产物 |
|---|---|---|
| 免安装包 | 什么都不用装 | `desktop/dist/Nova-0.2.0-win-x64.zip`（166MB，解压双击 `Nova.exe`） |
| 源码跑 | Node 18+、Python 3.10+ | 仓库 + `start.js`（下面第 0 节） |

免安装包把 python-3.11 embeddable 和内核依赖一起打在 `resources/python`，
启动时由桌面端注入 `NOVA_PYTHON` 指过去，**不碰系统 Python、不联网 pip**。

## 0. 第一次装：照着做就行

1. 装 Node 18+ 和 Python 3.10+（`node -v`、`python -V` 能出版本号即可）
2. 双击 `start-nova.bat`（macOS / Linux 跑 `node start.js`）
3. 等它自己装依赖，最后一行会打印 `就绪 http://127.0.0.1:53888`。
   **端口被占用时会自动换一个**，以它打印的地址为准，不要照抄文档里的 53888
4. 浏览器打开那个地址 → 首屏出现「首次启动」引导卡片 → 选服务商 → 粘 API Key →
   点「测试连接」→ 通过 → 下一步 → 开始使用
5. 以后想改：设置 →「模型与执行器」

**不用手动复制 `models.example.json`。** 引导会自己写 `apps/shell/models.json`，
而且只替换 `id` 为 `nova-kernel` 那一条，你已配好的其它模型不会被动。

引导什么时候出现：`models.json` 里没有任何一条带真 API Key 的可用模型时。
配好或点过「暂时跳过」之后写入 `data/first-run-done.json`，以后不再弹。
（`models.example.json` 里的条目 apiKey 全是空串，复制过来**不算配好**。）

## 1. 环境要求

| 组件 | 版本 | 用途 |
|---|---|---|
| Node.js | >= 18（实测 22.12） | 外壳：HTTP / WebSocket / 会话 / 模型路由 / 审批 |
| Python | >= 3.10 | 内核：Agent 循环、工具执行、记忆 |
| Git | 任意 | 工作区 diff 与改动摘要 |

内核可执行文件由 `start.js` 在 `kernel/.venv/Scripts/nova-acp.exe`（Windows）
或 `kernel/.venv/bin/nova-acp`（POSIX）下查找，找不到会引导安装。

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
export NOVA_TOKEN=<你自己生成的随机串>
node start.js --no-open

# Windows (cmd)
set NOVA_PORT=53888
set NOVA_TOKEN=<你自己生成的随机串>
node start.js --no-open
```

关键项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `NOVA_PORT` | `53888` | 服务端口；远程节点用 `NOVA_PORT` 拼回连地址 |
| `LISTEN_HOST` | `127.0.0.1` | 只在可信网络改成 `0.0.0.0`，务必同时设 `NOVA_TOKEN` |
| `NOVA_TOKEN` | 每次启动随机 | 注入首页，REST/WS 都靠它鉴权；随机 token 重启后失效，旧标签页需刷新 |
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

- REST `/api/*` 与 WebSocket 都校验 `NOVA_TOKEN`；CORS 默认同源白名单。
- 内核文件工具用 `path_guard` 卡在工作区内，绝对路径 / `..` / `~` / 符号链接逃逸全拦。
- 模型 API key 只在发请求时注入；`.env` 密钥默认只进内存表，不注入 `process.env`。
- 审批分「仅本次 / 本会话 / 永久」三档，授权落盘，每条决定写入事件流做审计。
- 认证与多用户本轮未做：事件 `actor` 恒为 `system`，不要把服务直接暴露到公网。

## 8. 验收状态

已做并在本机跑过：

- 首次启动引导（网页内三步卡片，模型必填、测通才能下一步；完成/跳过写
  `data/first-run-done.json`）
- 引导完成时**合并写入** `models.json`，不清掉已有条目
- 端口占用自动避让（+1…+20），日志与「就绪」行打印真实地址
- 内核依赖默认走清华源，失败自动回退官方源重试
- 免安装包（自带 python + 依赖）：在仓库外目录 `D:\NovaRecv` 解压跑通，
  日志确认 `NOVA_PYTHON=...\resources\python\python.exe`、内核「可用」、HTTP 200

**未做**：Docker 镜像、安装器（.exe 安装包）。

安装器为什么没做：本机「智能应用控制」处于强制模式（
`HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy\VerifiedAndReputablePolicyState = 1`），
新编译的 NSIS 安装器一运行就被判 `应用程序控制策略已阻止此文件`。
electron-builder 生成卸载器时必须执行这个中间产物，所以连生成都过不去。
要出真正的 setup.exe，只有两条路：签名证书，或让对方关掉智能应用控制（关闭不可逆）。
（本机验证时已有 Node 22 / Python 3.13）。要划掉这一条，得在全新环境里
完整跑一次 `node start.js` + 打开首页走完引导。
