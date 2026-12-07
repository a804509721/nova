# -*- coding: utf-8 -*-
"""ComfyUI 本地安装路径探测（统一走 tools/tool_paths.py）。

D 盘整理过（2026-12-06 起 Comfy-Desktop 挪到 D:\\02_AI应用\\），别再写死路径。
候选与环境变量覆盖都集中在 tool-paths.json；这里只保留"哪个候选才是真根"的判断。
找不到就抛 SystemExit 并给出改哪儿。
"""
import os

from tool_paths import _candidates, _existing, rel as _rel


def comfy_root():
    for cand in _candidates("comfy"):
        p = _existing(cand)
        if p is not None and (p / "ComfyUI-Installs").is_dir():
            return str(p)
    raise SystemExit(
        "找不到 Comfy-Desktop（需要其下有 ComfyUI-Installs）。"
        "请改 tools/tool-paths.json 的 roots.comfy，或设 NOVA_TOOL_COMFY。"
    )


def comfy_app():
    """ComfyUI 主目录（含 main.py / .venv）"""
    return os.path.join(comfy_root(), *_rel("comfy_app").split("/"))


def comfy_py():
    p = os.path.join(comfy_app(), ".venv", "Scripts", "python.exe")
    if not os.path.exists(p):
        raise SystemExit("找不到 ComfyUI 的 python: " + p)
    return p


def shared():
    """ComfyUI-Shared（input / output / models）"""
    return os.path.join(comfy_root(), *_rel("comfy_shared").split("/"))
