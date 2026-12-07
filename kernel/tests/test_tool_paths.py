"""外部工具路径统一配置：搬家后脚本不能还指着老路径。

历史故障：D 盘整理后 ComfyUI 路径炸过一次；随后发现 h3_run.py 与
night_run.py 里还写着 D:\\nova\\...，而仓库已搬到 D:\\06_杂项待理\\nova。
这些脚本不报错，只是悄悄指向不存在的地方。
"""
import os
import sys
import tempfile
import unittest

TOOLS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "tools"))
if TOOLS not in sys.path:
    sys.path.insert(0, TOOLS)

import tool_paths  # noqa: E402


class ToolPathsTest(unittest.TestCase):
    def test_repo_root_is_actual_repository(self):
        self.assertTrue((tool_paths.REPO_ROOT / "README.md").is_file())
        self.assertTrue((tool_paths.REPO_ROOT / "evals").is_dir())
        self.assertEqual(str(tool_paths.root("repo")), str(tool_paths.REPO_ROOT))

    def test_env_override_wins_without_editing_config(self):
        with tempfile.TemporaryDirectory() as d:
            os.environ["NOVA_TOOL_REPO"] = d
            try:
                self.assertEqual(str(tool_paths.root("repo")), os.path.realpath(d))
            finally:
                os.environ.pop("NOVA_TOOL_REPO", None)
        self.assertEqual(str(tool_paths.root("repo")), str(tool_paths.REPO_ROOT))

    def test_relative_key_joins_under_chosen_root(self):
        self.assertEqual(
            str(tool_paths.path("repo", "comfy_app")),
            str(tool_paths.REPO_ROOT / "ComfyUI-Installs" / "ComfyUI" / "ComfyUI"),
        )

    def test_check_all_never_raises(self):
        result = tool_paths.check_all()
        self.assertIn("comfy", result)
        self.assertIn("repo", result)
        for ok, detail in result.values():
            self.assertIsInstance(ok, bool)
            self.assertIsInstance(detail, str)

    def test_scripts_no_longer_hardcode_old_drive_paths(self):
        for name in ("h3/h3_run.py", "night_run.py", "newchar_poses.py"):
            with open(os.path.join(TOOLS, name), "r", encoding="utf-8") as fh:
                src = fh.read()
            self.assertNotIn(r"D:\nova", src, name + " 还在用搬家前的路径")
        with open(os.path.join(TOOLS, "h3", "h3_run.py"), "r", encoding="utf-8") as fh:
            self.assertNotIn(r"D:\02_AI应用", fh.read(), "h3_run.py 还有 ComfyUI 硬编码")


if __name__ == "__main__":
    unittest.main()
