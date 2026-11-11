"""桌面控制底层：截屏 / 鼠标 / 键盘 / 窗口。

设计约束（和 shell_tool 一致的取舍）：
- **零第三方依赖**，只用标准库 + 系统自带命令，所以这个模块可以被 importlib
  直加载做单测，不需要装 pydantic 那一套。
- Windows 走 PowerShell（pwsh 优先，回退系统自带 PS 5.1），脚本用
  `-EncodedCommand` 传（UTF-16LE base64），彻底避开引号转义与中文编码问题。
- macOS 用 `screencapture`，Linux 依次试 gnome-screenshot / scrot / import。
- POSIX 上的鼠标键盘操作不假装支持：直接报清楚"不支持"，让模型换方案，
  而不是静默失败后自己瞎猜。

所有函数失败一律抛 RuntimeError（带可读中文原因），由工具层转成 is_error。
"""

from __future__ import annotations

import base64
import itertools
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from typing import Any

IS_WINDOWS = sys.platform == "win32"
IS_DARWIN = sys.platform == "darwin"
IS_LINUX = sys.platform.startswith("linux")

PS_TIMEOUT = 30

# 截屏文件名序号（见 _stamp）：保证同毫秒内连续截屏不会重名覆盖
_SEQ = itertools.count(1)


# =========================================================================
# PowerShell 通道
# =========================================================================

