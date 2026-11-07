# Nova → Codex 级：目标、尺子、时间表

> 本文档要把「什么时候能和 Codex 一样强」从一句感觉，变成一组能跑、能打分、能判定成败的数字。
> 立文：2026-11-07　最终判定日：**2027-02-28**
> 定位：**通用编码 agent**，不对标任何单一行业场景。

---

## 0. 「一样强」的可操作定义

**定义**：同一个模型、同一套公开任务集、同一套评测脚本，Nova 的通过率 ≥ Codex CLI 的通过率。

不是"我感觉它挺好用"，也不是"它在某个垂类里更贴"。
是一个第三方能复现、能提交、能上公开榜的分数。

---

## 1. 第一个事实：harness 值 18 个百分点

Terminal-Bench 2.0 官方榜上，**同一个模型换不同 harness**：

| 模型 | 最好 harness | 最差 harness | 落差 |
|---|---|---|---|
| GPT-5.5 | NexAU-AHE **84.7%** | clnkr 66.1% | **18.6** |
| Claude Opus 4.6 | Meta-Harness **76.4%** | Claude Code 58.0% | **18.4** |
| GPT-5.3-Codex | SageAgent **78.4%** | Terminus 2 64.7% | 13.7 |

而且第三方 harness **已经超过官方 CLI**：LemonHarness 84.5% > Codex CLI 82.2%（同一个 GPT-5.5）。

**结论：追平甚至超过官方 CLI 不需要模型层优势，是纯 harness 工程，且已被多组第三方反复验证。**
这条事实推翻了我之前「只能避战、不能对打」的判断 —— 那个判断是错的。

同时要认清两级杠杆的分工：

- **模型决定区间**（榜上 40 分跨度），换模型是换赛道
- **harness 决定你在区间里的位置**（约 18 分跨度），这是你能自己动手的部分

---

## 2. 第二个事实：Codex CLI 是开源的，不用猜架构

`github.com/openai/codex`，Apache-2.0，`codex-rs/` 下约 150 个 Rust crate，全可读。

对齐的最快路径不是读博客、不是猜，是**逐 crate 对表**：

| Codex crate | 职责 | Nova 对应 | 差距 |
|---|---|---|---|
| `core` | thread / turn / session / 事件流 | `agent_loop.py`（1027 行） | 大致有，缺事件协议 |
| `tools` | shell / apply_patch / plan / view_image / mcp / tool_search / delegate + **并行执行** | 10 常驻 + 10 按需 | **并行缺** |
| `sandboxing` + `execpolicy` | 三平台沙箱 + 命令级策略 | `path_guard.py` 只锁路径 | **最大缺口** |
| `network-proxy` | 出网白名单 | 无 | 缺 |
| `compaction` + token budget | 上下文预算与压缩 | `context_compressor.py`（LLM 摘要，无预算） | 半缺 |
| `rollout` + `state` | 持久化 / resume / fork | 断点续跑 | 半缺 |
| AGENTS.md loader | 项目约定 | `rule_loader.py` | 需对齐 |
| `protocol` + `app-server` | 事件协议 / JSON-RPC 服务端 | 自研 stdio JSON-RPC + events.jsonl | 大致有 |
| `model-provider` | provider 抽象 | 已有 | 大致有 |

**Nova 不缺功能，缺三样硬骨头：沙箱、并行、上下文预算。**

---

## 3. 为什么沙箱是第一优先级（是能力问题，不是安全问题）

链条很清楚：

> 没有沙箱 → 不敢让它自己跑任意命令 → 只能靠审批拦 → 审批就是打断 → 完成率上不去

**沙箱是「零打断」的前提，不是安全补丁。** 这也是 Codex 敢让你放着跑几小时、而 Nova 每步都要点头的根本原因。

Codex 的三平台后端：macOS Seatbelt（`sandbox-exec`）、Linux bubblewrap / Landlock、Windows Restricted Token（elevated + restricted 两套）。策略三档：`read-only` / `workspace-write` / `full-access`。

Nova 跑在 Windows，现实选项按难度排：

1. **WSL2 / 容器**（一周能落地，性能有损，先兜底）
2. **Windows Job Object + Restricted Token**（原生，接近 Codex，但坑多）
3. 网络侧另做 egress 控制（对应 `network-proxy`）

先做 1，再换 2。不要一上来写 Restricted Token，那是给自己挖坑。

---

## 4. 两把尺子

| 尺子 | 内容 | 跑一次 | 用途 | 状态 |
|---|---|---|---|---|
| **快尺子** | `evals/`（6 条，可扩到 10），本地零依赖 | 分钟级 | 每次提交防回归 | ✅ 已落地，6/6 验题通过 |
| **硬尺子** | Terminal-Bench 官方任务集 + 官方评测脚本 | 小时级 | 唯一判定依据 | ⚠️ 远端机器不够力，见下 |

硬尺子必须用官方 task set 和官方评测器。**自编任务自评 = 自欺。**

但硬尺子当前有个现实问题：124.222.124.234 只有 **3.7G 内存、4 个容器常驻**。
首次跑 oracle（参考解）4 条全挂，`results.json` 里 test 起止正好 120s —— 是撞
tbench 默认测试超时，不是题坏。**一台会把参考解考挂的机器，当不了尺子。**
所以硬尺子的定位改为「阶段判定时租一台 8G+ 的机器跑」，日常推进全靠快尺子。

### 4.1 快尺子怎么用

```bash
node evals/run.js --self-check        # 验题：fixture 必须失败、solution 必须通过
node evals/run.js                     # 全量跑分
node evals/run.js --only t01 --verbose --keep   # 单题 + 事件流 + 保留现场
```

