"""桌面控制工具回归（只依赖标准库）。

为什么这个测试重要：`screenshot` / `ui_action` 是"看不见的失败"重灾区——
截到 0 字节、截到黑图、点到了别的窗口，工具都会返回"成功"。这里钉住的是
**产物与坐标的真实性**：

1. 截出来的是合法 PNG，且区域截屏的宽高与请求一致
2. 窗口枚举返回的坐标字段齐全（模型靠它算点击位置）
3. 失败必须抛清晰错误，不能静默（POSIX 上没有鼠标实现就明说）
4. 不支持的平台不会被当成"截屏成功"

真实截屏测试只校验文件格式与尺寸，**不读取图像内容**，跑完即删。

运行：python -m unittest discover -s kernel/tests -v
"""
from __future__ import annotations

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

_DESKTOP = Path(__file__).resolve().parents[1] / "nova_kernel" / "tools" / "_desktop.py"
_spec = importlib.util.spec_from_file_location("nova_desktop", _DESKTOP)
assert _spec and _spec.loader
_d = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_d)


class RegionParsingTest(unittest.TestCase):
    def test_accepts_string_and_list(self):
        self.assertEqual(_d.parse_region("10,20,300,200"), (10, 20, 300, 200))
        self.assertEqual(_d.parse_region([1, 2, 3, 4]), (1, 2, 3, 4))
        self.assertEqual(_d.parse_region(" 5, 6 ,7,8 "), (5, 6, 7, 8))
        # 全角逗号：中文输入法下很容易打出来
        self.assertEqual(_d.parse_region("10，20，30，40"), (10, 20, 30, 40))

    def test_empty_means_full_screen(self):
        self.assertIsNone(_d.parse_region(None))
        self.assertIsNone(_d.parse_region(""))

    def test_rejects_wrong_shape(self):
        for bad in ("1,2,3", "a,b,c,d", [1, 2], "1;2;3;4"):
            with self.subTest(bad=bad):
                with self.assertRaises(RuntimeError):
                    _d.parse_region(bad)


class ShotPathTest(unittest.TestCase):
    def test_lands_under_nova_dir(self):
        # 放 .nova/ 下有两个好处：已被 .gitignore 忽略；外壳的"本次改动"卡片会过滤它
        p = _d.default_shot_path(r"C:\ws")
        self.assertIn(os.path.join(".nova", "screenshots"), p)
        self.assertTrue(p.endswith(".png"))
        self.assertTrue(p.startswith(r"C:\ws"))

    def test_two_calls_do_not_collide(self):
        a = _d.default_shot_path(tempfile.gettempdir())
        b = _d.default_shot_path(tempfile.gettempdir())
        self.assertNotEqual(a, b)


class PngSizeTest(unittest.TestCase):
    def test_parses_real_png_header(self):
        # 手搓一个 3x2 的合法 PNG 头（含 IHDR 宽高），不需要 Pillow
        ihdr = b"\x00\x00\x00\x03" + b"\x00\x00\x00\x02" + b"\x08\x06\x00\x00\x00"
        import struct
        import zlib
        body = b"IHDR" + ihdr
        chunk = struct.pack(">I", len(ihdr)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)
        data = b"\x89PNG\r\n\x1a\n" + chunk + b"\x00\x00\x00\x00IEND\xaeB`\x82"
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as f:
            f.write(data)
            path = f.name
        try:
            self.assertEqual(_d.png_size(path), (3, 2))
        finally:
            os.remove(path)

    def test_rejects_non_png(self):
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as f:
            f.write(b"not a png at all")
            path = f.name
        try:
            with self.assertRaises(RuntimeError):
                _d.png_size(path)
        finally:
            os.remove(path)


class UnsupportedPlatformTest(unittest.TestCase):
    """没有实现就明说——静默成功比报错更糟。"""

    def test_mouse_actions_refuse_on_posix(self):
        saved = _d.IS_WINDOWS
        _d.IS_WINDOWS = False
        try:
            with self.assertRaises(RuntimeError) as ctx:
                _d.click(10, 10)
            self.assertIn("Windows", str(ctx.exception))
            with self.assertRaises(RuntimeError):
                _d.type_text("hi")
        finally:
            _d.IS_WINDOWS = saved

    def test_capture_fails_loudly_when_no_backend(self):
        saved = (_d.IS_WINDOWS, _d.IS_DARWIN, _d.IS_LINUX)
        _d.IS_WINDOWS = _d.IS_DARWIN = _d.IS_LINUX = False
        try:
            with self.assertRaises(RuntimeError) as ctx:
                _d.capture(os.path.join(tempfile.gettempdir(), "never.png"))
            self.assertIn("截屏", str(ctx.exception))
        finally:
            _d.IS_WINDOWS, _d.IS_DARWIN, _d.IS_LINUX = saved


