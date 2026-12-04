# S1 笔记：主循环状态机（jarvis_agent/run_loop.py 908 行）

> 读于 2026-12-04 · 对应 G3-S1 · 对象：`/home/ubuntu/refs/jarvis/src/jarvis/jarvis_agent/run_loop.py`
> 对照物：`kernel/nova_kernel/core/agent_loop.py`（1916 行）

---

## 问题一：一轮对话里它分了几个显式状态？

**分两层，六个数得出来 —— 但大头不在枚举里。**

### 第一层：AgentStatus（进程/UI 视角，`jarvis.py:58`）

| 状态 | 含义 |
|---|---|
| `RUNNING` | 在跑 / 空闲等命令（默认） |
| `WAITING_MULTI` | 等用户多行输入（贴代码） |
| `WAITING_SINGLE` | 等用户单行确认（是/否） |

`AgentStateManager` 带 `threading.Lock`，外部（UI、另一个线程）随时能查。

### 第二层：LoopAction（单轮裁决视角，`__init__.py:340`）

| 动作 | 含义 |
|---|---|
| `SKIP_TURN` | 本轮作废，丢掉重来 |
| `CONTINUE` | 继续下一轮 |
| `COMPLETE` | 收工 |

### 结论：它不是状态机，是「阶段流水线 + 动作裁决」

`run()` 是 `while True` 串起一串 handler，每个 handler 用返回值表达下一步：
`(should_continue, result)` 元组，或者 `LoopAction` 枚举。没有 `state = X` 的转移表。

单轮实际顺序（带行号，这才是可用的地图）：

```
while True:                                     # 624
  1  status_manager.set_running()                # 635
  2  每 N 轮注入一次工具用法提醒                  # 638
  3  刷新 input handler 标志                     # 649
  4  check_and_compress_context()  ← 调模型之前   # 660 ★
  5  _call_model(prompt, True, run_input_handlers)# 667
       └ KeyboardInterrupt → 取补充输入，下轮先跑 handler # 670
  6  打印（先滤掉 <TOOL_CALL> 标签）              # 684
  7  _handle_summary()  → should_continue?       # 698
  8  _handle_run_interrupt() → LoopAction        # 705
       ├ SKIP_TURN → continue                    # 711
       └ 非枚举结果 → return（终结）              # 716
  9  _handle_tool_calls() → (should_return, result, safe_tool_prompt) # 719
 10  _check_auto_complete() → (should_continue, result) # 731
 11  _track_no_tool_call() → 连续 2 轮无工具调用就用 LLM 修 # 740
```

★ 第 4 步是关键差异，见下面差异清单第 5 条。

---

## 问题二：nova 缺哪几个状态（差异清单，6 条）

| # | 缺什么 | jarvis 怎么做 | nova 现状 | 代价 |
|---|---|---|---|---|
| 1 | **「我在等你」不是状态** | `WAITING_MULTI` / `WAITING_SINGLE` 带锁可查 | `AgentState` 只有 IDLE/THINKING/EXECUTING/ERROR/DONE，全是"我在干什么"；确认走 `ask_user` 阻塞，UI 侧看到的还是 THINKING | 卡在等人时，看板上和"模型在想"长一个样，人分不清该不该管 |
| 2 | **没有 SKIP_TURN** | 本轮作废、直接重来 | 没有"丢一轮"的动作，错误内容只能留在历史里往下滚；overflow 也只改历史硬推 | 模型胡说之后，污染后续所有轮 |
| 3 | **完成判定没独立** | `_check_auto_complete` 单独裁决 | "干完了"混在循环里（`:1347` `:1358` 裸 break） | 收尾原因不可观测，日志里只有 break |
| 4 | **没有工具调用的修复路** | 连续 2 轮无工具 → `fix_tool_call_with_llm` 修一次再解析执行 | 只警告一次（`_no_tool_warned_once`），工具名写错就烂在错误里 | 少一层自愈 |
| 5 | **压缩时序是「补」不是「防」** | 每轮**调模型前**无条件检查压缩（`:660`） | 一轮收尾后压（`:1522`）+ overflow 兜底（`:1236`） | 总是先撞墙再压，就是 G2 抖动的根 |
| 6 | **中断没有语义分级** | `LoopAction` 三值：丢本轮 / 继续 / 收工 | interrupt 相关散在几处裸 `continue` | 中断处理不可统一 |

---

## 问题三：重试/回退在状态机里还是在函数里？

**分工，而且分得干净：**

- **显式枚举只管语义裁决** —— 这一轮算不算数（SKIP_TURN/CONTINUE/COMPLETE）、agent 在不在等人（WAITING_*）。
- **函数里的 if/else 管技术重试** —— `_call_model` 抓 KeyboardInterrupt 转成补充输入；`_track_no_tool_call` 计数到 2 触发一次 LLM 修复。

所以答案是"两者都有，但边界是：**语义归枚举，技术归 if**"。

我这边技术重试已经不欠（`_stream_with_retry` + `_healer`），**欠的是语义那层**：nova 的 `continue/break`
散在 `:1338 :1347 :1358 :1406 :1436`，读代码看不出"这一轮为什么结束"。这是 S1 最值钱的一条。

---

## 给 kernel 的候选改动（S2 起动手，本阶段不动代码）

**A. 引入 `LoopAction` 三值，收敛裸 break**（对应差异 2/3/6）

```python
class LoopAction(str, Enum):
    SKIP_TURN = "skip_turn"   # 本轮作废：回滚到本轮开始的消息快照，重来
    CONTINUE = "continue"     # 正常进下一轮
    COMPLETE = "complete"     # 收工，带 reason
```

每轮结束时 `yield` 一条 `{"action": ..., "reason": ...}` 事件，日志里直接能看见结束原因。
SKIP_TURN 需要"本轮开始快照"——nova 已有 `_checkpoint()` 和 `_build_full_messages()`，
拿 `messages` 长度做回滚点是现成的，不用重构。

**B. 补 `WAITING_INPUT` 状态**（对应差异 1）

`ask_user` 前后各推一次 `AgentState`，UI 就能把"等着陛下拍板"和"模型在想"分开画。

**C. 压缩前置**（对应差异 5，也是 G2 的真解）

把 `_maybe_compress()` 从"收尾后（:1522）"挪/复制到"`_stream_with_retry` 之前"，
变成每轮先量再发。收尾那次可以留作二次保险，但主路径要在前。

**D. 工具调用失败一次后自动修**（对应差异 4）

先照 A 的 SKIP_TURN 做，再评估要不要引 LLM 修复——这条成本高，放最后。

优先级：**A > C > B > D**。A 是结构，C 是止血（接 G2），B 是体感，D 是锦上添花。

---

## 一句话收口

它稳的原因不是状态多，是**每轮结束时"为什么结束"是一个枚举，不是一个 break**。
我这边缺的正是这个可读的收尾。
