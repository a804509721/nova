# -*- coding: utf-8 -*-
"""
H3 出片 · 异步派单（GPU 自动让位）
================================
解决的问题：本机 16G 显存只能装下「本地大模型」和「H3 出片」其中一个。
llama-server 空闲时虽然会 --sleep-idle-seconds 卸掉权重，但 nova 派单那一刻
它往往还醒着（刚生成完提示词），ComfyUI 一上来就抢不到卡，19.5G 模型全压内存，
内存打满、页面文件飙升、卡在 0/4 二十分钟。

做法：不在 nova 说话的时候开渲。
  1. 立刻返回，nova 这一轮说完话就结束
  2. 后台等 --delay 秒（默认 40），让 nova 把话说完、llama-server 睡下去
  3. 确认显存真的空出来了才起 ComfyUI，没空就继续等
  4. 渲染完调 ComfyUI 的 /free 把权重卸掉，显存还给 llama-server
  5. 结果写进 .h3queue/last.json，nova 下一轮直接读

用法：
    python h3_async.py go "文生视频（纯文字出片）" --prompt "..." [--delay 40]
    python h3_async.py result        # 看最近一条结果（没完成也能看进度）
    python h3_async.py list          # 列出最近的任务
"""
import os
import sys
import json
import time
import argparse
import subprocess
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
# 运行期数据（job.json 里有完整提示词）必须落在 workspace —— 那里被 .gitignore 忽略，
# 不能写进仓库目录；换机器时用 NOVA_H3_QUEUE 指到别处也行。
_REPO = os.path.dirname(os.path.dirname(BASE))
QUEUE = os.environ.get("NOVA_H3_QUEUE") or os.path.join(_REPO, "workspace", ".h3queue")
COMFY_URL = "http://127.0.0.1:8188"
NEED_FREE_MIB = 11000        # ComfyUI 至少要这么多空闲显存才开渲
MAX_WAIT_FREE = 180          # 等显存最多等这么久
RENDER_TIMEOUT = 2400        # 单条渲染硬超时（40 分钟）

DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000


# ------------------------------------------------------------------ 工具
def _http(path, payload=None, timeout=30):
    url = COMFY_URL + path
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else {}


def vram_free_mib():
    """读 nvidia-smi 的空闲显存。读不到返回 -1（调用方按"够用"处理）。"""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10)
        return int(out.stdout.strip().splitlines()[0])
    except Exception:
        return -1


def _job_dir(job_id):
    d = os.path.join(QUEUE, job_id)
    os.makedirs(d, exist_ok=True)
    return d


