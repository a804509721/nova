"""checkpoint / rollback 工具——"无审核"的配套，不是对立面。

设计上的两个刻意选择：

1. **打点自动、还原手动**：run 里第一次要改文件时自动拍快照（agent_loop 里挂的），
   模型不用记得；但还原必须显式调用，而且默认只预览。
2. **preview 是默认动作**：`rollback` 不传 action 时只报告"会改哪些文件"。
   回滚是破坏性操作，不弹窗拦，但必须多看一步。
"""

from __future__ import annotations

import os
from typing import Any

from nova_kernel.core import checkpoint as ck
from nova_kernel.core.interfaces import Tool, ToolResult


def _ws(context: dict[str, Any] | None) -> str:
    return (context or {}).get("workspace") or os.getcwd()


def _kb(n: Any) -> str:
    try:
        return "%.0fKB" % (int(n) / 1024.0)
    except (TypeError, ValueError):
        return "?"


class CheckpointTool(Tool):
    """给当前工作区拍快照。"""

    def name(self) -> str:
        return "checkpoint"

    def description(self) -> str:
        return (
            "给当前工作区拍一份可回滚的快照（内容去重，跳过 .git/node_modules 等）。"
            "**在批量改文件、跑危险命令、大重构之前主动调一次**，出问题就能 rollback 回来。"
            "action=create 拍快照（可给 label 说明这次要做什么，可用 paths 只拍指定文件/目录）；"
            "action=list 看已有快照。"
        )

    def needs_approval(self) -> bool:
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "list"],
                           "description": "create=拍快照，list=列出已有快照"},
                "label": {"type": "string", "description": "这份快照是干嘛的（建议写：即将做什么）"},
                "paths": {"type": "array", "items": {"type": "string"},
                          "description": "只快照这些相对路径（文件或目录）；省略则整个工作区"},
            },
            "required": ["action"],
        }

    def to_openai_schema(self) -> dict:
        return {"type": "function", "function": {
            "name": self.name(), "description": self.description(),
            "parameters": self.parameters_schema(),
        }}

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        action = str(args.get("action") or "").strip()
        ws = _ws(context)

        if action == "list":
            items = ck.list_checkpoints(ws, limit=10)
            if not items:
                return ToolResult(content="当前工作区还没有快照。需要时用 action=create 拍一份。")
            lines = ["最近 %d 份快照（最新在前）：" % len(items)]
            for it in items:
                lines.append("  %s  %s  %s 个文件  %s  %s"
                             % (it["id"], _kb(it.get("bytes")), it.get("files"),
                                it.get("label") or "-", "（已截断）" if it.get("truncated") else ""))
            lines.append("用 rollback 还原，例如 checkpoint=\"%s\"。" % items[0]["id"])
            return ToolResult(content="\n".join(lines), metadata={"count": len(items)})

        if action != "create":
            return ToolResult(content=f"未知 action {action!r}（create / list）",
                              is_error=True, metadata={"no_retry": True})

        paths = args.get("paths")
        if isinstance(paths, str):
            paths = [paths]
        if paths is not None and not isinstance(paths, list):
            return ToolResult(content="paths 需要字符串数组", is_error=True,
                              metadata={"no_retry": True})

        try:
            meta = ck.create(ws, label=str(args.get("label") or ""), paths=paths)
        except ck.CheckpointError as e:
            return ToolResult(content=f"快照失败：{e}", is_error=True,
                              metadata={"no_retry": True})

        msg = ("已创建快照 %s：%s 个文件，%s。可用 rollback 还原（默认只预览）。"
               % (meta["id"], meta["files"], _kb(meta["bytes"])))
        if meta.get("truncated"):
            msg += "\n注意：达到文件数/体积上限，快照被截断——只覆盖了一部分文件。" \
                   "要完整覆盖请用 paths 指定关键目录分批拍。"
        if meta.get("skipped_big"):
            msg += "\n这些文件超过 32MB 未存内容（只记了元信息）：%s" % "、".join(meta["skipped_big"][:5])
        return ToolResult(content=msg, metadata=meta)


class RollbackTool(Tool):
    """把工作区还原到某个快照。"""

    def name(self) -> str:
        return "rollback"

    def description(self) -> str:
        return (
            "把工作区还原到某个快照。**默认只预览**（action=preview），报告会改哪些文件；"
            "确认要改才传 action=apply。"
            "remove_created=true 会额外删掉快照之后新建的文件（默认 false——可能包含你自己的改动）。"
            "省略 checkpoint 则用最近一份。"
        )

    def needs_approval(self) -> bool:
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["preview", "apply"],
                           "description": "preview=只报告（默认），apply=真的还原"},
                "checkpoint": {"type": "string",
                               "description": "快照 id，或 latest；省略=最近一份"},
                "remove_created": {"type": "boolean",
                                   "description": "是否删除快照之后新建的文件，默认 false"},
            },
            "required": [],
        }

    def to_openai_schema(self) -> dict:
        return {"type": "function", "function": {
            "name": self.name(), "description": self.description(),
            "parameters": self.parameters_schema(),
        }}

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        ws = _ws(context)
        action = str(args.get("action") or "preview").strip() or "preview"
        if action not in ("preview", "apply"):
            return ToolResult(content=f"未知 action {action!r}（preview / apply）",
                              is_error=True, metadata={"no_retry": True})
        dry = action == "preview"
        cid = str(args.get("checkpoint") or "latest").strip() or "latest"
        remove_created = bool(args.get("remove_created"))

        try:
            r = ck.restore(ws, checkpoint_id=cid, dry_run=dry,
                           remove_created=remove_created)
        except ck.CheckpointError as e:
            return ToolResult(content=f"回滚失败：{e}", is_error=True,
                              metadata={"no_retry": True})

        head = ("【预览】快照 %s：会还原 %d 个文件，删除 %d 个，%d 个无需改动。"
                % (r["checkpoint"], r["to_restore"], r["to_delete"], r["unchanged"])
                if dry else
                "已还原快照 %s：写入 %d 个文件，删除 %d 个，%d 个本来就一致。"
                % (r["checkpoint"], r["to_restore"], r["to_delete"], r["unchanged"]))
        lines = [head]
        if r.get("files"):
            lines.append("涉及文件（最多列 50 个）：")
            lines.extend("  " + p for p in r["files"])
        if r.get("errors"):
            lines.append("以下文件处理失败：")
            lines.extend("  " + e for e in r["errors"])
        if dry:
            lines.append("确认要改就再调一次，action=apply。")
        else:
            lines.append("建议先跑一次测试确认恢复正确；如需撤销本次回滚，回滚前应已另拍快照。")
        return ToolResult(content="\n".join(lines), metadata=r)
