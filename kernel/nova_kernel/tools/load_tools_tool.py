"""按需加载工具（Tool Search 的简化版）。

存在的理由：19 个工具的完整 JSON Schema 每轮都塞进 API 的 tools 字段，
固定开销大、选择空间大 → 模型更容易选错工具。默认只常驻一组核心工具，
其余工具只保留"名字 + 一句话"，模型需要时自己调 load_tools 把它们拉起来，
下一轮请求就会带上完整 schema。

这样做的收益和 Codex 的 Tool Search 一致：
  - 固定 prompt 前缀变小 → 更快、更便宜、前缀缓存更容易命中
  - 可选工具少 → 工具选择正确率上升
"""

from __future__ import annotations

from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult


class LoadToolsTool(Tool):
    """Load extra tools into this session's tool box."""

    def __init__(self) -> None:
        self._registry: Any = None

    def attach(self, registry: Any) -> None:
        """注入 ToolRegistry（注册后由 _build_tool_registry 调用）。"""
        self._registry = registry

    def name(self) -> str:
        return "load_tools"

    def description(self) -> str:
        return (
            "Load additional tools into the current session. Only a core set of "
            "tools ships by default (file read/write/patch, search, list, shell, "
            "git, plan, ask). Everything else is registered but NOT callable until "
            "loaded — you cannot see its parameter schema before loading. "
            "Call this first whenever the capability you need is not in your "
            "current tool list, then call the tool. Pass names=[\"*\"] to load all."
        )

    def needs_approval(self) -> bool:
        return False  # 只是把工具拉起来，不产生副作用；真正的动作由被加载的工具自己审批

    def parameters_schema(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "names": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": (
                        "Tool names to load, e.g. [\"ssh_exec\",\"web_search\"]. "
                        "Use [\"*\"] to load every remaining tool."
                    ),
                }
            },
            "required": ["names"],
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
        registry = self._registry
        if registry is None:
            return ToolResult(content="工具注册表未就绪，无法加载工具", is_error=True)

        raw = args.get("names")
        if isinstance(raw, str):
            names = [raw]
        elif isinstance(raw, list):
            names = [str(x) for x in raw]
        else:
            names = []
        if not names:
            return ToolResult(content="names 不能为空", is_error=True)

        activated, unknown = registry.activate(names)
        remaining = [t.name() for t in registry.list_inactive()]

        parts: list[str] = []
        if activated:
            parts.append("已加载：" + "、".join(activated) + "。下一轮请求即可直接调用。")
        if unknown:
            parts.append("不认识的名字（已忽略）：" + "、".join(unknown) + "。")
        if remaining:
            parts.append("仍可加载：" + "、".join(remaining) + "。")
        else:
            parts.append("没有更多可加载的工具了。")
        return ToolResult(content="\n".join(parts))
