# -*- coding: utf-8 -*-
"""新角色全套动作 —— 夜间无人值守流水线

流程（每个动作）：
  8/6 张全身关键帧（Qwen-Image-Edit 2511，参考图锁人）
  -> 抠白底 -> 脚底线对齐/脚部重心居中 -> 交叉淡入 -> 透明 WebP 486px
全部跑完：生成 idle / rig_master -> 写报告 -> git commit(+push) -> 关机

日志：D:\\nova\\designs\\dance-kf\\night.log   状态：...\\night_status.json
"""
import json
import os
import subprocess
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from newchar_poses import ACTS, BASE, NEG, REF, WORK, OUTDIR
from tool_paths import REPO_ROOT

PY = sys.executable
HERE = os.path.dirname(os.path.abspath(__file__))
COMFY_TOOL = os.path.join(HERE, "comfy_char.py")
COMPOSE_TOOL = os.path.join(HERE, "mk_dance_webp.py")
NOVA = str(REPO_ROOT)
LOG = os.path.join(WORK, "night.log")
STATUS = os.path.join(WORK, "night_status.json")
STEP_DANCE = 20
STEP_GESTURE = 16
HEIGHT = 486
QUALITY = 78

DANCES = {"molu", "lanqiji", "pipa", "shanshen", "langzi", "gouxiong", "yaotou",
          "kemusan", "haicao", "dingding"}
DONE = {}


def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")


def comfy_alive():
    try:
        with urllib.request.urlopen("http://127.0.0.1:8188/system_stats", timeout=8) as r:
            return r.status == 200
    except Exception:
        return False


def wait_comfy(tries=30):
    for i in range(tries):
        if comfy_alive():
            return True
        log(f"  ComfyUI 不在线，等 60s 重试 ({i+1}/{tries})")
        time.sleep(60)
    return False


def gen_frame(act, idx, pose, seed, steps, tries=3):
    out = os.path.join(WORK, act)
    os.makedirs(out, exist_ok=True)
    dst = os.path.join(out, f"kf_{act}_p{idx}_{seed}.png")
    if os.path.exists(dst):
        log(f"  p{idx} 已存在，跳过")
        return dst
    for t in range(tries):
        if not comfy_alive():
            if not wait_comfy(10):
                log(f"  p{idx} ComfyUI 一直不在线")
                continue
        cmd = [PY, COMFY_TOOL, "--image", REF, "--prompt", BASE + pose,
               "--negative", NEG, "--prefix", f"kf_{act}_p{idx}",
               "--seed", str(seed), "--steps", str(steps), "--cfg", "4.0",
               "--out", out]
        r = subprocess.run(cmd, capture_output=True, text=True,
                           encoding="utf-8", errors="replace")
        got = None
        for line in (r.stdout or "").splitlines():
            if line.startswith("OK ") and "->" in line:
                got = line.split("->")[-1].strip()
        if got and os.path.exists(got):
            # 统一改名，方便后面按 pN 找
            if os.path.abspath(got) != os.path.abspath(dst):
                os.replace(got, dst)
            log(f"  p{idx} OK")
            return dst
        log(f"  p{idx} 第{t+1}次失败：{(r.stdout or '')[-300:]} {(r.stderr or '')[-200:]}")
        if not wait_comfy(5):
            time.sleep(120)
    return None


