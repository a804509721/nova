# Nova — 自托管编码 Agent 工作台

> 当前版本 **0.2.0**：单执行器模式（所有任务交给自带 Nova 内核）+ v7「深蓝精密」界面。

Nova 是部署在自己电脑/服务器上的 AI 工作台：手机或浏览器里连任意大模型，指挥编码 Agent 真正干活——跑代码、改文件、执行命令、提交 Git。

核心设计是 **Node 外壳 + 自研 Python 内核** 双进程架构：外壳负责界面、会话、模型路由和审批交互；内核负责 Agent 循环、工具执行、自愈与记忆。两者之间只有一份 stdio JSON-RPC 2.0 契约。

```
浏览器 / 手机
   │  WebSocket + HTTP (默认端口 53888，绑 127.0.0.1)
┌──┴───────────────────────────────────────────┐
│  Node 外壳 (apps/shell)                       │
│  · Web UI（对话/设置/技能/MCP/终端/任务）      │
│  · 模型路由：聊天模型 / Agent 模型分组         │
│  · 多渠道容灾（双 key 自动切换）               │
│  · 审批流、看门狗、会话存储、插件系统          │
│  · REST / WS 统一令牌鉴权 + 跨站白名单         │
│                                              │
│  ┌── adapters ─────────────────────────┐     │
│  │ nova-kernel.adapter → 下方 Python 内核 │     │
│  │ codex/hermes/dsh/node（单执行器下停用）│     │
│  └──────────┬──────────────────────────┘     │
└─────────────┼────────────────────────────────┘
              │ stdin/stdout 一行一条 JSON
              │ (JSON-RPC 2.0，见 protocol/)
┌─────────────┴────────────────────────────────┐
│  Python 内核 (kernel/nova_kernel)                │
│  · agent_loop：模型↔工具迭代循环              │
│  · 工具：文件/Shell/Git/Web/子Agent/代码分析  │
│  · 文件工具统一走工作区边界校验                │
│  · SOUL：语义记忆 + 经验检索 + 规则注入       │
│  · 自愈（self_healer）+ 上下文压缩 + 成本统计 │
│  · 审批回调 + 危险命令拦截                    │
└──────────────────────────────────────────────┘
```

## 目录结构

