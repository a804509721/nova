"""跨会话身份与用户画像（SOUL.md / USER.md）。

为什么要有这一层：内核原本只注入「项目约定」（AGENTS.md / CLAUDE.md），
那是"这个仓库怎么写代码"；缺的是"你是谁"和"我在跟谁说话"。两者缺一，
每轮对话都像第一次见面——用户说"按老规矩来"，模型没有"老规矩"可依。

三个文件的职责边界（刻意分开，混在一起就没人敢改）：

| 文件 | 谁写 | 内容 |
|---|---|---|
| `SOUL.md` | **人** | 人设、语气、立场、底线。模型不改它——自己的身份不该由自己重写 |
| `USER.md` | 人 + 模型追加 | 用户偏好、习惯、约束。模型可以「记住一条」，只能追加不能改写 |
| `AGENTS.md` | 人（随 git 走） | 这个仓库的约定：技术栈、命令、禁忌 |

查找顺序：项目内 `.nova/` 覆盖全局 `~/.nova/`——换项目可以换人格。

零第三方依赖：本模块只用标准库，所以能被 importlib 直加载做单测
（prompt_builder 依赖 pydantic 那一串，不适合做纯逻辑的测试宿主）。
"""

from __future__ import annotations

import os
import re
import time
from typing import Any

# 单份文件的注入预算。两个文件加起来 4KB 左右，相对动辄几十 KB 的工具 schema
# 是零头，但它决定了"每轮对话像不像同一个人"。
DEFAULT_BUDGET = 2048

# USER.md 的体量上限：超过就从最旧的条目开始丢。
USER_FACT_CAP = 8192

TRUNC_MARK = "\n…（已截断）"


def _nova_dir(base: str) -> str:
    return os.path.join(base, ".nova")


def candidates(name: str, workspace: str | None = None, home: str | None = None) -> list[str]:
    """按优先级列出候选路径：项目内覆盖全局。"""
    out = []
    if workspace:
        out.append(os.path.join(_nova_dir(workspace), name))
    home = home or os.path.expanduser("~")
    out.append(os.path.join(_nova_dir(home), name))
    return out


def _read_limited(path: str, budget: int) -> dict[str, Any] | None:
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read().strip()
    except (OSError, UnicodeDecodeError):
        return None
    if not text:
        return None
    truncated = False
    if len(text) > budget:
        cut = text[:budget]
        nl = cut.rfind("\n")
        if nl > budget * 0.6:      # 尽量在行边界截断，别切半个句子
            cut = cut[:nl]
        text = cut.rstrip() + TRUNC_MARK
        truncated = True
    return {"text": text, "source": path, "truncated": truncated, "bytes": len(text)}


def load_identity(
    workspace: str | None = None,
    home: str | None = None,
    budget: int = DEFAULT_BUDGET,
) -> dict[str, Any]:
    """读取 SOUL.md / USER.md。缺失就是空串，不报错、不造默认人格。

    不造默认人格是刻意的：写死一段"你是 Nova"只会让用户以为改不动，
    而真正该由人决定的东西应该留空、等人来写。
    """
    result: dict[str, Any] = {}
    for key, fname in (("soul", "SOUL.md"), ("user", "USER.md")):
        found = None
        for path in candidates(fname, workspace, home):
            found = _read_limited(path, budget)
            if found:
                break
        result[key] = found or {"text": "", "source": "", "truncated": False, "bytes": 0}
    return result


def format_block(identity: dict[str, Any]) -> str:
    """把身份与画像拼成注入块。空则返回空串（不占 prompt）。"""
    parts = []
    soul = (identity.get("soul") or {}).get("text") or ""
    user = (identity.get("user") or {}).get("text") or ""
    if soul:
        parts.append("## Who You Are (SOUL.md)\n\n" + soul)
    if user:
        parts.append("## About the User (USER.md)\n\n" + user)
    return "\n\n".join(parts)


def _one_line(text: Any) -> str:
    return " ".join(str(text or "").split())


# 条目形如 `- 事实（2026-11-11）`。去重时必须把日期剥掉再比，
# 否则同一条事实每天都会被当成新的一条写进去。
_DATE_SUFFIX = re.compile(r"[（(]\d{4}-\d{2}-\d{2}[）)]\s*$")


