"""Task Reflection — automatic experience sedimentation.

After each task completion, the agent reflects on:
  - What worked well (patterns to repeat)
  - What went wrong (pitfalls to avoid)
  - What was learned (knowledge to remember)

These reflections are automatically saved to the memory system,
giving DevAgent the ability to learn from experience — the "soul"
that makes it feel alive and growing.

Inspired by Jarvis's methodology sedimentation system.
"""
from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any

from nova_kernel.core.interfaces import (
    Message, Role, Provider, AgentConfig,
)
from nova_kernel.core.memory import MemoryManager
from nova_kernel.core.event_bus import EventBus

logger = logging.getLogger(__name__)

# Forward reference for RulesManager (avoid circular import)
_RULES_MANAGER_CLS = None

def _get_rules_manager_class():
    """Lazy import of RulesManager to avoid circular dependency."""
    global _RULES_MANAGER_CLS
    if _RULES_MANAGER_CLS is None:
        try:
            from nova_kernel.core.rules_manager import RulesManager
            _RULES_MANAGER_CLS = RulesManager
        except ImportError:
            pass
    return _RULES_MANAGER_CLS

# Reflection prompt template
_REFLECTION_PROMPT = """You are a reflection engine for an AI coding assistant.

Analyze the completed task and extract lessons learned.

## Task Summary
{task_summary}

## Conversation Messages (key turns)
{conversation_excerpt}

## What counts as a valid insight

An item is only valid if a future run could CHECK it or RE-RUN it. It must
contain at least one concrete artifact:
  - a file path          (kernel/nova_kernel/core/agent_loop.py)
  - a command            (pip install x, node scripts/run-tests.js)
  - an error signature   (EADDRINUSE, code=5, ModuleNotFoundError)
  - a function or flag   (build_parts(), NOVA_SOUL=0)

These are INVALID and will be discarded by the caller. Never write them:
  X "Be careful when editing files"
  X "Always verify before delivering"
  X "Check the file path carefully"
  X "Pay attention to error handling"
  X "Follow the project conventions"

If the only thing you can say is generic advice, return empty arrays. That is
the CORRECT answer for a clean run that went as planned — an empty result is
not a failure, it means there was nothing worth remembering.

## Output
Return a JSON object with these fields:
{{
  "patterns": ["successful approach worth repeating, with concrete details"],
  "pitfalls": ["specific trap: what failed, the exact symptom, what fixed it"],
  "knowledge": ["non-obvious fact about this codebase or environment"],
  "tool_suggestions": ["capability or tool gap discovered, if any"],
  "difficulty": "easy|medium|hard|expert",
  "tags": ["relevant", "topic", "tags"]
}}

Output ONLY the JSON, no explanations.
"""


# ── 质量闸门 ──────────────────────────────────────────────────────────
# 反思引擎最典型的失败不是"没产出"，而是产出一堆永远正确、永远没用的
# 套话。它们进了记忆之后，每次检索都会命中，把真正有用的条目挤下去 ——
# 有记忆反而比没记忆更笨。所以入库前必须过滤。

# 纯套话的词。一条经验如果去掉这些词就不剩东西，说明它本来就没说什么。
_PLATITUDE_WORDS = (
    "要仔细", "仔细检查", "注意检查", "注意确认", "务必", "确保",
    "建议", "应该", "尽量", "记得", "别忘了", "保持", "遵循",
    "多测试", "多验证", "先思考", "理清思路", "小心", "重视",
    "pay attention", "be careful", "make sure", "always ", "never forget",
)

