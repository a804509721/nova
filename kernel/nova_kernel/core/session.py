"""Session manager - persist and restore conversations with full fidelity.

Enhanced features:
1. tool_calls are correctly deserialized on load() (not discarded as [])
2. Uses aiosqlite for non-blocking database operations
3. Session export to markdown
4. Session fork — create a new session from a specific message point
5. Session tagging — label sessions with searchable tags
6. Full-text search across session messages
"""
from __future__ import annotations

import json
import os
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from nova_kernel.core.session_state import SessionState

import aiosqlite

from nova_kernel.core.interfaces import Message, Role, SessionStore, ToolCall


class SQLiteSessionStore(SessionStore):
    """SQLite-backed session persistence using aiosqlite for async operations."""

    def __init__(self, db_path: str | None = None):
        if db_path is None:
            db_path = os.path.expanduser("~/.nova/sessions.db")
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self.db_path = db_path
        self._db: aiosqlite.Connection | None = None

    async def _ensure_db(self) -> aiosqlite.Connection:
        """Ensure database connection is open and schema is initialized."""
        if self._db is None:
            self._db = await aiosqlite.connect(self.db_path)
            await self._db.execute("""
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    messages TEXT NOT NULL,
                    metadata TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )
            """)
            await self._db.execute("""
                CREATE INDEX IF NOT EXISTS idx_sessions_updated
                ON sessions(updated_at DESC)
            """)
            # Tags table
            await self._db.execute("""
                CREATE TABLE IF NOT EXISTS session_tags (
                    session_id TEXT NOT NULL,
                    tag TEXT NOT NULL,
                    PRIMARY KEY (session_id, tag),
                    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
                )
            """)
            await self._db.execute("""
                CREATE INDEX IF NOT EXISTS idx_tags_tag
                ON session_tags(tag)
            """)
            # FTS5 for full-text search on message content
            await self._db.execute("""
                CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                    session_id, content, role
                )
            """)
            await self._db.commit()
        return self._db

    async def close(self) -> None:
        """Close the database connection."""
        if self._db is not None:
            await self._db.close()
            self._db = None

    # ------------------------------------------------------------------
    # Serialization helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _serialize_message(m: Message) -> dict:
        """Serialize a Message to a JSON-compatible dict."""
        data: dict[str, Any] = {
            "role": m.role.value,
            "content": m.content if isinstance(m.content, str) else json.dumps(m.content),
        }
        if m.tool_calls:
            data["tool_calls"] = [
                {
                    "id": tc.id,
                    "name": tc.name,
                    "arguments": tc.arguments,
                }
                for tc in m.tool_calls
            ]
        if m.tool_call_id:
            data["tool_call_id"] = m.tool_call_id
        if m.name:
            data["name"] = m.name
        if m.reasoning:
            data["reasoning"] = m.reasoning
        if m.timestamp:
            data["timestamp"] = m.timestamp
        if m.metadata:
            data["metadata"] = m.metadata
        return data

    @staticmethod
    def _deserialize_message(m: dict) -> Message:
        """Deserialize a dict back to a Message, preserving tool_calls."""
        tool_calls: list[ToolCall] = []
        if m.get("tool_calls"):
            for tc in m["tool_calls"]:
                tool_calls.append(ToolCall(
                    id=tc.get("id", ""),
                    name=tc.get("name", ""),
                    arguments=tc.get("arguments", {}),
                ))

        return Message(
            role=Role(m["role"]),
            content=m.get("content", ""),
            tool_calls=tool_calls,
            tool_call_id=m.get("tool_call_id"),
            name=m.get("name"),
            reasoning=m.get("reasoning"),
            timestamp=m.get("timestamp", 0),
            metadata=m.get("metadata", {}),
        )

    # ------------------------------------------------------------------
    # CRUD operations
    # ------------------------------------------------------------------

    async def save(self, session_id: str, messages: list[Message], metadata: dict, index: bool = True) -> None:
        """Save or update a session with full message serialization.

        Args:
            index: build the FTS search index. Checkpoint saves (mid-run)
                pass False to skip the O(n) full reindex on every iteration;
                the final save at run end indexes normally.
        """
        db = await self._ensure_db()
        now = time.time()

        msgs_json = json.dumps(
            [self._serialize_message(m) for m in messages],
            ensure_ascii=False,
        )
        meta_json = json.dumps(metadata, ensure_ascii=False)

        await db.execute(
            """
            INSERT INTO sessions (id, messages, metadata, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                messages = excluded.messages,
                metadata = excluded.metadata,
                updated_at = excluded.updated_at
            """,
            (session_id, msgs_json, meta_json, now, now),
        )

        if index:
            # Update FTS index — delete old entries and re-insert
            await db.execute("DELETE FROM messages_fts WHERE session_id = ?", (session_id,))
            for msg in messages:
                if msg.role in (Role.USER, Role.ASSISTANT) and msg.content:
                    content = msg.content if isinstance(msg.content, str) else str(msg.content)
                    await db.execute(
                        "INSERT INTO messages_fts (session_id, content, role) VALUES (?, ?, ?)",
                        (session_id, content, msg.role.value),
                    )

        await db.commit()

    async def load(self, session_id: str) -> tuple[list[Message], dict] | None:
        """Load a session, correctly deserializing all tool_calls."""
        db = await self._ensure_db()

        cursor = await db.execute(
            'SELECT messages, metadata FROM sessions WHERE id = ?',
            (session_id,),
        )
        row = await cursor.fetchone()
        if not row:
            return None

        msgs_raw = json.loads(row[0])
        messages = [self._deserialize_message(m) for m in msgs_raw]
        metadata = json.loads(row[1])
        return messages, metadata

    async def list_sessions(self) -> list[dict]:
        """List all sessions, ordered by most recently updated."""
        db = await self._ensure_db()

        cursor = await db.execute(
            "SELECT id, metadata, created_at, updated_at, messages FROM sessions "
            "ORDER BY updated_at DESC LIMIT 50"
        )
        rows = await cursor.fetchall()

        sessions: list[dict] = []
        for r in rows:
            meta = json.loads(r[1]) if r[1] else {}
            # Fetch tags
            tag_cursor = await db.execute(
                "SELECT tag FROM session_tags WHERE session_id = ?", (r[0],)
            )
            tags = [row[0] for row in await tag_cursor.fetchall()]
            # Extract first user message as preview
            preview = ""
            msg_count = 0
            try:
                msgs = json.loads(r[4]) if r[4] else []
                msg_count = len(msgs)
                for m in msgs:
                    if m.get("role") == "user" and m.get("content"):
                        content = m["content"]
                        if isinstance(content, str):
                            preview = content[:80].replace("\n", " ")
                        break
            except Exception:
                pass
            sessions.append({
                "id": r[0],
                "metadata": meta,
                "created_at": r[2],
                "updated_at": r[3],
                "tags": tags,
                "preview": preview,
                "message_count": msg_count,
            })
        return sessions

    async def delete(self, session_id: str) -> None:
        """Delete a session by ID."""
        db = await self._ensure_db()
        await db.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
        await db.execute("DELETE FROM session_tags WHERE session_id = ?", (session_id,))
        await db.execute("DELETE FROM messages_fts WHERE session_id = ?", (session_id,))
        await db.commit()

    async def get_message_count(self, session_id: str) -> int:
        """Get the number of messages in a session."""
        db = await self._ensure_db()
        cursor = await db.execute(
            "SELECT messages FROM sessions WHERE id = ?", (session_id,)
        )
        row = await cursor.fetchone()
        if not row:
            return 0
        return len(json.loads(row[0]))

    # ------------------------------------------------------------------
    # Tags
    # ------------------------------------------------------------------

    async def add_tag(self, session_id: str, tag: str) -> None:
        """Add a tag to a session."""
        db = await self._ensure_db()
        await db.execute(
            "INSERT OR IGNORE INTO session_tags (session_id, tag) VALUES (?, ?)",
            (session_id, tag),
        )
        await db.commit()

    async def remove_tag(self, session_id: str, tag: str) -> None:
        """Remove a tag from a session."""
        db = await self._ensure_db()
        await db.execute(
            "DELETE FROM session_tags WHERE session_id = ? AND tag = ?",
            (session_id, tag),
        )
        await db.commit()

    async def get_tags(self, session_id: str) -> list[str]:
        """Get all tags for a session."""
        db = await self._ensure_db()
        cursor = await db.execute(
            "SELECT tag FROM session_tags WHERE session_id = ? ORDER BY tag",
            (session_id,),
        )
        return [row[0] for row in await cursor.fetchall()]

    async def find_by_tag(self, tag: str) -> list[dict]:
        """Find sessions by tag."""
        db = await self._ensure_db()
        cursor = await db.execute(
            """
            SELECT s.id, s.metadata, s.created_at, s.updated_at
            FROM sessions s
            JOIN session_tags t ON s.id = t.session_id
            WHERE t.tag = ?
            ORDER BY s.updated_at DESC
            """,
            (tag,),
        )
        rows = await cursor.fetchall()
        sessions = []
        for r in rows:
            meta = json.loads(r[1]) if r[1] else {}
            sessions.append({
                "id": r[0],
                "metadata": meta,
                "created_at": r[2],
                "updated_at": r[3],
            })
        return sessions

    # ------------------------------------------------------------------
    # Full-text search
    # ------------------------------------------------------------------

    async def search(self, query: str, limit: int = 20) -> list[dict]:
        """Full-text search across session messages.

        Args:
            query: Search query (FTS5 syntax supported).
            limit: Maximum number of results.

        Returns:
            List of dicts with session_id, matching snippet, and session info.
        """
        db = await self._ensure_db()
        try:
            cursor = await db.execute(
                """
                SELECT session_id, snippet(messages_fts, 1, '>>>', '<<<', '...', 50) as snippet,
                       rank
                FROM messages_fts
                WHERE messages_fts MATCH ?
                ORDER BY rank
                LIMIT ?
                """,
                (query, limit),
            )
            rows = await cursor.fetchall()
            results = []
            seen_sessions: set[str] = set()
            for r in rows:
                sid = r[0]
                if sid in seen_sessions:
                    continue
                seen_sessions.add(sid)
                # Get session info
                session_cursor = await db.execute(
                    "SELECT metadata, created_at, updated_at FROM sessions WHERE id = ?",
                    (sid,),
                )
                session_row = await session_cursor.fetchone()
                meta = json.loads(session_row[0]) if session_row else {}
                results.append({
                    "session_id": sid,
                    "snippet": r[1],
                    "metadata": meta,
                    "created_at": session_row[1] if session_row else 0,
                    "updated_at": session_row[2] if session_row else 0,
                })
            return results
        except Exception as e:
            # FTS query syntax error etc.
            from nova_kernel.core.i18n import t as _t
            logger.warning("FTS search error for '%s': %s", query, e)
            return []

    # ------------------------------------------------------------------
    # Fork
    # ------------------------------------------------------------------

    async def fork(
        self,
        source_session_id: str,
        message_index: int,
        new_session_id: str | None = None,
    ) -> str | None:
        """Fork a session: create a new session from a specific message point.

        Args:
            source_session_id: The session to fork from.
            message_index: Fork at this message index (0-based, inclusive).
                           Messages up to and including this index are copied.
            new_session_id: Optional custom ID for the new session.

        Returns:
            New session ID, or None if source session not found.
        """
        result = await self.load(source_session_id)
        if not result:
            return None

        messages, metadata = result
        if message_index < 0 or message_index >= len(messages):
            message_index = len(messages) - 1

        # Copy messages up to the fork point
        forked_messages = messages[: message_index + 1]

        # Create new session
        new_id = new_session_id or f"{source_session_id}-fork-{uuid.uuid4().hex[:6]}"
        fork_metadata = {
            **metadata,
            "forked_from": source_session_id,
            "forked_at_index": message_index,
            "forked_at": time.time(),
        }

        await self.save(new_id, forked_messages, fork_metadata)
        return new_id