def _write(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


# ------------------------------------------------------------------ 后台执行
def _worker(job_dir, workflow, prompt_text, sets, img, delay):
    import h3_run

    meta_path = os.path.join(job_dir, "job.json")
    meta = _read(meta_path) or {}
    meta["state"] = "waiting"
    _write(meta_path, meta)

    # 1) 等 nova 把这一轮话说完、llama-server 睡下去
    time.sleep(max(0, delay))

    # 2) 等显存真的空出来。llama-server 的 sleep 是 30s 一次判定，
    #    刚说完话可能还在醒着，这里等到够用为止。
    t0 = time.time()
    while True:
        free = vram_free_mib()
        meta["free_mib"] = free
        if free < 0 or free >= NEED_FREE_MIB:
            break
        if time.time() - t0 > MAX_WAIT_FREE:
            meta["state"] = "error"
            meta["error"] = ("等了 %ds 显存还是只有 %d MiB（需要 %d）。"
                             "可能是本地模型正在被使用，或者别的进程占着卡。"
                             % (MAX_WAIT_FREE, free, NEED_FREE_MIB))
            _write(meta_path, meta)
            return
        time.sleep(5)

    # 3) 起 ComfyUI 并提交
    meta["state"] = "submitting"
    _write(meta_path, meta)
    try:
        wf_path = h3_run.find_workflow(workflow)
    except SystemExit as e:
        meta["state"] = "error"
        meta["error"] = "找不到工作流 %s: %s" % (workflow, e)
        _write(meta_path, meta)
        return

    try:
        pid = h3_run.submit(wf_path, prompt_text=prompt_text, sets=sets,
                            img=img, quiet=True)
    except SystemExit as e:
        meta["state"] = "error"
        meta["error"] = "提交失败: %s" % e
        _write(meta_path, meta)
        return
    except Exception as e:
        meta["state"] = "error"
        meta["error"] = "提交异常: %r" % (e,)
        _write(meta_path, meta)
        return

    if not pid:
        meta["state"] = "error"
        meta["error"] = "ComfyUI 没返回 prompt_id（服务没起来？）"
        _write(meta_path, meta)
        return

    meta["prompt_id"] = pid
    meta["state"] = "rendering"
    _write(meta_path, meta)

    # 4) 轮询到出片
    t0 = time.time()
    while time.time() - t0 < RENDER_TIMEOUT:
        time.sleep(10)
        try:
            q = _http("/queue", timeout=15)
            running = len(q.get("queue_running") or [])
            pending = len(q.get("queue_pending") or [])
        except Exception:
            continue        # 渲染中 HTTP 偶尔不响应，下一轮再问
        if running == 0 and pending == 0:
            break

    # 5) 取结果
    try:
        h = _http("/history/" + pid, timeout=30)
        entry = h.get(pid) or {}
        outs = []
        for node_out in (entry.get("outputs") or {}).values():
            for v in (node_out.get("images") or []):
                if v.get("filename", "").lower().endswith((".mp4", ".webm", ".gif")):
                    outs.append(v)
            for v in (node_out.get("gifs") or []):
                outs.append(v)
            for v in (node_out.get("videos") or []):
                outs.append(v)
        status = (entry.get("status") or {}).get("status_str")
        meta["status"] = status
        meta["elapsed"] = round(time.time() - t0, 1)
        if outs:
            o = outs[0]
            sub = o.get("subfolder") or ""
            import h3_run as _hr
            meta["video"] = os.path.join(_hr.COMFY_DIR, "output", sub, o["filename"])
            meta["filename"] = o["filename"]
        meta["state"] = "done" if (status == "success" and outs) else "error"
        if meta["state"] == "error":
            meta["error"] = "渲染结束但没拿到视频（status=%s）" % status
    except Exception as e:
        meta["state"] = "error"
        meta["error"] = "取结果失败: %r" % (e,)

    # 6) 把显存还给本地模型：让 ComfyUI 卸掉权重（进程留着，下次快）
    try:
        _http("/free", {"unload_models": True, "free_memory": True}, timeout=20)
        meta["freed"] = True
    except Exception as e:
        meta["freed"] = False
        meta["free_error"] = repr(e)

    _write(meta_path, meta)


def cmd_go(a):
    os.makedirs(QUEUE, exist_ok=True)
    job_id = time.strftime("%Y%m%d-%H%M%S")
    job_dir = _job_dir(job_id)
    sets = list(a.set or [])

    meta = {
        "id": job_id,
        "workflow": a.workflow,
        "prompt": a.prompt,
        "sets": sets,
        "img": a.img,
        "delay": a.delay,
        "state": "queued",
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "vram_free_mib": vram_free_mib(),
    }
    _write(os.path.join(job_dir, "job.json"), meta)
    _write(os.path.join(QUEUE, "last.json"), meta)

    print("[..] 已派单 job=%s" % job_id)
    print("     工作流：%s" % a.workflow)
    print("     现在显存空闲 %d MiB" % meta["vram_free_mib"])
    print("     先等 %d 秒让本地模型把显存让出来，然后开渲，全程约 4~5 分钟，"
          "跑完直接出结果" % a.delay)
    sys.stdout.flush()

    # 阻塞式跑完：nova 这一轮不再生成 token，llama-server 正好睡下去，
    # 和 ComfyUI 天然错开，不需要任何并发控制。
    _worker(job_dir, a.workflow, a.prompt or "", sets, a.img, a.delay)

    live = _read(os.path.join(job_dir, "job.json")) or {}
    if live.get("state") == "done":
        print("[done] 出片完成，耗时 %ss" % live.get("elapsed"))
        print("       视频：%s" % live.get("video"))
    else:
        print("[err] %s" % (live.get("error") or "未知错误"))
        print("       详情：%s" % os.path.join(job_dir, "job.json"))


def cmd_run(job_dir, workflow, prompt_text, sets_json, img, delay):
    sets = json.loads(sets_json) if sets_json else []
    _worker(job_dir, workflow, prompt_text, sets, img or None, int(delay))


def cmd_result(_a):
    meta = _read(os.path.join(QUEUE, "last.json"))
    if not meta:
        print("还没有任何出片任务")
        return
    # 读最新的实时状态
    jd = os.path.join(QUEUE, meta["id"])
    live = _read(os.path.join(jd, "job.json"))
    if live:
        meta = live
    state = meta.get("state")
    print("任务 %s  状态 %s" % (meta.get("id"), state))
    print("工作流：%s" % meta.get("workflow"))
    if meta.get("prompt"):
        print("提示词：%s" % meta["prompt"][:100])
    if state == "done":
        print("视频：%s" % meta.get("video"))
        print("耗时：%ss" % meta.get("elapsed"))
    elif state == "error":
        print("错误：%s" % meta.get("error"))
    else:
        print("显存空闲 %s MiB，prompt_id=%s" % (meta.get("free_mib"), meta.get("prompt_id")))
        print("还在跑，等一会儿再查")


def cmd_list(_a):
    if not os.path.isdir(QUEUE):
        print("还没有任务")
        return
    for d in sorted(os.listdir(QUEUE), reverse=True)[:10]:
        p = os.path.join(QUEUE, d, "job.json")
        m = _read(p)
        if not m:
            continue
        print("%s  %-10s %s" % (m.get("id"), m.get("state"), (m.get("prompt") or "")[:40]))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    g = sub.add_parser("go", help="派单（立刻返回）")
    g.add_argument("workflow")
    g.add_argument("--prompt")
    g.add_argument("--set", action="append")
    g.add_argument("--img")
    g.add_argument("--delay", type=int, default=40,
                   help="延迟多少秒再开渲，给本地模型留出睡下去的时间（默认 40）")
    g.set_defaults(func=cmd_go)

    r = sub.add_parser("result", help="看最近一条结果")
    r.set_defaults(func=cmd_result)

    l = sub.add_parser("list", help="列出最近任务")
    l.set_defaults(func=cmd_list)

    if len(sys.argv) > 1 and sys.argv[1] == "_run":
        cmd_run(*sys.argv[2:8])
        return

    a = ap.parse_args()
    a.func(a)


if __name__ == "__main__":
    main()
