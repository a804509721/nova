"""按工具名摘要（#9）：折叠要留住"下次还用得上"的信息

原来的折叠是截头 400 字，问题很实在：
  - read_file 截头后既不知道读了哪个文件，也不知道有多少行
  - terminal 截头后看不到退出码和报错
  - search_files 截头后命中条数、文件名全丢

验收（docs/plan-13-gaps.md #9）：20 万 token 场景上下文降 ≥30%。
"""

import unittest

from nova_kernel.core.interfaces import Message, Role
from nova_kernel.core.tool_summary import summarize_tool_output
from nova_kernel.core.context_compressor import prune_old_tool_results, PRUNED_MARK


class SummarizerTest(unittest.TestCase):
    def test_read_file_keeps_line_count(self):
        body = "\n".join(f"  {i}|{'x' * 80}" for i in range(1, 501))
        s = summarize_tool_output("read_file", body)
        self.assertIn("500 行", s)
        self.assertLess(len(s), 400, "摘要必须远短于原文")

    def test_terminal_keeps_exit_code_and_errors(self):
        body = "npm test\n" + "\n".join(f"line {i}" for i in range(300)) + "\nError: 2 failed\nCompleted with exit code 1"
        s = summarize_tool_output("terminal", body)
        self.assertIn("退出码 1", s)
        self.assertIn("有报错", s)

    def test_search_keeps_hit_count_and_files(self):
        body = "\n".join(f"src/f{i % 7}.py:{i}: match ..." for i in range(120))
        s = summarize_tool_output("search_files", body)
        self.assertIn("120 条命中", s)
        self.assertIn("src/f0.py", s)

    def test_list_directory_keeps_entry_count(self):
        body = "\n".join(f"file{i}.txt" for i in range(80))
        s = summarize_tool_output("list_directory", body)
        self.assertIn("80 个条目", s)

    def test_unknown_tool_falls_back_to_head(self):
        s = summarize_tool_output("unknown_tool", "y" * 5000)
        self.assertLess(len(s), 500)
        self.assertTrue(s.startswith("y"))

    def test_empty_content(self):
        self.assertEqual(summarize_tool_output("read_file", ""), "")


class CompressionRatioTest(unittest.TestCase):
    """20 万 token 场景：折叠后上下文至少降 30%。"""

    def _msgs(self):
        # 30 条工具输出，每条约 27k 字符 ≈ 6.8k token → 总计约 20 万 token
        names = ["terminal", "read_file", "search_files"]
        out = []
        for i in range(30):
            name = names[i % 3]
            if name == "terminal":
                body = "npm test\n" + "\n".join(f"ok {j} - should work ({j}ms)" for j in range(900)) + "\nCompleted with exit code 0"
            elif name == "read_file":
                body = "\n".join(f"{j}|{'const x = 1;' * 6}" for j in range(1, 700))
            else:
                body = "\n".join(f"src/m{i}.ts:{j}:const hit{j}" for j in range(700))
            out.append(Message(role=Role.TOOL, content=body, name=name, tool_call_id=str(i)))
            out.append(Message(role=Role.ASSISTANT, content="继续"))
        return out

    def test_context_drops_at_least_30_percent(self):
        msgs = self._msgs()
        before = sum(len(m.content) for m in msgs if isinstance(m.content, str))
        folded = prune_old_tool_results(msgs, keep_recent=3, keep_chars=200)
        after = sum(len(m.content) for m in msgs if isinstance(m.content, str))
        drop = 1 - after / before
        self.assertGreaterEqual(folded, 20, "大部分老结果都该被折")
        self.assertGreaterEqual(drop, 0.30, f"应降 ≥30%，实测 {drop*100:.1f}%")

    def test_folded_entries_keep_tool_identity(self):
        msgs = self._msgs()
        prune_old_tool_results(msgs, keep_recent=1, keep_chars=200)
        folded = [m for m in msgs if isinstance(m.content, str) and m.content.startswith(PRUNED_MARK)]
        self.assertTrue(folded)
        for m in folded[:6]:
            self.assertIn(m.name, m.content, "摘要里要能看出是哪个工具")
            self.assertIn("原文", m.content, "要标出原文长度")


if __name__ == "__main__":
    unittest.main()
