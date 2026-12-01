"""用户画像装配（G5-M3）：把画像类记忆条目聚合为紧凑的注入段落。

设计约束：
- 零 LLM、零外部依赖——纯聚合函数，记忆条目增删自动反映，无需定时任务
- 只认画像类标签（与 memory_retrieval.PROMOTE_TAGS 同源），事实流水不进画像
- 输出进 prompt 的 context 档：条目变化频率是「天」级，前缀缓存代价可忽略
"""
from __future__ import annotations

from typing import Any, Iterable

# 画像类标签 → 中文标注（与 memory_retrieval.PROMOTE_TAGS 保持同源子集）
PROFILE_TAG_LABELS = {
    "preference": "偏好",
    "identity": "身份",
    "environment": "环境",
    "constraint": "约束",
    "avoid": "禁忌",
    "lesson": "教训",
}


def build_profile_text(entries: Iterable[Any], max_chars: int = 700) -> str:
    """把画像类条目聚合为「## 用户画像」段落；无画像条目返回空串。

    entries: 任何带 text/tags 属性的对象（MemoryEntry 或测试替身）。
    去重按 text 原文；超 max_chars 即截断（画像宁短勿长，细节留在记忆检索里）。
    """
    lines: list[str] = []
    used = 0
    seen: set[str] = set()
    for e in entries:
        text = str(getattr(e, "text", "") or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        tags = set(getattr(e, "tags", []) or [])
        label = next((v for k, v in PROFILE_TAG_LABELS.items() if k in tags), "")
        line = f"- {text}" + (f"（{label}）" if label else "")
        if used + len(line) > max_chars:
            break
        lines.append(line)
        used += len(line)
    if not lines:
        return ""
    return "## 用户画像（长期记忆自动聚合）\n" + "\n".join(lines)


__all__ = ["build_profile_text", "PROFILE_TAG_LABELS"]
