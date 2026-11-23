"""SaveArtifactTool — 把一轮的产物落到画布（artifact）。

聊天记录是流水，画布是抽屉。一张需求拆解、一块验收看板、一个 HTML 小工具，
留在对话里只能往上翻；写成 artifact 就能反复打开、改、删。

存储与外壳（apps/shell/src/artifacts.js）完全对齐：
    <dataDir>/artifacts/<convId>/<id>.json（0600）
    { id, convId, kind, title, body, createdAt, updatedAt }

边界：
- 必须带 conv_id：画布按对话分区，脱离会话就没有归属，直接拒绝而不是落到某个
  默认目录里变成孤儿文件；
- 尺寸按外壳的上限先裁一遍（12 列 / 每列 100 卡 / 单卡 500 字 / 512KB），
  让模型看到的是"已经写进去了"，而不是写完之后被前端拒绝；
- 同 id 覆盖时保留 createdAt：画布是活的，改内容不等于新建。
"""

from __future__ import annotations

import json
import os
import re
import secrets
import time
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult

KINDS = ("board", "markdown", "html")
MAX_BODY = 512 * 1024
MAX_TITLE = 120
MAX_COLUMNS = 12
MAX_CARDS = 100
MAX_CARD_CHARS = 500


def _data_dir(context: dict[str, Any]) -> str:
    """artifact 根目录：优先环境变量，其次 <workspace>/data。"""
    env = os.environ.get("NOVA_DATA_DIR")
    if env:
        return env
    workspace = (context or {}).get("workspace") or os.getcwd()
    return os.path.join(workspace, "data")


def _safe(token: Any) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "", str(token or ""))


def _safe_conv(token: Any) -> str:
    """会话 id 只允许 [A-Za-z0-9_-]，且不做"清洗后凑合用"：

    "../../etc" 这种一律视为非法 → 返回空，由调用方报错，
    避免悄悄落到一个意料之外的目录里。
    """
    raw = str(token or "").strip()
    if not raw or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", raw):
        return ""
    return raw


def _normalize_board(body: Any) -> dict[str, Any]:
    b = body
    if isinstance(b, str):
        try:
            b = json.loads(b)
        except (ValueError, TypeError) as e:
            raise ValueError("board 的 body 必须是 JSON：{columns:[{title,cards:[]}]}") from e
    if not isinstance(b, dict) or not isinstance(b.get("columns"), list):
        raise ValueError("board 需要 {columns:[{title,cards:[]}]}")
    columns = []
    for col in b["columns"][:MAX_COLUMNS]:
        col = col if isinstance(col, dict) else {}
        cards = col.get("cards") if isinstance(col.get("cards"), list) else []
        columns.append({
            "title": str(col.get("title") or "未命名")[:60],
            "cards": [str(x)[:MAX_CARD_CHARS] for x in cards[:MAX_CARDS]],
        })
    return {"columns": columns}


class SaveArtifactTool(Tool):
    """Create or update a canvas artifact bound to the current conversation."""

    def name(self) -> str:
        return "save_artifact"

    def description(self) -> str:
        return (
            "把内容存成画布（artifact），在右侧画布面板里随时打开、编辑、删除。"
            "kind=board 是看板（列+卡，可拖拽）；kind=markdown 是长文；kind=html 是沙箱里跑的小工具。"
            "适合：需求拆解、验收清单、任务跟踪、一段要反复看的规格、一个自包含的小页面。"
            "不适合：一次性回答（直接在回复里说）、代码文件（用 write_file）。"
            "board 的 body 传 JSON 字符串：{\"columns\":[{\"title\":\"待办\",\"cards\":[\"…\"]}]}。"
            "要改同一块画布时带上原来的 id，createdAt 会保留。"
        )

    def needs_approval(self) -> bool:
        # 写自己的画布，不打断用户
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "kind": {
                    "type": "string",
                    "enum": list(KINDS),
                    "description": "board=看板 / markdown=长文 / html=沙箱小工具",
                },
                "title": {"type": "string", "description": "画布标题，一句话（会截到 120 字）"},
                "body": {
                    "type": "string",
                    "description": (
                        "board：JSON 字符串 {\"columns\":[{\"title\":\"待办\",\"cards\":[\"…\"]}]}；"
                        "markdown：正文；html：完整 HTML 片段"
                    ),
                },
                "id": {
                    "type": "string",
                    "description": "可选。传已有画布的 id 表示覆盖更新，不传则新建",
                },
            },
            "required": ["kind", "title", "body"],
        }

    def to_openai_schema(self) -> dict:
        return {"type": "function", "function": {
            "name": self.name(), "description": self.description(),
            "parameters": self.parameters_schema(),
        }}

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        ctx = context or {}
        conv_id = _safe_conv(ctx.get("conv_id"))
        if not conv_id:
            return ToolResult(
                content="当前没有会话上下文，无法确定画布归属：请在一次对话里调用（不要从外部直接调这个工具）。",
                is_error=True, metadata={"no_retry": True},
            )

        kind = str(args.get("kind") or "markdown").strip()
        if kind not in KINDS:
            return ToolResult(content=f"kind 只能是 {' / '.join(KINDS)}", is_error=True,
                              metadata={"no_retry": True})

        title = re.sub(r"\s+", " ", str(args.get("title") or "")).strip()[:MAX_TITLE] or "未命名画布"
        raw_body = args.get("body")

        if kind == "board":
            try:
                payload: Any = _normalize_board(raw_body)
            except ValueError as e:
                return ToolResult(content=str(e), is_error=True, metadata={"no_retry": True})
            text = json.dumps(payload, ensure_ascii=False)
        else:
            text = raw_body if isinstance(raw_body, str) else json.dumps(raw_body, ensure_ascii=False)
            if not text.strip():
                return ToolResult(content="body 不能为空", is_error=True, metadata={"no_retry": True})

        if len(text.encode("utf-8")) > MAX_BODY:
            return ToolResult(
                content=f"内容超过 {MAX_BODY // 1024}KB，请拆成多块画布（或先压缩内容）。",
                is_error=True, metadata={"no_retry": True},
            )

        root = os.path.join(_data_dir(ctx), "artifacts", conv_id)
        art_id = _safe(args.get("id")) or secrets.token_hex(5)
        path = os.path.join(root, art_id + ".json")

        created = int(time.time() * 1000)
        if os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    created = int(json.load(f).get("createdAt") or created)
            except (OSError, ValueError):
                pass

        obj = {
            "id": art_id,
            "convId": conv_id,
            "kind": kind,
            "title": title,
            "body": payload if kind == "board" else text,
            "createdAt": created,
            "updatedAt": int(time.time() * 1000),
        }
        try:
            os.makedirs(root, mode=0o700, exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                json.dump(obj, f, ensure_ascii=False, indent=2)
            os.chmod(path, 0o600)
        except OSError as e:
            return ToolResult(content=f"写画布失败：{e}", is_error=True, metadata={"no_retry": True})

        if kind == "board":
            cols = payload["columns"]
            shape = "、".join(f"{c['title']}({len(c['cards'])})" for c in cols) or "空看板"
            detail = f"看板：{shape}"
        else:
            detail = f"{kind}：{len(text)} 字符"

        return ToolResult(
            content=(
                f"已存入画布「{title}」（{detail}，id={art_id}）。"
                "右侧画布面板会立刻刷新；要改就用同一个 id 再调一次。"
            ),
            metadata={"convId": conv_id, "id": art_id, "kind": kind},
        )