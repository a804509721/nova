"""BrowserTool 回归 —— 内置浏览器工具（Playwright 无头 Chromium）。

钉三件事：
  1. 工具注册面完整（name/schema/枚举动作），playwright 缺失也不能拖垮工具包；
  2. ref/selector 定位解析与控制台环形缓冲（纯逻辑，无浏览器也能跑）；
  3. 真浏览器冒烟（有 playwright + chromium 时）：data: URL 打开 → 快照带 [n] 引用号
     → 填表 → 截图落盘。环境缺依赖时明确 skip，不假红。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    from nova_kernel.tools.browser_tool import BrowserTool, _SNAPSHOT_JS  # noqa: E402
    _IMPORT_ERR = None
except ModuleNotFoundError as _e:  # 工具包连带加载全部工具，本机缺内核依赖时整模块 skip
    BrowserTool = None
    _SNAPSHOT_JS = None
    _IMPORT_ERR = str(_e)


def _playwright_ok() -> bool:
    try:
        import playwright  # noqa: F401
        return True
    except Exception:
        return False


_SKIP_MSG = f"内核依赖缺失（{_IMPORT_ERR}）— 与其他内核测试同款环境缺口"


@unittest.skipIf(BrowserTool is None, _SKIP_MSG)
class RegistrationTest(unittest.TestCase):
    """注册面：可选依赖缺失也不能破坏工具包结构。"""

    def test_name_and_schema(self):
        t = BrowserTool()
        self.assertEqual(t.name(), "browser")
        schema = t.parameters_schema()
        self.assertEqual(schema["required"], ["action"])
        actions = set(schema["properties"]["action"]["enum"])
        self.assertEqual(
            actions,
            {"open", "snapshot", "click", "fill", "press", "scroll",
             "screenshot", "console", "close"},
        )
        oai = t.to_openai_schema()
        self.assertEqual(oai["function"]["name"], "browser")

    def test_needs_approval_follows_screenshot(self):
        # 与 screenshot/ui_action 同一定位：对话内可见、不打断
        self.assertFalse(BrowserTool().needs_approval())


@unittest.skipIf(BrowserTool is None, _SKIP_MSG)
class ResolveTest(unittest.TestCase):
    def test_ref_wins_over_selector(self):
        self.assertEqual(BrowserTool._resolve({"ref": 3, "selector": "#x"}), '[data-nref="3"]')
        self.assertEqual(BrowserTool._resolve({"ref": "7"}), '[data-nref="7"]')
        self.assertEqual(BrowserTool._resolve({"selector": ".btn"}), ".btn")
        self.assertIsNone(BrowserTool._resolve({}))

    def test_console_buf_trimmed_to_40(self):
        BrowserTool._console_buf.clear()
        for i in range(60):
            BrowserTool._push_log(f"m{i}")
        self.assertEqual(len(BrowserTool._console_buf), 40)
        self.assertEqual(BrowserTool._console_buf[-1], "m59")
        BrowserTool._console_buf.clear()

    def test_snapshot_js_has_no_placeholder_left(self):
        self.assertNotIn("__MAX__", _SNAPSHOT_JS)


@unittest.skipIf(BrowserTool is None, _SKIP_MSG)
@unittest.skipUnless(_playwright_ok(), "缺 playwright：pip install playwright && playwright install chromium")
class RealBrowserSmoke(unittest.TestCase):
    """真浏览器冒烟：data: URL 不出网也能验证全链路。"""

    PAGE = (
        "data:text/html;charset=utf-8,<html><head><title>冒烟页</title></head><body>"
        "<h1>hello nova</h1><input id=q placeholder='搜索'>"
        "<button onclick=\"document.getElementById('q').value='clicked'\">点我</button>"
        "</body></html>"
    )

    def _run(self, coro):
        import asyncio
        return asyncio.run(coro)

    async def _full_teardown(self):
        # 类级单例跨 asyncio.run() 循环会死（playwright 驱动绑定创建它的 loop），
        # 每个真浏览器用例结束必须连驱动一起停——生产内核单长循环无此问题。
        await BrowserTool._shutdown()
        if BrowserTool._pw is not None:
            try:
                await BrowserTool._pw.stop()
            except Exception:
                pass
            BrowserTool._pw = None

    def test_open_snapshot_fill_close(self):
        async def body():
            t = BrowserTool()
            ctx = {"workspace": str(Path(__file__).resolve().parents[2])}  # 仓库根
            r1 = await t.execute({"action": "open", "url": self.PAGE}, ctx)
            self.assertFalse(r1.is_error, r1.content)
            self.assertIn("[0]", r1.content)

            r2 = await t.execute({"action": "snapshot"}, ctx)
            self.assertIn("button", r2.content)
            self.assertIn("点我", r2.content)
            ref = self._ref_of(r2.content, "button")

            r3 = await t.execute({"action": "click", "ref": ref}, ctx)
            self.assertFalse(r3.is_error, r3.content)

            r4 = await t.execute({"action": "fill", "ref": self._ref_of(r2.content, "input"), "text": "你好"}, ctx)
            self.assertFalse(r4.is_error, r4.content)

            r5 = await t.execute({"action": "console"}, ctx)
            self.assertFalse(r5.is_error)

            await self._full_teardown()
        self._run(body())

    @staticmethod
    def _ref_of(snapshot: str, tag: str) -> int:
        for line in snapshot.splitlines():
            s = line.strip()
            if s.startswith("[") and f"] {tag}" in s:
                return int(s[1:s.index("]")])
        raise AssertionError(f"snapshot 里没有 {tag}: {snapshot[:200]}")

    def test_screenshot_writes_png(self):
        async def body():
            t = BrowserTool()
            import tempfile
            ws = tempfile.mkdtemp(prefix="nova-bROWSER-")
            ctx = {"workspace": ws}
            await t.execute({"action": "open", "url": self.PAGE}, ctx)
            r = await t.execute({"action": "screenshot", "inject": False}, ctx)
            self.assertFalse(r.is_error, r.content)
            self.assertIn("已截图", r.content)
            from nova_kernel.tools import _desktop
            shots = list((Path(ws) / ".nova" / "screenshots").glob("*.png"))
            self.assertTrue(shots, "截图没落盘")
            w, h = _desktop.png_size(str(shots[0]))
            self.assertGreater(w * h, 0)
            await self._full_teardown()
        self._run(body())


@unittest.skipIf(BrowserTool is None, _SKIP_MSG)
class IdleRecycleTest(unittest.TestCase):
    """播放中的页面不该被 idle 回收（用户让它播视频，光看着不动不该被关）。"""

    def setUp(self):
        self._page = BrowserTool._page
        self._browser = BrowserTool._browser
        self._handle = BrowserTool._idle_handle
        self._panel_dir = BrowserTool._panel_dir
        self._panel_clear = BrowserTool._panel_clear

    def tearDown(self):
        BrowserTool._page = self._page
        BrowserTool._browser = self._browser
        BrowserTool._idle_handle = self._handle
        BrowserTool._panel_dir = self._panel_dir
        BrowserTool._panel_clear = self._panel_clear

    def _fake_page(self, playing):
        class P:
            def is_closed(self):
                return False

            async def evaluate(self, _js):
                return playing
        return P()

    def test_playing_page_skips_shutdown(self):
        import asyncio
        BrowserTool._page = self._fake_page(True)
        BrowserTool._browser = object()          # 真关掉就把引用清了，此处不该发生
        calls = []
        BrowserTool._panel_clear = classmethod(lambda cls: calls.append("clear"))
        asyncio.run(BrowserTool._shutdown())
        self.assertIsNotNone(BrowserTool._browser, "视频还在播，浏览器却被关了")
        self.assertIsNotNone(BrowserTool._idle_handle, "没重新挂上 idle 复查")
        self.assertFalse(calls, "没关浏览器却清了面板状态")

    def test_idle_page_shuts_down(self):
        import asyncio
        BrowserTool._page = self._fake_page(False)
        BrowserTool._browser = object()
        BrowserTool._panel_clear = classmethod(lambda cls: None)
        asyncio.run(BrowserTool._shutdown())
        self.assertIsNone(BrowserTool._browser)
        self.assertIsNone(BrowserTool._page)


if __name__ == "__main__":
    unittest.main()
