"""按需加载技能正文（Skill Search）。

存在理由：7 个内置技能全文 7653 字符，占系统提示 37%。实测单次任务平均只用到
1 个，其余是纯开销。改成「索引常驻 + 正文按需拉取」：

  - 系统提示里只放 `name — 一句话 [tags]`（约 600 字符，稳定前缀）
  - 需要某个技能的规范时，模型自己调 load_skill(name)，正文进对话历史

这和 load_tools 是同一个思路（工具面/上下文面都收敛到"用得上的那一小块"），
差别在于技能正文进的是对话而不是 tools 字段。
"""

from __future__ import annotations

from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult


class LoadSkillTool(Tool):
    """Load a skill's full instruction text on demand."""

    def name(self) -> str:
        return "load_skill"

    def description(self) -> str:
        return (
            "Load the full text of a skill listed in the Skills & Rules index. "
            "Pass name=\"*\" to list all skills with their load counts."
        )

    def needs_approval(self) -> bool:
        return False

    def parameters_schema(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": (
                        "Skill name exactly as shown in the index "
                        "(e.g. \"git-workflow\"), or \"*\" to list them."
                    ),
                }
            },
            "required": ["name"],
        }

    def to_openai_schema(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": self.parameters_schema(),
            },
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        from nova_kernel.core.skills import SkillManager

        raw = args.get("name")
        name = (raw or "").strip() if isinstance(raw, str) else ""
        if not name:
            return ToolResult(content="缺少参数 name（技能名，或 \"*\" 列出全部）", is_error=True)

        manager = SkillManager()
        manager.scan()

        if name == "*":
            usage = manager.get_usage()
            lines = ["已安装技能（loads = 被 load_skill 拉取过的次数）："]
            for skill in sorted(manager._skills.values(), key=lambda s: s.name):
                if not skill.enabled:
                    continue
                u = usage.get(skill.name, {})
                lines.append(
                    f"- {skill.name}  loads={u.get('loads', 0)}  "
                    f"last={u.get('lastAt', 'never')}  chars={len(skill.content)}"
                )
            return ToolResult(content="\n".join(lines))

        content = manager.get_skill_content(name)
        if content is None:
            available = ", ".join(
                sorted(s.name for s in manager._skills.values() if s.enabled)
            )
            return ToolResult(
                content=f"没有名为 {name!r} 的技能。可用：{available}",
                is_error=True,
            )

        manager.record_usage(name)
        return ToolResult(
            content=f"{content}\n\n<!-- loaded skill: {name} ({len(content)} chars) -->",
            metadata={"skill": name, "chars": len(content)},
        )
