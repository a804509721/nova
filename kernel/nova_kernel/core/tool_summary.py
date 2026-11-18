"""按工具名摘要：折叠不是截断，是"留下下次还用得上的那部分"

为什么不是简单截头：`read_file` 截头只剩前 400 字，读者既不知道读了哪个文件、
也不知道有多少行；`terminal` 截头只剩命令行，看不到退出码和报错；
`search_files` 截头只剩匹配格式，命中条数和文件名全丢了。

参照 hermes `agent/context_compressor.py: _TOOL_RESULT_SUMMARIZERS`：
按工具名走不同摘要规则，每条摘要都保留"下次还用得上"的信息。
这里不调模型，纯字符串处理，成本为零。

行情：老结果被折叠后，模型仍能判断"这步做过什么、结果大概什么形状"，
需要细节时重新调用工具（read_file 打开落盘文件 / 重跑 terminal）。
"""
from __future__ import annotations

import re

TRUNC = " … "
MAX_LINES = 6          # 摘要里最多留几行原文


def _head_lines(text: str, n: int = MAX_LINES, width: int = 160) -> str:
    out = []
    for line in text.splitlines():
        s = line.rstrip()
        if not s:
            continue
        out.append(s[:width])
        if len(out) >= n:
            break
    return " ⏎ ".join(out)


def _tail_lines(text: str, n: int = 3, width: int = 160) -> str:
    lines = [l.rstrip() for l in text.splitlines() if l.strip()]
    return " ⏎ ".join(l[:width] for l in lines[-n:])


def _first_command(text: str) -> str:
    """terminal 输出通常以命令或 shell 提示开头，取第一行有内容的。"""
    for line in text.splitlines():
        if line.strip():
            return line.strip()[:120]
    return ""


def summarize_read_file(text: str) -> str:
    lines = text.count("\n") + 1
    # read_file 的输出首行通常是 "     1|..." 这种带行号的
    m = re.match(r"\s*1\|(.*)", text.splitlines()[0]) if text else None
    head = _head_lines(text, n=2, width=120)
    return f"{lines} 行；开头：{head or (m.group(1)[:120] if m else '')}{TRUNC}"


def summarize_search_files(text: str) -> str:
    hits = len([l for l in text.splitlines() if l.strip()])
    files = sorted({re.split(r"[:|-]", l, 1)[0] for l in text.splitlines() if l.strip()})[:5]
    return f"{hits} 条命中，涉及 {len(files)} 个文件：{', '.join(files)}{TRUNC}"


def summarize_list_directory(text: str) -> str:
    entries = len([l for l in text.splitlines() if l.strip()])
    return f"{entries} 个条目；{_head_lines(text, n=3, width=80)}{TRUNC}"


def summarize_terminal(text: str) -> str:
    low = text.lower()
    code = ""
    m = re.search(r"(exit[_ ]?code|退出码)[^0-9\-]{0,6}(-?\d+)", low)
    if m:
        code = f"退出码 {m.group(2)}；"
    else:
        m2 = re.search(r"completed with exit code (\d+)", low)
        code = f"退出码 {m2.group(1)}；" if m2 else ""
    bad = any(k in low for k in ("error", "traceback", "失败", "exception"))
    head = _head_lines(text, n=2, width=120)
    tail = _tail_lines(text, n=2, width=120)
    return f"{code}{'有报错；' if bad else ''}首：{head} ⏎ 尾：{tail}{TRUNC}"


def summarize_git(text: str) -> str:
    stat = next((l for l in reversed(text.splitlines())
                 if "changed" in l or "files changed" in l or "diff --stat" in l), "")
    return f"{_head_lines(text, n=3, width=120)}" + (f" ⏎ {stat.strip()[:120]}" if stat else "") + TRUNC


def summarize_generic(text: str) -> str:
    return f"{_head_lines(text, n=3, width=120)}{TRUNC}"


_RULES = {
    "read_file": summarize_read_file,
    "read_text_file": summarize_read_file,
    "read_multiple_files": summarize_read_file,
    "search_files": summarize_search_files,
    "list_directory": summarize_list_directory,
    "list_directory_with_sizes": summarize_list_directory,
    "list_files": summarize_list_directory,
    "terminal": summarize_terminal,
    "shell": summarize_terminal,
    "git": summarize_git,
}


def summarize_tool_output(name: str | None, content: str) -> str:
    """返回一句话摘要（不含"原文多少字"这类收尾，由调用方补）。"""
    if not content:
        return ""
    fn = _RULES.get((name or "").strip(), summarize_generic)
    try:
        return fn(content)
    except Exception:
        return summarize_generic(content)
