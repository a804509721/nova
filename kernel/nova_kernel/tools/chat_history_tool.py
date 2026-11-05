"""Chat history search tool for the Nova kernel.

Lets the agent search the Nova shell's conversation history
(data/conversations.json). This answers questions like
「帮我找之前关于 XX 的对话」 without falling back to git/workspace tools.

The data dir is provided by the shell via the NOVA_DATA_DIR env var
(falls back to ./data relative to the kernel repo root).
"""

from __future__ import annotations

import json
import logging
import os
import time
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult

logger = logging.getLogger(__name__)

_MAX_SNIPPET = 220


def _conversations_file() -> str:
    data_dir = os.environ.get("NOVA_DATA_DIR")
    if not data_dir:
        # 回退：内核仓库根的 data/（kernel/ 的上一级）
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        data_dir = os.path.join(os.path.dirname(root), "data")
    return os.path.join(data_dir, "conversations.json")


def _load_conversations() -> list[dict[str, Any]]:
    path = _conversations_file()
    if not os.path.exists(path):
        return []
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        logger.warning("chat_search: cannot read %s: %s", path, e)
        return []
    return data if isinstance(data, list) else data.get("conversations") or []


def _snippet(text: str, query: str, width: int = _MAX_SNIPPET) -> str:
    text = " ".join(str(text).split())
    idx = text.lower().find(query.lower())
    if idx < 0:
        return text[:width] + ("…" if len(text) > width else "")
    start = max(0, idx - width // 3)
    frag = text[start:start + width]
    return ("…" if start > 0 else "") + frag + ("…" if start + width < len(text) else "")


def _fuzzy_score(convs, query: str, now_ms: float) -> list[tuple[float, dict[str, Any], list[str]]]:
    """精确子串无命中时的中文模糊回退：按查询字符覆盖率打分。

    中文没有分词，整词匹配太脆（「聊天记录」搜不到「聊天对话」）；
    以查询里去掉空白后的字符集合在标题/消息中的覆盖比例近似相关度。
    """
    chars = {ch for ch in query.replace(" ", "").replace("\u3000", "") if ch}
    if not chars:
        return []
    scored: list[tuple[float, dict[str, Any], list[str]]] = []
    for c in convs:
        title = str(c.get("title") or "")
        msgs = c.get("messages") or []
        title_cov = len(chars & set(title)) / len(chars)
        best_cov, best_msg = 0.0, ""
        for m in msgs:
            content = " ".join(str(m.get("content") or "").split())
            if not content:
                continue
            cov = len(chars & set(content)) / len(chars)
            if cov > best_cov:
                best_cov, best_msg = cov, content
        cov = max(title_cov * 1.2, best_cov)
        if cov < 0.6:
            continue  # 覆盖太低视为噪声
        hits = []
        if title_cov >= 0.6:
            hits.append("标题接近：" + title[:80])
        if best_msg:
            hits.append(_snippet(best_msg, max(query.split(), key=len) if query.split() else query))
        age_days = max(0.0, (now_ms - float(c.get("updatedAt") or 0)) / 86400000)
        score = round(cov * 6 + max(0.0, 2.0 - age_days / 15), 1)
        scored.append((score, c, hits or ["（无预览）"]))
    scored.sort(key=lambda x: -x[0])
    return scored


class ChatSearchTool(Tool):
    """Search past Nova chat conversations."""

    def name(self) -> str:
        return "chat_search"

    def description(self) -> str:
        return (
            "Search the user's Nova chat history (past conversations stored by the "
            "shell). Use this whenever the user asks about previous chats, past "
            "discussions, or says things like 「找一下之前的对话/聊天记录」. Do NOT "
            "use git or file tools for this. Returns the most relevant conversations "
            "with matched message snippets."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Keywords to search for in past conversations",
                },
                "limit": {
                    "type": "integer",
                    "description": "Max conversations to return (default 5, max 10)",
                },
            },
            "required": ["query"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        query = str(args.get("query") or "").strip()
        if not query:
            return ToolResult(content="query 不能为空", is_error=True)
        limit = max(1, min(int(args.get("limit") or 5), 10))

        convs = _load_conversations()
        if not convs:
            return ToolResult(content="（暂无聊天记录）")

        q_lower = query.lower()
        scored: list[tuple[float, dict[str, Any], list[str]]] = []
        now_ms = time.time() * 1000
        for c in convs:
            title = str(c.get("title") or "")
            msgs = c.get("messages") or []
            hits: list[str] = []
            score = 0.0
            if q_lower in title.lower():
                score += 5.0
                hits.append("标题命中：" + _snippet(title, query, 80))
            for m in msgs:
                content = str(m.get("content") or "")
                if not content or q_lower not in content.lower():
                    continue
                role = m.get("role") or "user"
                score += 1.0 if role == "user" else 0.6
                if len(hits) < 3:
                    hits.append(f"[{role}] " + _snippet(content, query))
            if score > 0:
                # 近期对话加权（30 天内线性衰减加成，最多 +2）
                age_days = max(0.0, (now_ms - float(c.get("updatedAt") or 0)) / 86400000)
                score += max(0.0, 2.0 - age_days / 15)
                scored.append((score, c, hits))

        scored.sort(key=lambda x: -x[0])
        if not scored:
            scored = _fuzzy_score(convs, query, now_ms)
        picked = scored[:limit]

        if not picked:
            return ToolResult(
                content=f"（在 {len(convs)} 个历史会话中没有找到与「{query}」相关的记录）"
            )

        lines = [f"共 {len(convs)} 个历史会话，命中 {len(scored)} 个，最相关的 {len(picked)} 个："]
        for score, c, hits in picked:
            ts = time.strftime("%Y-%m-%d %H:%M", time.localtime(float(c.get("updatedAt") or 0) / 1000))
            lines.append(f"\n### 《{c.get('title') or '未命名会话'}》（{ts}，相关度 {score:.1f}）")
            for h in hits:
                lines.append("- " + h)
        return ToolResult(content="\n".join(lines))
