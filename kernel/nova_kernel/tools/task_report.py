"""TaskReportTool — 长跑模式的上报工具。

agent 在长跑模式（longrun）下每轮结束时显式调用，向调度方汇报：
  - status: running（继续下一轮）/ blocked（卡住，等外部输入）/ done（目标完成）
  - summary: 本轮干了什么（给报备用）
  - next: 下一轮打算做什么（running 时）
  - questions: 需要人拍板的问题列表（blocked 或顺带提问时）

结果落盘到 {workspace}/.nova/longrun/report.json，外壳调度器轮间读取。
没有长跑模式时调用它也无害——写个文件而已。
"""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult

logger = logging.getLogger(__name__)

_VALID_STATUS = ("running", "blocked", "done")


class TaskReportTool(Tool):
    """Report round status to the longrun scheduler (running/blocked/done)."""

    def name(self) -> str:
        return "task_report"

    def description(self) -> str:
        return (
            "Report your round status to the long-run scheduler. Call this ONCE at "
            "the end of each round when running in long-run mode. status: "
            "'running' = continue with next round, 'blocked' = need human input "
            "(list your questions), 'done' = goal fully achieved. The scheduler "
            "will git-commit your work, post your summary as a report, and start "
            "the next round with your 'next' plan and any answered questions."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": list(_VALID_STATUS),
                    "description": "running = keep going, blocked = need human decision, done = goal achieved",
                },
                "summary": {
                    "type": "string",
                    "description": "What you did this round (2-4 sentences, for the progress report)",
                },
                "next": {
                    "type": "string",
                    "description": "Plan for the next round (required when status=running)",
                },
                "questions": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Questions needing human decisions. They will NOT block you — keep working on other parts; answers arrive in a later round.",
                },
            },
            "required": ["status", "summary"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        status = str(args.get("status", "")).strip().lower()
        if status not in _VALID_STATUS:
            return ToolResult(
                content=f"Invalid status {status!r}. Must be one of: {', '.join(_VALID_STATUS)}.",
                is_error=True,
            )

        summary = str(args.get("summary", "")).strip()
        if not summary:
            return ToolResult(content="summary is required.", is_error=True)

        report = {
            "status": status,
            "summary": summary,
            "next": str(args.get("next", "")).strip(),
            "questions": [str(q) for q in args.get("questions", []) if str(q).strip()],
            "reported_at": datetime.now().isoformat(timespec="seconds"),
        }

        workspace = context.get("workspace", ".")
        out_dir = os.path.join(workspace, ".nova", "longrun")
        out_path = os.path.join(out_dir, "report.json")
        try:
            os.makedirs(out_dir, exist_ok=True)
            with open(out_path, "w", encoding="utf-8") as f:
                json.dump(report, f, ensure_ascii=False, indent=2)
        except OSError as e:
            return ToolResult(content=f"Failed to write report: {e}", is_error=True)

        return ToolResult(
            content=(
                f"Report recorded (status={status}). "
                + (
                    "Your questions will be answered in a later round — continue "
                    "working on parts that don't depend on them."
                    if report["questions"]
                    else "Scheduler will proceed accordingly."
                )
            )
        )