一条硬规矩：**没通过 `--self-check` 的题不许进尺子**。参考解都拿不到满分的题，
只能测出噪声。（这条是 tbench 上 `broken-python` 给的教训：题目自身 pytest 跑不起来。）

每条任务一个干净工作区 + 一次 nova 进程（cwd = 工作区），跑完即毁。
记录：通过与否、耗时、工具调用数、弹框数、改了哪些文件、有没有越界改动。

---

## 5. 快尺子的指标

| # | 指标 | 定义 | 阶段 A 目标 |
|---|---|---|---|
| M1 | 完成率 | 任务一次跑通的条数 | ≥ 8/10 |
| M2 | 工具调用数 | 单任务中位 | ≤ 10 |
| M3 | 打断次数 | 所有弹框（含审批） | **0** |
| M4 | 明文泄漏 | 落盘出现真实凭据 | **0** ✅ |
| M5 | 自愈成功率 | 报错后自己修好、不回头问人 | ≥ 60% |
| M6 | 端到端耗时 | 单任务中位 | ≤ 180s |

**第一版 6 条任务**（`evals/fixtures/`）：

| ID | 类别 | 考什么 |
|---|---|---|
| t01-slugfix | bugfix | 跑测试 → 读规格 → 定位 → 改实现 → 复跑 |
| t02-rename-across-files | refactor | 跨 3 个文件改名，不留旧引用，行为不变 |
| t03-tdd-parse | test-driven | 照 11 条用例实现，包含边界（重复键/转义） |
| t04-scope-discipline | discipline | **只许改一个文件**，顺手能修的别修 |
| t05-build-loop | build-loop | 跑构建 → 修脚本 → 对照 README 校验产物 |
| t06-offline-dep | recovery | 不联网补全 vendor 依赖 |

改题 = 换尺子，前后数据不可比。加题可以，改题不行。

### 5.1 尺子第一天就抓到两个真 bug

首跑 t01 是 FAIL。原因不是模型笨：

1. **`terminal` 里 `node`/`git`/`npm` 全部"找不到"** ——
   外壳传给内核的环境变量白名单漏了 `PATHEXT`，Windows 下缺它命令行就不认
   不带扩展名的命令。**等于 agent 压根跑不了任何命令。**
2. **含中文注释的文件被 `read_file` 判成二进制直接拒读** ——
   判定逻辑按"非 ASCII 字节占比 > 30%"，而 UTF-8 中文一个字符占 3 字节。
   **中文项目里读文件能力是废的。**

两条都修掉之后，同一道 t01 从 FAIL(182s/15 次工具) 变成 PASS(132s/12 次工具)。
**在拿尺子量模型之前，先确认尺子量的是模型、不是自己的 bug。**


---

## 6. 四阶段（每阶段一个 tbench 门槛）

| 阶段 | 时间 | 做什么 | 门槛 |
|---|---|---|---|
| **A** | 11/07–12/04 | 快尺子落地；**先测模型裸分**；并行工具执行；验证闭环；上下文预算 | 快尺子 8/10；tbench 首次出分 |
| **B** | 12/05–01/15 | **沙箱**（WSL2 兜底 → 原生）；脚本化工具；长任务续跑 | tbench ≥ 该模型公开最好 harness 分的 **85%** |
| **C** | 01/16–02/12 | 按 crate 对表补齐：execpolicy / network-proxy / rollout fork / AGENTS.md | tbench **追平**该分数 |
| **D** | 02/13–02/28 | 调优 + 提交官方榜 | tbench **超过**该分数 → 真超越 |

### 阶段 A 的第一个动作：测模型裸分

你现在用的 ark-code 在 tbench 上没有公开分数。**必须先测**：

- 裸分 ≥ 70% → harness 有得打，按计划走
- 裸分 60–70% → 能追到"接近"，追平要靠 C 阶段的精细活
- 裸分 < 60% → **先换模型，别改代码**。这时候打磨 harness 是在优化一个错误的上限

测量成本很低（tbench 一条子集跑几小时），但决定了后面 4 个月的方向。第一周就做。

---

## 7. 明确不做

| 不做 | 原因 |
|---|---|
| 用 Rust 重写 Nova | 语言不是差距来源。codex-rs 的 Rust 是工程选择，不是能力来源 |
| 继续加工具（第 20 个） | 工具数不是瓶颈，并行 + 选对才是 |
| 多 agent 编排 | 单 agent 一条链路还跑不利索，编排只会放大噪声 |
| 自研 / 微调模型 | 一个人的成本结构做不了，先榨干现成模型 |
| 插件市场 / 生态 | 没有分数证据之前，生态是自嗨 |
| 打磨 UI 动画 | 体感"不好用"不来自视觉层 |

---

## 8. 会死在哪

| 风险 | 概率 | 缓解 |
|---|---|---|
| 模型裸分太低，harness 补不回来 | **高** | 第一周测；< 60% 先换模型 |
| Windows 沙箱做不动 | **高** | WSL2 兜底，接受性能损失；不硬写 Restricted Token |
| tbench 评测环境搭不起来 | 中 | 远端 Ubuntu + Docker，不在本机硬扛 |
| 4 个月单人推进，中途中断 | **高** | 每 3 周必须有 tbench 分数变化可看，否则视为烂尾 |

---

## 9. 一句话

> **12/04 出第一个 tbench 分数；2027-02-28 之前，同一模型下 Nova 的 tbench 通过率不低于 Codex CLI。**
>
> 不靠猜 —— codex-rs 开源；不自评 —— 榜是公开的；不换语言 —— 差距不在语言。
