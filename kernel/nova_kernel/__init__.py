"""nova_kernel — Nova 执行内核（agent loop + 工具层 + 验证闭环）。

历史名 devagent 已统一为 nova_kernel；首次导入时自动迁移
旧用户目录 ~/.devagent → ~/.nova（仅当旧目录存在且新目录不存在时）。
"""

import os
import shutil


def _migrate_legacy_home_dir():
    legacy = os.path.expanduser("~/.devagent")
    current = os.path.expanduser("~/.nova")
    try:
        if os.path.isdir(legacy) and not os.path.exists(current):
            shutil.move(legacy, current)
    except OSError:
        pass  # 迁移失败不阻塞内核启动，各模块会按 ~/.nova 重新落盘


_migrate_legacy_home_dir()