```
nova/
├── start.js                 # 一键启动：环境自检 → 内核依赖 → 起壳
├── start-nova.bat           # Windows 标准启动（含 NO_PROXY 等环境变量）
├── protocol/                # 外壳↔内核唯一契约（请求 / 通知 / 反向请求）
│   ├── README.md
│   └── events.json
├── apps/shell/              # Node 外壳
│   ├── src/
│   │   ├── index.js         # 服务入口：HTTP + WebSocket + 内核生命周期
│   │   ├── agent-service.js # agent 任务调度、审批、看门狗、改动摘要
│   │   ├── models-service.js# 模型配置加载 + fs.watch 热加载 + 密钥打码
│   │   ├── llm.js           # OpenAI 兼容聊天通道（多渠道容灾/重试）
│   │   ├── http-routes.js   # REST API（统一鉴权 / CORS 白名单）
│   │   ├── ws-handler.js    # WebSocket 消息分发
│   │   ├── agents/          # agent 适配器（nova-kernel / codex / hermes / dsh / node）
│   │   ├── plugin-loader.js # 插件加载器
│   │   └── terminal-service.js / tts-service.js / skill-service.js / node-service.js
│   ├── plugins/             # 内置插件：cron（定时）/ longrun（长跑）/ tasks / proxies
│   ├── agent-node/          # 远程节点代理（把别的机器挂成 agent 节点）
│   ├── web/                 # 前端（原生 ES Module，无构建、无框架）
│   │   ├── css/v5.css       # **当前权威层：v7「深蓝精密」视觉（视觉改动只改这里）**
│   │   ├── css/tokens.css   # 设计令牌：颜色/间距/字号/圆角/阴影
│   │   ├── css/modern.css   # 组件外观（配套 tokens）
│   │   ├── css/app.css      # 基础组件层（历史）
│   │   ├── css/desktop.css  # 桌面布局与响应式（历史）
│   │   ├── css/theme.css    # 结构与历史规则（颜色已被上层接管）
│   │   ├── preview.html     # 设计系统预览：不开 Nova 也能看整套组件
│   │   ├── js/icons.js      # **图标唯一来源：icon(名) / toolIcon(工具名)，别再写 emoji**
│   │   └── js/views/        # 各视图模块（chat / conv / tasks / settings …）
│   │       └── settings/    # 设置子页，一页一个文件（新页请放这里）
│   ├── store.js             # 会话/通知/任务落盘（原子写 + 损坏备份）
│   ├── server.js            # 独立部署入口（Docker）
│   ├── models.json          # 本地模型配置（不入库，见下）
│   └── DEPLOY.md            # Linux/Docker 部署文档
├── kernel/                  # Python 内核
│   └── nova_kernel/         # 包名 nova_kernel（入口 nova-acp = core.acp_server:main）
│       ├── core/            # agent_loop / acp_server(协议) / prompt_builder /
│       │                    # self_healer / context_compressor / cost_tracker /
│       │                    # memory_manager / identity(SOUL/USER) / checkpoint /
│       │                    # semantic_memory / experience_engine / rules_manager /
│       │                    # sub_agent / task_reflection / post_edit
│       │                    # code_agent/ —— 只剩 build_validator + impact_analyzer
│       │                    # code_analyzer/ —— 符号表与依赖图（impact_analyzer 依赖）
│       ├── providers/       # openai_provider（OpenAI 兼容流式，含思维链分离）
│       ├── tools/           # file_tools / shell_tool / git_tool / web_tools /
│       │                    # screenshot / ui_action / checkpoint / memory(remember) /
│       │                    # sub_agent_tool / task_report / approval
│       │                    # path_guard.py —— 所有文件工具的工作区边界
│       │                    # _desktop.py —— PowerShell 桌面控制底层
│       └── skills/          # 内置技能包（唯一一套；旧的 kernel/skills 已删）
├── tests/                   # Node 回归测试（node:test）
├── kernel/tests/            # Python 回归测试（unittest，零第三方依赖）
├── workspace/               # Agent 默认工作区（不入库）
└── data/                    # 运行时数据：会话/通知/任务/记忆（不入库）
```

## 快速开始

要求：Node ≥ 18，Python 3（内核首次启动自动建 `kernel/.venv`）。

```bash
# Windows：双击 start-nova.bat（推荐，环境变量已配好）
# 或命令行：
node start.js              # 正常启动，自动开浏览器
node start.js --no-open    # 不开浏览器
node start.js --skip-kernel  # 只用 codex/hermes 等外部 agent 时跳过内核装依赖
```

启动后访问 `http://127.0.0.1:53888`。

### 配置模型（apps/shell/models.json）

首次启动会从 `models.example.json` 生成。每条模型可配置：

| 字段 | 说明 |
|---|---|
| `type` | `openai`（OpenAI 兼容聊天）/ `nova-kernel`（本仓库 Python 内核）/ `codex` / `hermes` / `dsh` / `node` |
| `canChat` / `canAgent` | 分别决定出现在聊天下拉还是 Agent 下拉 |
| `channels` | 多渠道数组，主渠道失败（限流/订阅失效/5xx/401/403）自动切下一个 |
| `costPerM` / `costPerMOut` | 每百万 token 成本，用于用量统计 |
| `group` | 界面分组（本地/云端/Agent/节点） |

> **两个必看约定（都真踩过）**
>
> 1. **必须有一条 `id` 叫 `nova-kernel` 的条目**。单执行器模式下内核按这个 id 找配置，
>    写错或缺失，发任何消息都报「Nova 内核未就绪，请到「模型与执行器」里检查配置」。
> 2. **`contextWindow` 必须与后端实际一致**。本地 llama.cpp 的 `-c` 会被 slot 数平分
>    （不写 `-np` 默认 4 槽，`-c 16384` 到手只剩 9216）；配大了 Nova 按大预算发请求，
>    后端直接 400 `exceed_context_size_error`。

支持任意 OpenAI 兼容端点：DeepSeek、火山方舟（coding 端点）、MiniMax、Ollama 本地模型等。

