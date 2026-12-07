"""符号级查询：按符号而不是字面找定义和引用。

grep 一个名字会把注释里提到它的、docstring 里举例的、同名局部变量全算成"引用"。
这里用 AST 走一遍：定义从语法树收，引用只看 `Name` / `Attribute` 节点，注释和
字符串天然被排除。

有 pyright 语言服务器时（`lsp.py`）优先走 LSP，能给出跨模块的真实绑定；没有就
退回 AST —— 离线可用，精度差一档但不会被 grep 的噪声骗。

CLI:
    python -m nova_kernel.core.code_agent.symbols <name> [--refs] [--root .] [--json]
"""

from __future__ import annotations

import argparse
import ast
import atexit
import importlib.util
import json
import os
import queue
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

SKIP_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
    ".mypy_cache", ".pytest_cache", ".ruff_cache", "dist", "build", ".tox",
}
MAX_FILE_BYTES = 2 * 1024 * 1024


@dataclass
class Occurrence:
    file: str
    line: int
    col: int
    text: str
    kind: str  # definition | reference

    def to_dict(self) -> dict[str, Any]:
        return {"file": self.file, "line": self.line, "col": self.col,
                "text": self.text, "kind": self.kind}


@dataclass
class QueryResult:
    name: str
    backend: str  # "lsp" | "ast"
    definitions: list[Occurrence] = field(default_factory=list)
    references: list[Occurrence] = field(default_factory=list)
    note: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "backend": self.backend,
                "definitions": [d.to_dict() for d in self.definitions],
                "references": [r.to_dict() for r in self.references],
                "note": self.note}


def iter_python_files(root: str) -> Iterable[str]:
    root = os.path.abspath(root)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for fn in sorted(filenames):
            if not fn.endswith(".py"):
                continue
            path = os.path.join(dirpath, fn)
            try:
                if os.path.getsize(path) > MAX_FILE_BYTES:
                    continue
            except OSError:
                continue
            yield path


def _parse(path: str) -> Optional[ast.AST]:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return ast.parse(fh.read(), filename=path)
    except (SyntaxError, ValueError, OSError):
        return None


def _attr_col(node: ast.Attribute) -> int:
    """`obj.name` 里 name 的列号：用节点末尾回推，避免把 obj 也算进去。"""
    end = getattr(node, "end_col_offset", None)
    if end is None:
        return getattr(node, "col_offset", 0)
    return max(0, end - len(node.attr))


def _definition_nodes(tree: ast.AST) -> Iterable[tuple[str, ast.AST]]:
    """模块级/类级/函数级的所有命名定义，含 class/def/赋值目标/import 别名。"""
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            yield node.name, node
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                for name in _target_names(target):
                    yield name, target
        elif isinstance(node, ast.AnnAssign):
            for name in _target_names(node.target):
                yield name, node.target
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                yield (alias.asname or alias.name).split(".")[0], alias


def _target_names(node: ast.AST) -> Iterable[str]:
    if isinstance(node, ast.Name):
        yield node.id
    elif isinstance(node, (ast.Tuple, ast.List)):
        for elt in node.elts:
            yield from _target_names(elt)


def find_definitions(name: str, root: str, limit: int = 50) -> list[Occurrence]:
    out: list[Occurrence] = []
    for path in iter_python_files(root):
        tree = _parse(path)
        if tree is None:
            continue
        for sym, node in _definition_nodes(tree):
            if sym != name:
                continue
            out.append(Occurrence(file=os.path.relpath(path, root),
                                  line=getattr(node, "lineno", 1),
                                  col=getattr(node, "col_offset", 0),
                                  text=sym, kind="definition"))
            if len(out) >= limit:
                return out
    return out


