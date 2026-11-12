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


_PS_WRAP = (
    # 输出编码先钉成 UTF-8。PowerShell 5.1 在中文 Windows 上默认按 OEM 代码页
    # （gbk）写 stdout，而 run_ps 按 utf-8 解码 —— 结果所有中文报错都变成
    # "�Ҳ���������"，用户看到乱码，测试里断言中文也永远不过。
    # pwsh 7 默认就是 UTF-8，这两行对它是幂等的，不必分叉。
    'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}\n'
    'try { $OutputEncoding = [Text.Encoding]::UTF8 } catch {}\n'
    '$ErrorActionPreference = "Stop"\n'
    'trap { [Console]::Out.WriteLine("NOVA_ERR:" + $_.Exception.Message); exit 1 }\n'
)


def _clean_ps_error(text: str) -> str:
    """把 PowerShell 的 CLIXML 错误流还原成一行可读中文。

    子进程重定向 stderr 时，PS 会把错误序列化成 `#< CLIXML <Objs ...>`，
    直接塞进异常里用户看到的是乱码——真正的错误藏在 <S S="Error"> 里。
    """
    if not text:
        return ""
    if "<Objs" in text or "CLIXML" in text:
        parts = []
        for seg in text.split('<S S="Error">')[1:]:
            body = seg.split("</S>")[0]
            body = (body.replace("_x000D_", "").replace("_x000A_", "\n")
                        .replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&"))
            parts.append(body.strip())
        text = "\n".join(p for p in parts if p)
    return " ".join(text.split())[:600]


def _kill_tree(pid: int) -> None:
    """杀掉整棵进程树。

    Windows 上 `proc.kill()` 只杀 PowerShell 本体，UIA 的 COM 线程/子进程
    还持着 stdout 管道，之后 `communicate()` 会永久阻塞——`subprocess.run`
    的超时分支正是这么写的，所以"超时"实际变成了"挂死"。
    """
    try:
        if IS_WINDOWS:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                           capture_output=True, timeout=10)
        else:
            import signal
            os.killpg(os.getpgid(pid), signal.SIGKILL)
    except Exception:  # noqa: BLE001
        pass


def _writable_tmp() -> str | None:
    """找一个真的能写的临时目录给 PowerShell 用。

    为什么要它：UIA 辅助类要 Add-Type 编译 C#，PowerShell 会把中间产物写到 TEMP。
    受限环境里用户 TEMP（C:\\Users\\xxx\\AppData\\Local\\Temp）可能不可写，
    于是整条桌面链路直接失败在 "Access to the path '...\\psXXXX.tmp' is denied" ——
    错误信息完全指不到真正原因。优先用工作区内的 .nova/tmp（内核 cwd 就是工作区），
    系统 TEMP 只在确实可写时才用。
    """
    candidates = [os.environ.get("NOVA_TMP_DIR")]
    try:
        candidates.append(os.path.join(os.getcwd(), ".nova", "tmp"))
    except Exception:  # noqa: BLE001
        pass
    candidates.append(os.environ.get("TEMP"))
    candidates.append(os.environ.get("TMP"))
    for cand in candidates:
        if not cand:
            continue
        try:
            os.makedirs(cand, exist_ok=True)
            probe = os.path.join(cand, f".nova-w-{os.getpid()}")
            with open(probe, "w", encoding="utf-8") as fh:
                fh.write("x")
            os.remove(probe)
            return cand
        except Exception:  # noqa: BLE001
            continue
    return None