def fact_of(line: str) -> str:
    """从一行 USER.md 里取出"事实本身"（去列表符、去日期、归一化空白）。"""
    s = str(line or "").strip().lstrip("-*•").strip()
    s = _DATE_SUFFIX.sub("", s).strip()
    return " ".join(s.split()).lower()


def append_fact(
    text: str,
    workspace: str | None = None,
    home: str | None = None,
    scope: str = "workspace",
    cap: int = USER_FACT_CAP,
) -> dict[str, Any]:
    """往 USER.md 追加一条事实（只能追加，不能改写）。

    - 同一条事实重复记录会被识别（归一化后比较），不会刷屏；
    - 超过 cap 从**最旧**的条目开始丢，保留最近的偏好；
    - 目标是项目内 `.nova/USER.md`（scope=workspace）或全局 `~/.nova/USER.md`。
    """
    fact = _one_line(text)
    if not fact:
        raise ValueError("要记住的内容是空的")

    if scope == "global":
        base = home or os.path.expanduser("~")
    else:
        base = workspace or os.getcwd()
    d = _nova_dir(base)
    path = os.path.join(d, "USER.md")

    existing = ""
    try:
        with open(path, encoding="utf-8") as f:
            existing = f.read()
    except OSError:
        existing = ""

    # 去重：忽略前后空白、列表符号与末尾日期（见 fact_of）
    norm = " ".join(fact.split()).lower()
    for line in existing.splitlines():
        if line.startswith("# "):
            continue
        if fact_of(line) == norm:
            return {"ok": True, "duplicate": True, "path": path, "bytes": len(existing)}

    stamp = time.strftime("%Y-%m-%d")
    entry = "- %s（%s）" % (fact, stamp)
    merged = existing.rstrip("\n")
    merged = (merged + "\n" if merged else "") + entry + "\n"

    if len(merged) > cap:
        lines = merged.splitlines()
        header = [ln for ln in lines if ln.startswith("# ")]
        body = [ln for ln in lines if not ln.startswith("# ")]
        # 从最旧的开始丢，直到不超过 cap（至少留一条）
        while body and len("\n".join(header + body)) + 1 > cap:
            body.pop(0)
        merged = "\n".join(header + body) + "\n"

    os.makedirs(d, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(merged)
    os.replace(tmp, path)
    return {"ok": True, "duplicate": False, "path": path, "bytes": len(merged)}


def remove_fact(
    text: str,
    workspace: str | None = None,
    home: str | None = None,
    scope: str = "workspace",
) -> dict[str, Any]:
    """从 USER.md 里删掉一条记错的事实。

    设计上宁可失败也不猜：
    - 匹配到 0 条 → not_found；
    - 匹配到多条 → ambiguous，并把候选原样返回，让调用方写得更具体再来一次；
    - 正好 1 条 → 删除并原子写回。

    为什么要这个函数：USER.md 每轮都会注入 prompt，记错一条会**持续污染**之后
    所有对话，而且它是人也能编辑的文件——有撤销路径才算闭环。
    """
    query = _one_line(text).lower()
    if not query:
        raise ValueError("要删掉的内容是空的")

    if scope == "global":
        base = home or os.path.expanduser("~")
    else:
        base = workspace or os.getcwd()
    path = os.path.join(_nova_dir(base), "USER.md")

    try:
        with open(path, encoding="utf-8") as f:
            existing = f.read()
    except OSError:
        return {"ok": False, "reason": "not_found", "path": path}

    lines = existing.splitlines()
    hits = [
        i
        for i, line in enumerate(lines)
        if not line.startswith("# ") and query in fact_of(line)
    ]

    if not hits:
        return {"ok": False, "reason": "not_found", "path": path}
    if len(hits) > 1:
        return {
            "ok": False,
            "reason": "ambiguous",
            "path": path,
            "candidates": [lines[i].strip() for i in hits],
        }

    removed_line = lines.pop(hits[0])
    merged = "\n".join(lines).rstrip("\n") + "\n" if lines else ""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(merged)
    os.replace(tmp, path)
    return {
        "ok": True,
        "path": path,
        "removed": removed_line.strip(),
        "bytes": len(merged),
    }