def find_references(name: str, root: str, limit: int = 500) -> list[Occurrence]:
    """AST 引用：`Name` 与 `Attribute` 节点，注释/字符串不参与。"""
    out: list[Occurrence] = []
    for path in iter_python_files(root):
        tree = _parse(path)
        if tree is None:
            continue
        for node in ast.walk(tree):
            hit: Optional[Occurrence] = None
            if isinstance(node, ast.Name) and node.id == name:
                hit = Occurrence(file=os.path.relpath(path, root),
                                 line=node.lineno, col=node.col_offset,
                                 text=name, kind="reference")
            elif isinstance(node, ast.Attribute) and node.attr == name:
                hit = Occurrence(file=os.path.relpath(path, root),
                                 line=node.lineno, col=_attr_col(node),
                                 text=name, kind="reference")
            if hit is not None:
                out.append(hit)
                if len(out) >= limit:
                    return out
    return out


# ---------------------------------------------------------------------------
# LSP 客户端
#
# 为什么内联在这里而不是单独的 lsp.py：这不是完整的 LSP 客户端，只需要「定位定义、
# 找引用、收诊断」三件事，单文件够用；多一个模块就多一处导入失败的可能性。
#
# 为什么要常驻会话：pyright 冷启动 + 全仓索引是秒级到几十秒级的成本，一次查询起一个
# 进程等于每次都重付这笔钱。所以按项目根复用实例、请求串行、空闲回收、进程退出时清理。
#
# 谁决定用 LSP：`query(prefer_lsp=True)`，失败一律静默退回 AST —— LSP 是加速器，
# 不是前提。退回之后必须在 `note` 里说清楚用的是哪个后端，否则 AST 的精度会被当成
# LSP 的精度来信任。

LSP_SERVER_BIN = "pyright-langserver"
LSP_TIMEOUT = float(os.environ.get("NOVA_LSP_TIMEOUT", "25"))
LSP_INDEX_TIMEOUT = float(os.environ.get("NOVA_LSP_INDEX_TIMEOUT", "90"))
LSP_IDLE_SECONDS = float(os.environ.get("NOVA_LSP_IDLE_SECONDS", "600"))


def _search_roots() -> list[str]:
    """可能藏着 `node_modules/.bin/pyright-langserver` 的目录。"""
    roots: list[str] = []
    probe = os.path.dirname(os.path.abspath(__file__))
    for _ in range(5):
        probe = os.path.dirname(probe)
        if probe and probe not in roots:
            roots.append(probe)
    for key in ("NOVA_WORKSPACE", "HOME"):
        val = os.environ.get(key)
        if val and val not in roots:
            roots.append(val)
    # HOME 可能被工作台改写成数据目录（Nova 就是这么干的），真实家目录另算
    try:
        import pwd
        real_home = pwd.getpwuid(os.getuid()).pw_dir
        if real_home and real_home not in roots:
            roots.append(real_home)
    except (ImportError, KeyError):
        pass
    return roots


def find_server_command() -> Optional[list[str]]:
    """定位 pyright-langserver。找不到返回 None —— 这不是错误，只是没有 LSP。"""
    if os.environ.get("NOVA_LSP_DISABLE"):
        return None
    explicit = os.environ.get("NOVA_PYRIGHT_LANGSERVER")
    if explicit:
        parts = explicit.split()
        if parts and os.path.exists(parts[0]):
            return parts

    for base in os.environ.get("PATH", "").split(os.pathsep):
        cand = os.path.join(base, LSP_SERVER_BIN)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return [cand]

    for root in _search_roots():
        for rel in (os.path.join("node_modules", ".bin", LSP_SERVER_BIN),
                    os.path.join(".local", "nova-tools", "node_modules", ".bin",
                                 LSP_SERVER_BIN)):
            cand = os.path.join(root, rel)
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                return [cand]
    return None


def _uri_of(path: str) -> str:
    return "file://" + os.path.abspath(path)


def _path_of(uri: str) -> str:
    return uri[len("file://"):] if uri.startswith("file://") else uri