**模型配置支持热加载**：`models.json` 被 fs.watch 监听（300ms 防抖），改完保存即生效，不用重启。设置页返回的密钥一律打码，保存时打码值会还原为内存中的真实 key，不会被覆盖。

### 模型侧约定

- 火山方舟 coding 端点（`/api/coding`、`ark-code-*`）强制 `temperature=1`，其他端点走默认参数——内核 provider 已按 baseUrl 自动适配。
- 网络代理环境下，`api.deepseek.com`、`ark.cn-beijing.volces.com`、`.volces.com` 必须进 `NO_PROXY`（`start-nova.bat` 已内置），否则 LLM/npm/pip 请求会被代理拖死。

## 内核能力（kernel/nova_kernel）

- **Agent 循环**：模型输出 → 工具调用 → 结果回填 → 继续生成，支持最大迭代数与总 token 预算双限制。
- **工具集**：读/写/补丁文件、Shell（Windows 兼容后台模式）、Git、Web 抓取、截图与鼠标键盘（桌面操作）、代码分析与影响面评估、子 Agent 派生、任务报告（longrun 用）。
- **桌面与应用操作**：`screenshot` 截屏后**直接注入对话**（模型真的看得见界面，不是读文字描述）。`ui_action` 优先走 **UI Automation 控件级定位**——`find_controls` 按名字/类型列出按钮与输入框（含真实矩形），`click_control` / `set_control_value` 按**控件名**操作，不依赖坐标，应用改版或换分辨率都不受影响；控件树为空时（Electron 未开可访问性、提权窗口、沙箱限制）自动带诊断并退回窗口矩形 + 坐标点击。配合内置 `desktop-control` 技能，GUI 任务走「先看 → 定位 → 动一下 → 再看」的闭环。截图落在 `<workspace>/.nova/screenshots/`（已被 gitignore、且不进"本次改动"卡片）。目前只在 Windows 实现，POSIX 上明确报错而不是静默失败。控件枚举有超时，超时会**杀整棵进程树**——只杀父进程的话，UIA 的 COM 线程还持着 stdout 管道，读操作会永久阻塞（实测踩过一次 21 分钟挂死）。
- **工作区边界**：所有路径类工具经 `tools/path_guard.py` 校验，绝对路径、`..` 穿越、`~` 展开、符号链接逃逸都会被拒绝；确需操作工作区外路径时设 `NOVA_ALLOW_OUTSIDE_WORKSPACE=1`。
- **编辑后校验**：写文件成功后自动做语法校验，产出 `[校验]`/`[影响面]` 段回传外壳展示；语法错误模型会自己修。
- **SOUL 记忆体系**：语义记忆（semantic_memory）、相似经验检索（experience_engine，历史成功/失败任务带相似度注入提示词）、规则按任务匹配注入（rules_manager）。
- **自愈（self_healer）**：健康状态自诊断；无工具调用看门狗只对"任务中途只动嘴"提醒一次，纯问答不干扰；警告走内部上下文不进对话流。
- **思维链分离**：`reasoning_delta` 只累积回传 API 计费/统计，绝不混入用户可见正文。
- **审批**：三档拦截——工具声明 `approval_level`（`never`/`danger`/`always`）、外壳下发的危险关键词正则、以及内核 `approval.py` 的分级规则（含 Windows 破坏性操作，工具无关地扫 `command`/`script` 等参数字段）。默认 `danger` 模式：命中才弹窗，普通命令不打断。
- **执行闭环**：run 收尾时把「模型的声称」与「工作区的真相」对账——声称改了文件却零改动、声称测试通过却一次命令都没跑，直接判失败并落系统消息（`apps/shell/src/completion-gate.js`）。同一工具 + 同一参数连续失败 3 次触发熔断，终止本轮而不是让模型把同一条注定失败的命令重试到迭代上限（`kernel/nova_kernel/core/fail_fast.py`）。
- **快照与回滚**：run 里第一次要改工作区（write_file / patch_file / terminal / git）时，自动给工作区拍一份快照，落在 `<workspace>/.nova/checkpoints/`——内容寻址去重（同一内容只存一份）、跳过 `.git` / `node_modules` / `.venv` / `.nova`，保留最近 20 份。`rollback` **默认只预览**（报告会改哪些文件），`action=apply` 才真还原；删"快照之后新建的文件"要显式 `remove_created=true`。`NOVA_CHECKPOINT=0` 可关闭。**设置 → 快照**能看到列表、点「预览」看会改哪些文件（不写盘）、确认后「回滚」；同一套磁盘格式，界面与 `rollback` 工具等价。**这是"关掉审批"的配套**：不拦你，但一定退得回去。
- **跨会话记忆**：三个文件分工——`SOUL.md`（你是谁、语气与底线，**人写**）、`USER.md`（用户偏好，人和模型都能追加）、`AGENTS.md`（这个仓库的约定，随 git 走）。查找顺序是 `.nova/` 覆盖 `~/.nova/`，换项目可以换人格；两者都不存在时**不注入任何东西**（不造默认人设）。**设置 → 人设与记忆**可以直接编辑这两份文件（保存前自动 `.bak` 备份、限 8KB、原子写）。内核把它写进系统提示，外壳拼在每轮 prompt 之前——所以 codex / hermes / dsh / 远程节点 也带得上。`remember` 工具可以追加一条用户事实：只加不改、重复内容不重复记、超 8KB 从最旧的开始丢。
- **上下文压缩**：超过阈值自动压缩历史，保住长会话。

