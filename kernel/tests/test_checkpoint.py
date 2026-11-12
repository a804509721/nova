"""快照 / 回滚回归（只依赖标准库）。

`rollback` 是"关掉审批"的替代品：不弹窗拦你，但必须能退回去。所以它的
测试重点不是"能跑"，而是**边界**：

1. 预览绝不能改文件（用户靠预览决定要不要真回滚）
2. 回滚只还原快照里记录的内容，不碰无关文件
3. 删"快照后新建的文件"必须显式要求（默认 false）——那可能是用户自己写的
4. 快照跳过 .git / node_modules / .nova，且内容去重（连续快照几乎不占空间）
5. "回滚最近一份"依赖顺序正确：列表必须按创建时间倒序，不能按目录名
6. 保留上限生效，老快照被清掉

注意：这里不用 tempfile.mkdtemp()——Windows 上它按 0o700 建目录，在受限
令牌下会造出"自己都进不去"的目录（往里建子目录直接 PermissionError）。
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import tempfile
import unittest
import uuid
from pathlib import Path

_CKPT = Path(__file__).resolve().parents[1] / "nova_kernel" / "core" / "checkpoint.py"
_spec = importlib.util.spec_from_file_location("nova_checkpoint", _CKPT)
assert _spec and _spec.loader
ck = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ck)


def make_workspace():
    """建一个可写临时工作区，优先系统临时目录，不可写就退到仓库内。"""
    name = "nova-ckpt-" + uuid.uuid4().hex[:8]
    bases = [tempfile.gettempdir(),
             os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")]
    for base in bases:
        path = os.path.join(base, name)
        try:
            os.makedirs(path)
            return os.path.realpath(path)
        except OSError:
            continue
    raise RuntimeError("找不到可写目录")


class CheckpointTestBase(unittest.TestCase):
    def setUp(self):
        self.ws = make_workspace()
        self.addCleanup(shutil.rmtree, self.ws, True)
        os.makedirs(os.path.join(self.ws, "src"))
        os.makedirs(os.path.join(self.ws, "node_modules", "junk"))
        self.write("src/a.js", "v1\n")
        self.write("readme.md", "hello\n")
        self.write("node_modules/junk/x.js", "nope\n")

    def write(self, rel, text):
        p = os.path.join(self.ws, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write(text)

    def read(self, rel):
        with open(os.path.join(self.ws, rel.replace("/", os.sep)), encoding="utf-8") as f:
            return f.read()


class CreateTest(CheckpointTestBase):
    def test_snapshots_files_and_skips_noise_dirs(self):
        meta = ck.create(self.ws, label="test")
        entries = ck._load_manifest(self.ws, meta["id"])["entries"]
        paths = {e["path"] for e in entries}
        self.assertIn("src/a.js", paths)
        self.assertIn("readme.md", paths)
        self.assertFalse(any("node_modules" in p for p in paths))
        self.assertEqual(meta["files"], 2)

    def test_paths_filter_only_snapshots_subtree(self):
        meta = ck.create(self.ws, label="only src", paths=["src"])
        paths = {e["path"] for e in ck._load_manifest(self.ws, meta["id"])["entries"]}
        self.assertEqual(paths, {"src/a.js"})

    def test_content_addressed_dedupe(self):
        ck.create(self.ws)
        blobs = os.path.join(ck.checkpoint_dir(self.ws), "blobs")
        before = len(os.listdir(blobs))
        ck.create(self.ws)
        ck.create(self.ws)
        self.assertEqual(len(os.listdir(blobs)), before,
                         "内容没变时不该新增 blob")

    def test_retention_keeps_latest(self):
        for i in range(23):
            ck.create(self.ws, label="n%d" % i)
        store = ck.checkpoint_dir(self.ws)
        dirs = [d for d in os.listdir(store) if os.path.isdir(os.path.join(store, d))]
        self.assertLessEqual(len(dirs), ck.KEEP_CHECKPOINTS)
        # 最新的那份必须还在
        self.assertIn(ck.list_checkpoints(self.ws, limit=1)[0]["id"], dirs)


class RestoreTest(CheckpointTestBase):
    def test_preview_does_not_touch_files(self):
        ck.create(self.ws)
        self.write("src/a.js", "BROKEN\n")
        r = ck.restore(self.ws, dry_run=True)
        self.assertEqual(r["to_restore"], 1)
        self.assertEqual(self.read("src/a.js"), "BROKEN\n", "预览阶段不许改文件")

    def test_apply_restores_content(self):
        ck.create(self.ws)
        self.write("src/a.js", "BROKEN\n")
        r = ck.restore(self.ws, dry_run=False)
        self.assertEqual(r["errors"], [])
        self.assertEqual(self.read("src/a.js"), "v1\n")

    def test_unchanged_files_are_not_rewritten(self):
        ck.create(self.ws)
        r = ck.restore(self.ws, dry_run=False)
        self.assertEqual(r["to_restore"], 0)
        self.assertGreaterEqual(r["unchanged"], 2)

    def test_new_files_kept_by_default(self):
        ck.create(self.ws)
        self.write("src/new.js", "mine\n")
        ck.restore(self.ws, dry_run=False)
        self.assertTrue(os.path.exists(os.path.join(self.ws, "src", "new.js")),
                        "默认不能删用户新建的文件")

    def test_remove_created_is_opt_in(self):
        ck.create(self.ws)
        self.write("src/new.js", "mine\n")
        r = ck.restore(self.ws, dry_run=False, remove_created=True)
        self.assertEqual(r["to_delete"], 1)
        self.assertFalse(os.path.exists(os.path.join(self.ws, "src", "new.js")))
        self.assertTrue(os.path.exists(os.path.join(self.ws, "src", "a.js")),
                        "只删新建的，不能碰原有文件")


class OrderingTest(CheckpointTestBase):
    def test_list_is_newest_first(self):
        """按目录名排序会在同一秒内乱序——"回滚最近一份"正是靠这个顺序。"""
        first = ck.create(self.ws, label="first")
        second = ck.create(self.ws, label="second")
        third = ck.create(self.ws, label="third")
        items = ck.list_checkpoints(self.ws, limit=3)
        self.assertEqual([i["id"] for i in items], [third["id"], second["id"], first["id"]])

    def test_latest_is_really_latest(self):
        ck.create(self.ws, label="old")
        ck.create(self.ws, label="new")
        self.assertEqual(ck.latest(self.ws)["id"], ck.list_checkpoints(self.ws, 1)[0]["id"])


class ErrorTest(CheckpointTestBase):
    def test_unknown_checkpoint_raises_readable_error(self):
        ck.create(self.ws)
        with self.assertRaises(ck.CheckpointError) as ctx:
            ck.restore(self.ws, checkpoint_id="19990101-000000-deadbeef", dry_run=True)
        self.assertIn("找不到快照", str(ctx.exception))

    def test_no_snapshot_at_all(self):
        with self.assertRaises(ck.CheckpointError) as ctx:
            ck.restore(self.ws, dry_run=True)
        self.assertIn("没有任何快照", str(ctx.exception))

    def test_missing_workspace(self):
        with self.assertRaises(ck.CheckpointError):
            ck.create(os.path.join(self.ws, "does-not-exist"))


if __name__ == "__main__":
    unittest.main()
