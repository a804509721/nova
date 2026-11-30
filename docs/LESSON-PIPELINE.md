# 教训反哺流水线（Lesson Pipeline）

> 一个教训要落到三处才算消化完，否则它只值一次疼痛。
> 本文件是 G4-B 的流程约定；教训本体在 [BUGLOG.md](BUGLOG.md) 与 [goals.md](goals.md) 教训区。

## 铁律：修一个 bug = 三件事

1. **BUGLOG 一条**：现象、根因、修法、影响面、回归结果。只记「静默失败」型缺陷，
   没有可复现证据的怀疑不进表（BUGLOG 既有约定）。
2. **stable 段一条纪律**：把教训翻译成模型可执行的规则，写进
   `kernel/nova_kernel/core/prompt_builder.py` 的 stable 段（"Lesson discipline" 块）。
   规则必须可执行（"做 X 之前先做 Y"），不要写感想。
   注意：改 stable 段 = 前缀缓存键变化，属预期内的一次性缓存失效，不用规避。
3. **evals 一道回归题**：构造一个能触发同类错误的任务场景（`evals/tasks/`），
   fixture 必失败、solution 必通过（`npm run eval:selfcheck` 验证）。
   不适合出成题的（流程类纪律），在下面表格里注明原因，不留空洞。

## 谁负责触发

- 修 fix 类 bug 的那轮对话结束时自查：三件事都做了吗？
- 台账联动：本表与 BUGLOG 条数必须对得上；对不上就是欠账。

## 已入流水线的教训

| 教训 | 来源 | stable 段 | evals |
|---|---|---|---|
| 搜代码别只搜一个路径 | goals.md 教训区 2026-11-22 | Lesson discipline · Never conclude "it doesn't exist" from one search path | t11-search-discipline |
| 边界判据不能依赖脆弱谓词（isabs / 浮点时间戳） | BUGLOG B-001 / B-002 | Lesson discipline · Boundary judgements | 线性代不了——已有 test_tool_workspace_guard / test_checkpoint 直接覆盖边界行为，不再造题 |
| 台账不更新等于没做 | goals.md 教训区 2026-11-23 | Lesson discipline · A goal ledger … keep it in sync | 流程纪律，无单测形态 |
| 验证脚本的探测/垫片会被每题乘 N 次；超时只杀外壳不杀孙进程 | BUGLOG B-003（2026-11-30） | Lesson discipline · Probe once, share the verdict with children | 修法即回归：self-check 单题耗时对比（23s → 亚 5s） |

## 现状与目标

- 2026-11-30 流水线建立，首批 3 条入册（BUGLOG 既有 3 条全部完成 stable 段反哺）。
- 目标：一个月后 BUGLOG ≥ 12 条；每条都有对应 stable 段条款，能出题的出题。