## 外壳能力（apps/shell）

- **单执行器（当前模式）**：所有任务只派给本仓库的 Python 内核。`apps/shell/src/models-service.js` 里 `ONLY_NOVA = true`、`ACTIVE_EXECUTOR = 'nova-kernel'`：**其余属于执行器类型的条目在运行时被强制 `canAgent:false, canChat:false`**（配置本身完整保留在 `models.json`，不删不改）。所以 `models.json` 里**必须恰好有一条 `id` 为 `nova-kernel` 的条目**，它决定内核用哪个后端模型；id 不同的内核条目（如 `huoshan-kernel`、`qwen38-unc`）会被降级成"不可派单"。缺这一条时，发任何消息都会报「Nova 内核未就绪」。想恢复多执行器：把 `ONLY_NOVA` 改成 `false`，配置文件一个字都不用动。
- **多执行器适配器（保留未启用）**：codex（会话 resume 真记忆）、hermes、DeepSeek Harness、远程节点（agent-node）。所有执行器统一走 `apps/shell/src/agents/exec.js` 起进程——**argv 直起，不经 shell**（旧实现用 `spawn('/bin/sh', ['-c', …])`，而 Windows 没有 `/bin/sh`，codex 与 hermes 两个通道在 Windows 上必然 ENOENT）。hermes 走 `chat --query-file --format stream-json`：prompt 落临时文件（中文/引号零转义），事件是结构化 JSONL，工具卡、失败原因与 token 用量都拿得到；codex 的沙箱配置改成 `-c key=value` 独立参数，不再需要 shell 剥引号。
- **审批模式**：默认 `danger`（命中危险规则才弹卡片确认；`all` = 全部确认，`none` = 全放行）。`config.js` 的 `dangerousKeywords` 是用户可改的词表，内核分级规则与它并行生效。
- **看门狗**：交互式任务 15 分钟无任何输出自动收尾并落系统消息；longrun/task 型任务有自己的轮次心跳，不受此管。
- **启动自愈**：服务重启后自动把遗留的 `running` 会话清扫为 `failed`，界面不再永远转圈。
- **交接式自重启**：`POST /api/shell/restart` → 落"⟳ 重启中"消息 → 生成 respawn.bat detached 拉新壳 → 新壳消费 `restart-pending.json` 后向原会话推"✅ 重启完成"。模型改配置后可让 Agent 自己触发（内核提示词已教，且禁止 taskkill 自杀式重启）。
- **插件**：
  - `cron` — 定时任务（对话内配置 cron 表达式）
  - `longrun` — 长跑模式：多轮任务带轮间心跳与 `task_report` 状态汇报
  - `tasks` — 任务队列
  - `proxies` — 代理节点管理
- **其他**：终端（Web SSH 风格）、TTS、技能/MCP 管理、任务改动 git diff 摘要（自动过滤 `.nova/` 内部状态文件）、通知中心、会话分支、事件流时间线、审批授权管理、模板编辑、项目重命名、集成自检、插件热重载。