import logging
logger = logging.getLogger(__name__)


class SessionManager:
    """High-level session management with fork, tags, search, and export."""

    def __init__(self, store: SQLiteSessionStore):
        self.store = store
        self.current_session_id: str | None = None
        # 会话运行状态（单轮/任务/长期三层）。落盘走 metadata["session_state"]，
        # turn 层永不出库；见 core/session_state.py。
        self.state = SessionState()

    async def create(self, metadata: dict | None = None) -> str:
        """Create a new session."""
        session_id = str(uuid.uuid4())[:8]
        self.current_session_id = session_id
        await self.store.save(session_id, [], metadata or {})
        return session_id

    async def save(self, messages: list[Message], metadata: dict | None = None) -> None:
        """Save current session."""
        if not self.current_session_id:
            self.current_session_id = await self.create()
        meta = dict(metadata or {})
        snap = self.state.snapshot()
        if snap:
            meta["session_state"] = snap
        await self.store.save(self.current_session_id, messages, meta)

    async def save_for(
        self, session_id: str, messages: list[Message], metadata: dict | None = None
    ) -> None:
        """保存到指定会话（外壳持有 sid 时用，避免再 create 出一份空会话）。

        与 ``save()`` 的唯一差别：先把 current_session_id 对齐到目标会话，
        这样 ``state.snapshot()`` 也落到同一个 metadata 里。
        """
        if session_id:
            self.current_session_id = session_id
        await self.save(messages, metadata)

    async def resume(self, session_id: str) -> list[Message] | None:
        """Resume a previous session."""
        result = await self.store.load(session_id)
        if result:
            self.current_session_id = session_id
            messages, metadata = result[0], (result[1] or {})
            self.state.restore(metadata.get("session_state"))
            return messages
        return None

    async def list_recent(self, limit: int = 20) -> list[dict]:
        """List recent sessions."""
        sessions = await self.store.list_sessions()
        return sessions[:limit]

    async def fork(self, source_session_id: str, message_index: int) -> str | None:
        """Fork a session from a message point.

        Args:
            source_session_id: Session to fork.
            message_index: Fork at this message index.

        Returns:
            New session ID.
        """
        new_id = await self.store.fork(source_session_id, message_index)
        if new_id:
            self.current_session_id = new_id
        return new_id

    # ── Tags ────────────────────────────────────────────────────────────

    async def tag(self, session_id: str, tag: str) -> None:
        """Add a tag to a session."""
        await self.store.add_tag(session_id, tag)

    async def untag(self, session_id: str, tag: str) -> None:
        """Remove a tag from a session."""
        await self.store.remove_tag(session_id, tag)

    async def get_tags(self, session_id: str) -> list[str]:
        """Get all tags for a session."""
        return await self.store.get_tags(session_id)

    async def find_by_tag(self, tag: str) -> list[dict]:
        """Find sessions by tag."""
        return await self.store.find_by_tag(tag)

    # ── Search ──────────────────────────────────────────────────────────

    async def search(self, query: str, limit: int = 20) -> list[dict]:
        """Full-text search across session messages."""
        return await self.store.search(query, limit)

    # ── Export ───────────────────────────────────────────────────────────

    async def export_markdown(self, session_id: str | None = None) -> str | None:
        """Export a session as readable markdown."""
        sid = session_id or self.current_session_id
        if not sid:
            return None

        result = await self.store.load(sid)
        if not result:
            return None

        messages, metadata = result
        lines: list[str] = []

        # Header
        lines.append(f"# Session: {sid}")
        created_at = metadata.get("created_at")
        if created_at:
            try:
                dt = datetime.fromtimestamp(created_at)
                lines.append(f"**Date:** {dt.strftime('%Y-%m-%d %H:%M:%S')}")
            except (ValueError, OSError):
                pass
        if metadata.get("model"):
            lines.append(f"**Model:** {metadata['model']}")
        if metadata.get("workspace"):
            lines.append(f"**Workspace:** {metadata['workspace']}")
        if metadata.get("forked_from"):
            lines.append(f"**Forked from:** {metadata['forked_from']} (at message #{metadata.get('forked_at_index', '?')})")
        # Tags
        tags = await self.store.get_tags(sid)
        if tags:
            lines.append(f"**Tags:** {', '.join(tags)}")
        lines.append("")
        lines.append("---")
        lines.append("")

        # Messages
        for i, msg in enumerate(messages):
            role_label = {
                Role.USER: "🧑 **User**",
                Role.ASSISTANT: "🤖 **Assistant**",
                Role.SYSTEM: "⚙️ **System**",
                Role.TOOL: "🔧 **Tool**",
            }.get(msg.role, f"**{msg.role.value}**")

            lines.append(f"### [{i}] {role_label}")

            if msg.content:
                lines.append("")
                lines.append(msg.content if isinstance(msg.content, str) else str(msg.content))

            if msg.reasoning:
                lines.append("")
                lines.append(f"<details><summary>💭 Reasoning</summary>\n\n{msg.reasoning}\n\n</details>")

            if msg.tool_calls:
                lines.append("")
                lines.append("**Tool Calls:**")
                for tc in msg.tool_calls:
                    args_str = json.dumps(tc.arguments, indent=2, ensure_ascii=False)
                    lines.append(f"- `{tc.name}` (id: `{tc.id}`)")
                    lines.append(f"  ```json\n  {args_str}\n  ```")

            if msg.tool_call_id:
                lines.append(f"*(Result for tool call `{msg.tool_call_id}`)*")

            lines.append("")
            lines.append("---")
            lines.append("")

        return "\n".join(lines)

    async def export_and_save(
        self,
        output_path: str,
        session_id: str | None = None,
    ) -> bool:
        """Export session to a markdown file."""
        content = await self.export_markdown(session_id)
        if content is None:
            return False

        os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
        with open(output_path, "w", encoding="utf-8") as f:
            f.write(content)
        return True


