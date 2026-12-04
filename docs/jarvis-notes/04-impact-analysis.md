# S4 · 改前算影响面（jarvis impact_analyzer 拆解）

> 来源：`refs/jarvis/src/jarvis/jarvis_code_agent/code_analyzer/impact_analyzer.py`（859 行）
> + `code_agent_impact.py`（176 行，外壳）
> 落地：`kernel/nova_kernel/core/code_agent/impact_analyzer.py` + `impact.py`（CLI 壳）
> + `core/code_analyzer/dependency_graph.py` + `core/post_edit.py`
> 验收：`tests/test_impact_analyzer.py` 9/9；真实项目 CLI 跑通（见末节）

## 一、它怎么做的

**数据来源**：从 git diff 反推 `Edit` 列表（`parse_git_diff_to_edits(file_path, project_root)`），
而不是让调用方描述改了哪几行。diff 是既成事实，行号天然准。

**流程**（`analyze_edit_impact`，外壳层）：
1. 开关 `is_enable_impact_analysis()`，关了就返回 None，不算；
2. 按文件分组 → `analyze_edits(edits)` 逐文件算 → `merge` 成一份总报告；
3. 报告 → 文本 → 塞进 agent 的 `addon_prompt`，回灌给**写代码的 agent 自己看**。

**单文件分析**（`analyze_file_impact`）四块：
| 块 | 做法 | 判定 |
|---|---|---|
| 依赖链 | `_analyze_dependency_chain`：反向图 BFS（`to_process.pop(0)` + `visited`） | 每个下游 `severity=LOW` |
| 接口变更 | AST 前后对拍 `_extract_definitions` → `_compare_definition` | 有变化 → HIGH |
| 引用符号 | 符号表里同名的引用位置 | `severity=MEDIUM` |
| 相关测试 | 按文件名模糊匹配测试目录 | `severity=MEDIUM` |

**风险定级**（`_assess_risk` 约 621-650 行）：纯计数。
`high_count>0 or medium_count>3 → HIGH`；否则 `medium_count>0 or 总影响>5 → MEDIUM`；否则 LOW。

**出口**：不是阻断，是提示。高风险时报告里追加一段警告，agent 自己决定补不补测试。

## 二、为什么这么做

- **改后算而非改前预测**：预测要读意图，意图本身模糊；diff 是硬事实。代价是「先改完才知道炸
  哪儿」，但对 LLM 编码循环来说成本极低——它本来就要验证一次。
- **回灌 agent 而不是弹给人**：影响面是给"接下来怎么改"用的，人只需要在最终提交前看风险等级。
- **不阻断**：阻断会把循环搅碎（改一半被拦，上下文里全是失败）。jarvis 全篇都是这个风格：
  算出来、写进 prompt、继续跑。
- **依赖链一律 LOW**：传递依赖数量可以很大，逐个定级没意义；让数量自己把总分推上去
  （medium>3 就 HIGH），是一条便宜的启发式。

## 三、我和它差在哪（本轮落地）

**1. 补了传递闭包——这是它做对而我原来做错的地方。**
nova 的 `DependencyGraph` 只有 `get_dependents()`（直接依赖者）。`ImpactAnalyzer` 用它算，
于是「改 base → 中间层 → 顶层 → 入口」这种链只报第一层。实测：改 `session_state.py`
只报 2 个文件，改 `memory/__init__.py` 报 4 个，全都漏了三层以外。
→ 新增 `DependencyGraph.get_transitive_dependents(target, max_depth=8)`：反向 BFS，
`max_depth` 兼作环与巨型图的刹车。改后 `memory/__init__.py` 报到 14 个文件。

**2. 加了入口识别——这是它没有的东西，也是它的真盲点。**
入口文件（`app.py`/`main.py`/`acp_server.py`/带 `__main__` 的）的**反向依赖是空的**——
没人 import 入口。于是"改入口"在 jarvis 的模型里 = 0 影响 = LOW，最危险的改动被评成最低分。
→ `_is_entry_file()`：路径入口名 + 读首 4KB 探 `if __name__ == "__main__"`；排除 `tests*`。
→ 波及入口直接 HIGH（`entry_files` 字段），并把"改完必须确认能启动"顶到建议第一条。

**3. 风险分级加两档，不再只看数量。**
`entry_files` 非空 → HIGH；`affected_files>=3` → 至少 MEDIUM（接口层改动靠符号数看不出来）。
原逻辑只数影响条数，把"改 memory 转出层、5 个 core 文件全断"判成 LOW——那是活的 bug。

