"""Soul 接线回归测试 —— 反思 / 经验 / 规则三件套必须真的在跑。

背景（2026-12-08）：这三个模块的代码一直是完整的，但
``acp_server._build_agent`` 构造 ``AgentRunLoop`` 时只传了前 5 个位置参数，
``experience_engine`` / ``task_reflector`` / ``rules_manager`` 全走默认 None。
于是 agent_loop 里三个 ``if self.xxx`` 恒假 —— 296 行反思、597 行经验、
513 行规则进化，一条都没执行过，``data/memory.json`` 一个月都是 2 字节的 ``[]``。

这些 bug 不会报错、不会崩、日志里也没有异常，只是**静默地什么都不做**。
所以必须用测试锁住，否则下次重构很容易再退回去。

覆盖点：
1. ``_should_reflect`` 只在"出过意外"时返回 True（verified/chat 不反思）
2. ``_record_experience`` 真的写进 sqlite，且 outcome 按 verdict 映射
3. 质量闸门 ``_is_actionable`` 拦套话、放行具体物
4. ``_already_known`` 去重
5. ``_build_agent`` 的调用点确实把三个模块传进去了
"""
from __future__ import annotations

import inspect
import os
import tempfile
import time
import unittest
from types import SimpleNamespace

from nova_kernel.core.task_reflection import _is_actionable


# ----------------------------------------------------------------------
# 帮助函数：造一个只带必要属性的 AgentRunLoop，不跑真 provider
# ----------------------------------------------------------------------

def _bare_loop(**overrides):
    from nova_kernel.core.agent_loop import AgentRunLoop

    loop = object.__new__(AgentRunLoop)
    loop._consecutive_errors = 0
    loop._evidence = {"written": set(), "commands": 0, "tools_ok": 0, "tools_err": 0}
    loop._healed_this_run = 0
    loop._last_tool_error = ""
    loop._run_started_at = time.time()
    loop.messages = []
    loop.config = SimpleNamespace(model="test-model")
    loop.usage = SimpleNamespace(total_tokens=0)
    for k, v in overrides.items():
        setattr(loop, k, v)
    return loop


class TestShouldReflect(unittest.TestCase):
    """反思触发条件：只有意外才值得花一次模型调用。"""

    def test_verified_run_does_not_reflect(self):
        loop = _bare_loop()
        self.assertEqual(loop._should_reflect({"verdict": "verified"}), (False, ""))

    def test_pure_chat_does_not_reflect(self):
        loop = _bare_loop()
        self.assertEqual(loop._should_reflect({"verdict": "chat"}), (False, ""))

    def test_incomplete_triggers(self):
        loop = _bare_loop()
        ok, reason = loop._should_reflect({"verdict": "incomplete"})
        self.assertTrue(ok)
        self.assertEqual(reason, "incomplete")

    def test_claimed_triggers(self):
        """claimed = 模型说做了，但内核没看到证据。这种最该记下来。"""
        loop = _bare_loop()
        ok, reason = loop._should_reflect({"verdict": "claimed"})
        self.assertTrue(ok)
        self.assertEqual(reason, "claimed")

    def test_tool_error_triggers(self):
        loop = _bare_loop()
        loop._evidence["tools_err"] = 2
        ok, reason = loop._should_reflect({"verdict": "verified"})
        self.assertTrue(ok)
        self.assertEqual(reason, "tool_error")

    def test_self_healed_triggers(self):
        """踩了坑又爬出来，坑本身值得记。"""
        loop = _bare_loop()
        loop._healed_this_run = 1
        ok, reason = loop._should_reflect({"verdict": "verified"})
        self.assertTrue(ok)
        self.assertEqual(reason, "self_healed")

    def test_model_retry_triggers(self):
        loop = _bare_loop()
        loop._consecutive_errors = 1
        ok, reason = loop._should_reflect({"verdict": "verified"})
        self.assertTrue(ok)
        self.assertEqual(reason, "model_retry")