## 外壳 ↔ 内核协议

两边改动必须先改 `protocol/README.md` + `events.json`，顺序：

1. 改 `protocol/events.json`（`requests` / `notifications` / `reverseRequests` 三段都要看）
2. 改内核 `kernel/nova_kernel/core/acp_server.py`
3. 改外壳 `apps/shell/src/agents/nova-kernel.adapter.js`
4. `node start.js --no-open` 真跑一次改文件任务，确认通知都到了

`chat/approvalRequest` 是**内核→外壳的反向请求**（带 id、要回 result），不是通知，别漏登记。方法与通知的完整定义见 [protocol/README.md](protocol/README.md)。

## 测试

```bash
npm run check   # JS 语法自检（覆盖所有改动过的外层入口）
npm test        # Node 回归测试 + Python 回归测试（逐文件跑，缺依赖会标「跳过」而不是判红）
npm run ci      # 本机 CI：语法 + Node/内核测试 + ruff + 评测尺子自检，任一红即非零退出
npm run eval:selfcheck  # 只验题（fixture 必失败 / solution 必通过），不需要模型
```

**为什么是逐文件跑**：`node --test` 和 `unittest discover` 都是"一个文件出错整轮判红"，
而"环境缺依赖"和"代码有 bug"是两件事。现在每个文件单独跑：通过 / 跳过（缺依赖 X）/
失败 三种结果分开报，**跳过不会被算成通过**。装完依赖（`npm run kernel:install`）
之后被跳过的文件会自动跑起来。

**受限环境也能验题**：评测校验脚本内部常要再起子进程，而沙箱会禁止管道。
`evals/lib/pipe-shim.js` 会在管道不可用时把子进程输出改走临时文件（正常环境完全不生效），
所以 `--self-check` 在受限环境里也能跑出真实结论。剩下的「需要双向管道」的题
（如 `t10` 客户端↔服务端按行收发 JSON）会明确标为**无法验证**，退出码 `2`。

**装了真实执行器之后怎么验**：见 [`docs/verification-checklist.md`](docs/verification-checklist.md)——
按「内核工具面 → 快照回滚 → 桌面工具 → hermes → codex → 远程节点 → CI/评测」逐项跑，
每项都写了期望输出与「不对时先看哪」。十分钟能覆盖全部无法用单测证明的部分。

- `tests/store.test.js`：会话持久化、原子写、JSON 损坏备份、工具调用幂等
- `kernel/tests/test_path_guard.py`：路径边界（穿越 / 绝对路径 / `~` / 符号链接 / 显式放行）

Python 测试只用标准库，不需要装 pytest。

## 设计系统（前端样式）

样式分**六层**，加载顺序就是优先级顺序（同权重下后者胜），**只允许往上加，不许回头改上层**：

| 层 | 文件 / 行数 | 职责 | 能不能动 |
|---|---|---|---|
| 1 | `css/app.css` · 932 | 基础组件、移动优先（最老一层） | 不再加新样式 |
| 2 | `css/desktop.css` · 204 | 桌面布局覆盖（含 id+class 选择器，权重偏高） | 不再加新样式 |
| 3 | `css/theme.css` · 1054 | 旧设计系统，颜色已被上层接管 | 不再加新样式 |
| 4 | `css/tokens.css` · 166 | 设计令牌真源 | 改颜色/间距/字号只改这里 |
| 5 | `css/modern.css` · 860 | 组件外观 | 用 token，不写裸色值 |
| 6 | **`css/v5.css` · 1357** | **当前权威层：v7「深蓝精密」+ v7.1 图标/细节** | **视觉改动只改这里** |

实际加载：`app → desktop → theme → hljs → xterm → tokens → modern → v5`。

三条硬规矩：

1. **视觉改动只改 `v5.css`**，不动 HTML / JS / 分层结构 / 断点 / 令牌名——
   v6 与 v7 两次换肤都只动这一个文件。
2. **不新增 class**：目标选择器复用既有 class（含 JS 动态生成的那些），
   否则就得连带改 JS，那是另一类改动。
