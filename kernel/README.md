# Nova 内核

编码 agent 的执行核心。对外只有一条通道：**ACP over stdio（JSON-RPC 2.0）**。
它不提供界面、不管会话存储、不碰远程节点 —— 那些是外壳的事。

## 为什么是独立进程

内核用 Python，外壳用 Node。两者靠进程边界和协议对话，而不是把代码搅在一起：

```
外壳 (apps/shell)  ──spawn──▶  kernel/.venv/bin/devagent-acp  ──▶  模型 API / 文件系统 / git
        ▲                                    │
        └──────── JSON-RPC 通知 ◀────────────┘
```

好处是内核可以单独测、单独换、崩了不拖垮界面；代价是多一层进程通信。

## 目录

```
devagent/
├── core/
│   ├── acp_server.py        ACP 协议服务端（唯一对外入口）
│   ├── agent_loop.py        主循环：模型思考 → 调工具 → 收结果 → 再思考
│   ├── post_edit.py         编辑后校验（语法 + 影响面），挂在主循环里
│   ├── tool_registry.py     工具注册与调度
│   ├── prompt_builder.py    系统提示词组装
│   ├── context_compressor.py 上下文压缩
│   ├── memory/              会话记忆
│   ├── skills.py            技能（SKILL.md）
│   ├── sub_agent.py         子 agent 委派
│   ├── code_agent/          代码改动闭环：worktree / 构建 / lint / 影响面 / diff
│   └── code_analyzer/       符号表与依赖图
├── tools/                   8 个工具：读写文件 / 补丁 / 搜索 / 列目录 / shell / 进程 / git
└── providers/               OpenAI 兼容协议（DeepSeek、Qwen、Kimi、vLLM 通用）
```

## 启动

```bash
cd kernel
python -m venv .venv
.venv/bin/pip install -e .          # Windows: .venv\Scripts\pip install -e .
.venv/bin/devagent-acp              # 从 stdin 读 JSON-RPC，往 stdout 写
```

通常不用手动跑 —— 仓库根的 `start.js` 会检查并安装好依赖，外壳在需要时按需拉起。

## 配置

内核不读配置文件，全部参数从 `chat/stream` 请求里传进来（key、baseUrl、模型、工作区），
或用环境变量兜底：

| 变量 | 作用 |
|---|---|
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | 模型接入 |
| `NOVA_POST_EDIT=0` | 关闭编辑后校验 |
| `DEVAGENT_HOME` | 会话与记忆落盘目录（默认 `~/.hermes`，保留兼容） |

## 裁剪说明

本目录是从 devagent 裁剪而来，保留了从 ACP 入口静态可达的模块，删掉了：

| 删除项 | 理由 |
|---|---|
| `tui/`、`web/` | 自带界面，外壳已经有更完整的 10 个视图 |
| `core/gateway/` | 与外壳的 node-service + agent-node 是同一套功能 |
| `plugins/`、`core/lsp/` | 内置插件从未被加载 |
| 除 openai 外的 6 个 provider | ACP 只走 OpenAI 兼容协议，其余是死代码 |
| `core/worktree_manager.py` | 与 `code_agent/worktree_manager.py` 重复，后者是验证过的那份 |
| `personality` / `methodology` / `c2rust` / `specialties` | Hermes 遗留与 Rust 迁移专用，与编码助手无关 |

裁剪后 67 个模块 / 约 1.9 万行（原 122 个 / 4 万行）。

## 协议

方法与事件定义见仓库根 `protocol/`。改动协议必须同时改两边，否则外壳会收不到事件。
