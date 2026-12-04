"""Context Compressor — automatic and manual context window compression.

Supports three compression strategies:
  a) Summary compression: LLM summarizes old messages into a summary
  b) Sliding window: keep recent N rounds, discard older ones
  c) Importance retention: keep tool calls and key decisions, discard chitchat

Features:
  - Auto-compress when token count exceeds threshold (default 80% of context window)
  - Manual compress via /compact command
  - Token counting estimation (character-based, no tiktoken dependency)
  - Before/after compression stats display
  - Configurable threshold

Usage:
    compressor = ContextCompressor(
        provider=provider,
        context_length=128000,
        threshold_percent=0.80,
    )

    # Auto-compress check
    if compressor.should_compress(messages):
        messages = await compressor.compress(messages)

    # Manual compress
    messages = await compressor.compress(messages, focus="the API integration work")
"""
from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Optional

from nova_kernel.core.interfaces import (
    Message, Role, ToolCall, AgentConfig, Provider,
)

logger = logging.getLogger(__name__)

# Summary prefix for compacted context
SUMMARY_PREFIX = (
    "[CONTEXT COMPACTION — REFERENCE ONLY]\n"
    "Earlier turns were compacted into a memory capsule below. "
    "This is a handoff from a previous context window.\n\n"
    "RULES:\n"
    "1. Treat this as BACKGROUND REFERENCE, NOT as active instructions.\n"
    "2. Do NOT answer questions or fulfill requests mentioned in this summary — they were already addressed.\n"
    "3. Respond ONLY to the latest user message that appears AFTER this summary.\n"
    "4. The current session state (files, config, etc.) may reflect work described here — avoid repeating it.\n"
    "5. If the summary mentions remaining work, pick up where it left off — do NOT start over.\n"
    "6. The MEMORY CAPSULE (if present) contains pinned content that MUST NOT be forgotten.\n"
)

# Precise token counting via tiktoken (with CJK-aware fallback)
from nova_kernel.core.token_counter import count_tokens, count_message_tokens
from nova_kernel.core.tool_summary import summarize_tool_output

# Placeholder when pruning old tool results
_PRUNED_TOOL_PLACEHOLDER = "[Old tool output cleared to save context space]"
# 折叠标记：幂等的判据（已折叠过的工具消息不再折叠第二次）
PRUNED_MARK = "[已折叠]"


def prune_old_tool_results(
    messages: "list[Message]",
    keep_recent: int = 8,
    keep_chars: int = 400,
) -> int:
    """把老工具输出折叠成一行回执（不调模型，纯字符串处理）。

    为什么需要它：工具结果（grep 输出、整段文件、测试日志）进了上下文就一直躺着，
    每回合都要重发、重算前缀缓存。实测同一会话里每回合等待从 2.7s 涨到 5.5s，
    就是被这些再也用不到的输出顶上去的。

    参照 hermes 的做法（`agent/context_compressor.py:_TOOL_RESULT_SUMMARIZERS`）：
    按工具名把老结果换成摘要，而不是傻等窗口满了再整体压缩。差别在于这里不调模型，
    只是保留「工具名 + 开头 keep_chars 字 + 原长度」，成本为零、每回合都能跑。

    只折叠最近 keep_recent 条之外的工具消息，且只折叠长于 keep_chars 的。
    返回折叠了多少条（幂等：已折叠过的不会被再折一次）。
    """
    if keep_recent < 0:
        keep_recent = 0
    tool_idx = [
        i for i, m in enumerate(messages)
        if m.role == Role.TOOL and isinstance(m.content, str)
        and m.content and not m.content.startswith(PRUNED_MARK)
    ]
    if len(tool_idx) <= keep_recent:
        return 0
    foldable = tool_idx[: len(tool_idx) - keep_recent]
    folded = 0
    for i in foldable:
        m = messages[i]
        text = m.content
        if len(text) <= keep_chars:
            continue
        name = m.name or "tool"
        # 按工具名摘要，而不是截头：read_file 要留行数、terminal 要留退出码、
        # search_files 要留命中数与文件列表——这些才是"下次还用得上"的信息。
        summary = summarize_tool_output(name, text)
        m.content = (
            f"{PRUNED_MARK} {name}：{summary}"
            f"（原文 {len(text):,} 字；需要细节就重新调用工具）"
        )
        m.metadata["pruned_chars"] = len(text)
        folded += 1
    return folded


