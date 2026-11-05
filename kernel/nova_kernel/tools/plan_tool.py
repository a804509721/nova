"""UpdatePlanTool — user-visible task plan tracker (对标 Codex update_plan).

The model maintains a short list of steps with per-step status
(pending / in_progress / completed). Each call submits the FULL list
(idempotent snapshot, not a delta); the shell renders it as a live
checklist card in the chat stream so the user always sees where a
long task stands.
"""

from __future__ import annotations

from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult

_VALID = ("pending", "in_progress", "completed")


class UpdatePlanTool(Tool):
    """Maintain a visible step-by-step plan while working on a multi-step task."""

    def name(self) -> str:
        return "update_plan"

    def description(self) -> str:
        return (
            "Update your task plan shown to the user as a live checklist. "
            "Call this when you start a multi-step task (3+ steps), and again "
            "whenever the plan changes or a step's status changes. Submit the "
            "FULL list every time (it replaces the previous one). Keep each "
            "step title short (one line). Exactly one step should be "
            "'in_progress' at a time. Do not use for single-step questions."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": {"type": "string", "description": "Short one-line step title"},
                            "status": {
                                "type": "string",
                                "enum": list(_VALID),
                                "description": "pending / in_progress / completed",
                            },
                        },
                        "required": ["title", "status"],
                    },
                    "description": "The FULL plan (replaces the previous list), in execution order",
                },
            },
            "required": ["steps"],
        }

    def to_openai_schema(self) -> dict:
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": self.parameters_schema(),
            },
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        raw_steps = args.get("steps")
        if not isinstance(raw_steps, list) or not raw_steps:
            return ToolResult(content="steps 不能为空（提交完整计划清单）", is_error=True)
        if len(raw_steps) > 12:
            return ToolResult(content=f"steps 最多 12 项（当前 {len(raw_steps)}），请拆分或合并步骤", is_error=True)

        steps = []
        for s in raw_steps:
            if not isinstance(s, dict):
                continue
            title = str(s.get("title") or "").strip()
            status = str(s.get("status") or "pending").strip().lower()
            if status not in _VALID:
                status = "pending"
            if title:
                steps.append({"title": title[:120], "status": status})
        if not steps:
            return ToolResult(content="steps 里没有有效步骤（每项需要 title）", is_error=True)

        on_plan = (context or {}).get("on_plan")
        if callable(on_plan):
            try:
                await on_plan(steps)
            except Exception as e:  # transport failure — still confirm to the model
                return ToolResult(content=f"Plan updated but push failed: {e}", is_error=True)
        # 无回调环境（CLI/测试）：静默成功，不打断流程

        done_n = sum(1 for s in steps if s["status"] == "completed")
        cur = next((s["title"] for s in steps if s["status"] == "in_progress"), "")
        return ToolResult(
            content=f"Plan updated ({done_n}/{len(steps)} completed"
            + (f", current: {cur}" if cur else "")
            + ")."
        )
