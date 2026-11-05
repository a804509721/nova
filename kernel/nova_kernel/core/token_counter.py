"""Precise token counting using tiktoken.

Supports multiple model families with automatic encoding selection.
Falls back to character-based estimation if tiktoken is unavailable.
"""
from __future__ import annotations

import logging
from functools import lru_cache

logger = logging.getLogger(__name__)

# Try importing tiktoken
try:
    import tiktoken
    _HAS_TIKTOKEN = True
except ImportError:
    _HAS_TIKTOKEN = False
    logger.warning("tiktoken not installed — falling back to char estimation (pip install tiktoken)")


# Model → encoding name mapping
_MODEL_ENCODING_MAP = {
    # GPT-4 family
    "gpt-4o": "o200k_base",
    "gpt-4o-mini": "o200k_base",
    "gpt-4-turbo": "cl100k_base",
    "gpt-4": "cl100k_base",
    "gpt-3.5-turbo": "cl100k_base",
    # Claude uses cl100k_base as approximation
    "claude": "cl100k_base",
    # Default for unknown models
    "default": "cl100k_base",
}


@lru_cache(maxsize=8)
def _get_encoding(model: str = "default") -> "tiktoken.Encoding | None":
    """Get tiktoken encoding for a model, cached."""
    if not _HAS_TIKTOKEN:
        return None

    # Find matching encoding
    enc_name = _MODEL_ENCODING_MAP.get("default")
    for prefix, name in _MODEL_ENCODING_MAP.items():
        if model.startswith(prefix):
            enc_name = name
            break

    try:
        return tiktoken.get_encoding(enc_name)
    except Exception:
        return tiktoken.get_encoding("cl100k_base")


def count_tokens(text: str, model: str = "default") -> int:
    """Count tokens precisely using tiktoken.

    Falls back to character estimation if tiktoken unavailable.
    CJK-aware: tiktoken handles CJK correctly (1-2 tokens per char).
    """
    enc = _get_encoding(model)
    if enc is None:
        # Fallback: CJK chars are ~1.5 tokens, ASCII ~0.25 tokens
        cjk_count = sum(1 for c in text if ord(c) > 0x2E80)
        ascii_count = len(text) - cjk_count
        return max(1, cjk_count * 2 + ascii_count // 4)

    return len(enc.encode(text))


def count_message_tokens(messages: list, model: str = "default") -> int:
    """Count total tokens for a list of messages.

    Accounts for message overhead (role, structure, separators).
    """
    total = 0
    for msg in messages:
        total += 4  # message overhead (role, separators)

        # Content
        content = msg.get("content") if isinstance(msg, dict) else getattr(msg, "content", "")
        if isinstance(content, str) and content:
            total += count_tokens(content, model)
        elif isinstance(content, list):
            for item in content:
                if isinstance(item, dict) and "text" in item:
                    total += count_tokens(item["text"], model)

        # Tool calls
        tool_calls = msg.get("tool_calls", []) if isinstance(msg, dict) else getattr(msg, "tool_calls", [])
        for tc in tool_calls:
            total += 4  # tool call overhead
            name = tc.get("name", "") if isinstance(tc, dict) else getattr(tc, "name", "")
            total += count_tokens(name, model)
            args = tc.get("arguments", {}) if isinstance(tc, dict) else getattr(tc, "arguments", {})
            import json
            total += count_tokens(json.dumps(args, ensure_ascii=False), model)

    total += 2  # reply priming
    return total


def truncate_to_tokens(text: str, max_tokens: int, model: str = "default") -> str:
    """Truncate text to fit within token limit."""
    enc = _get_encoding(model)
    if enc is None:
        # Rough truncation
        max_chars = max_tokens * 4
        return text[:max_chars] + "..." if len(text) > max_chars else text

    tokens = enc.encode(text)
    if len(tokens) <= max_tokens:
        return text
    return enc.decode(tokens[:max_tokens]) + "..."