3. **改了样式没生效，九成是被更高层压住或同层权重不够**。
   排查顺序：`v5.css → modern.css → theme.css → desktop.css → app.css`；
   窄屏还有 `#msgs` / `#convPanel` 这类 id 前缀造成的权重坑。

两条规矩的**唯一例外：图标**。图标不是样式而是内容，只能在 JS/HTML 里生成：

4. **所有图标从 `js/icons.js` 取**：`icon('copy')` / `toolIcon(工具名)`，
   第二个参数是附加 class。禁止再写 emoji（🔊 ⧉ ✕ ⚙ 📁 这类）——
   它们在不同系统字体下形态、基线、大小全不一样，深色主题下还会发白。
   `toolIcon()` 按内核工具名（`read_file` / `patch_file` / `terminal` / `web_fetch`…）
   映射到语义图标，并给出 `.tc-kind-read|write|run|net` 一类底色，改工具只需改映射表。
5. **新组件要图标时先查 `icons.js` 里有没有**，没有就加一条 path，
   不要就地写一段一次性 `<svg>`——内联 SVG 一旦散落在各视图里，
   线宽（统一 1.7）和尺寸（`.ix` 一节）就再也收不回来了。

**v7 的要点**（详见 [`docs/UI-V7.md`](docs/UI-V7.md)）：

- 一套色相贯穿——冷白画布 `#F1F5FB` → 深海军蓝侧栏 `#0D1B33` → 电光蓝，不再暖冷打架
- 层次只靠明度差，不靠纹理：卡片纯白 `#FFFFFF` 与画布整整差一档，方格底纹已删
- 圆角 2px → 6–9px（2px 像没做完，16px 又太像通用 SaaS）
- 唯一彩色是电光蓝，只给「可操作 / 当前 / 重点」；顶栏底部那条左起电蓝、向右淡出的
  1px 发丝线是全页唯一装饰线

**v7.1 加了什么**（v5.css 第 13 节 + `js/icons.js`）：

- 全站图标统一到 24 网格 / 1.7px 线宽的线性体系，`currentColor` 跟随主题；
  消息头按钮、工具卡、会话列表、设置菜单、运行提示条里的 emoji 与裸字符全部换掉
- 工具卡左侧多了**语义图标 + 四种底色**（读=蓝 / 写=绿 / 跑=橙 / 网络=紫），
  一眼分清这一步是在读文件还是在跑命令
- 首屏 / 空会话不再是「一片白 + 一行灰字」，改成徽标 + 定位语 + 四张可点的起点卡，
  点一下把提示词填进输入框（不直接发出去，用户还能改）
- 会话列表每行加了类型图标（气泡 / 群聊节点），运行中显示呼吸圆点

改完怎么看效果：打开 `apps/shell/web/preview.html`——同一套 CSS 渲染侧栏、对话、
工具卡、失败条、输入框、设置页、审批卡，右上角可切明暗。
**预览页对了线上基本就对了；预览页不对，线上一定不对。**

配色约束：两套主题的 token 键集必须完全一致（各 25 个颜色 token），
正文与次要文字对背景的对比度不低于 WCAG AA（4.5）。

## 常用运维

| 事项 | 说明 |
|---|---|
| 端口 | 默认 `53888`（`apps/shell/src/config.js` 的 `listenPort`） |
| 监听地址 | 默认 `127.0.0.1`；`LISTEN_HOST=0.0.0.0` 对外开放前务必配好令牌与来源白名单 |
| 日志 | 仓库根 `.run.log` |
| 运行时数据 | `data/`（会话、通知、任务、记忆），随启动自动创建 |
| 内核依赖 | `npm run kernel:install` 强制重装 `kernel/.venv` |
| 语法自检 | `npm run check` |
| 回归测试 | `npm test` |
| 自重启 | `curl -X POST http://127.0.0.1:53888/api/shell/restart -H "x-nova-token: <页面令牌>"` |
| 会话修复 | 删掉 `data/conversations.json` 里卡死条目，或重启服务（启动自愈会清 running 状态） |

## 安全说明

**默认配置**

