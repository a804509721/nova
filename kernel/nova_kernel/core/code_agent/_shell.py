"""外部命令执行的公共工具。

Windows 中文环境下的三个固定坑，集中在这里处理，避免每个模块各写一套：
1. cmd 内置命令（mvn/gradle/格式化工具）输出 GBK，git 等输出 UTF-8，
   混着按单一编码解会抛 UnicodeDecodeError，stdout 变 None 后切片直接 TypeError；
   用 errors="replace" 又会让中文变问号，害得"不是内部或外部命令"匹配不到。
2. 命令不存在时 POSIX shell 返回 127，Windows cmd 返回 9009，只判 127 会漏。
3. subprocess 用 shell=True 时，命令不存在不会抛 FileNotFoundError，
   靠 except FileNotFoundError 跳过是死代码 —— 结果没装的工具全被当成"执行失败"。
"""
import subprocess

# 工具不存在的常见信号（跨 shell / 跨语言 / 中英文环境）
_ABSENT_MARKERS = (
    "command not found",
    "not recognized as an internal or external command",
    "不是内部或外部命令",
    "无法将",
    "no such file or directory",
    "no module named",
    "could not find or load main class",
)


def decode_output(raw: bytes) -> str:
    """先按 UTF-8 解，失败回退 GBK。"""
    if not raw:
        return ""
    for enc in ("utf-8", "gbk", "cp936"):
        try:
            return raw.decode(enc)
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode("utf-8", errors="replace")


def quote_path(p: str) -> str:
    """按 shell 通用规则给路径加引号。

    不能用 shlex.quote：它产出单引号，Windows cmd 只认双引号，
    路径带空格时会把单引号当成文件名的一部分。
    """
    if any(ch in p for ch in ' \t&()[]{}^=;!\'"'):
        return f'"{p}"'
    return p


def tool_absent(rc: int, out: str, err: str) -> bool:
    """判断这次失败是不是因为工具根本没装，而不是代码/文件有问题。"""
    blob = f"{out}\n{err}".lower()
    if rc in (127, 9009):
        return True
    return any(m in blob for m in _ABSENT_MARKERS)


def run_capture(cmd: str, cwd: str = None, timeout: int = 120) -> tuple[int, str, str]:
    """执行 shell 命令并返回 (rc, stdout, stderr)，已处理编码问题。

    stdin 必须显式置空：内核是常驻进程，stdin 是 JSON-RPC 管道，
    子进程一旦继承它就可能读不到 EOF 而挂到超时（实测 py_compile 卡满 30s）。
    """
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, timeout=timeout,
                           cwd=cwd, stdin=subprocess.DEVNULL)
        return r.returncode, decode_output(r.stdout), decode_output(r.stderr)
    except subprocess.TimeoutExpired:
        return -1, "", f"Timeout after {timeout}s"
    except Exception as e:
        return -1, "", str(e)
