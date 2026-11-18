# Nova 2.0 方案 · 可验证的长任务执行体（修订版 2）

日期：2026-11-18 · 判定日 2027-02-28（同一模型下 tbench 通过率 ≥ Codex CLI）

> **修订说明**：v1 只对 Jarvis 做了实测，Hermes / OpenClaw 两行是照抄旧文档。本版四家全部现场实测，
> 并纠正了 v1 的三处错误判断（见 §1 勘误）。**结论因此改变：新机制不是我们的机会，纪律和计量才是。**

---

## 0. 一句话

Hermes / OpenClaw / Jarvis 已经把「上下文调度、技能生命周期、代码索引、验证器、多渠道、桌面控制」全部做过一遍。
我们比不了"有没有"。**唯一没被占的位置是：把长任务通过率变成开发的阻塞项。**
所以 Nova 2.0 不做新机制，做**移植 + 强制化 + 计量**。

---

## 1. 勘误（v1 说错的）

| v1 的说法 | 实测事实 | 证据 |
|---|---|---|
| "三家验证全靠自觉" | **错**。Hermes 有 55 个文件涉及自动跑测试/构建 | `grep -rli "run_tests\|run_build\|build_validat" hermes` → 55 |
| "L2 上下文调度是三家都没做" | **错**。Hermes 的 Curator 已在做：使用遥测 + `active→stale→archived` 生命周期 + pinned 豁免 + 原子写 + 跨进程锁 | `hermes/tools/skill_usage.py`（787 行，文件头注释即写明生命周期） |
| "真机桌面是 Nova 独有" | **错**。Hermes 266 个文件、OpenClaw 754 个文件涉及 screenshot/桌面控制 | `grep -rl "pyautogui\|screenshot"` |
| "Jarvis 没有成本/缓存意识"（v1 隐含） | **未验证，撤回**。Jarvis 源码 git 协议走不通，只核到 `jarvis_platform/openai.py`，其中无 cache 字段 | 该文件 39,241 字节，grep `cache` 无命中 |
| "我们搬 Jarvis 的规则按需加载就是改进" | **不算改进**。Hermes 的 Curator 比它更完整，我们抄哪家都只是追平 | 同上 |

唯一站得住的差异：**符号图只有 Jarvis 有**（Hermes 1 个文件、OpenClaw 0 个），但它要 agent 主动查。

---

## 2. 四家实测规模（2026-11-18，本机可复跑）

| | Hermes | OpenClaw | Jarvis | **Nova** |
|---|---|---|---|---|
| 主源码 LOC | **1,127,576** Py（不含 tests） | **6,889,143** TS（src+packages） | **158,181** Py | **29,755**（kernel 22,320 + shell 7,435） |
| 含测试总 LOC | 4,086,336 | 12,005,163 | — | 29,755 |
| 工具 | 313 个 `tools/*.py` | 按域拆（src 下） | 43 个工具模块 | **26** 个 Tool 类（核心 11 按需加载） |
| 渠道 | 26 个 platform 插件 | **132** 个 channel 目录 | 无 | 1（微信）+ 网页 |
| 测试 | 8,267 文件 / **53,369** test 函数 | 22,149 测试文件 / 90,636 用例 | 1,064 用例（README 自述） | 468 例（kernel 226 + shell 242） |
| 评测 | `evals/` 79 文件 | `qa/maturity-scores.yaml` | — | `evals/` 10 题（**已 100% 饱和**） |
| 上下文工程 | skills 治理 3,801 行 + index-cache | `src/context-engine` **5,758** 行 | rules_index + load_rule | 无（直接全塞） |
| 代码索引 | 1 文件 | 0 | **SQLite 符号图** | regex 解析 616 行 |
| 缓存/成本意识 | 147 文件 | 109 文件 | 未验证（源码未取到） | 有账本（每轮报命中率） |

复跑命令：

```bash
find hermes -type d -name tests -prune -o -type f -name "*.py" -print0 | xargs -0 cat | wc -l
find openclaw/src openclaw/packages -type d -name node_modules -prune -o \
     -type f \( -name "*.ts" -o -name "*.tsx" \) -print0 | xargs -0 cat | wc -l
grep -rl "pyautogui\|screenshot" --include=*.py hermes | wc -l
```

---

## 3. 现状硬数字（我们自己的）

| 项 | 值 | 复跑方式 |
|---|---|---|
| 快尺子 | **10/10 · 100%**（792.6s，122 次工具调用），改造前后都是 100% | `evals/baselines/*.json` |
| 单请求固定前缀 | **20,547 字符** | 见 §7 附录 |
| ├ 工具契约（核心 11） | 9,950 | `PromptBuilder.build_openai_tool_schemas` |
| ├ 稳定系统提示 | 2,944 | `build_parts()['stable']` |
| └ 技能全文 | **7,653（37%）** | `SkillManager().get_active_content()` |

**尺子饱和 = 一切改动的效果不可测。** 这是唯一必须先解决的事。

---

## 4. 谁做过什么（四家）

| 能力 | Hermes | OpenClaw | Jarvis | Nova 现状 | **我们的做法** |
|---|---|---|---|---|---|
| 技能/上下文档位 | 已做（Curator，787 行） | 已做（context-engine，5,758 行） | 已做（rules_index） | 全塞 7,653 字符 | **移植 Hermes 生命周期语义 + 把"未加载即引用"判为错误** |
| 代码符号索引 | 1 文件 | 无 | **SQLite 全仓图** | regex 616 行 | **增量 + post_edit 自动触发 + 输出待跑测试** |
| 验证器 | 有（55 文件） | 弱（3 文件） | build_validator | 事后对账 146 行 | **唯一改动：闸门阻塞 + 计入评分** |
| 谎报检测 | 相关 141 文件 | 相关 243 文件 | 无 | `completion-gate.js` 146 行 | **列入评分指标 `lie`，不许清零就完事** |
| 桌面控制 | 266 文件 | 754 文件 | 弱 | 截图+控件 | 不投入（已非差异点） |
| 渠道 | 26 | 132 | 无 | 2 | 不投入 |
| 评测 | 79 文件 evals | maturity-scores | 1064 CI | 10 题饱和 | **换成 20 条长任务 + 设为提交门禁** |