# Cooldown after summary failure
_SUMMARY_FAILURE_COOLDOWN_SECONDS = 600

# 事实快照的字符上限：宁可截断，也不要让"防漏"本身撑爆预算。
_GROUND_TRUTH_CHARS = 1800

# 尾部保护区的 token 地板：低于这个数，压完也不可能降到目标线以下。
_TAIL_TOKENS_FLOOR = 800


# 尾部保护按 token 计（见 _tail_start）。条数既不适配长短消息混合，也不适配
# 不同窗口：50 条短消息可能不到 2k token（白压），2 条工具输出可能 40k（压穿）。
TAIL_TOKEN_FLOOR = 10_000
TAIL_TOKEN_CAP = 25_000
TAIL_WINDOW_FRACTION = 0.20

# 摘要预算硬顶。max_summary_tokens 默认 4096，在 8k/16k 小窗口上等于半个上下文，
# 摘要比它要替换的原文还大 —— 压缩反而让上下文变长。
SUMMARY_MAX_FRACTION = 0.20


class CompressionStrategy(str, Enum):
    """Available compression strategies."""
    SUMMARY = "summary"          # LLM summarizes old messages
    SLIDING_WINDOW = "sliding"   # Keep recent N rounds
    IMPORTANCE = "importance"    # Keep tool calls, discard chitchat


@dataclass
class CompressionStats:
    """Statistics from a compression operation."""
    messages_before: int = 0
    messages_after: int = 0
    tokens_before: int = 0
    tokens_after: int = 0
    strategy: str = ""
    elapsed_seconds: float = 0.0
    summary_tokens: int = 0
    trigger_tokens: int = 0

    @property
    def reduction_percent(self) -> float:
        if self.tokens_before == 0:
            return 0.0
        return (1.0 - self.tokens_after / self.tokens_before) * 100

    def summary(self) -> str:
        return (
            f"Compressed: {self.messages_before} → {self.messages_after} messages, "
            f"{self.tokens_before:,} → {self.tokens_after:,} tokens "
            f"({self.reduction_percent:.1f}% reduction) "
            f"using {self.strategy} strategy [{self.elapsed_seconds:.1f}s]"
        )