# ---------------------------------------------------------------------------
# Auto-title generation
# ---------------------------------------------------------------------------

import re as _re

_STOP_WORDS = frozenset({
    "的", "了", "是", "在", "我", "有", "和", "就", "不", "人", "都", "一", "一个",
    "上", "也", "很", "到", "说", "要", "去", "你", "会", "着", "没有", "看", "好",
    "the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "do", "does", "did", "will", "would", "could",
    "should", "may", "might", "can", "to", "of", "in", "for", "on", "with",
    "at", "by", "from", "as", "into", "through", "during", "before", "after",
    "and", "but", "or", "nor", "not", "so", "yet", "both", "either", "neither",
    "each", "every", "all", "any", "few", "more", "most", "other", "some", "such",
    "no", "only", "own", "same", "than", "too", "very", "just", "because",
    "please", "help", "me", "i", "my", "your", "we", "they", "it", "this", "that",
    "these", "those", "what", "which", "who", "whom", "how", "when", "where", "why",
    "帮我", "请", "一下", "怎么", "什么", "可以", "能不能", "需要", "想", "要",
})


def auto_title(first_message: str, max_len: int = 30) -> str:
    """Generate a short session title from the first user message.

    Strategy:
    1. Strip greetings, punctuation, stop words
    2. Extract key noun phrases / verbs
    3. Truncate to max_len chars
    4. Fall back to raw message if processing produces empty result
    """
    if not first_message or not first_message.strip():
        return "新会话"

    raw = first_message.strip()
    text = raw

    # Remove code blocks
    text = _re.sub(r"```[\s\S]*?```", "", text)
    text = _re.sub(r"`[^`]+`", "", text)
    text = _re.sub(r"https?://\S+", "", text)
    text = _re.sub(r"[#*_~>\[\]()!]", "", text)

    # Take first non-empty line
    lines = [l.strip() for l in text.split("\n") if l.strip()]
    if not lines:
        return raw[:max_len]
    text = lines[0]

    # Remove common prefixes
    text = _re.sub(r"^(你好|hi|hello|hey|嗨|喂)[,，!！\s]*", "", text, flags=_re.IGNORECASE)

    # If it's a request, extract the topic
    m = _re.match(r"^(?:怎么|如何|怎样|请|帮我|帮|能不能|可以|需要|想|要|给我)\s*(.{2,})", text)
    if m:
        text = m.group(1)

    # Remove stop words for longer texts
    if len(text) > 10:
        words = _re.findall(r"[\u4e00-\u9fff]+|[a-zA-Z][a-zA-Z'-]*[a-zA-Z]+|[a-zA-Z]+|\d+", text)
        filtered = [w for w in words if w.lower() not in _STOP_WORDS and len(w) > 1 and not (len(w) == 1 and w.isalpha())]
        if filtered:
            # Check if mostly CJK or mostly Latin
            cjk_count = sum(1 for w in filtered if _re.match(r"[\u4e00-\u9fff]", w))
            if cjk_count > len(filtered) * 0.3:
                # CJK: join without space
                text = "".join(filtered[:8])
            else:
                # Latin: join with space
                text = " ".join(filtered[:8])

    text = _re.sub(r"[,，。.!?！？;；:：\s]+$", "", text).strip()

    # Fall back to raw message if processing produced empty result
    if not text:
        # Use first non-empty line of raw message, stripped of punctuation
        fallback = _re.sub(r"[,，。.!?！？;；:：\s]+$", "", raw.split("\n")[0].strip())
        return fallback[:max_len] if fallback else "新会话"

    if len(text) > max_len:
        text = text[:max_len].rstrip()

    return text