def _identifier_col(path: str, line: int, name: str) -> int:
    """AST 给的列不可靠（缩进/多字节/装饰器各不相同），直接从源行里找符号本身。

    返回 UTF-16 code unit 偏移 —— LSP 的 Position.character 就是这个口径，
    中文标识符或行内中文注释在前时，按字符数算会偏。
    """
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            for lineno, text in enumerate(fh, 1):
                if lineno == line:
                    idx = text.find(name)
                    if idx < 0:
                        return 0
                    return len(text[:idx].encode("utf-16-le")) // 2
    except OSError:
        pass
    return 0


class LspUnavailable(RuntimeError):
    """没有语言服务器或会话已死。调用方退回 AST。"""


@dataclass
class _Location:
    file: str
    line: int  # 1-based
    col: int  # 0-based，LSP 原生


class _LspSession:
    """一个 pyright 进程 + 同步请求封装。请求串行，可多线程共享。"""

    def __init__(self, root: str, command: Optional[list[str]] = None):
        self.root = os.path.realpath(root)
        self.command = command or find_server_command()
        self._proc: Optional[subprocess.Popen] = None
        self._queue: "queue.Queue[Optional[dict]]" = queue.Queue()
        self._next_id = 1
        self._lock = threading.RLock()
        self._opened: set[str] = set()
        self._diagnostics: dict[str, list[dict]] = {}
        self._last_used = time.monotonic()
        self._initializing = False

    # ---- 生命周期 ----

    def maybe_expire(self) -> None:
        if self._proc is not None and time.monotonic() - self._last_used > LSP_IDLE_SECONDS:
            self.close()

    def close(self) -> None:
        proc, self._proc = self._proc, None
        self._opened.clear()
        if proc is None:
            return
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
        except Exception:
            pass
        # 只 terminate 不关管道：reader 线程和 stdin 句柄会一直挂着，
        # 长跑会话按项目根复用 session，空闲回收后句柄就越积越多。
        for stream in (proc.stdin, proc.stdout):
            try:
                if stream is not None and not stream.closed:
                    stream.close()
            except Exception:
                pass

    def _start(self) -> None:
        if self._initializing:  # 初始化过程中的 notify/request 不能再起一个进程
            return
        if self._proc is not None and self._proc.poll() is None:
            return
        if not self.command:
            raise LspUnavailable("没有 pyright-langserver")
        try:
            self._proc = subprocess.Popen(
                list(self.command) + ["--stdio"],
                cwd=self.root,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
        except OSError as exc:
            self._proc = None
            raise LspUnavailable(f"启动语言服务器失败: {exc}") from exc

        self._queue = queue.Queue()
        threading.Thread(target=self._reader, name="lsp-reader", daemon=True).start()
        self._initializing = True
        try:
            self._initialize()
        except Exception:
            self.close()
            raise
        finally:
            self._initializing = False

    def _reader(self) -> None:
        stream = self._proc.stdout if self._proc else None
        if stream is None:
            return
        while True:
            headers: dict[str, str] = {}
            while True:
                raw = stream.readline()
                if not raw:
                    self._queue.put(None)
                    return
                line = raw.decode("latin-1").strip()
                if not line:
                    break
                key, _, value = line.partition(":")
                headers[key.strip().lower()] = value.strip()
            try:
                size = int(headers.get("content-length", "0"))
            except ValueError:
                continue
            body = stream.read(size)
            if not body:
                self._queue.put(None)
                return
            try:
                msg = json.loads(body.decode("utf-8", "replace"))
            except json.JSONDecodeError:
                continue
            if msg.get("method") == "textDocument/publishDiagnostics":
                params = msg.get("params") or {}
                uri = params.get("uri")
                if uri:
                    self._diagnostics[_path_of(uri)] = params.get("diagnostics") or []
                continue  # 通知不进响应队列，免得 request() 里堆垃圾
            self._queue.put(msg)

    # ---- 消息 ----

    def _send(self, payload: dict) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise LspUnavailable("会话已关闭")
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            proc.stdin.write(b"Content-Length: %d\r\n\r\n" % len(raw) + raw)
            proc.stdin.flush()
        except (BrokenPipeError, ValueError) as exc:
            raise LspUnavailable(f"写入语言服务器失败: {exc}") from exc

    def notify(self, method: str, params: dict) -> None:
        with self._lock:
            self._start()
            self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def request(self, method: str, params: dict, timeout: Optional[float] = None) -> Any:
        wait = LSP_TIMEOUT if timeout is None else timeout
        with self._lock:
            self._start()
            rid = self._next_id
            self._next_id += 1
            self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
            deadline = time.monotonic() + wait
            while True:
                remain = deadline - time.monotonic()
                if remain <= 0:
                    self.close()
                    raise LspUnavailable(f"LSP 请求超时: {method}")
                try:
                    msg = self._queue.get(timeout=remain)
                except queue.Empty:
                    self.close()
                    raise LspUnavailable(f"LSP 请求超时: {method}")
                if msg is None:
                    self.close()
                    raise LspUnavailable("语言服务器进程已退出")
                if msg.get("id") != rid:
                    continue
                if "error" in msg:
                    err = msg["error"] or {}
                    raise LspUnavailable(f"LSP 错误 {method}: {err.get('message')}")
                self._last_used = time.monotonic()
                return msg.get("result")

    # ---- 协议动作 ----

    def _initialize(self) -> None:
        result = self.request("initialize", {
            "processId": os.getpid(),
            "clientInfo": {"name": "nova-symbols"},
            "rootUri": _uri_of(self.root),
            "workspaceFolders": [{"uri": _uri_of(self.root),
                                  "name": os.path.basename(self.root) or self.root}],
            "capabilities": {
                "textDocument": {
                    "definition": {"linkSupport": False},
                    "references": {},
                    "publishDiagnostics": {"relatedInformation": False},
                    "synchronization": {"didSave": True},
                },
                "workspace": {"workspaceFolders": True},
            },
        }, timeout=max(LSP_TIMEOUT, 60.0))
        if result is None:
            raise LspUnavailable("initialize 无响应")
        self.notify("initialized", {})
        # 默认会扫 .venv 里的第三方库，几万个文件，索引时间翻倍且没有用
        try:
            self.notify("workspace/didChangeConfiguration", {
                "settings": {"python": {"analysis": {
                    "exclude": [".venv/**", "**/node_modules/**", "**/__pycache__/**",
                                "**/build/**", "**/dist/**"],
                    "useLibraryCodeForTypes": False,
                    "diagnosticMode": "openFilesOnly",
                }}},
            })
            # 空 query 的 workspace/symbol 会等后台索引扫完才回，正好当"索引就绪"信号
            self.request("workspace/symbol", {"query": ""}, timeout=LSP_INDEX_TIMEOUT)
        except LspUnavailable:
            pass

    def open_document(self, path: str) -> None:
        path = os.path.abspath(path)
        if path in self._opened:
            return
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                text = fh.read()
        except OSError:
            return
        ext = os.path.splitext(path)[1].lower()
        language = {".py": "python", ".pyi": "python", ".ts": "typescript",
                    ".tsx": "typescriptreact", ".js": "javascript",
                    ".jsx": "javascriptreact"}.get(ext, "python")
        self.notify("textDocument/didOpen", {"textDocument": {
            "uri": _uri_of(path), "languageId": language, "version": 1, "text": text}})
        self._opened.add(path)

    def definition(self, path: str, line: int, col: int) -> list[_Location]:
        self.open_document(path)
        return self._locations(self.request("textDocument/definition", {
            "textDocument": {"uri": _uri_of(path)},
            "position": {"line": max(0, line - 1), "character": max(0, col)},
        }))

    def references(self, path: str, line: int, col: int,
                   include_declaration: bool = False) -> list[_Location]:
        self.open_document(path)
        return self._locations(self.request("textDocument/references", {
            "textDocument": {"uri": _uri_of(path)},
            "position": {"line": max(0, line - 1), "character": max(0, col)},
            "context": {"includeDeclaration": include_declaration},
        }))

    def workspace_symbols(self, name: str, limit: int = 5) -> list[_Location]:
        """让语言服务器自己找定义。

        AST 的 find_definitions 只扫 .py。以前 _via_lsp 拿它当定位锚点，
        于是 JS/TS 符号即使装了 tsserver 也永远走不到 LSP。这里补上原生查询。
        """
        raw = self.request("workspace/symbol", {"query": name})
        return self._locations(raw)[:limit]

    def diagnostics(self, path: str) -> list[dict]:
        self.open_document(path)
        return self._diagnostics.get(os.path.abspath(path), [])

    def wait_diagnostics(self, path: str, timeout: float = 12.0,
                         settle: float = 1.5) -> list[dict]:
        """pyright 的诊断是异步推的：先到一版粗的，再补细的。

        所以不能"一到就返回"，再等一小段安静期取最新的一版，否则报出来的
        永远是半成品（漏掉只有细分析才会发现的问题）。
        """
        abs_path = os.path.abspath(path)
        self.open_document(abs_path)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and abs_path not in self._diagnostics:
            time.sleep(0.1)
        if abs_path not in self._diagnostics:
            return []
        deadline = time.monotonic() + settle
        last_seen = None
        while time.monotonic() < deadline:
            time.sleep(0.15)
            current = self._diagnostics.get(abs_path)
            if current != last_seen:
                last_seen = current
                deadline = time.monotonic() + settle
        return self._diagnostics.get(abs_path, []) or []

    @staticmethod
    def _locations(raw: Any) -> list[_Location]:
        items = raw if isinstance(raw, list) else ([raw] if raw else [])
        out: list[_Location] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            # workspace/symbol 返回 SymbolInformation，位置藏在 location 里；
            # definition/references 返回的是 Location，位置就在顶层。两种都要认。
            loc = item.get("location") if isinstance(item.get("location"), dict) else {}
            uri = item.get("uri") or item.get("targetUri") or loc.get("uri") or ""
            rng = (item.get("range") or item.get("targetSelectionRange")
                   or loc.get("range") or {})
            start = rng.get("start") or {}
            if not uri or not start:
                continue
            out.append(_Location(file=_path_of(uri), line=int(start.get("line", 0)) + 1,
                                 col=int(start.get("character", 0))))
        return out


_SESSIONS: dict[str, _LspSession] = {}
_SESSIONS_LOCK = threading.Lock()


def get_lsp_session(root: str) -> _LspSession:
    """按项目根复用同一个 server，请求天然串行。"""
    key = os.path.realpath(root)
    with _SESSIONS_LOCK:
        session = _SESSIONS.get(key)
        if session is None:
            session = _LspSession(key)
            _SESSIONS[key] = session
        return session


@atexit.register
def close_lsp_sessions() -> None:
    for session in list(_SESSIONS.values()):
        session.close()
    _SESSIONS.clear()


def _via_lsp(name: str, root: str, limit: int) -> Optional[QueryResult]:
    if find_server_command() is None:
        return None
    session = get_lsp_session(root)
    session.maybe_expire()

    def _rel(path: str) -> str:
        try:
            return os.path.relpath(path, root)
        except ValueError:
            return path

    defs = find_definitions(name, root, limit=5)
    try:
        if defs:
            # Python：AST 定位快，LSP 只负责跨模块引用
            target = defs[0]
            target_path = os.path.join(root, target.file)
            col = _identifier_col(target_path, target.line, name)
            refs = session.references(target_path, target.line, col,
                                      include_declaration=False)
            note_prefix = "定义取自 AST 索引"
        else:
            # AST 只扫 .py；JS/TS 等让语言服务器自己给定义，再拿第一个做引用锚点
            locs = session.workspace_symbols(name, limit=5)
            if not locs:
                return None
            defs = [Occurrence(file=_rel(loc.file), line=loc.line, col=loc.col,
                               text=name, kind="definition") for loc in locs]
            target = locs[0]
            refs = session.references(target.file, target.line, target.col,
                                      include_declaration=False)
            note_prefix = "定义取自 LSP 符号索引"
    except (LspUnavailable, OSError):
        session.close()
        return None

    occurrences = [Occurrence(file=_rel(loc.file), line=loc.line, col=loc.col,
                              text=name, kind="reference") for loc in refs]
    note = (f"LSP 命中 {len(refs)} 处（{note_prefix}）" if refs
            else f"LSP 未找到该符号的引用（{note_prefix}）")
    return QueryResult(name=name, backend="lsp", definitions=defs[:limit],
                       references=occurrences[:limit], note=note)


def query(name: str, root: str = ".", with_refs: bool = True,
          limit: int = 200, prefer_lsp: bool = True) -> QueryResult:
    root = os.path.abspath(root)
    definitions = find_definitions(name, root, limit=limit)
    if not with_refs:
        return QueryResult(name=name, backend="ast", definitions=definitions)

    if prefer_lsp:
        from_lsp = _via_lsp(name, root, limit)
        if from_lsp is not None:
            return from_lsp
        tried_lsp = find_server_command() is not None
    else:
        tried_lsp = False

    references = find_references(name, root, limit=limit)
    note = ("LSP 查询失败，已退回 AST（同名不同绑定会被算在一起）" if tried_lsp
            else "无可用语言服务器，AST 兜底（同名不同绑定会被算在一起）")
    return QueryResult(name=name, backend="ast", definitions=definitions,
                       references=references, note=note)


def _render(result: QueryResult, root: str) -> str:
    lines = [f"{result.name}  [{result.backend}]"]
    if not result.definitions:
        lines.append("  未找到定义")
    for d in result.definitions:
        lines.append(f"  定义  {d.file}:{d.line}")
    for r in result.references:
        lines.append(f"  引用  {r.file}:{r.line}")
    if result.note:
        lines.append(f"  ({result.note})")
    return "\n".join(lines)


def _render_diagnostics(path: str, items: list[dict]) -> str:
    if not items:
        return f"{path}: 无诊断"
    lines = [f"{path}: {len(items)} 条诊断"]
    for item in items[:50]:
        start = (item.get("range") or {}).get("start") or {}
        where = f"{os.path.basename(path)}:{int(start.get('line', 0)) + 1}"
        severity = {1: "error", 2: "warn", 3: "info", 4: "hint"}.get(item.get("severity"), "?")
        msg = (item.get("message") or "").splitlines()
        lines.append(f"  {where} [{severity}] {msg[0] if msg else ''}")
    if len(items) > 50:
        lines.append(f"  ... 其余 {len(items) - 50} 条省略")
    return "\n".join(lines)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="symbols", description="符号级定义/引用查询")
    parser.add_argument("name", nargs="?", help="符号名；给了 --diagnostics 时可省略")
    parser.add_argument("--root", default=".")
    parser.add_argument("--refs", action="store_true", help="同时查引用")
    parser.add_argument("--limit", type=int, default=200)
    parser.add_argument("--no-lsp", action="store_true", help="强制 AST 后端")
    parser.add_argument("--diagnostics", metavar="FILE", help="对单个文件要 LSP 诊断")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    if args.diagnostics:
        if find_server_command() is None:
            print("没有 pyright-langserver，诊断不可用", file=sys.stderr)
            return 2
        target = os.path.join(args.root, args.diagnostics) \
            if not os.path.isabs(args.diagnostics) else args.diagnostics
        session = get_lsp_session(args.root)
        items = session.wait_diagnostics(target)
        if args.json:
            print(json.dumps(items, ensure_ascii=False, indent=2))
        else:
            print(_render_diagnostics(args.diagnostics, items))
        return 0

    if not args.name:
        parser.error("需要符号名，或用 --diagnostics 指定文件")

    result = query(args.name, args.root, with_refs=args.refs, limit=args.limit,
                   prefer_lsp=not args.no_lsp)
    if args.json:
        print(json.dumps(result.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(_render(result, args.root))
    return 0


if __name__ == "__main__":
    sys.exit(main())