class TestRecordExperience(unittest.TestCase):
    """经验落库：真的写 sqlite，outcome 按 verdict 映射。"""

    def setUp(self):
        from nova_kernel.core.experience_engine import ExperienceEngine

        self.tmp = tempfile.TemporaryDirectory()
        self.engine = ExperienceEngine(os.path.join(self.tmp.name, "exp.db"))

    def tearDown(self):
        try:
            self.engine.close()
        except Exception:
            pass
        self.tmp.cleanup()

    def _loop(self, **overrides):
        loop = _bare_loop(**overrides)
        loop.experience_engine = self.engine
        return loop

    def test_verified_maps_to_success(self):
        loop = self._loop()
        eid = loop._record_experience("跑测试", {"verdict": "verified"}, "全绿")
        self.assertTrue(eid)
        rows = self.engine.retrieve_similar("跑测试", limit=5)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].outcome, "success")

    def test_incomplete_all_failed_maps_to_failure(self):
        loop = self._loop()
        loop._evidence = {"written": set(), "commands": 0, "tools_ok": 0, "tools_err": 3}
        eid = loop._record_experience("改配置", {"verdict": "incomplete"}, "试了")
        self.assertTrue(eid)
        rows = self.engine.retrieve_similar("改配置", limit=5)
        self.assertEqual(rows[0].outcome, "failure")

    def test_incomplete_partial_success_maps_to_partial(self):
        loop = self._loop()
        loop._evidence = {"written": {"a.py"}, "commands": 1, "tools_ok": 2, "tools_err": 1}
        loop._record_experience("重构模块", {"verdict": "incomplete"}, "改了一半")
        rows = self.engine.retrieve_similar("重构模块", limit=5)
        self.assertEqual(rows[0].outcome, "partial")

    def test_claimed_maps_to_partial(self):
        loop = self._loop()
        loop._record_experience("声称改完了", {"verdict": "claimed"}, "说做完了")
        rows = self.engine.retrieve_similar("声称改完了", limit=5)
        self.assertEqual(rows[0].outcome, "partial")

    def test_error_and_files_are_captured(self):
        """错误原文和写过的文件必须进库，否则下次召回只能看到"失败了"。"""
        loop = self._loop()
        loop._evidence = {"written": {"src/a.py", "src/b.py"}, "commands": 0,
                          "tools_ok": 1, "tools_err": 1}
        loop._last_tool_error = "[shell] EADDRINUSE: 53888"
        loop._record_experience("起服务", {"verdict": "incomplete"}, "")
        rows = self.engine.retrieve_similar("起服务", limit=5)
        self.assertIn("EADDRINUSE", rows[0].error_message)
        self.assertIn("src/a.py", rows[0].files_involved)

    def test_tools_used_extracted_from_messages(self):
        """tools_used 原来取 self.messages 的 .name —— Message 没这个属性，恒为空。"""
        loop = self._loop()
        loop.messages = [
            SimpleNamespace(tool_calls=[SimpleNamespace(name="shell")]),
            SimpleNamespace(tool_calls=[SimpleNamespace(name="file_write"),
                                        SimpleNamespace(name="shell")]),
        ]
        loop._record_experience("用两个工具", {"verdict": "verified"}, "")
        rows = self.engine.retrieve_similar("用两个工具", limit=5)
        self.assertIn("shell", rows[0].tools_used)
        self.assertIn("file_write", rows[0].tools_used)
        # 去重：shell 出现两次，库里只能有一个
        self.assertEqual(rows[0].tools_used.count("shell"), 1)

    def test_similar_task_reinforces_instead_of_duplicating(self):
        """同一个任务做两次，应该加权而不是存两条。"""
        loop = self._loop()
        loop._record_experience("把配置改成 131072 上下文窗口", {"verdict": "verified"}, "改好了")
        before = self.engine.get_stats()["total_experiences"]
        loop._record_experience("把配置改成 131072 上下文窗口", {"verdict": "verified"}, "又改了一次")
        after = self.engine.get_stats()["total_experiences"]
        self.assertEqual(before, 1)
        self.assertEqual(after, 1, "相似任务应该加权，不该新增一条")


class TestQualityGate(unittest.TestCase):
    """质量闸门：宁可错杀，不可放过套话。"""

    def test_rejects_generic_chinese_advice(self):
        for text in ("要仔细检查文件路径", "注意确认配置是否正确", "建议先理清思路再动手",
                     "遵循项目约定", "多测试多验证"):
            self.assertFalse(_is_actionable(text), text)

    def test_rejects_generic_english_advice(self):
        for text in ("Always verify before delivering",
                     "Make sure to check the configuration carefully",
                     "Be careful with the database migration"):
            self.assertFalse(_is_actionable(text), text)

    def test_accepts_concrete(self):
        for text in (
            "kernel/nova_kernel/core/agent_loop.py:1603 的 if 恒假",
            "EADDRINUSE 时后端 +1 避让，窗口写死 53888 就永远连不上",
            "用 NOVA_SOUL=0 可以关掉反思链路",
            "执行 node scripts/run-tests.js 会跑全量测试",
            "final_content 可能是未定义变量，要用 locals().get 兜",
            "build_parts() 返回 stable/context/tail 三段",
            "settings.json 里 models 数组为空时仍判定已引导",
        ):
            self.assertTrue(_is_actionable(text), text)

    def test_rejects_too_short(self):
        self.assertFalse(_is_actionable("小心一点"))
        self.assertFalse(_is_actionable(""))