def _ps_exe() -> str | None:
    """找一个能用的 PowerShell；没有就返回 None（容器/精简系统）。"""
    for name in ("pwsh.exe", "pwsh", "powershell.exe", "powershell"):
        p = shutil.which(name)
        if p:
            return p
    for p in (
        r"C:\Program Files\PowerShell\7\pwsh.exe",
        os.path.join(os.environ.get("SystemRoot", r"C:\Windows"),
                     r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    ):
        if os.path.isfile(p):
            return p
    return None


def run_ps(script: str, timeout: int = PS_TIMEOUT) -> str:
    """执行一段 PowerShell，返回 stdout；非零退出抛 RuntimeError。"""
    exe = _ps_exe()
    if not exe:
        raise RuntimeError("找不到 PowerShell（pwsh / powershell 都不在），无法执行桌面操作")
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    try:
        proc = subprocess.run(
            [exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-EncodedCommand", encoded],
            capture_output=True, timeout=timeout,
            # 中文输出：显式按 UTF-8 解，避免 GBK 系统默认编码把路径解成乱码
            encoding="utf-8", errors="replace",
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"PowerShell 超时（{timeout}s）") from None
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(f"PowerShell 失败（rc={proc.returncode}）：{detail[:400]}")
    return proc.stdout or ""


def ps_available() -> bool:
    return IS_WINDOWS and _ps_exe() is not None


# =========================================================================
# PNG 尺寸（不装 Pillow 也能拿到宽高）
# =========================================================================

def png_size(path: str) -> tuple[int, int]:
    """读 PNG 头里的 IHDR 拿宽高。不是 PNG 就抛。"""
    with open(path, "rb") as f:
        head = f.read(33)
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n":
        raise RuntimeError(f"不是有效的 PNG：{path}")
    width, height = struct.unpack(">II", head[16:24])
    return int(width), int(height)


# =========================================================================
# 截屏
# =========================================================================

_PS_CAPTURE = r"""
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$rect = {RECT_EXPR}
$bmp = New-Object System.Drawing.Bitmap $rect.Width, $rect.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
$bmp.Save('{OUT}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
Write-Output ('OK {0}x{1} {2},{3}'.Replace('{0}', $rect.Width).Replace('{1}', $rect.Height).Replace('{2}', $rect.Left).Replace('{3}', $rect.Top))
"""

_PS_RECT_FULL = "([System.Windows.Forms.SystemInformation]::VirtualScreen)"


def _ps_rect_window(title: str) -> str:
    """生成"按标题找窗口并取矩形"的 PS 表达式（含枚举窗口的 C#）。"""
    safe = title.replace("'", "''")
    return (
        "$sig = @'\n"
        "using System;\n"
        "using System.Runtime.InteropServices;\n"
        "using System.Text;\n"
        "public class NovaWin {\n"
        "  public delegate bool EnumProc(IntPtr h, IntPtr p);\n"
        "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);\n"
        "  [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);\n"
        "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);\n"
        "  [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r);\n"
        "  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }\n"
        "  public static IntPtr Find(string needle) {\n"
        "    IntPtr found = IntPtr.Zero;\n"
        "    EnumWindows((h, p) => {\n"
        "      if (!IsWindowVisible(h)) return true;\n"
        "      var sb = new StringBuilder(512);\n"
        "      GetWindowText(h, sb, 512);\n"
        "      if (sb.Length > 0 && sb.ToString().IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }\n"
        "      return true;\n"
        "    }, IntPtr.Zero);\n"
        "    return found;\n"
        "  }\n"
        "}\n"
        "'@\n"
        "Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue\n"
        "$h = [NovaWin]::Find('" + safe + "')\n"
        "if ($h -eq [IntPtr]::Zero) { throw '找不到标题包含「" + safe + "」的可见窗口' }\n"
        "$r = New-Object NovaWin+RECT\n"
        "[void][NovaWin]::GetWindowRect($h, [ref]$r)\n"
        "New-Object System.Drawing.Rectangle ($r.Left, $r.Top, ($r.Right - $r.Left), ($r.Bottom - $r.Top))"
    )


def capture(
    path: str,
    region: tuple[int, int, int, int] | None = None,
    window: str | None = None,
) -> str:
    """截屏落盘到 path，返回 path。region=(x,y,w,h)。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)) or ".", exist_ok=True)
    out = os.path.abspath(path).replace("\\", "/").replace("'", "''")

    if IS_WINDOWS:
        if not ps_available():
            raise RuntimeError("Windows 上找不到 PowerShell，无法截屏")
        if window:
            rect_expr = _ps_rect_window(window)
        elif region:
            x, y, w, h = region
            if w <= 0 or h <= 0:
                raise RuntimeError(f"region 宽高必须为正：{region}")
            rect_expr = "New-Object System.Drawing.Rectangle (%d, %d, %d, %d)" % (x, y, w, h)
        else:
            rect_expr = _PS_RECT_FULL
        script = _PS_CAPTURE.replace("{RECT_EXPR}", rect_expr).replace("{OUT}", out)
        run_ps(script, timeout=PS_TIMEOUT)
        if not os.path.isfile(path):
            raise RuntimeError(f"截屏命令成功但没生成文件：{path}")
        return path

    if IS_DARWIN:
        if not shutil.which("screencapture"):
            raise RuntimeError("macOS 上找不到 screencapture")
        args = ["screencapture", "-x"]
        if region:
            x, y, w, h = region
            args += ["-R", f"{x},{y},{w},{h}"]
        args.append(path)
        subprocess.run(args, check=True, timeout=PS_TIMEOUT,
                       capture_output=True)
        return path

    # Linux：按可用性依次尝试，全都没有就明说
    x, y, w, h = region or (0, 0, 0, 0)
    cmds = []
    if shutil.which("gnome-screenshot"):
        cmds.append(["gnome-screenshot", "-f", path] +
                    (["-a", f"{x},{y},{w},{h}"] if region else []))
    if shutil.which("scrot"):
        cmds.append(["scrot", "-o", path] +
                    (["-a", f"{x},{y},{w},{h}"] if region else []))
    if shutil.which("import"):
        cmds.append(["import", "-window", "root", path])
    for cmd in cmds:
        try:
            subprocess.run(cmd, check=True, timeout=PS_TIMEOUT, capture_output=True)
            if os.path.isfile(path):
                return path
        except Exception:  # noqa: BLE001 - 换下一个后端
            continue
    raise RuntimeError("Linux 上找不到可用的截屏命令（gnome-screenshot / scrot / import 都没有）")


# =========================================================================
# 窗口枚举 / 鼠标 / 键盘（仅 Windows 真实现）
# =========================================================================

_PS_WIN_HELPERS = r"""
$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class NovaUi {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public static IntPtr Find(string needle) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, p) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      if (sb.Length > 0 && sb.ToString().IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string List() {
    var sb2 = new StringBuilder();
    EnumWindows((h, p) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      string t = sb.ToString();
      if (t.Length == 0) return true;
      RECT r; GetWindowRect(h, out r);
      sb2.Append(t.Replace("|", "/")).Append("|").Append(r.Left).Append("|").Append(r.Top)
         .Append("|").Append(r.Right - r.Left).Append("|").Append(r.Bottom - r.Top).Append("\n");
      return true;
    }, IntPtr.Zero);
    return sb2.ToString();
  }
}
'@
Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue
"""


def _require_win(feature: str) -> None:
    if not IS_WINDOWS:
        raise RuntimeError(
            f"{feature} 目前只在 Windows 上实现（当前平台 {sys.platform}）。"
            "POSIX 上请用 shell 命令或浏览器自动化替代，不要猜坐标。"
        )
    if not ps_available():
        raise RuntimeError(f"{feature} 需要 PowerShell，但当前环境找不到")


def list_windows() -> list[dict[str, Any]]:
    """列出可见窗口：标题 + 屏幕坐标 + 尺寸。给模型"先看再点"的依据。"""
    _require_win("窗口枚举")
    out = run_ps(_PS_WIN_HELPERS + "\n[NovaUi]::List()")
    rows = []
    for line in (out or "").splitlines():
        parts = line.strip().split("|")
        if len(parts) != 5:
            continue
        title, x, y, w, h = parts
        try:
            rows.append({"title": title, "x": int(x), "y": int(y),
                         "width": int(w), "height": int(h)})
        except ValueError:
            continue
    return rows


def focus_window(title: str) -> dict[str, Any]:
    """按标题子串激活窗口（先还原再置前）。"""
    _require_win("窗口聚焦")
    safe = title.replace("'", "''")
    script = _PS_WIN_HELPERS + (
        "\n$h = [NovaUi]::Find('%s')\n"
        "if ($h -eq [IntPtr]::Zero) { throw '找不到标题包含「%s」的可见窗口' }\n"
        "[void][NovaUi]::ShowWindow($h, 9)\n"
        "[void][NovaUi]::SetForegroundWindow($h)\n"
        "Start-Sleep -Milliseconds 120\n"
        "$r = New-Object NovaUi+RECT\n"
        "[void][NovaUi]::GetWindowRect($h, [ref]$r)\n"
        "Write-Output ('{0}|{1}|{2}|{3}'.Replace('{0}', $r.Left).Replace('{1}', $r.Top)"
        ".Replace('{2}', ($r.Right - $r.Left)).Replace('{3}', ($r.Bottom - $r.Top)))"
    ) % (safe, safe)
    out = (run_ps(script) or "").strip()
    parts = out.split("|")
    if len(parts) == 4:
        try:
            return {"ok": True, "x": int(parts[0]), "y": int(parts[1]),
                    "width": int(parts[2]), "height": int(parts[3])}
        except ValueError:
            pass
    return {"ok": True}


def move(x: int, y: int) -> None:
    _require_win("鼠标移动")
    run_ps(_PS_WIN_HELPERS + f"\n[void][NovaUi]::SetCursorPos({int(x)}, {int(y)})")


_BUTTON_FLAGS = {
    "left": (0x0002, 0x0004),
    "right": (0x0008, 0x0010),
    "middle": (0x0020, 0x0040),
}


def click(x: int, y: int, button: str = "left", double: bool = False) -> None:
    """把光标移到 (x,y) 再按下抬起。double=True 连点两次。"""
    _require_win("鼠标点击")
    down, up = _BUTTON_FLAGS.get(button, _BUTTON_FLAGS["left"])
    times = 2 if double else 1
    script = _PS_WIN_HELPERS + (
        "\n[void][NovaUi]::SetCursorPos(%d, %d)\n"
        "Start-Sleep -Milliseconds 60\n"
        "for ($i = 0; $i -lt %d; $i++) {\n"
        "  [NovaUi]::mouse_event(0x%04X, 0, 0, 0, [IntPtr]::Zero)\n"
        "  [NovaUi]::mouse_event(0x%04X, 0, 0, 0, [IntPtr]::Zero)\n"
        "  Start-Sleep -Milliseconds 70\n"
        "}\n"
    ) % (int(x), int(y), times, down, up)
    run_ps(script)


def drag(x1: int, y1: int, x2: int, y2: int, button: str = "left") -> None:
    _require_win("鼠标拖拽")
    down, up = _BUTTON_FLAGS.get(button, _BUTTON_FLAGS["left"])
    script = _PS_WIN_HELPERS + (
        "\n[void][NovaUi]::SetCursorPos(%d, %d)\n"
        "Start-Sleep -Milliseconds 60\n"
        "[NovaUi]::mouse_event(0x%04X, 0, 0, 0, [IntPtr]::Zero)\n"
        "Start-Sleep -Milliseconds 80\n"
        "[void][NovaUi]::SetCursorPos(%d, %d)\n"
        "Start-Sleep -Milliseconds 80\n"
        "[NovaUi]::mouse_event(0x%04X, 0, 0, 0, [IntPtr]::Zero)\n"
    ) % (int(x1), int(y1), down, int(x2), int(y2), up)
    run_ps(script)


def scroll(amount: int = 3) -> None:
    """正数向上滚，负数向下滚（每格 120）。"""
    _require_win("滚轮")
    delta = int(amount) * 120
    script = _PS_WIN_HELPERS + (
        "\n[NovaUi]::mouse_event(0x0800, 0, 0, %d, [IntPtr]::Zero)\n"
    ) % delta
    run_ps(script)


def type_text(text: str) -> None:
    """输入文本。走剪贴板 + Ctrl+V：中文/emoji/SendKeys 特殊字符都能过。"""
    _require_win("文本输入")
    b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    script = (
        "$t = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('%s'))\n"
        "Set-Clipboard -Value $t\n"
        "Start-Sleep -Milliseconds 120\n"
        "Add-Type -AssemblyName System.Windows.Forms\n"
        "[System.Windows.Forms.SendKeys]::SendWait('^v')\n"
    ) % b64
    run_ps(script)


def press_keys(keys: str) -> None:
    """按 SendKeys 语法发按键：^s=Ctrl+S，%{F4}=Alt+F4，{ENTER} 等。"""
    _require_win("按键")
    safe = keys.replace("'", "''")
    script = (
        "Add-Type -AssemblyName System.Windows.Forms\n"
        "[System.Windows.Forms.SendKeys]::SendWait('%s')\n"
    ) % safe
    run_ps(script)


def cursor_position() -> dict[str, int]:
    _require_win("读取光标位置")
    out = (run_ps(_PS_WIN_HELPERS + (
        "\n$p = New-Object NovaUi+POINT\n"
        "[void][NovaUi]::GetCursorPos([ref]$p)\n"
        "Write-Output ('{0},{1}'.Replace('{0}', $p.X).Replace('{1}', $p.Y))"
    )) or "").strip()
    try:
        x, y = out.split(",")
        return {"x": int(x), "y": int(y)}
    except ValueError:
        return {"x": -1, "y": -1}


# =========================================================================
# 截屏落盘点
# =========================================================================

def _stamp() -> str:
    """唯一的时间戳：毫秒 + 进程内自增序号。

    只靠毫秒会撞：同一毫秒内连截两张（GUI 循环里很常见）文件名相同，
    后一张直接覆盖前一张，而工具两次都报"成功"——排查起来极其费劲。
    """
    return "%s-%03d-%04d" % (
        time.strftime("%Y%m%d-%H%M%S"),
        int(time.time() * 1000) % 1000,
        next(_SEQ),
    )


def default_shot_path(workspace: str | None = None, prefix: str = "shot") -> str:
    """默认落盘位置：<workspace>/.nova/screenshots/shot-<stamp>.png

    放 .nova/ 下：已经被 .gitignore 忽略、且外壳的"本次改动"卡片会过滤它，
    截屏不会污染用户的 git status。
    """
    base = workspace or os.getcwd()
    return os.path.join(base, ".nova", "screenshots", f"{prefix}-{_stamp()}.png")


def temp_shot_path() -> str:
    d = os.path.join(tempfile.gettempdir(), "nova-shots")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, f"shot-{_stamp()}.png")


def parse_region(raw: Any) -> tuple[int, int, int, int] | None:
    """接受 "x,y,w,h" 字符串或 [x,y,w,h] 数组。"""
    if raw is None or raw == "":
        return None
    if isinstance(raw, str):
        parts = [p.strip() for p in raw.replace("，", ",").split(",") if p.strip()]
    elif isinstance(raw, (list, tuple)):
        parts = list(raw)
    else:
        raise RuntimeError(f"region 格式不对：{raw!r}，应为 x,y,w,h")
    if len(parts) != 4:
        raise RuntimeError(f"region 需要 4 个数（x,y,w,h），收到 {len(parts)} 个")
    try:
        x, y, w, h = (int(float(p)) for p in parts)
    except (TypeError, ValueError):
        raise RuntimeError(f"region 里有非数字：{raw!r}") from None
    return x, y, w, h


def dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