# 可核对的具体物：路径、扩展名、命令、常量/错误码、异常名、函数调用、code=N
# 注意 (?-i:...) —— 整条正则开了 IGNORECASE，以便匹配 Error/ERROR。
# 但"全大写常量"这一支必须保持大小写敏感：否则 [A-Z][A-Z0-9_]{4,} 会退化成
# "任意 5 个字母以上的单词"，"Always verify before delivering" 这种英文套话
# 就能混过去。
_CONCRETE_HINT = re.compile(
    r"(?:[/\\][\w.\-]{2,})"                                        # /a/b  \a\b
    r"|\.(?:py|js|ts|tsx|json|md|html|css|mp4|db|log|ya?ml|toml|sh|ps1)\b"
    r"|\b(?:python|python3|pip|npm|node|git|curl|docker|pytest|npx)\b"
    r"|(?-i:\b[A-Z][A-Z0-9_]{4,}\b)"                               # EADDRINUSE / NOVA_SOUL
    r"|\b[a-z]+_[a-z0-9_]+\b"                                      # snake_case: final_content
    r"|(?-i:\b[a-z]+[A-Z][A-Za-z0-9]*\b)"                          # camelCase: taskReflector
    r"|\b\w+\(\)"                                                  # build_parts()
    r"|\bcode\s*=\s*-?\d+"
    r"|\b(?:127\.0\.0\.1|localhost)\b"                             # 本机地址
    r"|\b\d{4,5}\b"                                                # 端口号 / 行号
    r"|\b(?:error|exception|traceback|timeout|refused|denied)\b",
    re.IGNORECASE,
)


# 纯标点/符号的"关键词"没有信息量，比相似度前先剔掉。
# 中文分词是单字切分，句读符号会混进关键词列表，拉低覆盖率。
_NON_WORD = re.compile(r"^[^\w\u4e00-\u9fff]+$")


def _is_actionable(text: str) -> bool:
    """这条"经验"能不能落到具体动作上。

    判据：够长 + 去掉套话后仍有内容 + 含至少一个可核对的具体物。
    宁严勿松 —— 错杀一条真经验只是少记一条，放过一条套话会污染整个检索。
    """
    t = (text or "").strip()
    if len(t) < 12:
        return False

    stripped = t.lower()
    for w in _PLATITUDE_WORDS:
        stripped = stripped.replace(w.lower(), "")
    # 去完套话还剩不到 8 个字符，说明整句就是套话换个壳
    if len(stripped.strip()) < 8:
        return False

    return bool(_CONCRETE_HINT.search(t))


@dataclass
class ReflectionResult:
    """Result of a task reflection."""
    patterns: list[str] = field(default_factory=list)
    pitfalls: list[str] = field(default_factory=list)
    knowledge: list[str] = field(default_factory=list)
    tool_suggestions: list[str] = field(default_factory=list)
    difficulty: str = "medium"
    tags: list[str] = field(default_factory=list)
    timestamp: float = 0.0

    def __post_init__(self):
        if not self.timestamp:
            self.timestamp = time.time()

    @property
    def has_insights(self) -> bool:
        return bool(self.patterns or self.pitfalls or self.knowledge)

    def to_dict(self) -> dict[str, Any]:
        return {
            "patterns": self.patterns,
            "pitfalls": self.pitfalls,
            "knowledge": self.knowledge,
            "tool_suggestions": self.tool_suggestions,
            "difficulty": self.difficulty,
            "tags": self.tags,
            "timestamp": self.timestamp,
        }