- 服务只绑 `127.0.0.1`；`authToken` 每次启动随机生成并注入首页，REST `/api/*` 与 WebSocket 都校验它。
- **审批默认开启**：`defaultApprovals.mode = 'danger'`——命中内核分级规则（含 `Remove-Item -Recurse`、`rd /s`、`format`、`diskpart`、`Set-ExecutionPolicy`、`powershell -enc` 等 Windows 破坏性操作）或用户词表时弹卡片确认。`all` 更严，`none` 全放行（不建议）。`ssh_exec` 等工具声明 `approval_level=always`，无论参数如何都要点头。
- **完成度校验**：run 结束时若「声称已修改」但工作区零改动、或「声称测试通过」但本次未执行任何命令，该 run 判为失败并写系统消息，事件流记 `run.reject`。这不是正确性证明，只是拒绝接受无证据的完成声明。
- CORS 不再全开：无 `Origin` 或同源放行，跨站来源需写进 `NOVA_ALLOWED_ORIGINS`（逗号分隔）。
- 静态资源与首页本身不需要令牌；`/uploads/` 作为静态资源放行，请勿在其中放敏感内容。
- 对外 LLM 网关**默认关闭**。启用必须同时设 `GATEWAY_ENABLED=1` 和 `GATEWAY_TOKEN`，两者缺一不可用；网关令牌与网页令牌相互独立。
- `apps/shell/models.json`、`.env`、`data/`、`workspace/` 均**不入库**（见 `.gitignore`）。
- `~/.hermes/.env` 里的密钥只进内存密钥表，不注入 `process.env`，因此不会一路继承给内核及其 spawn 的 shell 命令。确实需要全局环境变量时设 `NOVA_LOAD_ENV_FILE=1`。
- 内核进程只继承 `KERNEL_ENV_KEYS` 白名单里的环境变量（`nova-kernel.adapter.js`）。
- 文件工具默认锁在工作区内（`NOVA_WORKSPACE` 由外壳按当前项目注入）；越界需显式 `NOVA_ALLOW_OUTSIDE_WORKSPACE=1`。
- **远程凭据不落在对话里**：`ssh_exec` 需要口令时自己向用户要一次（弹框带目标上下文），拿到后存进项目凭据钥匙串 `<workspace>/.nova/credentials.json`，明文用 Fernet 加密（主密钥在 `~/.nova/master.key`，与工作区分离），之后连同一个目标不再问。对话、事件流、工具参数里都只有目标名，没有口令。认证失败会当场作废该条凭据（否则就变成"永远连不上且不再问人"）。`.nova/` 已列入 `.gitignore`；要清空就删这个文件（删主密钥等于作废全部条目）。
- `ssh_exec` 的审批门槛是 **always**：出网 + 在别人机器上执行，不能靠"参数里没有危险词"放行。首次弹窗可点「本会话允许 / 永久允许」，之后不再打断。

**环境变量速查**

| 变量 | 默认 | 作用 |
|---|---|---|
| `LISTEN_HOST` | `127.0.0.1` | 监听地址 |
| `NOVA_TOKEN` | 随机 | 固定网页/接口令牌（不设则每次启动随机） |
| `NOVA_ALLOWED_ORIGINS` | 空 | 允许跨站调用的 Origin，逗号分隔 |
| `GATEWAY_ENABLED` | `0` | 设 `1` 才启用对外 LLM 网关 |
| `GATEWAY_TOKEN` | 空 | 网关独立令牌，启用时必填 |
| `NOVA_LOAD_ENV_FILE` | `0` | 设 `1` 才把 `.env` 注入 `process.env` |
| `NOVA_ALLOW_OUTSIDE_WORKSPACE` | `0` | 设 `1` 放开内核文件工具的路径边界 |
| `NOVA_LANG_DIAG` | `1` | 设 `0` 关闭内核编辑后的语言级诊断（ruff / tsc） |
| `NOVA_DATA_DIR` | 仓库 `data/` | 运行时数据目录 |

**待处理项**

