"""G1-M1 记忆增强的回归测试（零依赖，可直接 `python3 tests/test_memory_retrieval.py`）。

为什么不用 pytest：这台机器的 venv 里没装 pytest，pip 拉包又会卡住网络。
这里只用标准库，同时保持 ``test_*`` 命名，装了 pytest 的环境依然能被自动发现。

覆盖四个必须成立的性质：
1. **pinned 不会被挤掉** —— 不相关的问题也不能让「改内核前先 checkpoint」消失。
2. **相关度排序有效** —— 中文 2-gram 检索能把对口条目排到前面。
3. **向后兼容** —— 无 query 时行为跟以前一致。
4. **晋升幂等且可持久化** —— 短期事实搬进长期记忆后，换实例还能读回来。
"""

from __future__ import annotations

import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class FakeEntry:
    """最小 duck-typing 替身，避免测试依赖 MemoryEntry 的构造细节。"""

    def __init__(self, text, tags=(), priority=0, created_at=0.0):
        self.text = text
        self.tags = list(tags)
        self.priority = priority
        self.created_at = created_at

    def __repr__(self) -> str:  # pragma: no cover
        return f"FakeEntry({self.text!r})"


class _Isolated:
    """把 HOME 指到临时目录，确保测试不写进真实的 ~/.nova/memory.yaml。"""

    def __enter__(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._old_home = os.environ.get("HOME")
        os.environ["HOME"] = self._tmp.name
        self.path = self._tmp.name
        return self

    def __exit__(self, *exc):
        if self._old_home is None:
            os.environ.pop("HOME", None)
        else:
            os.environ["HOME"] = self._old_home
        self._tmp.cleanup()
        return False


def _new_memory(workspace: str):
    from nova_kernel.core.memory_manager import MemoryManager

    return MemoryManager(workspace=workspace)


# ----------------------------------------------------------------------
# 检索层
# ----------------------------------------------------------------------


def test_pinned_entry_survives_irrelevant_query():
    from nova_kernel.core.memory_retrieval import select

    entries = [
        FakeEntry("改内核文件前必须先 checkpoint", tags=["lesson", "kernel"], priority=2),
        FakeEntry("画布前端在 apps/shell/web 目录", tags=["search"], priority=0),
    ]
    kept, _ = select(entries, "今天天气怎么样", top_k=1)
    assert any("checkpoint" in e.text for e in kept), "教训类条目不该被无关查询挤掉"


def test_relevant_entry_ranks_first():
    from nova_kernel.core.memory_retrieval import select

    entries = [
        FakeEntry("抖影项目用 Fastify 做后端", tags=["tech-stack"]),
        FakeEntry("爬取视频地址若绕过技术措施有刑事风险", tags=["legal"]),
        FakeEntry("飞牛 NAS 端口映射别忘了关", tags=["nas"]),
    ]
    kept, _ = select(entries, "爬视频地址违法吗", top_k=2)
    assert "视频" in kept[0].text, f"相关条目应排第一，实际：{[e.text for e in kept]}"


def test_char_budget_truncates_non_pinned():
    from nova_kernel.core.memory_retrieval import select

    entries = [FakeEntry("x" * 500, tags=["filler"]) for _ in range(10)]
    kept, omitted = select(entries, "随便问问", top_k=8, max_chars=600)
    assert len(kept) <= 2, f"字符预算没生效，保留了 {len(kept)} 条"
    assert omitted >= 8


def test_tokenize_handles_chinese_and_code():
    from nova_kernel.core.memory_retrieval import tokenize

    toks = tokenize("改 context_compressor.py 前先 checkpoint")
    assert "context_compressor" in toks, toks
    assert "前先" in toks or "改c" in toks, toks


# ----------------------------------------------------------------------
# MemoryManager 层
# ----------------------------------------------------------------------


def test_get_context_backward_compatible():
    with _Isolated() as iso:
        mem = _new_memory(iso.path)
        mem.add_project("项目叫 douyin-local", tags=["project"])
        text = mem.get_context()
        assert "douyin-local" in text
        assert "### Project Knowledge" in text


def test_get_context_with_query_picks_relevant():
    with _Isolated() as iso:
        mem = _new_memory(iso.path)
        mem.add_project("抖影后端用 Fastify + better-sqlite3", tags=["tech-stack"])
        mem.add_project("上传限制 20GB 每文件", tags=["limit"])
        mem.add_project("改内核前必须先 checkpoint", tags=["lesson"], priority=3)

        text = mem.get_context(query="Fastify 用什么数据库", top_k=1)
        assert "Fastify" in text, text
        assert "checkpoint" in text, "pinned 教训必须同时在"


def test_promote_short_term_is_idempotent():
    with _Isolated() as iso:
        mem = _new_memory(iso.path)
        mem.short_term.add("我喜欢回复简短直接", tags=["preference"], source="auto")
        assert mem.promote_short_term() == 1, "第一次应晋升 1 条"
        assert mem.promote_short_term() == 0, "第二次必须幂等，不产生重复"


def test_promote_skips_unqualified_entries():
    with _Isolated() as iso:
        mem = _new_memory(iso.path)
        mem.short_term.add("随便记一句无关的", tags=["misc"], source="auto")
        assert mem.promote_short_term() == 0


def test_promoted_entry_persists_across_instances():
    with _Isolated() as iso:
        mem = _new_memory(iso.path)
        mem.short_term.add("我用的是飞牛 fnOS 系统", tags=["environment"], source="auto")
        mem.promote_short_term()

        reopened = _new_memory(iso.path)
        texts = [e.text for e in reopened.project.entries]
        assert any("fnOS" in t for t in texts), f"晋升后的记忆跨实例丢失：{texts}"


def test_legacy_entry_gets_stable_id():
    """老记忆文件没有 id 字段，重放两次必须算出同一个 id。"""
    from nova_kernel.core.memory_manager import MemoryLayer

    a = MemoryLayer(name="project")
    a.from_list([{"text": "旧格式条目，没有 id"}])
    b = MemoryLayer(name="project")
    b.from_list([{"text": "旧格式条目，没有 id"}])
    assert a.entries[0].id, "id 不能为空"
    assert a.entries[0].id == b.entries[0].id, "同一文本两次加载的 id 必须一致"


def test_remove_entry_by_id_persists():
    with _Isolated() as iso:
        mem = _new_memory(iso.path)
        mem.add_project("记错了的一条事实", tags=["wrong"])
        mem.add_project("记对了的一条事实", tags=["right"])

        listed = mem.list_entries("project")
        target = next(e for e in listed if "记错" in e["text"])

        removed = mem.remove_entry(target["id"])
        assert removed and removed["layer"] == "project", removed

        reopened = _new_memory(iso.path)
        texts = [e.text for e in reopened.project.entries]
        assert not any("记错" in t for t in texts), f"删除没落盘：{texts}"
        assert any("记对" in t for t in texts), f"误删了别的条目：{texts}"


def test_remove_entry_rejects_short_id():
    with _Isolated() as iso:
        mem = _new_memory(iso.path)
        mem.add_project("随便一条")
        assert mem.remove_entry("ab") is None, "过短的 id 必须拒绝，避免前缀匹配误删"


def test_remove_fact_basic_and_ambiguous():
    """USER.md 的撤销：唯一命中才删，歧义绝不猜。"""
    import os as _os
    import tempfile as _tempfile

    from nova_kernel.core.identity import append_fact, remove_fact

    with _tempfile.TemporaryDirectory() as ws:
        append_fact("提交信息一律用中文", workspace=ws)
        append_fact("编辑器用的是 IntelliJ IDEA", workspace=ws)
        path = _os.path.join(ws, ".nova", "USER.md")

        # 歧义：两条都含「用」→ 不许删
        r = remove_fact("用", workspace=ws)
        assert r.get("reason") == "ambiguous", r
        assert len(r.get("candidates") or []) == 2, r

        # 精确关键词 → 删掉指定那条
        r = remove_fact("IntelliJ", workspace=ws)
        assert r.get("ok") is True, r
        body = open(path, encoding="utf-8").read()
        assert "IntelliJ" not in body, body
        assert "提交信息一律用中文" in body, "误删了不该删的条目"

        # 不存在 → 什么都不做
        assert remove_fact("根本没提过", workspace=ws).get("reason") == "not_found"


def test_forget_tool_reports_ambiguous_without_deleting():
    import asyncio as _asyncio
    import os as _os
    import tempfile as _tempfile

    from nova_kernel.core.identity import append_fact
    from nova_kernel.tools.forget_tool import ForgetTool

    with _tempfile.TemporaryDirectory() as ws:
        append_fact("喜欢用 tab 缩进", workspace=ws)
        append_fact("喜欢用中文回复", workspace=ws)
        res = _asyncio.run(ForgetTool().execute({"text": "喜欢用"}, {"workspace": ws}))
        assert res.is_error, "歧义时应报错并让人重试"
        body = open(_os.path.join(ws, ".nova", "USER.md"), encoding="utf-8").read()
        assert body.count("喜欢用") == 2, "歧义时绝不能删任何一条"


def main() -> int:
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"  PASS  {name}")
        except AssertionError as exc:
            failed += 1
            print(f"  FAIL  {name}\n        {exc}")
        except Exception as exc:  # noqa: BLE001
            failed += 1
            print(f"  ERROR {name}\n        {type(exc).__name__}: {exc}")
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())