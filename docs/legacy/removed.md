# 已删除的死代码（2026-11）

一次清理：**14 个 Python 文件 + 3 个技能文档，约 2,536 行**。
删除前的判断标准不是"看起来没人用"，而是**从内核入口做可达性分析**：

```
pyproject: nova-acp = nova_kernel.core.acp_server:main
  → acp_server → agent_loop → post_edit → code_agent.impact_analyzer
                                        → code_agent.build_validator
                                            → code_agent._shell
                                        → code_analyzer（符号表）
```

凡是这条链上够不到的，才算死代码。过程中有两个反直觉的发现，记下来免得有人重复踩：

- `code_agent/impact_analyzer.py` **反向依赖** `code_analyzer`，所以 `code_analyzer/` 整包不能删；
- `code_agent/build_validator.py` 依赖 `code_agent/_shell.py`，所以 `_shell` 也不能删；
- 更要命的是 `code_agent/__init__.py` 原本 `from .xxx import ...` 拉起了整条流水线——
  **每次 import 都会全量加载** 3,000 行。所以"没人调用"和"没有加载"是两件事。

## 删了什么

| 文件 | 行数 | 为什么可以删 |
|---|---|---|
| `core/code_agent/pipeline.py` | ~211 | 只被 `__init__` 和已删的 `code_agent_tool` 引用 |
| `core/code_agent/git_manager.py` | ~233 | 同上 |
| `core/code_agent/worktree_manager.py` | ~214 | 同上（与外层 `core/worktree_manager.py` 还是两份重复实现） |
| `core/code_agent/diff_manager.py` | ~103 | 同上 |
| `core/code_agent/diff_visualizer.py` | ~221 | 同上 |
| `core/code_agent/lint_manager.py` | ~161 | 同上 |
| `core/code_agent/postprocess_manager.py` | ~126 | 同上 |
| `core/code_agent/sub_code_agent.py` | ~231 | 同上（子 agent 另有 `core/sub_agent.py`） |
| `tools/code_agent_tool.py` | ~147 | 从未注册进 `ToolRegistry` |
| `tools/code_analyzer_tool.py` | ~102 | 同上 |
| `core/memory/memory_store.py` | ~178 | 除同包外无调用方；只有 `MemoryManager` 被用 |
| `core/memory/memory_retriever.py` | ~152 | 同上 |
| `core/memory/memory_organizer.py` | ~179 | 同上 |
| `core/meta_agent.py` | ~278 | **从未被实例化**，但带 `exec(code, namespace)`——一条没接线的 RCE 通道 |
| `kernel/skills/` | 3 个 md | 与 `nova_kernel/skills/` 是两套；`skills.py` 只读后者 |

## 同时改的三处

- `core/code_agent/__init__.py`：只导出 `build_validator` + `impact_analyzer`（原来把整条流水线都拉起来）
- `core/memory/__init__.py`：只转出 `MemoryManager`
- `core/agent_loop.py`：去掉 `meta_agent` 参数与属性（签名少一个可选参数，调用方本来就没传）

## 怎么找回

代码都在 git 历史里，按路径取即可：

```bash
# 看删除前最后一次提交里该文件的内容
git log --oneline -- kernel/nova_kernel/core/code_agent/pipeline.py
git show <commit>:kernel/nova_kernel/core/code_agent/pipeline.py > pipeline.py
```

## 如果要把某块能力加回来

先回答三个问题，否则大概率又是一次"加载了但没人调"：

1. 谁会调用它？（具体到函数名与调用点）
2. 它需要哪些依赖，这些依赖是否已在运行链路上？
3. 加回来之后，`__init__.py` 会不会又顺带拉起一堆别的东西？

`exec()` / `eval()` 这一类动态执行在内核里已被测试禁止
（`kernel/tests/test_no_dynamic_exec.py`）——确需动态执行请走子进程 + 沙箱，
并在测试里显式豁免。