@unittest.skipUnless(_d.ps_available(), "需要 Windows + PowerShell")
class RealScreenTest(unittest.TestCase):
    """真实截屏与窗口枚举。不读图像内容，只验格式与尺寸。"""

    def test_full_screen_capture_produces_valid_png(self):
        out = _d.temp_shot_path()
        try:
            _d.capture(out)
            self.assertTrue(os.path.isfile(out))
            self.assertGreater(os.path.getsize(out), 1024, "截图太小，可能是黑图或空文件")
            w, h = _d.png_size(out)
            self.assertGreater(w, 200)
            self.assertGreater(h, 200)
        finally:
            if os.path.exists(out):
                os.remove(out)

    def test_region_capture_matches_requested_size(self):
        out = _d.temp_shot_path()
        try:
            _d.capture(out, region=(0, 0, 320, 200))
            self.assertEqual(_d.png_size(out), (320, 200))
        finally:
            if os.path.exists(out):
                os.remove(out)

    def test_region_rejects_non_positive_size(self):
        with self.assertRaises(RuntimeError):
            _d.capture(_d.temp_shot_path(), region=(0, 0, 0, 100))

    def test_list_windows_has_coordinates(self):
        wins = _d.list_windows()
        self.assertIsInstance(wins, list)
        for w in wins[:5]:
            for key in ("title", "x", "y", "width", "height"):
                self.assertIn(key, w)
            self.assertIsInstance(w["x"], int)
            self.assertIsInstance(w["width"], int)

    def test_focus_window_reports_missing_window(self):
        with self.assertRaises(RuntimeError) as ctx:
            _d.focus_window("绝对不存在的窗口标题-zzz-9874")
        self.assertIn("找不到", str(ctx.exception))


class PSErrorCleanupTest(unittest.TestCase):
    """PowerShell 的 CLIXML 错误流必须还原成人话。

    子进程重定向 stderr 时 PS 会把错误序列化成 `#< CLIXML <Objs ...>`，
    直接塞进异常里用户看到的是乱码，真正的错误藏在 <S S="Error"> 里。
    """

    def test_clixml_is_unwrapped(self):
        raw = ('#< CLIXML\r\n<Objs Version="1.1.0.1" '
               'xmlns="http://schemas.microsoft.com/powershell/2004/04">'
               '<S S="Error">找不到窗口_x000D__x000A_</S></Objs>')
        out = _d._clean_ps_error(raw)
        self.assertIn("找不到窗口", out)
        self.assertNotIn("CLIXML", out)
        self.assertNotIn("Objs", out)

    def test_plain_text_passes_through(self):
        self.assertEqual(_d._clean_ps_error("  普通错误  "), "普通错误")
        self.assertEqual(_d._clean_ps_error(""), "")


@unittest.skipUnless(_d.ps_available(), "需要 Windows + PowerShell")
class UiAutomationTest(unittest.TestCase):
    """控件树：只读枚举 + 失败路径。不点击任何真实控件。"""

    def _first_window(self):
        wins = _d.list_windows()
        if not wins:
            self.skipTest("当前没有可见窗口")
        return wins[0]["title"]

    def test_health_reports_verdict_shape(self):
        h = _d.uia_health()
        self.assertIn(h["verdict"], {"ok", "thin", "empty", "unavailable"})
        self.assertIn("hint", h)
        self.assertLessEqual(h["named"], h["elements"])

    def test_missing_window_error_is_readable(self):
        with self.assertRaises(RuntimeError) as ctx:
            _d.find_controls(window="绝对不存在的窗口-zzz-9874")
        msg = str(ctx.exception)
        self.assertIn("找不到", msg)
        self.assertNotIn("CLIXML", msg)

    def test_find_respects_limit_and_shape(self):
        ctrls = _d.find_controls(window=self._first_window(), limit=5)
        self.assertIsInstance(ctrls, list)
        self.assertLessEqual(len(ctrls), 5)
        for c in ctrls:
            for key in ("name", "type", "x", "y", "width", "height"):
                self.assertIn(key, c)

    def test_invoke_missing_control_suggests_find(self):
        with self.assertRaises(RuntimeError) as ctx:
            _d.invoke_control("绝对不存在的控件-zzz", window=self._first_window())
        self.assertIn("find_controls", str(ctx.exception))

    def test_set_value_missing_control_raises(self):
        with self.assertRaises(RuntimeError):
            _d.set_control_value("绝对不存在的控件-zzz", "x", window=self._first_window())


if __name__ == "__main__":
    unittest.main()