class TaskReflector:
    """Automatic task reflection and experience sedimentation.

    Listens for AGENT_END events and triggers reflection when appropriate.
    Saves insights to the memory system for future reference.
    """

    def __init__(
        self,
        provider: Provider,
        memory: MemoryManager,
        event_bus: EventBus,
        rules_manager: Any | None = None,
    ):
        self.provider = provider
        self.memory = memory
        self.event_bus = event_bus
        self.rules_manager = rules_manager
        self._reflection_history: list[ReflectionResult] = []
        self._min_messages_for_reflection: int = 6  # Skip trivial conversations
        self._enabled: bool = True

        # 反思由 agent_loop 在 run 收尾时主动调度（_schedule_reflection），
        # 不走事件总线。这里原本注册了一个 AGENT_END 监听器，但那个监听器
        # 拿不到 messages（事件 payload 里只有计数），于是它唯一的行为是
        # 打一行 "Task reflection triggered" 就 return —— 一个看起来在工作、
        # 实际什么都没做的空壳。留着比删掉更容易误导人。

    def enable(self, enabled: bool = True) -> None:
        """Enable or disable automatic reflection."""
        self._enabled = enabled

    async def reflect(
        self,
        messages: list[Message],
        task_summary: str | None = None,
    ) -> ReflectionResult:
        """Perform reflection on a completed task.

        Args:
            messages: The conversation messages.
            task_summary: Optional summary of what was accomplished.

        Returns:
            ReflectionResult with extracted insights.
        """
        if not self.provider:
            return ReflectionResult()

        # Build conversation excerpt (last 20 messages max)
        excerpt = self._build_excerpt(messages[-20:])

        # Generate task summary if not provided
        if not task_summary:
            user_msgs = [m for m in messages if m.role == Role.USER]
            task_summary = user_msgs[0].content[:200] if user_msgs else "Unknown task"

        prompt = _REFLECTION_PROMPT.format(
            task_summary=task_summary,
            conversation_excerpt=excerpt,
        )

        try:
            config = AgentConfig(model="", max_tokens=1024, temperature=0.3)
            response = await self.provider.chat(
                messages=[Message(role=Role.USER, content=prompt)],
                config=config,
            )

            text = (response.content or "").strip()
            # Strip markdown fences
            if text.startswith("```"):
                text = text.split("\n", 1)[-1].rsplit("```", 1)[0]

            data = json.loads(text)
            raw_pat = self._as_list(data.get("patterns"))
            raw_pit = self._as_list(data.get("pitfalls"))
            raw_kno = self._as_list(data.get("knowledge"))

            result = ReflectionResult(
                patterns=[p for p in raw_pat if _is_actionable(p)],
                pitfalls=[p for p in raw_pit if _is_actionable(p)],
                knowledge=[k for k in raw_kno if _is_actionable(k)],
                tool_suggestions=self._as_list(data.get("tool_suggestions")),
                difficulty=str(data.get("difficulty") or "medium"),
                tags=self._as_list(data.get("tags")),
            )

            dropped = (
                len(raw_pat) + len(raw_pit) + len(raw_kno)
                - len(result.patterns) - len(result.pitfalls) - len(result.knowledge)
            )
            if dropped:
                # 拦下来的大概率是「要仔细检查文件」那一类。记下来以便观察
                # 模型是否根本没在产出具体内容（那样该调 prompt，不是调闸门）。
                logger.info("反思质量闸门拦下 %d 条套话/空话", dropped)

            # Save to memory
            if result.has_insights:
                self._save_to_memory(result)
                self._reflection_history.append(result)

                # 事件是"通知别人"，不是"反思的目的"。原来这行没有保护，
                # event_bus 为 None（单测、或将来换实现忘了注入）时它会抛，
                # 然后被下面的 except 兜住返回空结果 —— 记忆其实已经写进去了，
                # 调用方却以为什么都没产出。可选依赖不该毁掉主流程。
                if self.event_bus is not None:
                    try:
                        await self.event_bus.emit_async(
                            "reflection.completed", result.to_dict()
                        )
                    except Exception as e:
                        logger.debug("reflection.completed 事件发送失败（忽略）：%s", e)

                logger.info(
                    "反思完成：%d 条模式 / %d 条坑 / %d 条知识",
                    len(result.patterns), len(result.pitfalls), len(result.knowledge),
                )

            return result

        except Exception as e:
            logger.warning("Task reflection failed: %s", e)
            return ReflectionResult()

    def _save_to_memory(self, reflection: ReflectionResult) -> None:
        """把反思写进记忆层，同一条不重复记。

        规则进化（evolve_from_reflection）不在这里做：它需要 await，而这个
        方法是同步的，原来用 get_event_loop() + ensure_future 硬凑，既不等待
        也不保证写完。改成由 agent_loop 在 async 收尾里 await 调用。
        """
        saved, skipped = 0, 0

        def _put(text: str, tags: list[str], priority: int, to_global: bool = False) -> None:
            nonlocal saved, skipped
            if self._already_known(text):
                skipped += 1
                return
            if to_global:
                self.memory.add_global(text=text, tags=tags, priority=priority)
            else:
                self.memory.add_project(text=text, tags=tags, priority=priority)
            saved += 1

        for pattern in reflection.patterns:
            _put(f"[Pattern] {pattern}", ["reflection", "pattern"] + reflection.tags, 3)

        for pitfall in reflection.pitfalls:
            # priority 4：坑比正面经验更该在检索时排前面
            _put(f"[Pitfall] {pitfall}", ["reflection", "pitfall"] + reflection.tags, 4)

        for knowledge in reflection.knowledge:
            _put(
                f"[Learned] {knowledge}",
                ["reflection", "knowledge"] + reflection.tags,
                2,
                to_global=True,
            )

        if saved or skipped:
            logger.info("记忆写入：新增 %d 条，跳过 %d 条（已存在）", saved, skipped)

    @staticmethod
    def _as_list(value: Any) -> list[str]:
        """模型有时把数组写成字符串、或塞进 dict。统一成 list[str]。"""
        if isinstance(value, list):
            return [str(v).strip() for v in value if str(v).strip()]
        if isinstance(value, str):
            v = value.strip()
            return [v] if v else []
        return []

    def _already_known(self, text: str, threshold: float = 0.85) -> bool:
        """这条是不是已经记过了。

        同一个坑踩五次，记五条内容一样的东西没有意义 —— 该涨的是权重，不是条数。
        条数涨了还会把检索窗口占满。用关键词 Jaccard 比，阈值取高一些（0.85）
        宁可多记一条，不要误杀一条真经验。
        """
        try:
            from nova_kernel.core.experience_engine import (
                compute_similarity, extract_keywords,
            )
        except Exception:
            return False

        new_kw = [w for w in extract_keywords(text) if not _NON_WORD.match(w)]
        if not new_kw:
            return False

        for layer in (self.memory.project, self.memory.global_mem):
            for entry in (getattr(layer, "entries", None) or []):
                old = (getattr(entry, "text", "") or "").strip()
                if not old:
                    continue
                # 完全包含关系直接判重（"[Pattern] xxx" 这种带前缀的比较稳）
                if old == text or text in old or old in text:
                    return True

                old_kw = [w for w in extract_keywords(old) if not _NON_WORD.match(w)]
                if compute_similarity(new_kw, old_kw) >= threshold:
                    return True

                # Jaccard 对"同一件事换个说法"太严格：两句长度差一倍时，
                # 意思完全一样并集也会被拉大（实测 53888 端口那两句只有 0.625）。
                # 再加一条覆盖率判据：较短那句的关键词有 75% 出现在较长那句里，
                # 就算重复。实测同义句 0.789、无关句 0.16，区分度够。
                a, b = set(new_kw), set(old_kw)
                if a and b:
                    overlap = len(a & b)
                    if overlap >= 3 and overlap / min(len(a), len(b)) >= 0.75:
                        return True
        return False

    def _build_excerpt(self, messages: list[Message]) -> str:
        """Build a concise conversation excerpt for reflection."""
        parts: list[str] = []
        for msg in messages:
            role = msg.role.value if isinstance(msg.role, Role) else str(msg.role)
            content = msg.content if isinstance(msg.content, str) else str(msg.content)

            # Truncate long messages
            if len(content) > 500:
                content = content[:300] + "\n...[truncated]...\n" + content[-150:]

            # Include tool call names
            if msg.tool_calls:
                tc_names = ", ".join(tc.name for tc in msg.tool_calls)
                content += f"\n[Tools: {tc_names}]"

            parts.append(f"[{role.upper()}]: {content[:300]}")

        return "\n\n".join(parts)

    def get_history(self) -> list[dict[str, Any]]:
        """Get reflection history."""
        return [r.to_dict() for r in self._reflection_history]
