# -*- coding: utf-8 -*-
"""ComfyUI 本地安装路径探测。

D 盘整理过（2026-12-06 起 Comfy-Desktop 挪到 D:\\02_AI应用\\），别再写死路径。
找不到就抛 SystemExit 并给出改哪儿。
"""
import os

# 按顺序试；新机器/再搬家只改这里
CANDIDATES = [
    r"D:\02_AI应用\Comfy-Desktop",
    r"D:\Comfy-Desktop",
    r"D:\Comfy-Desktop\Comfy-Desktop",
    r"C:\Comfy-Desktop",
]


def comfy_root():
    for c in CANDIDATES:
        if os.path.isdir(os.path.join(c, "ComfyUI-Installs")):
            return c
    raise SystemExit("找不到 Comfy-Desktop，请改 tools/_comfy_path.py 的 CANDIDATES")


def comfy_app():
    """ComfyUI 主目录（含 main.py / .venv）"""
    return os.path.join(comfy_root(), "ComfyUI-Installs", "ComfyUI", "ComfyUI")


def comfy_py():
    p = os.path.join(comfy_app(), ".venv", "Scripts", "python.exe")
    if not os.path.exists(p):
        raise SystemExit("找不到 ComfyUI 的 python: " + p)
    return p


def shared():
    """ComfyUI-Shared（input / output / models）"""
    return os.path.join(comfy_root(), "ComfyUI-Shared")