- ⚠️ 历史遗留：早期版本曾把含真实 key 的 `models.json.bak` 提交进仓库（提交 `94b1649`，现已移出跟踪并补 `.gitignore`）。Git 历史对象仍在，请在服务商处**吊销并更换对应 API key**；若要把仓库转公开或分享给别人，先清理历史（例：`git filter-repo --path apps/shell/models.json.bak --invert-paths` 后强推，会改写全部 commit，需所有克隆方重新克隆）。
- ⚠️ 同类问题第二处：`backups/`（运行期自动备份）曾原样带进 `apps/shell/models.json`（含明文 key）与 `sessions.db`（真实对话）。现已加 `.gitignore` 并从索引移除，**但历史提交里仍能翻到**，处理方式同上：轮换 key + `git filter-repo --path backups --invert-paths`。根因是备份逻辑复制的是"已忽略文件"的物理副本，绕过 `.gitignore`——备份目录一律不许入库。
- `nova` 的 remote URL 内嵌过账号凭据，建议改成干净 URL + credential helper（`~/.git-credentials` 已按域名存有令牌，改完即可正常拉取）。

## License

MIT（见根目录 [`LICENSE`](LICENSE)）。`kernel/` 内含衍生自 [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) 的代码，其上游版权声明按要求保留在 [`kernel/LICENSE`](kernel/LICENSE)；两者关系见 [`NOTICE.md`](NOTICE.md)。


---

## 本轮改造：真实数据底座（2026-11-04）

界面上所有数字都改成从后端取真值，不再按 DOM 或字符数推算。

### 底座

| 模块 | 作用 |
|---|---|
| `apps/shell/src/event-bus.js` | append-only `data/events.jsonl`，消息 / 工具 / 状态 / 审批 / 用量统一入账 |
| `apps/shell/store-v2.js` | 统一会话访问层：内核 sessionId 落盘、fork / export、insights 聚合、时间线 |
| `apps/shell/src/command-registry.js` | 命令面板的后端动作注册表（9 个可搜索动作） |
| `apps/shell/src/integrations.js` | 外部依赖配置，未配置时明确返回 `configured:false` |
| `apps/shell/src/mcp-client.js` | 真连 MCP stdio 服务：initialize → tools/list → 启停 |
| `scripts/migrate-conversations.js` | 旧会话零丢失迁移 + 事件流回填（`npm run migrate`） |

`store.js` 的所有写操作自动入账；内核 `streamDone` 的真实 usage 经适配器写入事件流，
纯对话（`chat` 分支）的 provider usage 同样入账，`/api/insights` 聚合后驱动上下文用量环。
没有真实 usage 或没配 `contextWindow` 时显示「—」；provider 未回 usage 的兜底推算单独计为
`estimatedCalls`，不计入真实用量。

### 路径边界

`apps/shell/src/path-guard.js` 统一裁决项目内路径：`~` 不做家目录展开直接拒绝，
含 NUL 的路径拒绝，`resolve` 后必须仍在项目根内，已存在的最近祖先做 `realpath` 比较防符号链接逃逸。
`/api/files/*` 与 `/api/raw` 全部走它，回归见 `tests/path-guard.test.js`。

### 主要新端点

`/api/insights` · `/api/events` · `/api/commands` · `/api/commands/run` ·
`/api/conversations/:id/fork` · `/api/conversations/:id/export` ·
`/api/integrations` · `/api/integrations/check` · `/api/mcp/probe` ·
`/api/mcp/:name/enabled` · `/api/files/write`（PUT） · `/api/approval-grants` · `/api/plugins/reload`

### 协议

`protocol/events.json` 补登 `session/fork` / `session/export` / `session/info` /
`usage/summary`，通知补 `at` / `status`，新增 `eventStream` 与 `usageShape` 段；
`kernel/nova_kernel/core/acp_server.py` 实现对应 handler。

### 交互

命令面板（Ctrl/Cmd+K）合并后端动作；审批弹窗支持「仅本次 / 本会话 / 永久」三档并写审计；
文件页可编辑保存；MCP 页可探测连通性、列出工具、启停；应用中心显示真实配置状态。

### 配置与部署

端口、监听地址、数据目录、工作区、外部服务地址全部走环境变量，清单见 `.env.example`，
说明见 `apps/shell/DEPLOY.md`。`npm run check` 覆盖全量 JS，`npm test` 自动寻找可用 Python。

### 明确未做

认证 / 多用户 / 用户归属字段（事件 `actor` 恒为 `system`）、Docker 镜像与安装器、
**在一台干净机器上从零部署的验证**。部署项验收表标注「未做干净环境验证」。
