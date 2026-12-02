# -*- coding: utf-8 -*-
"""批量出关键帧：按 POSES 逐个提交给 ComfyUI（串行，避免爆显存）。

用法：
  python gen_kf.py kemusan            # 出全部
  python gen_kf.py kemusan p1 p3      # 只补某几帧
"""
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dance_kf import POSES, REF, OUT, NEG, prompt_of

PY = r"D:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\.venv\Scripts\python.exe"
TOOL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "comfy_char.py")


def main():
    name = sys.argv[1] if len(sys.argv) > 1 else "kemusan"
    want = set(sys.argv[2:])
    os.makedirs(OUT, exist_ok=True)
    t_all = time.time()
    for key, text, seed in POSES:
        if want and key not in want:
            continue
        dst = os.path.join(OUT, f"{key}.png")
        if os.path.exists(dst) and not want:
            print(f"skip {key} (exists)")
            continue
        print(f"\n=== {key} seed={seed} ===", flush=True)
        cmd = [PY, TOOL, "--image", REF, "--prompt", prompt_of(text),
               "--negative", NEG, "--prefix", f"kf_{name}_{key}",
               "--seed", str(seed), "--steps", "22", "--cfg", "4.0", "--out", OUT]
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                           errors="replace")
        print(r.stdout[-1200:])
        if r.returncode != 0:
            print("STDERR:", r.stderr[-800:])
    print(f"\nDONE {int(time.time()-t_all)}s -> {OUT}")


if __name__ == "__main__":
    main()
