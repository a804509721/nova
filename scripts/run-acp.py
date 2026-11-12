#!/usr/bin/env python
"""nova-acp 直跑入口：不依赖 venv 的 Scripts 垫片，用任意 Python >= 3.10 启动 ACP 服务器。

用法：
    <python> scripts/run-acp.py [--workspace DIR] [--log-level LEVEL]

为什么需要它（两个真实场景）：
  1. Windows 上 venv 的 nova-acp.exe 垫片在受限环境里可能被拒绝执行
     （exe 位于受限目录 → 整个进程被套上受限令牌），换成"可信解释器 + 本入口"
     即可绕开，同时保留 venv 里已装好的依赖；
  2. 外壳的 NOVA_ACP_BIN/NOVA_ACP_ARGS 支持非自执行入口（见 nova-kernel.adapter），
     本脚本就是官方提供的标准入口：`NOVA_ACP_ARGS=<repo>/scripts/run-acp.py`。

依赖解析：相对仓库根找 kernel/（源码）与 kernel/.venv 的 site-packages（依赖）。
site-packages 用 site.addsitedir 挂载而不是塞 PYTHONPATH——.pth 文件（pywin32 等
包依赖它把 win32/Pythonwin 目录加进 sys.path）只有在 addsitedir/site 目录下才会被处理。
"""
import glob
import os
import site
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
KERNEL = os.path.join(ROOT, "kernel")


def _site_packages():
    """venv 的 site-packages（Windows 与 POSIX 两种布局）。"""
    candidates = [
        os.path.join(KERNEL, ".venv", "Lib", "site-packages"),  # Windows
    ]
    candidates += glob.glob(os.path.join(KERNEL, ".venv", "lib", "python3.*", "site-packages"))  # POSIX
    for c in candidates:
        if os.path.isdir(c):
            return c
    return None


def main():
    sp = _site_packages()
    if sp:
        site.addsitedir(sp)  # 处理 .pth（pywin32 等）
    if KERNEL not in sys.path:
        sys.path.insert(0, KERNEL)  # nova_kernel 源码目录
    from nova_kernel.core.acp_server import main as acp_main

    acp_main()


if __name__ == "__main__":
    main()