结论：**除"符号图自动触发"和"闸门阻塞"两点，其余我们都在追平而非领先。**

---

## 5. 方案：一尺 + 两处强制 + 一条纪律

### L0 · 尺子（先做）
- 20 条长任务：15 条 terminal-bench 原题（不改）+ 5 条自建（≥20 步、跨 ≥3 文件、含 1 个回归陷阱）。
- 三个指标：`pass`、`lie`（声称与事实矛盾次数）、`steps` + `tok`。
- 验收门：同配置连跑两次分差 ≤1 条；单轮 ≤30 分钟。

### F1 · 闸门强制（唯一能立刻拉通过率的）
- 编辑后自动探测测试/构建命令（`package.json` scripts / `pytest` / `Makefile` / `Cargo.toml` / `go.mod`）。
- 红灯回灌自愈 ≤3 轮；仍红则**禁止**在回复里出现"已完成/通过"。
- `completion-gate.js` 从提示升级为**阻塞**：矛盾时回复带红标，并计入 `lie`。
- 验收：`lie` = 0；自愈成功 ≥60%；通过率比 A 轮 +10pp。

### F2 · 符号图自动触发（唯一真差异点）
- 增量索引：只索引进过任务的文件 + 一度依赖，键 `(path, mtime, sha1)`。
- `post_edit` 钩子自动触发，工具只做查询。
- 产出：改一个符号 → 受影响文件 + **该跑的测试命令**，交给 F1。
- 验收：`steps` 中位 -20%；跨文件漏检 0（抽检 10 例）。

### D1 · 计量纪律（原创部分，也是最难被抄的）
- 提交前跑长任务集：**通过率不升或下降 → 拒绝提交**，不允许"先合了再说"。
- 每轮回复附 `pass / lie / steps / tok / 缓存命中`，数字从 `data/events.jsonl` 与 `evals/` 真值算，不许手写。
- 技能改按需加载后，**「未 load 却在回答中当已知规则引用」判为一次违规**，计入 `lie`。
- 这一条三家都没有：它们的 CI 测的是自己的代码，我们测的是**任务是否真被完成**。

---

## 6. 排期（严格串行）

| 战 | 内容 | 工期 | 通过门 | 不做会怎样 |
|---|---|---|---|---|
| A | L0 长任务尺子 | 1 周 | 两次分差 ≤1 | 后面所有改动都无法证伪 |
| B | F1 闸门强制 + 自愈 | 2 周 | lie=0、自愈 ≥60%、+10pp | 通过率靠运气 |
| C | 技能按需加载（移植 Curator 语义） | 1 周 | 前缀 -33%、tok -25%、通过率不降 | 每轮多烧 6.8k 字符 |
| D | F2 增量符号图 | 3 周 | steps -20%、漏检 0 | 跨文件靠猜 |
| E | D1 计量纪律固化 | 持续 | 连续 4 周数字只升不降 | 无复利 |

规则：任一战三周数字不动 → 砍范围，不顺延。

---

## 7. 第一条切片：已做完（2026-11-18）

技能注入从"全文"改为"索引 + 按需加载"，实测：

| | 旧（全文） | 新（索引） | 变化 |
|---|---|---|---|
| 系统提示里的技能段 | 7,653 字符 | **660 字符** | -91% |
| 工具契约（含新增 `load_skill` 408 字符） | 9,253 | 9,661 | +408 |
| 单请求固定前缀 | **20,214** | **13,629** | **-6,585（-32.6%）** |

改动：
- `core/skills.py`：新增 `get_index_content()` / `get_skill_content(name)` / `record_usage()`（遥测写
  `~/.nova/skill_usage.json`，原子替换，失败只记 debug 日志）。
- `tools/skill_tool.py`：新工具 `load_skill`，`name="*"` 列出全部技能及 load 次数。
- `core/acp_server.py`：默认注入索引；`NOVA_SKILLS_FULL=1` 回退全文，`NOVA_SKILLS_INJECT=0` 关闭。
- 测试：`kernel/tests/test_skills_inject.py` 11 例全过（新增 6 例，含"索引不得夹带正文""默认必须是索引"）。

内核全量 232 例：230 通过，2 例失败（`retrieval_cjk` 缺 scikit-learn、`workspace_guard` 既有问题）。

**没做的**：实际跑一轮长任务验证"通过率不降"——尺子还没换（A 战未做），所以现在只能说省了 6.6k 字符，
不能说"没变差"。

---

## 附录：复跑命令

```bash
# 前缀构成
kernel/.venv/bin/python - <<'PY'
import sys; sys.path.insert(0,'kernel')
from nova_kernel.core.prompt_builder import PromptBuilder, AgentConfig, MemoryManager
from nova_kernel.core.skills import SkillManager
b=PromptBuilder(MemoryManager(),AgentConfig()); sk=SkillManager().get_active_content()
p0=b.build_parts(tools=[],skills=None); p1=b.build_parts(tools=[],skills=sk)
print('skills', len(sk), 'delta', sum(map(len,p1.values()))-sum(map(len,p0.values())))
PY

# 尺子
node evals/run.js --all
```