def run_ps(script: str, timeout: int = PS_TIMEOUT, env: dict[str, str] | None = None) -> str:
    """执行一段 PowerShell，返回 stdout；非零退出/超时抛 RuntimeError。

    参数统一走环境变量传（env），不拼进脚本文本——中文、引号、`$`、反引号
    全部原样到达，不会被 PowerShell 插值规则吃掉。

    超时必须杀**整棵树**：只杀父进程的话，UIA 的 COM 线程还持着管道，
    后面读 stdout 会无限等（实测过一次 21 分钟挂死）。
    """
    exe = _ps_exe()
    if not exe:
        raise RuntimeError("找不到 PowerShell（pwsh / powershell 都不在），无法执行桌面操作")
    encoded = base64.b64encode((_PS_WRAP + script).encode("utf-16-le")).decode("ascii")
    # 环境总是显式构造：TMP/TEMP 要指向确实可写的位置，否则 Add-Type 编译失败
    full_env = {k: str(v) for k, v in os.environ.items()}
    tmp = _writable_tmp()
    if tmp:
        full_env["TMP"] = tmp
        full_env["TEMP"] = tmp
    if env:
        full_env.update({k: str(v) for k, v in env.items()})

    proc = subprocess.Popen(
        [exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-EncodedCommand", encoded],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
        env=full_env, start_new_session=not IS_WINDOWS,
    )
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_tree(proc.pid)
        try:
            out, err = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            out, err = b"", b""
        raise RuntimeError(f"PowerShell 超时（{timeout}s，已杀进程树）") from None

    stdout = (out or b"").decode("utf-8", "replace")
    stderr = (err or b"").decode("utf-8", "replace")
    if proc.returncode != 0:
        detail = ""
        for line in stdout.splitlines():
            if line.startswith("NOVA_ERR:"):
                detail = line[len("NOVA_ERR:"):].strip()
                break
        if not detail:
            detail = _clean_ps_error(stderr or stdout)
        raise RuntimeError(f"{detail or 'PowerShell 执行失败'}（rc={proc.returncode}）")
    return stdout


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
# 控件级定位（UI Automation）
#
# 为什么这比"更好的截图"重要：坐标是猜出来的，控件是查出来的。
# 拿到控件树后模型可以说「点『导出』按钮」，而不是「点 1247,683」，
# 换分辨率、换窗口位置、应用改版都不影响。
#
# 已知局限（要老实说）：Chromium / Electron 应用默认不暴露完整控件树，
# 需要启动时带 --force-renderer-accessibility 才全。这时 find 会返回空，
# 应该退回到 focus_window + 坐标点击，而不是死等。
# =========================================================================

_PS_UIA_HEAD = r"""
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$ErrorActionPreference = 'Stop'
$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class NovaWin {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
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
}
'@
Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue
function Get-UiaRoot {
  if ([string]::IsNullOrWhiteSpace($env:NOVA_UIA_WINDOW)) {
    return [System.Windows.Automation.AutomationElement]::RootElement
  }
  $h = [NovaWin]::Find($env:NOVA_UIA_WINDOW)
  if ($h -eq [IntPtr]::Zero) { throw "找不到标题包含「$($env:NOVA_UIA_WINDOW)」的可见窗口" }
  return [System.Windows.Automation.AutomationElement]::FromHandle($h)
}
function Get-UiaByName {
  $root = Get-UiaRoot
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $env:NOVA_UIA_NAME)
  $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
  if ($null -eq $el) { throw "找不到名字为「$($env:NOVA_UIA_NAME)」的控件（试试 find_controls 先看有哪些控件）" }
  return $el
}
"""

_PS_UIA_FIND = r"""
$root = Get-UiaRoot
$limit = 40
if (-not [string]::IsNullOrWhiteSpace($env:NOVA_UIA_LIMIT)) { $limit = [int]$env:NOVA_UIA_LIMIT }
$typeFilter = $env:NOVA_UIA_TYPE
$out = New-Object System.Collections.ArrayList

function Add-El($e) {
  try {
    $ct = $e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
    if (-not [string]::IsNullOrWhiteSpace($typeFilter) -and $ct -ne $typeFilter) { return }
    $r = $e.Current.BoundingRectangle
    [void]$out.Add([pscustomobject]@{
      name = [string]$e.Current.Name
      type = $ct
      cls = [string]$e.Current.ClassName
      id = [string]$e.Current.AutomationId
      x = [int]$r.X
      y = [int]$r.Y
      width = [int]$r.Width
      height = [int]$r.Height
      enabled = [bool]$e.Current.IsEnabled
      offscreen = [bool]$e.Current.IsOffscreen
    })
  } catch { }
}

if (-not [string]::IsNullOrWhiteSpace($env:NOVA_UIA_NAME)) {
  # 按名字找：FindAll 最快也最准
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $env:NOVA_UIA_NAME)
  $els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  foreach ($e in $els) {
    if ($out.Count -ge $limit) { break }
    Add-El $e
  }
} else {
  # 枚举：FindAll 对 WinUI/XAML 应用只返回浅层 Pane（实测资源管理器只有 13 个），
  # 必须用 RawViewWalker 递归走一遍，才能真正看到按钮、列表项。
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  function Walk($el, $depth) {
    if ($depth -gt 16 -or $out.Count -ge $limit) { return }
    Add-El $el
    if ($out.Count -ge $limit) { return }
    $child = $null
    try { $child = $walker.GetFirstChild($el) } catch { return }
    while ($null -ne $child -and $out.Count -lt $limit) {
      Walk $child ($depth + 1)
      try { $child = $walker.GetNextSibling($child) } catch { break }
    }
  }
  Walk $root 0
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 3
"""

_PS_UIA_INVOKE = r"""
$el = Get-UiaByName
$method = 'invoke'
try {
  $p = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  $p.Invoke()
} catch {
  $r = $el.Current.BoundingRectangle
  if ($r.Width -le 0 -or $r.Height -le 0) {
    throw "控件「$($env:NOVA_UIA_NAME)」当前不可见（矩形为 0），先 focus_window 或等它出现"
  }
  $cx = [int]($r.X + $r.Width / 2)
  $cy = [int]($r.Y + $r.Height / 2)
  [void][NovaWin]::SetCursorPos($cx, $cy)
  Start-Sleep -Milliseconds 80
  [NovaWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  [NovaWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
  $method = 'center-click'
}
Write-Output $method
"""

_PS_UIA_SET = r"""
$el = Get-UiaByName
$method = 'value-pattern'
try {
  $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  $vp.SetValue($env:NOVA_UIA_VALUE)
} catch {
  # 没有 ValuePattern（富文本编辑器常见）：点进去 → 全选 → 剪贴板粘贴
  $r = $el.Current.BoundingRectangle
  if ($r.Width -le 0 -or $r.Height -le 0) { throw "控件「$($env:NOVA_UIA_NAME)」当前不可见，无法输入" }
  [void][NovaWin]::SetCursorPos([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
  Start-Sleep -Milliseconds 80
  [NovaWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  [NovaWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 120
  Set-Clipboard -Value $env:NOVA_UIA_VALUE
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  Start-Sleep -Milliseconds 60
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  $method = 'click-select-paste'
}
Write-Output $method
"""


def _uia_env(window: str | None, name: str | None, control_type: str | None,
             limit: int | None = None, value: str | None = None) -> dict[str, str]:
    env = {
        "NOVA_UIA_WINDOW": window or "",
        "NOVA_UIA_NAME": name or "",
        "NOVA_UIA_TYPE": control_type or "",
    }
    if limit is not None:
        env["NOVA_UIA_LIMIT"] = str(int(limit))
    if value is not None:
        env["NOVA_UIA_VALUE"] = value
    return env


def find_controls(
    name: str | None = None,
    window: str | None = None,
    control_type: str | None = None,
    limit: int = 30,
) -> list[dict[str, Any]]:
    """在某个窗口（或整个桌面）里按名字/类型找控件。只读。"""
    _require_win("控件枚举")
    out = run_ps(_PS_UIA_HEAD + _PS_UIA_FIND,
                 env=_uia_env(window, name, control_type, limit), timeout=45)
    raw = (out or "").strip()
    if not raw or raw in ("null", "[]"):
        return []
    try:
        data = json.loads(raw)
    except ValueError:
        return []
    if isinstance(data, dict):
        data = [data]
    return [d for d in data if isinstance(d, dict)]


def invoke_control(name: str, window: str | None = None) -> dict[str, Any]:
    """按控件名触发（优先 InvokePattern，退化为中心点击）。"""
    _require_win("控件触发")
    if not name:
        raise RuntimeError("invoke_control 需要控件名")
    out = (run_ps(_PS_UIA_HEAD + _PS_UIA_INVOKE, env=_uia_env(window, name, None),
                  timeout=45) or "").strip()
    return {"ok": True, "name": name, "method": out.splitlines()[-1] if out else "unknown"}


def set_control_value(name: str, value: str, window: str | None = None) -> dict[str, Any]:
    """给控件赋值（优先 ValuePattern，退化为中心点击 + 全选 + 粘贴）。"""
    _require_win("控件赋值")
    if not name:
        raise RuntimeError("set_control_value 需要控件名")
    out = (run_ps(_PS_UIA_HEAD + _PS_UIA_SET,
                  env=_uia_env(window, name, None, value=value), timeout=45) or "").strip()
    return {"ok": True, "name": name, "method": out.splitlines()[-1] if out else "unknown"}


def uia_health(window: str | None = None) -> dict[str, Any]:
    """检查 UI Automation 在当前环境是否给出可用的控件细节。

    为什么需要它：UIA 在三种情况下会"结构存在但没有控件细节"——
    只剩一堆无名 Pane，看起来像"这个应用没有按钮"：
      1. 进程被沙箱/低权限限制（跨进程 UIA 代理降级）
      2. 目标是 Electron/Chromium 且未开 --force-renderer-accessibility
      3. 目标窗口属于更高完整性级别（提权窗口）
    模型看到 0 个控件时最可能的反应是"这个应用没有按钮 → 我猜坐标吧"，
    所以这里必须先给出诊断，而不是让它自己脑补。
    """
    if not IS_WINDOWS:
        return {"verdict": "unavailable", "elements": 0, "named": 0,
                "hint": "UIA 只在 Windows 上实现"}
    try:
        els = find_controls(window=window, limit=40)
    except RuntimeError as e:
        return {"verdict": "unavailable", "elements": 0, "named": 0,
                "hint": f"枚举失败：{e}"}
    named = sum(1 for e in els if (e.get("name") or "").strip())
    if named >= 5:
        verdict, hint = "ok", ""
    elif els:
        verdict = "thin"
        hint = (
            "控件树只返回了无名 Pane（无按钮/输入框等细节）。常见原因："
            "①Electron/Chromium 应用未开启可访问性（启动参数加 "
            "--force-renderer-accessibility）；②目标窗口权限高于本进程（提权窗口）；"
            "③当前进程被沙箱限制。此时不要硬等控件，退回 screenshot + 坐标点击。"
        )
    else:
        verdict = "empty"
        hint = "该窗口没有可枚举的控件。先确认窗口标题正确、窗口未最小化；仍为空就退回截图 + 坐标。"
    return {"verdict": verdict, "elements": len(els), "named": named, "hint": hint}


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
