"""UIActionTool — 鼠标 / 键盘 / 窗口操作。

和 screenshot 配对使用：截图负责"看"，这个工具负责"动"。
正确顺序永远是：list_windows 找窗口 → focus_window → 截图确认 →
点击/输入 → 再截图核对。

设计上的两个刻意选择：
1. **list_windows 先于 click**：模型猜坐标的命中率极低，而窗口矩形是确定
   的。先拿到 rect，再按"窗口左上 + 相对偏移"算，成功率立刻不同。
2. **中文输入走剪贴板 + Ctrl+V**，不用 SendKeys 逐字打：SendKeys 对中文
   和 emoji 会丢字，剪贴板不会。
"""

from __future__ import annotations

from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.tools import _desktop

_ACTIONS = (
    "list_windows", "focus_window", "cursor",
    "find_controls", "click_control", "set_control_value",
    "click", "double_click", "right_click", "move", "drag", "scroll",
    "type", "key",
)


class UIActionTool(Tool):
    """Drive the real mouse and keyboard."""

    def name(self) -> str:
        return "ui_action"

    def description(self) -> str:
        return (
            "操作真实桌面。**优先按控件名，坐标是兜底**："
            "先用 find_controls 看窗口里有哪些按钮/输入框（返回真实的控件名与矩形），"
            "再用 click_control（按名字）或 set_control_value（给输入框赋值）。"
            "只有在控件树为空时才退回 list_windows + 坐标点击——"
            "Electron/Chromium 应用默认不暴露控件树，这种情况用 screenshot 目测坐标。"
            "type 走剪贴板粘贴，中文/emoji 安全；key 用 SendKeys 语法"
            "（^s=Ctrl+S、%{F4}=Alt+F4、{ENTER}/{TAB}/{ESC}）。只在 Windows 上可用。"
        )

    def needs_approval(self) -> bool:
        # 私人助理定位：不靠弹窗拦。安全性交给"可回滚 + 做完截图核对"。
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": list(_ACTIONS),
                    "description": "要做的动作",
                },
                "x": {"type": "integer", "description": "屏幕 X 坐标（click/double_click/right_click/move/drag 起点）"},
                "y": {"type": "integer", "description": "屏幕 Y 坐标"},
                "x2": {"type": "integer", "description": "drag 终点 X"},
                "y2": {"type": "integer", "description": "drag 终点 Y"},
                "amount": {"type": "integer", "description": "scroll 格数，正数向上、负数向下，默认 3"},
                "text": {"type": "string", "description": "type 要输入的文本"},
                "keys": {"type": "string", "description": "key 的 SendKeys 串，如 ^s 或 {ENTER}"},
                "title": {"type": "string", "description": "目标窗口标题（子串匹配）。find_controls/click_control/set_control_value/type/key 都用它限定范围"},
                "name": {"type": "string", "description": "控件名（find_controls 里返回的 name），用于 click_control / set_control_value；find_controls 可用它做精确过滤"},
                "control_type": {"type": "string", "description": "控件类型过滤，如 Button / Edit / MenuItem / ListItem"},
                "value": {"type": "string", "description": "set_control_value 要写入的内容"},
                "limit": {"type": "integer", "description": "find_controls 最多返回多少个，默认 40"},
            },
            "required": ["action"],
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
        action = str(args.get("action") or "").strip()
        if action not in _ACTIONS:
            return ToolResult(
                content=f"未知动作 {action!r}。可用：{', '.join(_ACTIONS)}", is_error=True,
                metadata={"no_retry": True},
            )

        title = str(args.get("title") or "").strip()

        def need_int(key: str) -> int | None:
            val = args.get(key)
            if val is None or val == "":
                return None
            try:
                return int(val)
            except (TypeError, ValueError):
                return None

        try:
            # ---- 只读类 ----
            if action == "list_windows":
                wins = _desktop.list_windows()
                if not wins:
                    return ToolResult(content="没有可见窗口。", metadata={"no_retry": True})
                lines = [f"共 {len(wins)} 个可见窗口（标题 | x,y | 宽×高）："]
                for w in wins[:40]:
                    lines.append("  %s | %d,%d | %dx%d"
                                 % (w["title"][:60], w["x"], w["y"], w["width"], w["height"]))
                lines.append("用 focus_window 激活目标窗口，坐标 = 窗口左上 + 相对偏移。")
                return ToolResult(content="\n".join(lines), metadata={"count": len(wins)})

            if action == "cursor":
                pos = _desktop.cursor_position()
                return ToolResult(content=f"光标在 {pos['x']},{pos['y']}")

            # ---- 控件树：优先于坐标 ----
            if action == "find_controls":
                limit = need_int("limit") or 40
                ctype = str(args.get("control_type") or "").strip() or None
                name_filter = str(args.get("name") or "").strip() or None
                ctrls = _desktop.find_controls(
                    name=name_filter, window=title or None,
                    control_type=ctype, limit=limit,
                )
                if not ctrls:
                    health = _desktop.uia_health(title or None)
                    return ToolResult(
                        content="没有找到控件。\n%s\n诊断：verdict=%s elements=%s named=%s"
                                % (health.get("hint") or "", health["verdict"],
                                   health["elements"], health["named"]),
                        metadata={"verdict": health["verdict"], "no_retry": True},
                    )
                lines = ["共 %d 个控件（名字 | 类型 | 矩形）：" % len(ctrls)]
                for c in ctrls:
                    lines.append("  %-28s %-10s %d,%d %dx%d%s" % (
                        (c.get("name") or "-")[:28], c.get("type") or "?",
                        c.get("x", 0), c.get("y", 0), c.get("width", 0), c.get("height", 0),
                        "" if c.get("enabled", True) else " (disabled)",
                    ))
                named = sum(1 for c in ctrls if (c.get("name") or "").strip())
                tail = "\n用 click_control / set_control_value 按名字操作，不要用坐标猜。"
                if named < 3:
                    health = _desktop.uia_health(title or None)
                    tail += "\n注意：" + (health.get("hint") or "")
                return ToolResult(content="\n".join(lines) + tail,
                                  metadata={"count": len(ctrls), "named": named})

            if action == "click_control":
                cname = str(args.get("name") or "").strip()
                if not cname:
                    return ToolResult(
                        content="click_control 需要 name（先用 find_controls 看控件名）",
                        is_error=True, metadata={"no_retry": True},
                    )
                info = _desktop.invoke_control(cname, window=title or None)
                return ToolResult(
                    content="已触发控件「%s」（方式：%s）。建议 screenshot 核对界面变化。"
                            % (cname, info.get("method")), metadata=info)

            if action == "set_control_value":
                cname = str(args.get("name") or "").strip()
                value = args.get("value")
                if not cname or value is None:
                    return ToolResult(
                        content="set_control_value 需要 name 和 value",
                        is_error=True, metadata={"no_retry": True},
                    )
                info = _desktop.set_control_value(cname, str(value), window=title or None)
                return ToolResult(
                    content="已给控件「%s」写入 %d 个字符（方式：%s）。建议 screenshot 核对。"
                            % (cname, len(str(value)), info.get("method")), metadata=info)

            if action == "focus_window":
                if not title:
                    return ToolResult(content="focus_window 需要 title", is_error=True,
                                      metadata={"no_retry": True})
                info = _desktop.focus_window(title)
                return ToolResult(
                    content="已激活窗口「%s」：%d,%d %dx%d"
                            % (title, info.get("x", 0), info.get("y", 0),
                               info.get("width", 0), info.get("height", 0)),
                    metadata=info,
                )

            # ---- 交互类：需要坐标 ----
            if action in ("click", "double_click", "right_click", "move", "drag"):
                x, y = need_int("x"), need_int("y")
                if x is None or y is None:
                    return ToolResult(
                        content=f"{action} 需要整数坐标 x,y（先 list_windows 拿窗口矩形再算）",
                        is_error=True, metadata={"no_retry": True},
                    )
                if title:
                    _desktop.focus_window(title)

                if action == "move":
                    _desktop.move(x, y)
                    return ToolResult(content=f"光标已移到 {x},{y}")
                if action == "drag":
                    x2, y2 = need_int("x2"), need_int("y2")
                    if x2 is None or y2 is None:
                        return ToolResult(content="drag 需要 x2,y2", is_error=True,
                                          metadata={"no_retry": True})
                    _desktop.drag(x, y, x2, y2)
                    return ToolResult(content=f"已从 {x},{y} 拖到 {x2},{y2}")
                button = "right" if action == "right_click" else "left"
                _desktop.click(x, y, button=button, double=(action == "double_click"))
                return ToolResult(
                    content=f"已在 {x},{y} {action}。建议立刻 screenshot 核对界面是否变化。")

            if action == "scroll":
                amount = need_int("amount")
                _desktop.scroll(3 if amount is None else amount)
                return ToolResult(content=f"已滚动 {3 if amount is None else amount} 格")

            if action == "type":
                text = args.get("text")
                if text is None:
                    return ToolResult(content="type 需要 text", is_error=True,
                                      metadata={"no_retry": True})
                if title:
                    _desktop.focus_window(title)
                _desktop.type_text(str(text))
                return ToolResult(
                    content=f"已输入 {len(str(text))} 个字符（走剪贴板粘贴）。"
                            "建议 screenshot 核对输入框内容。")

            if action == "key":
                keys = str(args.get("keys") or "").strip()
                if not keys:
                    return ToolResult(content="key 需要 keys，如 ^s 或 {ENTER}", is_error=True,
                                      metadata={"no_retry": True})
                if title:
                    _desktop.focus_window(title)
                _desktop.press_keys(keys)
                return ToolResult(content=f"已发送按键 {keys}。建议 screenshot 核对结果。")

        except RuntimeError as e:
            return ToolResult(content=f"ui_action 失败：{e}", is_error=True,
                              metadata={"no_retry": True})

        return ToolResult(content=f"未实现的动作：{action}", is_error=True,
                          metadata={"no_retry": True})