class TestMemoryDedup(unittest.TestCase):
    """反思写记忆前要去重，同一个坑不能记五遍。"""

    def test_already_known(self):
        from nova_kernel.core.memory import MemoryManager
        from nova_kernel.core.task_reflection import TaskReflector

        with tempfile.TemporaryDirectory() as tmp:
            mem = MemoryManager(tmp)
            ref = TaskReflector(provider=None, memory=mem, event_bus=None)

            first = "[Pitfall] 53888 端口被旧实例占用时，后端避让到 53889，窗口连错地址"
            self.assertFalse(ref._already_known(first))

            mem.add_project(text=first, tags=["reflection"], priority=4)
            self.assertTrue(ref._already_known(first))

            # 换一句意思相近但措辞不同的话，也应该被判重
            similar = "[Pitfall] 53888 被占用后端避让到 53889 导致窗口连错地址"
            self.assertTrue(ref._already_known(similar))


class TestReflectEndToEnd(unittest.TestCase):
    """reflect() 全链路：模型输出 → 质量闸门 → 写记忆。"""

    def test_reflect_filters_platitude_and_saves_concrete(self):
        import asyncio
        import json as _json

        from nova_kernel.core.memory import MemoryManager
        from nova_kernel.core.task_reflection import TaskReflector

        class FakeProvider:
            async def chat(self, messages, config):
                return SimpleNamespace(content=_json.dumps({
                    "patterns": ["用 spawnSync 探活能绕过 Job Object 的异步创建限制"],
                    "pitfalls": [
                        "要仔细检查文件路径",                                    # 套话，应被拦
                        "53888 被占用后端避让到 53889，窗口连错地址",              # 具体，应留下
                    ],
                    "knowledge": ["Always verify before delivering"],             # 套话，应被拦
                    "tool_suggestions": [],
                    "difficulty": "medium",
                    "tags": ["test"],
                }))

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            mem = MemoryManager(tmp)
            ref = TaskReflector(provider=FakeProvider(), memory=mem, event_bus=None)
            result = asyncio.run(ref.reflect(messages=[], task_summary="测试"))

            # 闸门：套话被拦，具体物留下
            self.assertEqual(result.patterns,
                             ["用 spawnSync 探活能绕过 Job Object 的异步创建限制"])
            self.assertEqual(result.pitfalls,
                             ["53888 被占用后端避让到 53889，窗口连错地址"])
            self.assertEqual(result.knowledge, [])

            texts = [e.text for e in (mem.project.entries or [])]
            self.assertTrue(any("spawnSync" in t for t in texts), f"具体经验没写进记忆: {texts}")
            self.assertFalse(any("要仔细检查文件路径" in t for t in texts), "套话漏进记忆")

    def test_second_reflect_does_not_duplicate(self):
        """同一批经验反思两次，记忆不该翻倍。"""
        import asyncio
        import json as _json

        from nova_kernel.core.memory import MemoryManager
        from nova_kernel.core.task_reflection import TaskReflector

        payload = _json.dumps({
            "patterns": ["53888 端口被旧实例占用时后端避让到 53889"],
            "pitfalls": [],
            "knowledge": [],
            "tool_suggestions": [],
            "difficulty": "medium",
            "tags": ["dup"],
        })

        class FakeProvider:
            async def chat(self, messages, config):
                return SimpleNamespace(content=payload)

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            mem = MemoryManager(tmp)
            ref = TaskReflector(provider=FakeProvider(), memory=mem, event_bus=None)
            asyncio.run(ref.reflect(messages=[], task_summary="t1"))
            n1 = len(mem.project.entries or [])
            asyncio.run(ref.reflect(messages=[], task_summary="t2"))
            n2 = len(mem.project.entries or [])
            self.assertEqual(n1, n2, f"同一条经验被写了两遍：{n1} -> {n2}")


class TestSoulWiredInBuilder(unittest.TestCase):
    """锁住 acp_server 的调用点：不能又退化成只传 5 个参数。"""

    def test_build_agent_passes_soul_modules(self):
        from nova_kernel.core import acp_server

        src = inspect.getsource(acp_server)
        # 三个模块必须被显式传进 AgentRunLoop
        for kw in ("experience_engine=", "task_reflector=", "rules_manager="):
            self.assertIn(kw, src, f"AgentRunLoop 构造缺少 {kw}")
        # 必须有可关闭的开关，方便排查成本/延迟
        self.assertIn("NOVA_SOUL", src, "缺少 NOVA_SOUL 开关")

    def test_task_reflector_no_longer_registers_fake_listener(self):
        """那个 AGENT_END 监听器拿不到 messages，只打日志 —— 已删除，别再加回来。"""
        from nova_kernel.core import task_reflection

        src = inspect.getsource(task_reflection)
        self.assertNotIn("on_async(EventBus.AGENT_END", src,
                         "假的事件监听又被加回来了：它拿不到 messages，只会打一行日志")


if __name__ == "__main__":
    unittest.main()
