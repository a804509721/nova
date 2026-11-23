"""工具调用配对：发请求前必须成对，否则网关 400。

现场事故（2026-11-19 19:42，线上微信通道）：
软上限从 4.8 万降到 2.4 万后压缩第一次真正触发，长会话被从中间切断，
保留下来的第一条恰好是 role=tool 的结果，它对应的 assistant tool_calls
留在了被丢弃的那一侧。网关回 400 "tool_call_id does not match a
preceding assistant tool call"，这一轮 0.8s 就挂了。

两道防线：
  · ContextCompressor._tail_start —— 切点落在工具结果上时往前回退，
    让 assistant(tool_calls) 和它的结果留在同一侧（治本）
  · repair_tool_pairing —— 发请求前统一校验，盖住 resume 老会话、
    工具执行被中断等其它产生点（兜底）
"""

import unittest
from unittest.mock import MagicMock

from nova_kernel.core.agent_loop import repair_tool_pairing
from nova_kernel.core.context_compressor import ContextCompressor
from nova_kernel.core.interfaces import Message, Role, ToolCall


def _asst(text, *ids):
    return Message(
        role=Role.ASSISTANT, content=text,
        tool_calls=[ToolCall(id=i, name="terminal", arguments={}) for i in ids],
    )


def _tool(cid, text="ok"):
    return Message(role=Role.TOOL, content=text, tool_call_id=cid, name="terminal")


def _user(text):
    return Message(role=Role.USER, content=text)


class RepairToolPairingTest(unittest.TestCase):
    def test_正常序列原样保留(self):
        msgs = [_user("跑一下"), _asst("", "c1"), _tool("c1"), _asst("好了")]
        out = repair_tool_pairing(msgs)
        self.assertEqual(len(out), 4)
        self.assertEqual([m.role for m in out],
                         [Role.USER, Role.ASSISTANT, Role.TOOL, Role.ASSISTANT])

    def test_孤立工具结果被丢弃(self):
        """压缩把发起调用的 assistant 切走了，结果没有归属。"""
        msgs = [_user("跑一下"), _tool("c9"), _asst("好了")]
        out = repair_tool_pairing(msgs)
        self.assertEqual([m.role for m in out], [Role.USER, Role.ASSISTANT])
        self.assertFalse(any(m.role == Role.TOOL for m in out))

    def test_工具未回结果时补占位(self):
        """assistant 宣布了调用但结果丢了——补一条，不能让调用悬空。"""
        msgs = [_user("跑一下"), _asst("", "c1"), _user("算了")]
        out = repair_tool_pairing(msgs)
        self.assertEqual([m.role for m in out],
                         [Role.USER, Role.ASSISTANT, Role.TOOL, Role.USER])
        placeholder = out[2]
        self.assertEqual(placeholder.tool_call_id, "c1")
        self.assertIn("未返回结果", placeholder.content)

    def test_多个调用只回了一半(self):
        msgs = [_user("跑一下"), _asst("", "c1", "c2"), _tool("c2"), _asst("继续")]
        out = repair_tool_pairing(msgs)
        ids = [m.tool_call_id for m in out if m.role == Role.TOOL]
        # c1 补占位，c2 原样保留，两条都在
        self.assertEqual(ids, ["c1", "c2"])
        self.assertEqual([m.role for m in out][-1], Role.ASSISTANT)

    def test_末尾悬空调用也补齐(self):
        msgs = [_user("跑一下"), _asst("", "c1")]
        out = repair_tool_pairing(msgs)
        self.assertEqual(out[-1].role, Role.TOOL)
        self.assertEqual(out[-1].tool_call_id, "c1")

    def test_空id的调用不参与配对(self):
        msgs = [_user("x"), _asst("", ""), _tool(""), _asst("done")]
        out = repair_tool_pairing(msgs)
        # 空 id 既不挂起也不匹配，孤立的结果被丢掉
        self.assertEqual([m.role for m in out],
                         [Role.USER, Role.ASSISTANT, Role.ASSISTANT])


class TailStartTest(unittest.TestCase):
    def _comp(self):
        c = ContextCompressor(provider=MagicMock(), context_length=128000)
        # 本类只测「切点合法性」，把 token 目标压到 1 让 _tail_start 走纯条数分支。
        # 按 token 扩张的行为由 test_compression_v2 覆盖，不要在这里混着测。
        c.tail_token_target = 1
        return c

    def test_切点落在工具结果上要回退(self):
        """保留 3 条时，第 7 条起的窗口正好是 tool 开头 → 回退到发起调用的 assistant。"""
        msgs = [_user("u0"), _asst("a1"), _tool("c1"), _user("u2"),
                _asst("a3"), _user("u4"), _asst("", "c2"), _tool("c2"), _tool("c2b")]
        comp = self._comp()
        comp.protect_last_n = 3
        start = comp._tail_start(msgs)
        self.assertEqual(start, 6, "回退到带 tool_calls 的 assistant")
        self.assertEqual(msgs[start].role, Role.ASSISTANT)

    def test_切点本来就合法时不动(self):
        msgs = [_user("u0"), _asst("a1"), _tool("c1"), _user("u2"), _asst("a3")]
        comp = self._comp()
        comp.protect_last_n = 2
        self.assertEqual(comp._tail_start(msgs), 3)

    def test_滑动窗口压缩后结果里没有孤立工具结果(self):
        msgs = [_user("u%d" % i) for i in range(4)]
        msgs += [_asst("", "c1"), _tool("c1"), _asst("", "c2"), _tool("c2"),
                 _asst("", "c3"), _tool("c3"), _asst("收尾")]
        comp = self._comp()
        comp.protect_first_n = 2
        comp.protect_last_n = 4
        out = comp._compress_sliding_window(msgs)
        # 压缩结果自己就是合法的（不需要靠 repair 兜）
        self.assertEqual(repair_tool_pairing(out), out)


if __name__ == "__main__":
    unittest.main()
