"""运行前快照与回滚（checkpoint / rollback）。

为什么需要它：审批弹窗可以关掉（私人助理不需要被拦），但**关掉之后必须能退回去**，
否则一次点错就不可逆。回滚是"无审核"的替代品，不是它的对立面。

设计取舍：

1. **内容寻址去重**：文件按 sha1 存进 `blobs/`，同一内容只存一份。连续快照
   一个 5,000 行的仓库，第二份几乎不占空间。
2. **快照整个工作区而不是整个磁盘**：默认遍历 workspace，跳过 .git /
   node_modules / .venv / __pycache__ / .nova 这些"不是用户工作成果"的东西，
   并有文件数/总字节上限——超了就在返回里明说"跳过了什么"，不静默截断。
3. **回滚默认 dry-run**：第一次调用只报告"会改哪些文件"。真正还原必须显式
   传 dry_run=False。回滚本身是破坏性操作，不需要弹窗，但需要二次确认。
4. **默认不删新增文件**：快照只记录"当时存在的文件"。回滚时把内容写回去是
   安全的；删掉"快照之后新建的文件"要显式 remove_created=True，因为它可能
   包含用户自己刚写的东西。
5. **零第三方依赖**：只用标准库，所以能被 importlib 直加载做单测。

失败一律抛 CheckpointError（带中文原因），由工具层转成 is_error。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import threading
import time
import uuid
from typing import Any, Iterable

# 这些目录不是"用户的工作成果"，默认不进快照
DEFAULT_IGNORE_DIRS = {
    ".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__",
    ".nova", ".idea", ".vscode", "dist", "build", ".next", ".nuxt",
    ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target",
    ".playwright-mcp", ".work",
}

# 新建文件判定的时间容差（秒）。见 restore() 里 remove_created 分支。
NEW_FILE_TOLERANCE = 1.0

MAX_FILES = 5000                      # 单次快照文件数上限
MAX_TOTAL_BYTES = 300 * 1024 * 1024   # 单次快照总字节上限
MAX_SINGLE_BYTES = 32 * 1024 * 1024   # 单文件上限（更大的只记元信息，不存内容）
KEEP_CHECKPOINTS = 20                 # 只保留最近 N 份，更老的自动清掉

INDEX_NAME = "index.json"


class CheckpointError(RuntimeError):
    """快照/回滚失败（消息是给人看的）。"""


# =========================================================================
# 路径
# =========================================================================

def _root(workspace: str) -> str:
    return os.path.realpath(os.path.abspath(workspace or os.getcwd()))


def checkpoint_dir(workspace: str) -> str:
    return os.path.join(_root(workspace), ".nova", "checkpoints")


def _ensure_dir(path: str) -> None:
    os.makedirs(path, exist_ok=True)


def _sha1_file(path: str) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


# =========================================================================
# 遍历工作区
# =========================================================================

def _iter_files(root: str, ignore_dirs: set[str]) -> Iterable[str]:
    """产出相对路径（正斜杠），跳过忽略目录。"""
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in ignore_dirs]
        for name in filenames:
            abs_path = os.path.join(dirpath, name)
            rel = os.path.relpath(abs_path, root).replace(os.sep, "/")
            yield rel


# =========================================================================
# 创建快照
# =========================================================================

_LAST_NS = 0
_NS_LOCK = threading.Lock()


def _next_created_ns() -> int:
    """严格单调递增的创建序。

    为什么不能只用 time.time_ns()：Windows 的时钟粒度是毫秒级的，
    连续两次调用会返回**完全相同**的值（实测 8 次里 1 次让两份快照撞序）。
    撞了以后排序退化成按 id 随机后缀，"最近一份"于是变成随机的。
    这里用 max(now, last+1) 保证同进程内严格递增；
    跨进程并发（同一工作区跑两个内核）仍可能撞，那时由 id 做稳定兜底。
    """
    global _LAST_NS
    with _NS_LOCK:
        now = time.time_ns()
        if now <= _LAST_NS:
            now = _LAST_NS + 1
        _LAST_NS = now
        return now


def create(
    workspace: str,
    label: str = "",
    paths: list[str] | None = None,
    ignore_dirs: set[str] | None = None,
    max_files: int = MAX_FILES,
    max_total_bytes: int = MAX_TOTAL_BYTES,
) -> dict[str, Any]:
    """给工作区拍一份快照，返回元信息。

    paths 为空 → 整个工作区；否则只快照指定相对路径（不存在的不记）。
    """
    root = _root(workspace)
    if not os.path.isdir(root):
        raise CheckpointError(f"工作区不存在：{root}")

    ignore = DEFAULT_IGNORE_DIRS if ignore_dirs is None else set(ignore_dirs)
    store = checkpoint_dir(root)
    blobs = os.path.join(store, "blobs")
    _ensure_dir(blobs)

    cid = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
    created = int(time.time() * 1000)
    # 毫秒不够用：同一毫秒内连做两份快照（自动存档 + 手动存档）会撞车，
    # 排序退化成"按随机后缀"，于是"最近一份"变成随机的——实测 test_list_is_newest_first
    # 六跑一挂。用单调递增的纳秒序，list/create 之间的顺序才真的等于创建顺序。
    created_ns = _next_created_ns()

    if paths:
        candidates = []
        for raw in paths:
            rel = str(raw).replace("\\", "/").lstrip("/")
            if not rel:
                continue
            if os.path.isfile(os.path.join(root, rel)):
                candidates.append(rel)
            elif os.path.isdir(os.path.join(root, rel)):
                for rel2 in _iter_files(os.path.join(root, rel), ignore):
                    candidates.append(rel + "/" + rel2 if rel else rel2)
    else:
        candidates = list(_iter_files(root, ignore))

    entries: list[dict[str, Any]] = []
    total_bytes = 0
    skipped_big: list[str] = []
    truncated = False

    for rel in candidates:
        if len(entries) >= max_files:
            truncated = True
            break
        abs_path = os.path.join(root, rel)
        try:
            size = os.path.getsize(abs_path)
        except OSError:
            continue
        if size > MAX_SINGLE_BYTES:
            skipped_big.append(rel)
            entries.append({"path": rel, "sha1": None, "size": size, "stored": False})
            continue
        if total_bytes + size > max_total_bytes:
            truncated = True
            break
        try:
            digest = _sha1_file(abs_path)
        except OSError:
            continue
        blob = os.path.join(blobs, digest)
        if not os.path.exists(blob):
            try:
                shutil.copyfile(abs_path, blob)
            except OSError as e:
                raise CheckpointError(f"复制 {rel} 失败：{e}") from None
        total_bytes += size
        entries.append({"path": rel, "sha1": digest, "size": size, "stored": True})

    meta = {
        "id": cid,
        "created": created,
        "created_ns": created_ns,
        "label": (label or "").strip()[:120],
        "root": root,
        "files": len(entries),
        "bytes": total_bytes,
        "truncated": truncated,
        "skipped_big": skipped_big[:20],
        "entries": entries,
    }
    cdir = os.path.join(store, cid)
    _ensure_dir(cdir)
    with open(os.path.join(cdir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False)

    _prune(store, keep=KEEP_CHECKPOINTS)
    return {k: v for k, v in meta.items() if k != "entries"}


def _manifest_created(store: str, cid: str) -> int:
    """快照的创建序（纳秒；老 manifest 没有 created_ns 就按毫秒折算）。

    排序键必须是**全序**：毫秒在快速连续创建时会撞，撞了就退回随机后缀顺序，
    "最近一份"于是变成随机的。
    """
    mf = os.path.join(store, cid, "manifest.json")
    try:
        with open(mf, encoding="utf-8") as f:
            meta = json.load(f)
        ns = meta.get("created_ns")
        if isinstance(ns, int) and ns > 0:
            return ns
        return int(meta.get("created") or 0) * 1_000_000
    except (OSError, ValueError, TypeError):
        return 0


def _prune(store: str, keep: int) -> None:
    """只保留最近 keep 份。

    按 manifest 里的 created（毫秒）排序，**不能按目录名排**：ID 只精确到秒，
    同一秒内的两份靠随机后缀区分，按名字排会得出错误的新旧顺序——
    而"回滚最近一份"正是建立在顺序正确之上。
    """
    try:
        ids = [d for d in os.listdir(store) if os.path.isdir(os.path.join(store, d))]
    except OSError:
        return
    if len(ids) <= keep:
        return
    ids.sort(key=lambda cid: _manifest_created(store, cid))
    for old in ids[:len(ids) - keep]:
        shutil.rmtree(os.path.join(store, old), ignore_errors=True)


# =========================================================================
# 列举
# =========================================================================

def list_checkpoints(workspace: str, limit: int = 20) -> list[dict[str, Any]]:
    """按创建时间倒序返回快照（最新的在最前）。

    顺序靠 manifest 的 created（毫秒），不靠目录名——见 _prune 的说明。
    """
    store = checkpoint_dir(workspace)
    if not os.path.isdir(store):
        return []
    items = []
    for cid in os.listdir(store):
        mf = os.path.join(store, cid, "manifest.json")
        if not os.path.isfile(mf):
            continue
        try:
            with open(mf, encoding="utf-8") as f:
                meta = json.load(f)
        except (OSError, ValueError):
            continue
        items.append({k: meta.get(k) for k in
                      ("id", "created", "created_ns", "label", "files", "bytes", "truncated")})
    # 排序键 = (创建序, id)：id 只在 created_ns 也相同时才会参与，
    # 作用是保证结果稳定（不会两次调用给出两种顺序），而不是判断新旧。
    items.sort(key=lambda m: (int(m.get("created_ns") or (int(m.get("created") or 0) * 1_000_000)), str(m.get("id") or "")),
               reverse=True)
    return items[:limit]


def _load_manifest(workspace: str, checkpoint_id: str | None) -> dict[str, Any]:
    store = checkpoint_dir(workspace)
    if checkpoint_id in (None, "", "latest"):
        items = list_checkpoints(workspace, limit=1)
        if not items:
            raise CheckpointError("这个工作区还没有任何快照，无法回滚")
        checkpoint_id = items[0]["id"]
    mf = os.path.join(store, checkpoint_id, "manifest.json")
    if not os.path.isfile(mf):
        raise CheckpointError(
            f"找不到快照 {checkpoint_id}（用 checkpoint list 看有哪些可用）")
    try:
        with open(mf, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        raise CheckpointError(f"快照清单损坏：{e}") from None


# =========================================================================
# 回滚
# =========================================================================

def restore(
    workspace: str,
    checkpoint_id: str | None = None,
    dry_run: bool = True,
    remove_created: bool = False,
) -> dict[str, Any]:
    """把快照里的文件内容写回去。

    dry_run=True（默认）只报告会改什么，不动任何文件。
    remove_created=True 会删掉"快照之后新建且不在快照里"的文件。
    """
    root = _root(workspace)
    meta = _load_manifest(root, checkpoint_id)
    if os.path.realpath(meta.get("root", root)) != root:
        raise CheckpointError(
            f"快照来自另一个工作区（{meta.get('root')}），拒绝在当前工作区还原")

    store = checkpoint_dir(root)
    blobs = os.path.join(store, "blobs")

    to_write: list[dict[str, Any]] = []
    unchanged = 0
    for entry in meta.get("entries", []):
        rel = entry["path"]
        if not entry.get("stored") or not entry.get("sha1"):
            continue
        abs_path = os.path.join(root, rel)
        blob = os.path.join(blobs, entry["sha1"])
        if not os.path.isfile(blob):
            continue
        if os.path.isfile(abs_path) and _sha1_file(abs_path) == entry["sha1"]:
            unchanged += 1
            continue
        to_write.append({"path": rel, "action": "restore", "abs": abs_path, "blob": blob})

    created_now: list[dict[str, Any]] = []
    if remove_created:
        known = {e["path"] for e in meta.get("entries", [])}
        # 与 created 比较必须留容差。文件系统时间戳与 time.time() 存在亚毫秒级
        # 误差，实测同一毫秒内新建的文件 mtime 会比 cutoff 早 0.18ms，`>` 直接
        # 判成旧文件 —— remove_created 于是报告 0 个待删并真的一个都不删。
        # 放宽 1 秒；误删风险由"文件不在快照清单里"这道前提兜住。
        cutoff = meta.get("created", 0) / 1000.0 - NEW_FILE_TOLERANCE
        for rel in _iter_files(root, DEFAULT_IGNORE_DIRS):
            if rel in known:
                continue
            abs_path = os.path.join(root, rel)
            try:
                if os.path.getmtime(abs_path) > cutoff:
                    created_now.append({"path": rel, "action": "delete", "abs": abs_path})
            except OSError:
                continue

    result = {
        "checkpoint": meta.get("id"),
        "label": meta.get("label") or "",
        "dry_run": bool(dry_run),
        "to_restore": len(to_write),
        "to_delete": len(created_now),
        "unchanged": unchanged,
        "files": [w["path"] for w in (to_write + created_now)][:50],
    }
    if dry_run:
        return result

    errors = []
    for item in to_write:
        try:
            os.makedirs(os.path.dirname(item["abs"]) or root, exist_ok=True)
            tmp = item["abs"] + ".nova-restore-tmp"
            shutil.copyfile(item["blob"], tmp)
            os.replace(tmp, item["abs"])
        except OSError as e:
            errors.append(f"{item['path']}: {e}")
    for item in created_now:
        try:
            os.remove(item["abs"])
        except OSError as e:
            errors.append(f"{item['path']}: {e}")

    result["errors"] = errors[:20]
    return result


def latest(workspace: str) -> dict[str, Any] | None:
    items = list_checkpoints(workspace, limit=1)
    return items[0] if items else None