def compose(act, n, keys):
    dst = os.path.join(OUTDIR, act + ".webp")
    cmd = [PY, COMPOSE_TOOL, "--src", os.path.join(WORK, act),
           "--keys", *keys, "--out", dst, "--height", str(HEIGHT),
           "--hold", "5", "--fade", "1", "--quality", str(QUALITY),
           "--report", os.path.join(WORK, act + "_sheet.png")]
    r = subprocess.run(cmd, capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    if os.path.exists(dst):
        log(f"  compose OK {os.path.getsize(dst)//1024}KB")
        return True
    log(f"  compose FAILED {(r.stdout or '')[-400:]} {(r.stderr or '')[-300:]}")
    return False


def build_static():
    """idle（首屏静态）和 rig_master（形变层底图）都用定稿立绘"""
    from PIL import Image
    sys.path.insert(0, HERE)
    from mk_dance_webp import to_rgba
    img, box = to_rgba(REF)
    fig = img.crop(box)
    os.makedirs(OUTDIR, exist_ok=True)
    # idle：和旧素材同高 486
    w = round(fig.width * HEIGHT / fig.height)
    fig.resize((w, HEIGHT), Image.LANCZOS).save(
        os.path.join(OUTDIR, "idle.webp"), quality=86, method=6)
    # rig_master：768x1024，透明底
    fig.resize((768, round(fig.height * 768 / fig.width)), Image.LANCZOS).save(
        os.path.join(OUTDIR, "rig_master.webp"), quality=88, method=6)
    log("static idle/rig_master OK")


def git_exe():
    """计划任务里的 PATH 不含 git，得自己找。"""
    import shutil
    cands = [
        shutil.which("git"),
        r"D:\workbuddy\resources\vendor\PortableGit\mingw64\bin\git.exe",
        r"C:\Program Files\Git\cmd\git.exe",
        r"C:\Program Files (x86)\Git\cmd\git.exe",
    ]
    for c in cands:
        if c and os.path.exists(c):
            return c
    return "git"


def git_commit():
    git = git_exe()

    def run(args, timeout=180):
        r = subprocess.run([git] + args, cwd=NOVA, capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout)
        return r.returncode, (r.stdout or "") + (r.stderr or "")

    run(["add", "-A", "--", "apps/shell/web", "tools"])
    code, out = run(["commit", "-m",
                     "助手新角色（灰运动服）全套 24 个动作素材\n\n"
                     "- tools/newchar_poses.py 24 个动作的关键帧脚本（15 手势 + 9 舞蹈）\n"
                     "- tools/gen_kf.py / mk_dance_webp.py 关键帧→透明WebP（交叉淡入）\n"
                     "- tools/night_run.py 无人值守流水线 + comfy_watchdog.ps1 看门狗\n"
                     "- assets/assistant/gray/ 新角色全套动作 + idle + rig_master\n"
                     "- assistant.js: 新增 kemusan；角色可切换（白发科幻 <-> 灰运动服）"])
    log(f"git commit: {out.strip()[:400]}")
    code, out = run(["push", "origin", "dev"], timeout=180)
    log(f"git push: rc={code} {out.strip()[:400]}")
    return code == 0


DEPLOY_HOST = "ubuntu@124.222.124.234"
DEPLOY_DIR = "/home/ubuntu/nova"


def deploy_online():
    """线上更新：服务器拉 dev → 需要时装依赖 → 重启 nova.service → 健康检查。"""
    remote = (
        "set -e; "
        f"cd {DEPLOY_DIR}; "
        "before=$(git rev-parse HEAD); "
        "git fetch -q origin dev; git reset -q --hard origin/dev; "
        "after=$(git rev-parse HEAD); echo \"HEAD $before -> $after\"; "
        "if git diff --name-only $before $after | grep -qE '^package\\.json$'; then "
        "  echo 'package.json 变更，npm install'; "
        "  npm install --no-fund --no-audit >/dev/null 2>&1 || echo 'npm install 失败'; "
        "fi; "
        "sudo -n systemctl restart nova; "
        "code=000; "
        "for i in 1 2 3 4 5 6; do "
        "  sleep 4; "
        "  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:53888/ || true); "
        "  if [ \"$code\" = \"200\" ]; then echo \"ONLINE OK head=$after\"; exit 0; fi; "
        "done; "
        "echo \"ONLINE FAIL last=$code\"; exit 3"
    )
    log("线上更新：开始")
    try:
        r = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
             "-o", "StrictHostKeyChecking=no", DEPLOY_HOST, remote],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=420)
        out = ((r.stdout or "") + (r.stderr or "")).strip()
        log(f"线上更新 rc={r.returncode} {out[-600:]}")
        return r.returncode == 0 and "ONLINE OK" in out
    except Exception as e:
        log(f"线上更新异常: {e}")
        return False


def keep_awake():
    """整夜跑，别让机器睡过去。进程退出后标志自动失效。"""
    try:
        import ctypes
        ES_CONTINUOUS = 0x80000000
        ES_SYSTEM_REQUIRED = 0x00000001
        ctypes.windll.kernel32.SetThreadExecutionState(
            ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
    except Exception as e:
        log(f"防休眠设置失败: {e}")


def main():
    os.makedirs(WORK, exist_ok=True)
    os.makedirs(OUTDIR, exist_ok=True)
    keep_awake()
    t0 = time.time()
    log("=" * 60)
    log(f"夜间任务开始，待跑 {len(ACTS)} 个动作")
    if not wait_comfy(40):
        log("ComfyUI 一直不在线，放弃")
        return 1

    ok, fail = [], []
    for act, (n, poses, seed0) in ACTS.items():
        if os.path.exists(os.path.join(OUTDIR, act + ".webp")):
            log(f"[skip] {act} 已有素材")
            ok.append(act)
            continue
        steps = STEP_DANCE if act in DANCES else STEP_GESTURE
        log(f"[{act}] {n} 帧 steps={steps}")
        keys = []
        got_all = True
        for i, pose in enumerate(poses, 1):
            keys.append(f"p{i}")
            got = gen_frame(act, i, pose, seed0 + i, steps)
            if not got:
                got_all = False
                break
        if not got_all:
            fail.append(act)
            log(f"[{act}] 有帧失败，跳过合成")
            continue
        if compose(act, n, keys):
            ok.append(act)
        else:
            fail.append(act)
        el = time.time() - t0
        log(f"[{act}] 累计 {el/3600:.2f}h，完成 {len(ok)} 失败 {len(fail)}")

    try:
        build_static()
    except Exception as e:
        log(f"static 失败: {e}")

    status = {"finished": time.strftime("%Y-%m-%d %H:%M:%S"),
              "ok": ok, "fail": fail,
              "hours": round((time.time() - t0) / 3600, 2),
              "missing": [a for a in ACTS if a not in ok]}
    with open(STATUS, "w", encoding="utf-8") as f:
        json.dump(status, f, ensure_ascii=False, indent=1)
    log("STATUS " + json.dumps(status, ensure_ascii=False))

    pushed = False
    try:
        pushed = git_commit()
    except Exception as e:
        log(f"git 失败: {e}")

    if pushed:
        try:
            ok_online = deploy_online()
        except Exception as e:
            log(f"线上更新异常: {e}")
            ok_online = False
    else:
        log("push 没成功，跳过线上更新（服务器拉不到新代码）")
        ok_online = False

    log(f"全部结束，用时 {(time.time()-t0)/3600:.2f}h  线上={ok_online}")
    if fail:
        log(f"有失败项 {fail}，已生成的部分已提交，仍按计划关机")
    log("准备关机")
    subprocess.run(["shutdown", "/s", "/t", "180",
                    "/c", "nova 夜间素材任务完成，自动关机"], shell=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
