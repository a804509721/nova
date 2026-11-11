"""内核里不许出现动态执行（exec / eval）。

起因很具体：`core/meta_agent.py` 里有一条 `exec(code, namespace)`——模型生成的
Python 代码被直接塞进内核进程执行，能读写任意路径、发任意网络请求，**完全绕过
path_guard 与审批**。它当时没被调用（`MetaAgent` 从未实例化），所以没人发现；
但它只要被接上线，就是一个现成的逃逸通道。

这类能力不该以源码形式躺在工具层里等哪天被想起。真要动态执行，正确形状是：
子进程 + 沙箱（`tools/shell_tool.py` 那套），而不是 exec。

本测试扫描内核源码，发现 `exec(` / `eval(` 就失败。确需豁免时，在该行加
`# noqa: dynamic-exec` 并在下方说明理由。
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

PKG = Path(__file__).resolve().parents[1] / "nova_kernel"

# 匹配裸 exec(/eval( —— 排除 obj.exec(、self.eval(、re.exec 之类
CALL_RE = re.compile(r"(?<![\w.])exec\s*\(|(?<![\w.])eval\s*\(")
ALLOW = "noqa: dynamic-exec"


class NoDynamicExecTest(unittest.TestCase):
    def test_no_bare_exec_or_eval(self):
        offenders = []
        for path in PKG.rglob("*.py"):
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            for i, line in enumerate(text.splitlines(), 1):
                stripped = line.strip()
                if stripped.startswith("#") or ALLOW in line:
                    continue
                if CALL_RE.search(line):
                    offenders.append("%s:%d  %s" % (path.relative_to(PKG.parent), i, stripped[:90]))
        self.assertEqual(
            offenders, [],
            "内核里出现动态执行，请改用子进程 + 沙箱，或加 `# noqa: dynamic-exec` 并说明理由：\n  "
            + "\n  ".join(offenders),
        )

    def test_meta_agent_is_gone(self):
        """meta_agent 已删除；若有人把它搬回来，这条会提醒先看 docs/legacy/removed.md。"""
        self.assertFalse(
            (PKG / "core" / "meta_agent.py").exists(),
            "core/meta_agent.py 又回来了？先读 docs/legacy/removed.md 那三个问题再决定。",
        )


if __name__ == "__main__":
    unittest.main()