**4. 测试清单单列，不再混进 affected_files。**
`affected_tests` 与 `affected_files` 原来重叠，调用方得自己减一遍。现在先算 tests，
再从 affected_files 里剔除——两张表各管一件事。

**5. 符号表剔除 import 名。**
`from typing import Iterable` 的 `Iterable` 会被 AST 符号表收成"这个文件的定义"，
报告里出现就是误导。判据：`ast.Import/ImportFrom` 里的名字不算本地符号。

**6. CLI——它没有。**
```bash
python -m nova_kernel.core.code_agent.impact nova_kernel/core/memory/__init__.py
python -m nova_kernel.core.code_agent.impact <file> --lines 40-80 --json
```
人、脚本、长跑轮次都能在**动手前**问一句"我要改这个，会波及谁"。jarvis 只有 agent 内部调用，
不给人和 shell 入口。这条把 S4 的"改前"真正兑现了——它那套其实是"改后"。

**7. 接进 post-edit 链路（原来接了但等于没接）。**
`post_edit.py` 早就在调 `ImpactAnalyzer`，但两个细节让它失效：
- `Edit(line_start=1, line_end=1)` —— 符号级影响恒为空，只剩文件级；
- `VerifyResult` 没有 `entry_files` 字段，入口信息被丢弃。

→ 行范围改 `1..10**9`（整文件重写的准确语义）；`VerifyResult.entry_files` + 提示里
"波及入口（改完必须确认还能启动）"；受影响面为空但波及入口时，校验结果不再被判为 None。

## 四、验收（实测）

mini 项目（3 层链 pkg/base→mid→top→app + tests/test_base_lifecycle.py）8 条断言：
传递依赖、测试单列、入口升级 HIGH、链式到达入口、tests 里 `__main__` 不当入口、
缺文件不抛异常、imported 名不进符号表、to_dict 可 JSON 序列化 —— **9/9 通过**。

真实项目：
```
memory/__init__.py   → HIGH，受影响 14 个文件（含 tools/ssh_tool 等链式下游）
session_state.py     → HIGH，受影响 2 个文件 + 相关测试
acp_server.py        → 直接命中自己：entry_files=[acp_server.py] → HIGH
```
改前是「靠人工 grep」，现在一条命令。

## 五、14 个受影响文件是不是过度连接？（实测归因）

陛下问过：`memory/__init__.py` 报 14 个，里面 `ssh_tool`/`ui_action_tool` 真的依赖 memory 吗？

**是真的，导入期耦合，不是误报。** 路径：

```
memory/__init__.py  ←  core/__init__.py      （它 re-export 了 memory）
core/__init__.py    ←  tools/ssh_tool.py     （from nova_kernel.core import ...）
```

关键是 `core/__init__.py` 是个 200 行级的 re-export 聚合器：`agent_loop`、`rule_loader`、
`prompt_builder`……全在里面。Python 执行 `from nova_kernel.core import credential_store`
必先跑 `core/__init__.py`，于是**任何从 core 包取一个符号的工具，导入期都拉进整个内核**。
`agent_loop` 又 import `post_edit`，所以改 post_edit 报 13 个也一样成立。

两条结论：
1. 影响面报告的放大是**对的**——改 memory 包 `__init__` 的语法错，`ssh_tool` 真的 ImportError；
2. 但根因是 `core/__init__.py` 承担了聚合职责（re-export 而非只做轻量导出），
   这是内核自身的耦合债，不是分析器的 bug。真要削影响面，该削的是 `__init__.py`，
   不是把报告调宽松。

顺带修了一个稳定性问题：`get_transitive_dependents` 原来返回 `set`，同层顺序随
`PYTHONHASHSEED` 变，测试 3 红 2 绿、报告每次 diff 都不一样。改成按 BFS 层级 + 同层
字典序返回 `list`，5 次连跑全绿。

## 六、没照搬的

- 不给每个下游都建 `Impact` 对象再聚合。nova 的 `ImpactReport` 直接存文件/符号/测试三个列表，
  少一层中间结构——260 行的分析器不需要 859 行的对象图。
- 不把报告拼成 `addon_prompt` 文案。nova 的出口是结构化的 `VerifyResult`，怎么措辞由
  `post_edit.to_tool_text()` 一处决定，改文案不用动分析器。
- 不做 AST 前后对拍（jarvis 的 `_detect_interface_changes` 需要 before/after 两份内容）。
  nova 的接口变更靠符号行号是否落在改动范围内判断——精度略低但不需要历史内容，
  在"改完立即校验"的场景里够用。
