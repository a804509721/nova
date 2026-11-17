"""stable 前缀指纹：让「人格/工具集变了」这件事可见。

为什么需要它
------------
prompt 分了三档以后，还有个更要紧的问题：**改了 SOUL.md，我怎么知道生效了？**
以前答案是「靠感觉」——改完问一句"你是谁"，答得像就当成功。
这既不 reproducible，也发现不了"改了没重载""读到的是另一个 profile"这类故障。

做法：每次 stable 段变化时，算它的 sha256，连同**分段指纹**（身份 / 工具集）
一起写进 `<home>/.nova/.prompt-stable.json`，变了就在日志里点名是哪一段变的：
「stable prefix 变更：identity」——一句人话，能直接对应到"你刚改了 SOUL.md"。

为什么不只存一个总 sha：总 sha 变了不能告诉你去改哪儿。分段之后，
identity 变 = 人设/SOUL.md；tools 变 = load_tools 拉起了新工具。

边界：这个文件只是**诊断缓存**，坏了/读不了就当第一次见到，不影响出 prompt。
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from typing import Any

FILE_NAME = ".prompt-stable.json"

# 段名 → 人话。日志和 /prompt diff 都用这张表。
SEGMENT_LABELS = {
    "identity": "identity（人设文案，改 prompt_builder 才动它）",
    "persona": "persona（SOUL.md / USER.md，人写的那一份）",
    "tools": "tools（工具清单，load_tools 会动它）",
    "context": "context（记忆 / 规则 / 工作区事实）",
    "volatile": "volatile（每轮事实）",
}


def fingerprint_path(home: str | None = None) -> str:
    base = home or os.path.expanduser("~")
    return os.path.join(base, ".nova", FILE_NAME)


def sha256_text(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def read_record(home: str | None = None) -> dict[str, Any]:
    """读上一次的指纹。读不到/坏了都当空记录——诊断能力不该成为故障点。"""
    path = fingerprint_path(home)
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def record_stable_prefix(
    stable_sha: str,
    segments: dict[str, str],
    home: str | None = None,
    write: bool = True,
) -> dict[str, Any]:
    """比对并（可选）落盘 stable 前缀指纹。

    Args:
        stable_sha: stable 段整体的 sha256。
        segments:   段名 → 段文本（这里自己算 sha，调用方不用先哈希）。
        home:       用户主目录（测试用临时目录）。
        write:      False 时只比对不落盘（只读诊断用）。

    Returns:
        {"first": bool, "changed": [人话段名...], "sha256": str, "segments": {名: sha}}
    """
    current = {name: sha256_text(text) for name, text in (segments or {}).items() if text}
    prev = read_record(home)
    prev_segments = prev.get("segments") if isinstance(prev.get("segments"), dict) else {}

    changed = [SEGMENT_LABELS.get(name, name) for name, sha in current.items()
               if prev_segments.get(name) and prev_segments.get(name) != sha]
    first = not bool(prev_segments)

    if write:
        path = fingerprint_path(home)
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            payload = {
                "sha256": stable_sha,
                "segments": current,
                "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=1)
            os.replace(tmp, path)
        except OSError:
            pass  # 落不了盘不影响这一轮出 prompt

    return {"first": first, "changed": changed, "sha256": stable_sha, "segments": current}