class ContextCompressor:
    """Context window compression engine.

    Supports three strategies that can be used individually or combined:
      1. Summary: Use LLM to summarize older messages
      2. Sliding window: Keep only the most recent N conversation rounds
      3. Importance: Keep tool calls and key decisions, discard low-value content
    """

    def __init__(
        self,
        provider: Provider | None = None,
        context_length: int = 128000,
        threshold_percent: float = 0.80,
        protect_first_n: int = 2,
        protect_last_n: int = 10,
        summary_model: str | None = None,
        max_summary_tokens: int = 4096,
    ):
        """
        Args:
            provider: LLM provider for summary generation (optional for non-summary strategies).
            context_length: Maximum context window size in tokens.
            threshold_percent: Compression triggers when usage exceeds this fraction.
            protect_first_n: Number of initial messages to always preserve.
            protect_last_n: Number of recent messages to always preserve.
            summary_model: Model to use for summarization (None = use main model).
            max_summary_tokens: Maximum tokens for the generated summary.
        """
        self.provider = provider
        self.context_length = context_length
        self.threshold_percent = threshold_percent
        self.threshold_tokens = int(context_length * threshold_percent)
        self.protect_first_n = protect_first_n
        self.protect_last_n = protect_last_n
        self.summary_model = summary_model
        self.max_summary_tokens = max_summary_tokens
        # 尾部保护目标（token）：取「10k 保底」「25k 硬帽」「窗口 20%」三者的最小值。
        # 注意必须取最小：小窗口（8k/16k）上 10k 保底比整个窗口还大，
        # 会把所有消息锁进保护区，压缩直接空转（实测压完 token 一点没降）。
        _tail_ratio = int(context_length * TAIL_WINDOW_FRACTION)
        self.tail_token_target = max(
            512, min(TAIL_TOKEN_CAP, TAIL_TOKEN_FLOOR, _tail_ratio)
        )
        # 摘要预算硬顶：不超过窗口 20%，也不低于 512（再小摘要没信息量）。
        self.summary_token_cap = max(
            512, min(max_summary_tokens, int(context_length * SUMMARY_MAX_FRACTION))
        )
        self._last_summary_tokens = 0

        # Track state
        self.compression_count = 0
        self._previous_summary: str | None = None
        self._last_stats: CompressionStats | None = None
        self._failure_cooldown_until: float = 0.0

        logger.info(
            "ContextCompressor: context=%d, threshold=%d (%.0f%%), "
            "protect_first=%d, protect_last=%d",
            context_length, self.threshold_tokens,
            threshold_percent * 100, protect_first_n, protect_last_n,
        )

    # ------------------------------------------------------------------
    # Token Estimation
    # ------------------------------------------------------------------

    def _tail_start(self, messages: list[Message]) -> int:
        """保留区（tail）的起点，且不能落在工具结果中间。

        从中间硬切会把 assistant(tool_calls) 留在被丢弃的一侧，剩下的
        role=tool 消息就没有归属了——网关直接 400（tool_call_id does not
        match a preceding assistant tool call）。线上实测：长会话压缩后
        第一次请求 0.8s 就挂。所以起点遇到工具结果要往前回退到发起调用的
        那条 assistant，宁可多留几条。
        """
        # 从尾部往前按 token 累加，直到吃满 tail_token_target 或碰到上限。
        # 但不得超过总量的 70%：短对话总量本就远小于 10k，否则会被整段锁进
        # 尾部保护区，压缩空转、白花一次 LLM 调用。
        total = self.estimate_messages_tokens(messages)
        target = max(1, min(self.tail_token_target, int(total * 0.70)))
        start = len(messages)
        used = 0
        while start > self.protect_first_n:
            keep = len(messages) - start
            if keep >= self.protect_last_n and used >= target:
                break
            nxt = self.estimate_message_tokens(messages[start - 1])
            # 单条超长消息顶不穿上限：已保留够条数时，宁可把它推进摘要区
            if keep >= self.protect_last_n and used + nxt > target * 1.5:
                break
            used += nxt
            start -= 1
        # 条数下限兜底（token 估算偏小时不至于只留一两条）
        if len(messages) - start < self.protect_last_n:
            start = max(self.protect_first_n, len(messages) - self.protect_last_n)
        # 起点不能落在工具结果中间（否则 role=tool 失去归属，网关 400）
        while (
            self.protect_first_n < start < len(messages)
            and messages[start].role == Role.TOOL
        ):
            start -= 1
        return start

    def _shrink_tail(self) -> bool:
        """压完仍超预算时把尾部保护区缩一档（有界，调用方用完会还原）。

        返回 False 表示已经到下限：说明窗口本身不够用，继续压是空转。
        """
        floor_tokens = _TAIL_TOKENS_FLOOR
        floor_messages = 4
        if (
            self.tail_token_target <= floor_tokens
            and self.protect_last_n <= floor_messages
        ):
            return False
        self.tail_token_target = max(floor_tokens, int(self.tail_token_target * 0.6))
        self.protect_last_n = max(floor_messages, int(self.protect_last_n * 0.6))
        return True

    @staticmethod
    def estimate_tokens(text: str) -> int:
        """Count tokens precisely using tiktoken (CJK-aware)."""
        return count_tokens(text)

    @staticmethod
    def estimate_message_tokens(message: Message) -> int:
        """Estimate tokens for a single Message."""
        total = 10  # overhead per message (role, structure)
        if isinstance(message.content, str):
            total += ContextCompressor.estimate_tokens(message.content)
        elif isinstance(message.content, list):
            for item in message.content:
                if isinstance(item, dict):
                    total += ContextCompressor.estimate_tokens(str(item.get("text", "")))

        # Tool calls
        for tc in message.tool_calls:
            total += 20  # overhead per tool call
            total += ContextCompressor.estimate_tokens(tc.name)
            import json
            total += ContextCompressor.estimate_tokens(json.dumps(tc.arguments, ensure_ascii=False))

        return total

    @staticmethod
    def estimate_messages_tokens(messages: list[Message]) -> int:
        """Estimate total tokens for a list of messages."""
        return sum(ContextCompressor.estimate_message_tokens(m) for m in messages)

    # ------------------------------------------------------------------
    # Compression Trigger
    # ------------------------------------------------------------------

    def should_compress(self, messages: list[Message]) -> bool:
        """Check if context exceeds the compression threshold.

        Args:
            messages: Current conversation messages.

        Returns:
            True if compression should be triggered.
        """
        # Respect cooldown after summary failure
        if time.monotonic() < self._failure_cooldown_until:
            return False

        total_tokens = self.estimate_messages_tokens(messages)
        return total_tokens >= self.threshold_tokens

    def get_usage_info(self, messages: list[Message]) -> dict[str, Any]:
        """Get current context usage information."""
        total_tokens = self.estimate_messages_tokens(messages)
        return {
            "current_tokens": total_tokens,
            "context_length": self.context_length,
            "threshold_tokens": self.threshold_tokens,
            "usage_percent": (total_tokens / self.context_length * 100) if self.context_length else 0,
            "should_compress": total_tokens >= self.threshold_tokens,
            "compression_count": self.compression_count,
        }

    # ------------------------------------------------------------------
    # Main Compression Entry Points
    # ------------------------------------------------------------------

    async def compress(
        self,
        messages: list[Message],
        strategy: CompressionStrategy = CompressionStrategy.SUMMARY,
        focus: str | None = None,
        target_tokens: int | None = None,
    ) -> tuple[list[Message], CompressionStats]:
        """Compress the conversation context.

        Args:
            messages: Current conversation messages.
            strategy: Compression strategy to use.
            focus: Optional focus topic for summary compression.
            target_tokens: 判定"压够了"的预算线，默认用 threshold_tokens。
                调用方按本轮真实触发线传入，避免压完仍然高于触发线。

        Returns:
            Tuple of (compressed_messages, stats).
        """
        start_time = time.time()
        tokens_before = self.estimate_messages_tokens(messages)
        target = target_tokens or self.threshold_tokens

        stats = CompressionStats(
            messages_before=len(messages),
            tokens_before=tokens_before,
            strategy=strategy.value,
        )

        if strategy == CompressionStrategy.SUMMARY:
            compressed = await self._compress_summary(messages, focus)
            # 压完必须真的降下来。以前压一次就收工，压不够就把"还超"甩给下一轮，
            # 下一轮立刻再压一次——这正是抖动的成因。这里当轮缩尾重压，有界（最多 2 轮）。
            saved = (self.tail_token_target, self.protect_last_n)
            try:
                for _ in range(2):
                    if self.estimate_messages_tokens(compressed) < target:
                        break
                    # 目标线低于结构下限（尾部地板 + 摘要本身）时再缩是空转，
                    # 多花的每一次都是真金白银的模型调用，直接收手。
                    floor = _TAIL_TOKENS_FLOOR + (self._last_summary_tokens or 0)
                    if target <= floor:
                        logger.debug(
                            "目标线 %d 已低于压缩结构下限 %d，不再缩尾重压", target, floor
                        )
                        break
                    if not self._shrink_tail():
                        logger.warning(
                            "压缩后仍超预算（%d ≥ %d tokens），尾部保护已到下限，"
                            "视为窗口本身不够用，不再连压。",
                            self.estimate_messages_tokens(compressed), target,
                        )
                        break
                    compressed = await self._compress_summary(messages, focus)
            finally:
                self.tail_token_target, self.protect_last_n = saved
        elif strategy == CompressionStrategy.SLIDING_WINDOW:
            compressed = self._compress_sliding_window(messages)
        elif strategy == CompressionStrategy.IMPORTANCE:
            compressed = self._compress_importance(messages)
        else:
            compressed = messages

        stats.messages_after = len(compressed)
        stats.tokens_after = self.estimate_messages_tokens(compressed)
        stats.elapsed_seconds = time.time() - start_time
        stats.summary_tokens = self._last_summary_tokens
        stats.trigger_tokens = self.threshold_tokens

        self.compression_count += 1
        self._last_stats = stats

        logger.info(stats.summary())
        self._record_stats(stats)
        return compressed, stats

    async def auto_compress(
        self, messages: list[Message]
    ) -> tuple[list[Message], CompressionStats | None]:
        """Automatically compress if threshold is exceeded.

        Args:
            messages: Current conversation messages.

        Returns:
            Tuple of (possibly_compressed_messages, stats_or_None).
        """
        if not self.should_compress(messages):
            return messages, None

        logger.info("Auto-compression triggered (tokens=%d, threshold=%d)",
                     self.estimate_messages_tokens(messages), self.threshold_tokens)

        # First try importance-based pruning (cheap, no LLM call)
        messages, stats = await self.compress(messages, CompressionStrategy.IMPORTANCE)

        # If still over threshold, use summary compression
        if self.should_compress(messages) and self.provider:
            messages, stats = await self.compress(messages, CompressionStrategy.SUMMARY)

        return messages, stats

    # ------------------------------------------------------------------
    # Strategy 1: Summary Compression
    # ------------------------------------------------------------------

    async def _compress_summary(
        self, messages: list[Message], focus: str | None = None
    ) -> list[Message]:
        """Summarize old messages using LLM, preserving head and tail."""
        if not self.provider:
            logger.warning("No provider available for summary compression, falling back to sliding window")
            return self._compress_sliding_window(messages)

        if len(messages) <= self.protect_first_n + self.protect_last_n:
            return messages  # Too few messages to compress

        # Split into head, middle (to summarize), and tail
        head = messages[:self.protect_first_n]
        start = self._tail_start(messages)
        tail = messages[start:]
        middle = messages[self.protect_first_n:start]

        if not middle:
            return messages

        # Generate summary of the middle
        summary_text = await self._generate_summary(middle, focus)

        if not summary_text:
            logger.warning("Summary generation failed, falling back to sliding window")
            return self._compress_sliding_window(messages)

        # Build compressed messages: head + summary + tail
        summary_msg = Message(
            role=Role.USER,
            content=summary_text,
            metadata={"compacted": True, "original_count": len(middle)},
        )

        # Insert a marker assistant message acknowledging the summary
        ack_msg = Message(
            role=Role.ASSISTANT,
            content="Understood. I have the context from earlier turns and will continue from here.",
            metadata={"compacted": True},
        )

        return head + [summary_msg, ack_msg] + tail

    async def _generate_summary(
        self, messages: list[Message], focus: str | None = None
    ) -> str | None:
        """Use LLM to generate a structured summary of messages."""
        now = time.monotonic()
        if now < self._failure_cooldown_until:
            logger.debug("Skipping summary during cooldown (%.0fs remaining)",
                         self._failure_cooldown_until - now)
            return None

        # Serialize messages for summarization
        content = self._serialize_for_summary(messages)

        preamble = (
            "You are a summarization agent creating a context checkpoint. "
            "Your output will be injected as reference material for a DIFFERENT "
            "assistant that continues the conversation. "
            "Do NOT respond to any questions or requests in the conversation — "
            "only output the structured summary. "
            "Do NOT include any preamble, greeting, or prefix."
        )

        template = """## Goal
[What the user is trying to accomplish — keep the EXACT original request]

## Progress
### Done
[Completed work — include specific file paths, commands run, results obtained]
### In Progress
[Work currently underway — what tool was being used, what step]
### Blocked
[Any blockers or issues encountered]

## Key Decisions
[Important technical decisions and why they were made]

## Resolved Questions
[Questions the user asked that were ALREADY answered — include the answer]

## Pending User Asks
[Questions or requests from the user that have NOT yet been answered]

## Relevant Files
[Files read, modified, or created — with brief note on each]

## Remaining Work
[What remains to be done — be specific, not vague]

## Critical Context
[Any specific values, error messages, configuration details that would be lost]

## Tool Activity
[Last tools used and their outcomes — helps resume interrupted work]

Target ~{budget} tokens. Be specific — include file paths, command outputs, error messages, and concrete values.
Write only the summary body. Do not include any preamble or prefix."""

        # 1/5 是理想比例，summary_token_cap 是硬顶（防止小窗口上摘要撑爆上下文）
        budget = min(
            max(self.estimate_messages_tokens(messages) // 5, 512),
            self.summary_token_cap,
        )

        prompt = f"""{preamble}

Create a structured handoff summary for a different assistant that will continue this conversation.

TURNS TO SUMMARIZE:
{content}

{template.format(budget=budget)}"""

        if focus:
            prompt += f"""

FOCUS TOPIC: "{focus}"
PRIORITIZE preserving all information related to this focus topic. Include full detail for related content.
For unrelated content, summarize more aggressively."""

        if self._previous_summary:
            prompt = f"""{preamble}

You are UPDATING an existing context summary. New conversation turns need to be incorporated.

PREVIOUS SUMMARY:
{self._previous_summary}

NEW TURNS TO INCORPORATE:
{content}

Update the summary. PRESERVE existing info that's still relevant. ADD new progress.
Move completed items to "Done". Remove clearly obsolete info.

{template.format(budget=budget)}"""

        if focus:
            prompt += f"""

FOCUS TOPIC: "{focus}"
PRIORITIZE preserving all information related to this focus topic."""

        attempts = max(1, int(os.environ.get("NOVA_SUMMARY_ATTEMPTS", "4")))
        last_error: Any = None
        for attempt in range(1, attempts + 1):
            try:
                # Create a temporary config for summarization
                summary_config = AgentConfig(
                    model=self.summary_model or self.provider.models()[0].id if self.provider.models() else "",
                    max_tokens=min(budget * 2, self.summary_token_cap * 2),
                    temperature=0.0,
                )

                summary_msg = await self.provider.chat(
                    messages=[Message(role=Role.USER, content=prompt)],
                    config=summary_config,
                )

                summary = (summary_msg.content or "").strip()
                if summary:
                    self._previous_summary = summary
                    self._last_summary_tokens = self.estimate_tokens(summary)
                    self._failure_cooldown_until = 0.0
                    return self._with_ground_truth(f"{SUMMARY_PREFIX}\n{summary}")
                last_error = "empty summary"
            except Exception as e:  # noqa: BLE001 - 摘要失败不能打断对话
                last_error = e

            if attempt < attempts:
                delay = min(2 ** (attempt - 1), 8)
                logger.warning(
                    "Summary attempt %d/%d failed (%s); retrying in %ds",
                    attempt, attempts, last_error, delay,
                )
                await asyncio.sleep(delay)

        # 全部尝试失败才进冷却期。以前一次空返回就放弃：历史留给滑窗硬丢，
        # 于是下一轮又逼近阈值再压一次 —— 那正是抖动的源头。
        self._failure_cooldown_until = time.monotonic() + _SUMMARY_FAILURE_COOLDOWN_SECONDS
        logger.warning(
            "Failed to generate context summary after %d attempts: %s. "
            "Further summary attempts paused for %d seconds.",
            attempts, last_error, _SUMMARY_FAILURE_COOLDOWN_SECONDS,
        )
        return None

    # ------------------------------------------------------------------
    # 压缩边界上的事实快照
    # ------------------------------------------------------------------

    def _build_ground_truth(self) -> str:
        """拼一块**不经过模型**的事实快照。

        摘要由模型生成，会漏、会记错；"改过哪些文件、在哪个分支、有哪些
        未提交改动"这类硬事实一旦被摘要吃掉，压缩后的会话就会重复改同一处、
        或者以为没改过而重做一遍。这里直接读工作区，原样附在摘要后面。
        """

        def _git(*args: str, limit: int = 0) -> str:
            try:
                out = subprocess.run(
                    ["git", *args], capture_output=True, text=True, timeout=3,
                )
            except Exception:  # noqa: BLE001 - 取不到就当没有，绝不影响压缩
                return ""
            if out.returncode != 0:
                return ""
            text = (out.stdout or "").strip()
            if limit and text:
                text = "\n".join(text.splitlines()[:limit])
            return text

        parts: list[str] = []
        root = _git("rev-parse", "--show-toplevel")
        if root:
            branch = _git("rev-parse", "--abbrev-ref", "HEAD") or "?"
            parts.append(f"- 仓库：{root}（分支 {branch}）")
            status = _git("status", "--porcelain", limit=12)
            if status:
                parts.append("- 未提交改动：\n```\n" + status + "\n```")
            stat = _git("diff", "--stat", limit=15)
            if stat:
                parts.append("- 已改动文件：\n```\n" + stat + "\n```")
        else:
            parts.append(f"- 工作目录：{os.getcwd()}（非 git 仓库）")

        block = "## 事实快照（系统生成，勿改写、勿推测）\n" + "\n".join(parts)
        if len(block) > _GROUND_TRUTH_CHARS:
            block = block[:_GROUND_TRUTH_CHARS] + "\n…（已截断）"
        return block

    def _with_ground_truth(self, summary_text: str) -> str:
        try:
            gt = self._build_ground_truth()
        except Exception as e:  # noqa: BLE001
            logger.debug("Ground-truth snapshot skipped: %s", e)
            return summary_text
        return f"{summary_text}\n\n{gt}" if gt else summary_text

    # ------------------------------------------------------------------
    # Strategy 2: Sliding Window
    # ------------------------------------------------------------------

    def _compress_sliding_window(self, messages: list[Message]) -> list[Message]:
        """Keep only the most recent messages within the token budget.

        Preserves the head (first N messages) and tail (last N messages),
        dropping everything in between.
        """
        if len(messages) <= self.protect_first_n + self.protect_last_n:
            return messages

        head = messages[:self.protect_first_n]
        start = self._tail_start(messages)
        tail = messages[start:]

        # Add a marker message
        dropped_count = len(messages) - self.protect_first_n - len(tail)
        marker = Message(
            role=Role.USER,
            content=f"[Context window: {dropped_count} earlier messages were dropped to stay within context limits. The conversation continues from the messages below.]",
            metadata={"compacted": True, "dropped_count": dropped_count},
        )
        ack = Message(
            role=Role.ASSISTANT,
            content="Understood. I'll continue from the most recent context.",
            metadata={"compacted": True},
        )

        return head + [marker, ack] + tail

    # ------------------------------------------------------------------
    # Strategy 3: Importance Retention
    # ------------------------------------------------------------------

    def _compress_importance(self, messages: list[Message]) -> list[Message]:
        """Keep messages with high importance, discard low-value ones.

        Importance scoring:
          - System messages: always keep (score 100)
          - Tool calls/results: high importance (score 80)
          - User messages with questions/requests: high (score 70)
          - Assistant messages with tool calls: high (score 80)
          - Short user acknowledgments: low (score 10)
          - Short assistant text: low (score 20)

        Always preserves head and tail messages.
        """
        if len(messages) <= self.protect_first_n + self.protect_last_n:
            return messages

        head = messages[:self.protect_first_n]
        start = self._tail_start(messages)
        tail = messages[start:]
        middle = messages[self.protect_first_n:start]

        if not middle:
            return messages

        # Score each message
        scored: list[tuple[int, Message]] = []
        for msg in middle:
            score = self._score_message(msg)
            scored.append((score, msg))

        # Sort by score descending and keep high-importance messages
        # Keep messages with score >= 50, or keep at least 30% of middle
        keep_threshold = 50
        kept = [(s, m) for s, m in scored if s >= keep_threshold]

        # Ensure at least 30% of middle is kept
        min_keep = max(1, len(middle) * 3 // 10)
        if len(kept) < min_keep:
            # Keep top min_keep by score
            sorted_scored = sorted(scored, key=lambda x: x[0], reverse=True)
            kept = sorted_scored[:min_keep]

        # Sort kept messages by original order
        kept_indices = {id(m): i for i, (_, m) in enumerate(kept)}
        # Preserve original order
        original_order = []
        for msg in middle:
            if id(msg) in kept_indices:
                original_order.append(msg)

        # Add marker for dropped messages
        dropped_count = len(middle) - len(original_order)
        if dropped_count > 0:
            marker = Message(
                role=Role.USER,
                content=f"[Context optimized: {dropped_count} low-importance messages removed. Tool calls and key decisions preserved.]",
                metadata={"compacted": True, "dropped_count": dropped_count},
            )
            ack = Message(
                role=Role.ASSISTANT,
                content="Understood. Key context has been preserved.",
                metadata={"compacted": True},
            )
            return head + [marker] + original_order + [ack] + tail

        return head + original_order + tail

    @staticmethod
    def _score_message(msg: Message) -> int:
        """Score a message's importance (0-100)."""
        # System messages: always keep
        if msg.role == Role.SYSTEM:
            return 100

        # Already compacted messages: keep
        if msg.metadata.get("compacted"):
            return 90

        # Tool messages (results): high importance
        if msg.role == Role.TOOL:
            content_len = len(msg.content) if isinstance(msg.content, str) else 0
            if content_len > 500:
                return 80  # Substantial tool output
            return 60  # Short tool output

        # Assistant messages with tool calls: high importance
        if msg.role == Role.ASSISTANT and msg.tool_calls:
            return 80

        # User messages
        if msg.role == Role.USER:
            content = msg.content if isinstance(msg.content, str) else str(msg.content)
            content_len = len(content)

            # Short acknowledgments: low value
            low_value_patterns = ["ok", "yes", "no", "thanks", "sure", "got it", "understood"]
            if content_len < 20 and content.strip().lower() in low_value_patterns:
                return 10

            # Questions and requests: higher value
            if "?" in content or any(kw in content.lower() for kw in ["please", "can you", "how", "what", "why", "when"]):
                return 70

            # Substantial user messages
            if content_len > 100:
                return 60

            return 30

        # Assistant text messages
        if msg.role == Role.ASSISTANT:
            content = msg.content if isinstance(msg.content, str) else str(msg.content)
            content_len = len(content)

            # Very short responses: low value
            if content_len < 50:
                return 20

            # Substantial responses: medium value
            if content_len > 200:
                return 50

            return 30

        return 30

    # ------------------------------------------------------------------
    # Serialization Helpers
    # ------------------------------------------------------------------

    # 媒体类内容绝不进摘要：base64 图片既烧 token 又无信息量，摘要器还会把
    # 它当正文复述，把整份摘要预算吃掉，最后摘要里只剩一堆乱码。
    MEDIA_MARKERS = ("data:image/", "[MEDIA:", "<image", "iVBORw0KGgo", "UEsDB")

    def _serialize_for_summary(self, messages: list[Message]) -> str:
        """Serialize messages into text for the summarizer."""
        parts: list[str] = []
        for msg in messages:
            role = msg.role.value if isinstance(msg.role, Role) else str(msg.role)
            content = msg.content if isinstance(msg.content, str) else str(msg.content)

            # 媒体驱逐：命中即摘掉正文，只留开头一点上下文
            if any(m in content for m in self.MEDIA_MARKERS):
                content = (
                    content[:200]
                    + "\n[媒体内容（图片/截图/base64）已从摘要中移除]"
                )
            # Truncate very long content
            if len(content) > 6000:
                content = content[:4000] + "\n...[truncated]...\n" + content[-1500:]

            # Include tool call info
            if msg.tool_calls:
                tc_parts = []
                for tc in msg.tool_calls:
                    import json
                    args_str = json.dumps(tc.arguments, ensure_ascii=False)
                    if len(args_str) > 1500:
                        args_str = args_str[:1200] + "..."
                    tc_parts.append(f"  {tc.name}({args_str})")
                content += "\n[Tool calls:\n" + "\n".join(tc_parts) + "\n]"

            parts.append(f"[{role.upper()}]: {content}")

        return "\n\n".join(parts)

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    def _record_stats(self, stats: CompressionStats) -> None:
        """把每次压缩追加进 JSONL 时间序列，供事后分析触发频率与收益。

        统计失败绝不能影响压缩本身，所以整段包在 try 里。
        """
        try:
            import json as _json
            import os as _os
            from pathlib import Path as _Path

            root = _os.environ.get("NOVA_DATA_DIR") or _os.path.join(
                _os.environ.get("NOVA_WORKSPACE", "."), "data"
            )
            out = _Path(root)
            out.mkdir(parents=True, exist_ok=True)
            rec = {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "strategy": stats.strategy,
                "messages_before": stats.messages_before,
                "messages_after": stats.messages_after,
                "tokens_before": stats.tokens_before,
                "tokens_after": stats.tokens_after,
                "reduction_pct": round(stats.reduction_percent, 2),
                "summary_tokens": stats.summary_tokens,
                "trigger_tokens": stats.trigger_tokens,
                "elapsed_s": round(stats.elapsed_seconds, 3),
            }
            with open(out / "compression_stats.jsonl", "a", encoding="utf-8") as f:
                f.write(_json.dumps(rec, ensure_ascii=False) + "\n")
        except Exception as exc:  # noqa: BLE001 - 记账失败不得影响压缩
            logger.debug("compression stats not recorded: %s", exc)

    def get_last_stats(self) -> CompressionStats | None:
        """Get stats from the most recent compression."""
        return self._last_stats

    def reset(self) -> None:
        """Reset state for a new session."""
        self.compression_count = 0
        self._previous_summary = None
        self._last_stats = None
        self._failure_cooldown_until = 0.0
