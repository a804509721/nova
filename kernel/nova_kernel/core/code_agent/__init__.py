"""Code Agent 的可达部分：构建校验 + 影响面分析。

这个包原本导入了一整套流水线（worktree / git / lint / diff / 子 agent / 后处理），
但真正被主链路用到的只有两个模块：

- `build_validator`：编辑后跑构建/类型检查（agent_loop 的 `_verify_edit` 用）
- `impact_analyzer`：变更影响面（同上）

其余模块从未被调用，却因为这里的 `from .xxx import ...` 在每次 import 时全量加载。
2026-11 把这批死代码删掉了（见 docs/legacy/removed.md），只留实际可达的两个。
以后要加回流水线能力，请先确认它真的被调用，别再让包初始化顺带拉起一堆没人用的模块。
"""
from .build_validator import BuildValidationManager, BuildResult
from .impact_analyzer import ImpactAnalyzer, ImpactReport

__all__ = [
    "BuildValidationManager", "BuildResult",
    "ImpactAnalyzer", "ImpactReport",
]
