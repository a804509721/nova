"""跨会话身份与用户画像回归（只依赖标准库）。

靶心：每轮对话都像第一次见面。内核原本只注入 AGENTS.md（"这个仓库怎么写"），
缺的是"你是谁"和"我在跟谁说话"——两个文件都读不到时，模型对用户的
所有偏好只能靠猜。

重点覆盖边界而不是 happy path：
1. 项目内 `.nova/` 覆盖全局 `~/.nova/`（换项目换人格）
2. 都不存在时返回空串，**不造默认人格**
3. 超预算时在行边界截断，不切半个句子
4. 追加只能加、不能改；重复内容不重复写
5. 超上限从最旧的条目开始丢，标题行永远保留
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import tempfile
import unittest
import uuid
from pathlib import Path

_IDENT = Path(__file__).resolve().parents[1] / "nova_kernel" / "core" / "identity.py"
_spec = importlib.util.spec_from_file_location("nova_identity", _IDENT)
assert _spec and _spec.loader
ident = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ident)


def make_dir(prefix="nova-ident-"):
    """建可写临时目录；Windows 下不用 mkdtemp（0o700 目录在受限令牌里进不去）。"""
    name = prefix + uuid.uuid4().hex[:8]
    for base in (tempfile.gettempdir(),
                 os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")):
        p = os.path.join(base, name)
        try:
            os.makedirs(p)
            return os.path.realpath(p)
        except OSError:
            continue
    raise RuntimeError("没有可写目录")


class IdentityBase(unittest.TestCase):
    def setUp(self):
        self.ws = make_dir()
        self.home = make_dir()
        self.addCleanup(shutil.rmtree, self.ws, True)
        self.addCleanup(shutil.rmtree, self.home, True)

    def write(self, base, name, text):
        d = os.path.join(base, ".nova")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, name), "w", encoding="utf-8") as f:
            f.write(text)

    def read(self, base, name):
        with open(os.path.join(base, ".nova", name), encoding="utf-8") as f:
            return f.read()


class LoadTest(IdentityBase):
    def test_project_file_overrides_global(self):
        self.write(self.home, "SOUL.md", "全局人格")
        self.write(self.ws, "SOUL.md", "项目人格")
        r = ident.load_identity(self.ws, self.home)
        self.assertEqual(r["soul"]["text"], "项目人格")
        self.assertIn(self.ws, r["soul"]["source"])

    def test_falls_back_to_global(self):
        self.write(self.home, "SOUL.md", "全局人格")
        r = ident.load_identity(self.ws, self.home)
        self.assertEqual(r["soul"]["text"], "全局人格")
        self.assertIn(self.home, r["soul"]["source"])

    def test_missing_files_are_empty_not_defaulted(self):
        r = ident.load_identity(self.ws, self.home)
        self.assertEqual(r["soul"]["text"], "")
        self.assertEqual(r["user"]["text"], "")
        self.assertEqual(ident.format_block(r), "", "两者都没有时不许占 prompt")

    def test_budget_truncates_on_line_boundary(self):
        self.write(self.home, "USER.md", "\n".join("第 %d 行内容" % i for i in range(200)))
        r = ident.load_identity(self.ws, self.home, budget=120)
        self.assertTrue(r["user"]["truncated"])
        self.assertLessEqual(len(r["user"]["text"]), 120 + len(ident.TRUNC_MARK) + 20)
        self.assertTrue(r["user"]["text"].endswith(ident.TRUNC_MARK.strip()))

    def test_format_block_only_includes_present_files(self):
        self.write(self.home, "SOUL.md", "说话直接")
        r = ident.load_identity(self.ws, self.home)
        block = ident.format_block(r)
        self.assertIn("Who You Are", block)
        self.assertNotIn("About the User", block)


class AppendFactTest(IdentityBase):
    def test_append_creates_file(self):
        r = ident.append_fact("提交信息用中文", workspace=self.ws)
        self.assertFalse(r["duplicate"])
        txt = self.read(self.ws, "USER.md")
        self.assertIn("提交信息用中文", txt)
        self.assertTrue(os.path.isfile(r["path"]))

    def test_append_is_additive(self):
        ident.append_fact("第一条", workspace=self.ws)
        ident.append_fact("第二条", workspace=self.ws)
        txt = self.read(self.ws, "USER.md")
        self.assertIn("第一条", txt)
        self.assertIn("第二条", txt)

    def test_duplicate_is_not_stored_twice(self):
        ident.append_fact("别动 vendor/", workspace=self.ws)
        r = ident.append_fact("  别动   vendor/  ", workspace=self.ws)  # 空白差异也算同一条
        self.assertTrue(r["duplicate"])
        txt = self.read(self.ws, "USER.md")
        self.assertEqual(txt.count("别动"), 1)

    def test_empty_text_raises(self):
        with self.assertRaises(ValueError):
            ident.append_fact("   ", workspace=self.ws)

    def test_cap_drops_oldest_and_keeps_header(self):
        self.write(self.ws, "USER.md", "# 用户偏好\n")
        for i in range(60):
            ident.append_fact("偏好编号 %03d 内容" % i, workspace=self.ws, cap=600)
        txt = self.read(self.ws, "USER.md")
        self.assertLessEqual(len(txt), 600)
        self.assertIn("# 用户偏好", txt, "标题行不能被丢")
        self.assertIn("偏好编号 059", txt, "最新的必须还在")
        self.assertNotIn("偏好编号 000", txt, "最旧的应该被丢")

    def test_global_scope_writes_to_home(self):
        r = ident.append_fact("全局偏好", workspace=self.ws, home=self.home, scope="global")
        self.assertIn(self.home, r["path"])
        self.assertIn("全局偏好", self.read(self.home, "USER.md"))


if __name__ == "__main__":
    unittest.main()
