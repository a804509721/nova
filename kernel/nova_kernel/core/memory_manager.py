"""Memory manager - three-layer persistent memory system.

Layers:
  - Short-term: current session context (auto-managed, ephemeral)
  - Project: project-specific rules and knowledge (.nova/memory.yaml)
  - Global: user preferences and patterns (~/.nova/memory.yaml)

Each entry is tagged with metadata for search and retrieval.
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from nova_kernel.core.semantic_memory import SemanticMemoryIndex


def _stable_entry_id(text: str) -> str:
    """由文本派生的稳定 id。

    故意不用随机 uuid：老记忆文件里没有 id 字段，重放时必须算出**同一个** id，
    否则每次启动 id 都会变，撤销路径就废了。
    """
    import hashlib

    return hashlib.sha1(text.strip().encode("utf-8")).hexdigest()[:8]


@dataclass
class MemoryEntry:
    """A single memory entry with metadata."""
    text: str
    tags: list[str] = field(default_factory=list)
    source: str = ""          # "user", "auto", "session"
    created_at: float = 0.0   # unix timestamp
    priority: int = 0          # higher = more important
    id: str = ""               # 8 位短 id，用于按 id 撤销（旧数据自动补齐）
    origin: str = ""           # 来源：会话 id / 抽取规则，撤销时用来判断可信度
    hits: int = 0              # 被检索选中过多少次（M3-D 淘汰打分用）
    last_used: float = 0.0     # 最近一次被选中注入的时间戳

    def __post_init__(self):
        if not self.created_at:
            self.created_at = time.time()
        if not self.id:
            self.id = _stable_entry_id(self.text)

    def touch(self, now: float | None = None) -> None:
        """记一次命中。淘汰策略靠它区分「常用」和「压箱底」。"""
        self.hits += 1
        self.last_used = now if now is not None else time.time()

    def to_dict(self) -> dict[str, Any]:
        return {
            "text": self.text,
            "tags": self.tags,
            "source": self.source,
            "created_at": self.created_at,
            "priority": self.priority,
            "id": self.id,
            "origin": self.origin,
            "hits": self.hits,
            "last_used": self.last_used,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MemoryEntry:
        if isinstance(data, str):
            # Backwards compat: plain string entries
            return cls(text=data)
        return cls(
            text=data.get("text", ""),
            tags=data.get("tags", []),
            source=data.get("source", ""),
            created_at=data.get("created_at", 0),
            priority=data.get("priority", 0),
            id=data.get("id", ""),
            origin=data.get("origin", ""),
            hits=int(data.get("hits", 0) or 0),
            last_used=float(data.get("last_used", 0) or 0),
        )


@dataclass
class MemoryLayer:
    """A single memory layer with tagged entries."""
    name: str
    entries: list[MemoryEntry] = field(default_factory=list)
    max_entries: int = 200

    def add(
        self,
        text: str,
        tags: list[str] | None = None,
        source: str = "",
        priority: int = 0,
        origin: str = "",
    ) -> MemoryEntry:
        """Add an entry, deduplicating by text."""
        # Deduplicate
        for existing in self.entries:
            if existing.text == text:
                # Update tags if new ones provided
                if tags:
                    for t in tags:
                        if t not in existing.tags:
                            existing.tags.append(t)
                if origin and not existing.origin:
                    existing.origin = origin
                return existing

        entry = MemoryEntry(
            text=text, tags=tags or [], source=source, priority=priority, origin=origin
        )
        self.entries.append(entry)

        if len(self.entries) > self.max_entries:
            self.evict()

        return entry

    def evict(self) -> list[MemoryEntry]:
        """超限时按保留分淘汰（M3-D）。

        原来是 `sort(key=(-priority, created_at))` 然后截断——只看优先级和年龄，
        等于把「被反复命中但优先级不高」的记忆和无用条目一起扔。现在按
        priority + 命中次数 - 老化 综合打分，且 pinned 标签永不淘汰。
        """
        from nova_kernel.core.memory_retrieval import prune_plan

        keep, drop = prune_plan(self.entries, max_entries=self.max_entries)
        if drop:
            self.entries = keep
            logging.getLogger(__name__).info(
                "记忆层 %s 淘汰 %d 条（超 %d 上限）", self.name, len(drop), self.max_entries
            )
        return drop

    def remove(self, text: str) -> bool:
        """Remove an entry by text match."""
        before = len(self.entries)
        self.entries = [e for e in self.entries if e.text != text]
        return len(self.entries) < before

    def remove_by_id(self, entry_id: str) -> MemoryEntry | None:
        """按 id 删除，支持唯一前缀（打前 4 位也行）。

        按文本删除太脆：长条目根本打不全，所以撤销路径必须走 id。
        前缀有歧义时不猜，直接返回 None 让调用方打全。
        """
        if not entry_id or len(entry_id) < 3:
            return None
        for i, entry in enumerate(self.entries):
            if entry.id == entry_id:
                return self.entries.pop(i)
        hits = [i for i, entry in enumerate(self.entries) if entry.id.startswith(entry_id)]
        if len(hits) == 1:
            return self.entries.pop(hits[0])
        return None

    def search(self, query: str, tags: list[str] | None = None) -> list[MemoryEntry]:
        """Search entries by text content and/or tags."""
        results = []
        query_lower = query.lower() if query else ""
        tag_set = set(tags) if tags else set()

        for entry in self.entries:
            # Tag filter
            if tag_set and not tag_set.intersection(entry.tags):
                continue
            # Text filter
            if query_lower and query_lower not in entry.text.lower():
                continue
            results.append(entry)

        # Sort by priority (desc) then recency (desc)
        results.sort(key=lambda e: (-e.priority, -e.created_at))
        return results

    def get_text(self) -> str:
        """Get all entries as formatted text."""
        if not self.entries:
            return ""
        lines = []
        for e in self.entries:
            tag_str = f" [{', '.join(e.tags)}]" if e.tags else ""
            lines.append(f"- {e.text}{tag_str}")
        return "\n".join(lines)

    def to_list(self) -> list[dict[str, Any]]:
        """Serialize entries for YAML/JSON."""
        return [e.to_dict() for e in self.entries]

    def from_list(self, data: list) -> None:
        """Deserialize entries from YAML/JSON."""
        self.entries = []
        for item in data:
            self.entries.append(MemoryEntry.from_dict(item))


# 一次性指令不该变成长期记忆。
# 用户说「不要再次重启工作台」，那是对**这一轮**的动作约束；存成 avoid 之后，
# 下次遇到同名动作模型会先犹豫一次——记忆反而在教模型犯错。2026-11-23 实测：
# 连着三行 avoid 里两行是我自己上一轮的动作（画图、重启），不是用户的禁令。
_EPHEMERAL_MARKERS = (
    "这次", "本轮", "这一轮", "本次", "再次", "现在", "刚才", "暂时",
    "先别", "今天", "这一版", "刚才那",
)
_DURABLE_MARKERS = (
    "以后", "每次", "永远", "一直", "记住", "长期", "始终", "再也",
    "always", "from now on", "never again",
)


_FRAGMENT_HEAD = ("的", "了", "也", "都", "就", "那", "吗", "呢", "吧", "啊", "嘛")
_FRAGMENT_TAIL = ("吗", "呢", "吧", "啊", "嘛")


def _looks_like_fragment(text: str) -> bool:
    """碎渣判定：抽出来的到底是一句事实，还是半句话。

    实测踩坑（2026-11-23）：``的也是这样吗`` 与 ``用 path 一次画完整个心``
    都曾被抽进来并晋升成长期规律，之后每轮注入，纯属噪声。
    抽取正则只认关键词，不认句子完整性，所以在两道门上都补这一层。
    """
    t = (text or "").strip()
    if not t:
        return True
    # 以虚词开头 = 明显被截断的后半句
    if t[0] in _FRAGMENT_HEAD:
        return True
    # 以语气词结尾的短句 = 提问/附和，不是事实
    if t[-1] in _FRAGMENT_TAIL and len(t) <= 12:
        return True
    # 极短且无任何实义符号（英文/数字）→ 多半是口头碎渣
    # 阈值取 4：3 字以内几乎不可能是完整事实，4 字起要放行（「我叫陛下」）
    if len(t) < 4 and not re.search(r"[a-zA-Z0-9]", t):
        return True
    return False


def _is_durable(text: str) -> bool:
    """判断一句抽取结果是否值得长期保存。

    碎渣 → 不收；有长期信号词 → 收；带一次性时间/重复动作词 → 不收；
    两者都没有 → 收（保守，避免误杀「别用 jQuery」这类真偏好）。
    """
    if _looks_like_fragment(text):
        return False
    low = text.lower()
    if any(m in low for m in _DURABLE_MARKERS):
        return True
    if any(m in low for m in _EPHEMERAL_MARKERS):
        return False
    return True


# Auto-extraction patterns
_AUTO_PATTERNS = [
    # User preferences
    (r"(?:我|我们|I|we)\s*(?:喜欢|偏好|prefer|like)\s*(.+?)(?:[。.，,；;]|$)", "preference"),
    (r"(?:不要|别|don'?t|never)\s*(.+?)(?:[。.，,；;]|$)", "avoid"),
    # Technical facts
    (r"(?:用的是|使用|using|uses)\s*(.+?)(?:[。.，,；;]|$)", "tech-stack"),
    (r"(?:项目|project)\s*(?:叫|名为|is called|name)\s*[\"']?(.+?)[\"']?(?:[。.，,；;]|$)", "project"),
    # Environment
    (r"(?:系统|OS|system)\s*(?:是|is)\s*(.+?)(?:[。.，,；;]|$)", "environment"),
    (r"(?:Python|Node|Go|Rust)\s*(?:版本|version)\s*(?:是|is)?\s*(\S+)", "environment"),
    # Code patterns
    (r"(?:函数|function|def)\s+(\w+)\s*(?:\(|——|—)\s*(.+?)(?:[。.，,；;]|$)", "code-pattern"),
    (r"(?:bug|错误|error|issue)\s*[:：]\s*(.+?)(?:[。.，,；;]|$)", "bug"),
    # Decisions
    (r"(?:决定|decided|chose|选择)\s*(?:用|to use|使用)?\s*(.+?)(?:[。.，,；;]|$)", "decision"),
    # Names & people
    (r"(?:我叫|my name is|我是|I am)\s*(.+?)(?:[。.，,；;]|$)", "identity"),
]

class MemoryManager:
    """
    Three-layer memory system with search, auto-extraction, and persistence.

    Layers (by priority):
      1. Global (~/.nova/memory.yaml) — user preferences, patterns
      2. Project (.nova/memory.yaml) — project-specific knowledge
      3. Short-term (ephemeral) — current session context
    """

    def __init__(self, workspace: str = "."):
        self.workspace = workspace
        self.short_term = MemoryLayer(name="short_term", max_entries=100)
        self.project = MemoryLayer(name="project", max_entries=200)
        self.global_mem = MemoryLayer(name="global", max_entries=500)
        self._auto_extract_enabled = True
        self._semantic_index = SemanticMemoryIndex()
        self._load_persistent()
        self._rebuild_semantic_index()

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------

    def _load_persistent(self):
        """Load persistent memory from disk."""
        # Global memory
        global_path = os.path.expanduser("~/.nova/memory.yaml")
        if os.path.exists(global_path):
            try:
                with open(global_path) as f:
                    data = yaml.safe_load(f) or {}
                self.global_mem.from_list(data.get("entries", []))
            except Exception:
                pass

        # Project memory
        project_path = os.path.join(self.workspace, ".nova/memory.yaml")
        if os.path.exists(project_path):
            try:
                with open(project_path) as f:
                    data = yaml.safe_load(f) or {}
                self.project.from_list(data.get("entries", []))
            except Exception:
                pass

    def save_project(self):
        """Save project memory to disk."""
        project_dir = os.path.join(self.workspace, ".nova")
        os.makedirs(project_dir, exist_ok=True)
        path = os.path.join(project_dir, "memory.yaml")
        with open(path, "w") as f:
            yaml.dump(
                {"entries": self.project.to_list()},
                f, allow_unicode=True, default_flow_style=False,
            )

    def save_global(self):
        """Save global memory to disk."""
        path = os.path.expanduser("~/.nova/memory.yaml")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            yaml.dump(
                {"entries": self.global_mem.to_list()},
                f, allow_unicode=True, default_flow_style=False,
            )

    # ------------------------------------------------------------------
    # Add / Remove
    # ------------------------------------------------------------------

    def add_short_term(self, text: str, tags: list[str] | None = None, priority: int = 0) -> MemoryEntry:
        """Add a short-term (session) memory entry."""
        entry = self.short_term.add(text, tags=tags, source="session", priority=priority)
        self._rebuild_semantic_index()
        return entry

    def add_project(self, text: str, tags: list[str] | None = None, priority: int = 0) -> MemoryEntry:
        """Add a project memory entry (persisted)."""
        entry = self.project.add(text, tags=tags, source="user", priority=priority)
        self.save_project()
        self._rebuild_semantic_index()
        return entry

    def add_global(self, text: str, tags: list[str] | None = None, priority: int = 0) -> MemoryEntry:
        """Add a global memory entry (persisted)."""
        entry = self.global_mem.add(text, tags=tags, source="user", priority=priority)
        self.save_global()
        self._rebuild_semantic_index()
        return entry

    def remove_entry(self, entry_id: str, layer: str | None = None) -> dict[str, Any] | None:
        """按 id 删除条目——记错了的撤销路径。

        layer 为 None 时按 short_term → project → global 依次查找。
        返回被删条目的快照（便于回显「删了哪条」），找不到返回 None。
        """
        if not entry_id or len(entry_id) < 3:
            return None
        targets = {
            "short_term": (self.short_term, None),
            "project": (self.project, self.save_project),
            "global": (self.global_mem, self.save_global),
        }
        for name in ([layer] if layer else ["short_term", "project", "global"]):
            if name not in targets:
                continue
            target, save = targets[name]
            removed = target.remove_by_id(entry_id)
            if removed is None:
                continue
            if save is not None:
                save()
            self._rebuild_semantic_index()
            return {
                "id": removed.id,
                "layer": name,
                "text": removed.text,
                "tags": removed.tags,
                "source": removed.source,
            }
        return None

    def list_entries(self, layer: str = "project") -> list[dict[str, Any]]:
        """列出某个层级的条目（含 id），供撤销时查 id。"""
        target = {"short_term": self.short_term, "project": self.project, "global": self.global_mem}.get(layer)
        if target is None:
            return []
        return [
            {
                "id": e.id,
                "text": e.text,
                "tags": e.tags,
                "source": e.source,
                "priority": e.priority,
                "created_at": e.created_at,
            }
            for e in target.entries
        ]

    def remove_project(self, text: str) -> bool:
        """Remove a project memory entry."""
        result = self.project.remove(text)
        if result:
            self.save_project()
        return result

    def remove_global(self, text: str) -> bool:
        """Remove a global memory entry."""
        result = self.global_mem.remove(text)
        if result:
            self.save_global()
        return result

    # ------------------------------------------------------------------
    # Search
    # ------------------------------------------------------------------

    def _rebuild_semantic_index(self):
        """Rebuild the semantic search index from all layers."""
        self._semantic_index = SemanticMemoryIndex()
        for entry in self.global_mem.entries:
            self._semantic_index.add(entry.text, entry.tags, entry.source, entry.created_at, entry.priority)
        for entry in self.project.entries:
            self._semantic_index.add(entry.text, entry.tags, entry.source, entry.created_at, entry.priority)
        for entry in self.short_term.entries:
            self._semantic_index.add(entry.text, entry.tags, entry.source, entry.created_at, entry.priority)

    def search(self, query: str, tags: list[str] | None = None, layer: str | None = None,
               use_semantic: bool = True) -> list[tuple[str, MemoryEntry]]:
        """Search across memory layers with optional semantic search.
        If use_semantic=True and query is non-empty, uses TF-IDF semantic search
        with time decay and priority boosting. Otherwise falls back to substring match.
        """
        if use_semantic and query and query.strip():
            # Semantic search across all layers
            scored = self._semantic_index.search(query, top_k=15, tags=tags)
            results = []
            for r in scored:
                # Find which layer this entry belongs to
                layer_name = "short_term"  # default
                for name, mem in [("global", self.global_mem), ("project", self.project), ("short_term", self.short_term)]:
                    for e in mem.entries:
                        if e.text == r.text:
                            layer_name = name
                            break
                if layer and layer_name != layer:
                    continue
                entry = MemoryEntry(text=r.text, tags=r.tags, source=r.source, created_at=r.created_at, priority=r.priority)
                results.append((layer_name, entry))
            return results
        # Fallback: substring search
        results = []
        layers = {
            "global": self.global_mem,
            "project": self.project,
            "short_term": self.short_term,
        }
        if layer:
            layers = {layer: layers[layer]}

        for name, mem in layers.items():
            for entry in mem.search(query, tags=tags):
                results.append((name, entry))

        # Sort by priority then recency
        results.sort(key=lambda x: (-x[1].priority, -x[1].created_at))
        return results

    def get_by_tags(self, tags: list[str]) -> list[tuple[str, MemoryEntry]]:
        """Get all entries matching any of the given tags."""
        return self.search("", tags=tags)

    # ------------------------------------------------------------------
    # Auto-extraction from user messages
    # ------------------------------------------------------------------

    def auto_extract(self, user_message: str, conv_id: str = "") -> list[MemoryEntry]:
        """Extract facts from a user message and add to short-term memory.

        ``conv_id`` 记进 ``origin``：以后撤销或复核某条自动记忆时，能查到它
        是从哪个会话抽出来的，而不是只知道「反正是 auto」（G1-M2-A）。

        Returns list of newly extracted entries.
        """
        if not self._auto_extract_enabled:
            return []

        extracted = []
        for pattern, tag in _AUTO_PATTERNS:
            matches = re.findall(pattern, user_message, re.IGNORECASE)
            for match in matches:
                # 有分组数 >1 的规则（code-pattern）findall 会返回 tuple，
                # 直接 .strip() 会 AttributeError，让整轮抽取静默失效。
                if isinstance(match, tuple):
                    match = next((m for m in match if m), "")
                if not isinstance(match, str):
                    continue
                text = match.strip()
                if len(text) < 2 or len(text) > 200:
                    continue
                if not _is_durable(text):
                    continue
                origin = f"conv:{conv_id}|{tag}" if conv_id else f"auto|{tag}"
                entry = self.short_term.add(
                    text, tags=[tag, "auto-extracted"], source="auto", origin=origin
                )
                extracted.append(entry)
        if extracted:
            self._rebuild_semantic_index()
            # 抽到就落盘：原来只躺在 short_term，进程一退全丢。
            # promote 内部按 text 去重，重复消息不会写重复行。
            try:
                self.promote_short_term()
            except Exception as exc:
                import logging

                logging.getLogger(__name__).warning("promote after extract failed: %s", exc)

        return extracted

    def prune(self, ttl_days: float | None = None) -> dict[str, int]:
        """按分层策略清理记忆（G1-M3-D），返回每层淘汰条数。

        - pinned 标签（硬约束/教训/画像/目标）永不清理，无论多老。
        - 事实流：超过 ``ttl_days`` 天没被命中过且从未被选中 → 清。
        - 其余超限的按 ``retention_score`` 打分淘汰（由 ``evict`` 负责）。
        """
        from .memory_retrieval import FACT_TTL_DAYS, prune_plan

        ttl = FACT_TTL_DAYS if ttl_days is None else ttl_days
        stats: dict[str, int] = {}
        for name, mem, saver in (
            ("short_term", self.short_term, None),
            ("project", self.project, self.save_project),
            ("global", self.global_mem, self.save_global),
        ):
            keep, drop = prune_plan(mem.entries, ttl_days=ttl)
            if drop:
                mem.entries = keep
                stats[name] = len(drop)
                if saver:
                    saver()
        if stats:
            self._rebuild_semantic_index()
        return stats

    # ------------------------------------------------------------------
    # Context building (for prompt injection)
    # ------------------------------------------------------------------

    def promote_short_term(self, layer: str = "project") -> int:
        """把短期记忆里够格的事实晋升为长期记忆并落盘（G1-M1-A「炼」）。

        为什么要它：``auto_extract()`` 抽出来的偏好/约束原来只躺在 short_term，
        进程一退就没了 —— 这就是"只存不学"的根因。这里在每次构建 prompt 前
        顺带把够格的条目搬到 project/global 层并写盘，靠 text 去重保证幂等，
        不需要额外的调度器或定时任务。

        保守起见只搬 ``PROMOTE_TAGS`` 里的类别，并打上 ``auto-promoted`` 标记，
        便于日后按标记批量清理脏记忆。
        """
        from .memory_retrieval import PROMOTE_TAGS

        target = self.global_mem if layer == "global" else self.project
        existing = {(e.text or "").strip() for e in target.entries}
        promoted = 0
        for entry in list(self.short_term.entries):
            text = (entry.text or "").strip()
            if len(text) < 6 or text in existing:
                continue
            # 碎渣永不晋升：晋升是「短期事实 → 长期规律」的关键一跳，
            # 让半句话成为规律，代价是之后每一轮都被它污染。
            if _looks_like_fragment(text):
                continue
            if not PROMOTE_TAGS.intersection(entry.tags or ()):
                continue
            tags = [t for t in (entry.tags or []) if t != "auto-extracted"]
            target.add(text, tags=tags + ["auto-promoted"], source="auto-promoted", priority=1)
            existing.add(text)
            promoted += 1
        if promoted:
            self.save_project()
            self._rebuild_semantic_index()
            import logging

            logging.getLogger(__name__).info(
                "Promoted %d short-term entries into %s", promoted, target.name
            )
        return promoted

    # ------------------------------------------------------------------
    # 用户画像（G5-M3）
    # ------------------------------------------------------------------

    def get_profile(self, max_entries: int = 8, max_chars: int = 700) -> str:
        """从长期层（global + project）聚合画像类条目为紧凑段落。

        零 LLM、零外部依赖：条目增删自动反映，prompt 每次装配时现算；
        只认 PROMOTE_TAGS 里的画像类标签（偏好/身份/环境/约束/禁忌/教训），
        事实流水不进画像。排序：priority > 命中次数 > 新旧。
        """
        try:
            from .profile import build_profile_text
        except Exception:
            return ""
        try:
            from .memory_retrieval import PROMOTE_TAGS
        except Exception:
            PROMOTE_TAGS = {"preference", "identity", "environment", "constraint", "avoid", "lesson"}
        picked: list[MemoryEntry] = []
        seen: set[str] = set()
        for layer in (self.global_mem, self.project):
            for e in layer.entries:
                if not (set(e.tags or ()) & PROMOTE_TAGS):
                    continue
                if e.text in seen:
                    continue
                seen.add(e.text)
                picked.append(e)
        picked.sort(key=lambda e: (-(e.priority), -(e.hits), -e.created_at))
        return build_profile_text(picked[:max_entries], max_chars=max_chars)

    def get_context(self, query: str = "", top_k: int = 8, max_chars: int = 2600) -> str:
        """Get memory as context string for the model.

        - ``query`` 为空：全量注入（历史行为，prompt 缓存前缀稳定）。
        - ``query`` 非空：按相关度取 top-k，pinned 的教训/硬约束无条件保留
          （见 ``memory_retrieval.PINNED_TAGS``）。

        两种模式都会先尝试 ``promote_short_term()``：让抽到的偏好/约束
        自动沉淀成长期记忆 —— 否则短期层一退就丢，等于没学。
        """
        try:
            self.promote_short_term()
        except Exception as exc:  # 记忆晋升失败绝不能挡住主流程
            import logging

            logging.getLogger(__name__).warning("promote_short_term failed: %s", exc)

        parts: list[str] = []
        if query and query.strip():
            from .memory_retrieval import mark_hits, render, select

            for _name, mem, title in (
                ("global", self.global_mem, "User Preferences & Patterns"),
                ("project", self.project, "Project Knowledge"),
                ("short_term", self.short_term, "Session Context"),
            ):
                kept, omitted = select(mem.entries, query, top_k=top_k, max_chars=max_chars)
                # 记命中：淘汰打分靠它区分「常用」和「压箱底」。只改内存不写盘，
                # 下次 save_project/save_global 时顺带持久化，避免每轮 IO。
                mark_hits(kept)
                text = render(kept, omitted)
                if text:
                    parts.append(f"### {title}\n{text}")
            return "\n\n".join(parts)

        if self.global_mem.entries:
            parts.append(f"### User Preferences & Patterns\n{self.global_mem.get_text()}")
        if self.project.entries:
            parts.append(f"### Project Knowledge\n{self.project.get_text()}")
        if self.short_term.entries:
            parts.append(f"### Session Context\n{self.short_term.get_text()}")
        return "\n\n".join(parts)

    # ------------------------------------------------------------------
    # Export / Import
    # ------------------------------------------------------------------

    def export_json(self) -> str:
        """Export all memory as JSON string."""
        data = {
            "global": self.global_mem.to_list(),
            "project": self.project.to_list(),
            "short_term": self.short_term.to_list(),
        }
        return json.dumps(data, ensure_ascii=False, indent=2)

    def import_json(self, json_str: str, layer: str = "global") -> int:
        """Import entries from JSON string into specified layer.

        Returns number of entries imported.
        """
        data = json.loads(json_str)
        if isinstance(data, dict) and "entries" in data:
            entries_data = data["entries"]
        elif isinstance(data, dict) and any(k in data for k in ("global", "project", "short_term")):
            # Full export format: collect entries from all layers
            entries_data = []
            for k in ("global", "project", "short_term"):
                entries_data.extend(data.get(k, []))
        elif isinstance(data, list):
            entries_data = data
        else:
            return 0

        target = {"global": self.global_mem, "project": self.project, "short_term": self.short_term}
        mem = target.get(layer, self.global_mem)

        count = 0
        for item in entries_data:
            entry = MemoryEntry.from_dict(item)
            mem.add(entry.text, tags=entry.tags, source=entry.source, priority=entry.priority)
            count += 1

        # Persist
        if layer == "global":
            self.save_global()
        elif layer == "project":
            self.save_project()

        return count

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    def stats(self) -> dict[str, Any]:
        """Return memory statistics."""
        return {
            "global_entries": len(self.global_mem.entries),
            "project_entries": len(self.project.entries),
            "short_term_entries": len(self.short_term.entries),
            "total_entries": (
                len(self.global_mem.entries)
                + len(self.project.entries)
                + len(self.short_term.entries)
            ),
        }

    def clear_short_term(self):
        """Clear short-term memory (e.g., on new session)."""
        self.short_term.entries.clear()
