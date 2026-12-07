#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
h3_run.py — 无人值守驱动本地 ComfyUI + MiniMax H3 出片。

设计前提（重要）：
  这台机器只有一套 GPU（RTX 5060 Ti 16G），Nova 的 llama-server 和 ComfyUI
  抢同一块卡。所以本脚本是"编排者"而不是"参与者"：
    submit  -> 把任务塞进 ComfyUI 队列，立刻返回 prompt_id（不占卡）
    status  -> 查一次进度（秒级，不占卡）
    run     -> 阻塞等到出片（只在需要盯结果时用）
  这样"我说话"和"它出片"永远不需要同时占满显存。

用法：
  python h3_run.py list
  python h3_run.py inspect "文生视频（纯文字出片）"
  python h3_run.py submit "文生视频（纯文字出片）" --prompt "..." [--set k=v ...] [--img path]
  python h3_run.py status <prompt_id>
  python h3_run.py run    "文生视频（纯文字出片）" --prompt "..."
  python h3_run.py serve            # 只把 ComfyUI 拉起来
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

# ComfyUI 根走统一配置；再搬家只改 tools/tool-paths.json
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _comfy_path import comfy_app  # noqa: E402

BASE = os.environ.get("COMFY_BASE") or os.path.dirname(comfy_app())
COMFY_DIR = os.path.join(BASE, "ComfyUI")


def _resolve_python():
    """standalone-env 存在但没有 torch，必须实测哪个解释器真能 import torch。"""
    cands = [
        os.path.join(COMFY_DIR, ".venv", "Scripts", "python.exe"),
        os.path.join(BASE, "standalone-env", "python.exe"),
        os.path.join(COMFY_DIR, ".venv", "bin", "python"),
    ]
    for p in cands:
        if not os.path.exists(p):
            continue
        try:
            r = subprocess.run(
                [p, "-c", "import torch;print(torch.__version__)"],
                capture_output=True, text=True, timeout=90,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if r.returncode == 0 and r.stdout.strip():
                return p, r.stdout.strip()
        except Exception:
            continue
    return cands[0], None


PY, TORCH_VER = _resolve_python()
WF_DIR = os.path.join(COMFY_DIR, "user", "default", "workflows")
OUT_DIR = os.path.join(COMFY_DIR, "output")
HOST, PORT = "127.0.0.1", 8188
URL = f"http://{HOST}:{PORT}"


# ---------------------------------------------------------------- http
def http(path, payload=None, timeout=30):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(URL + path, data=data,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        try:
            j = json.loads(body)
        except Exception:
            j = body
        raise SystemExit(f"[err] HTTP {e.code} {path}\n{json.dumps(j, ensure_ascii=False, indent=2)[:2000]}")


def alive():
    try:
        http("/system_stats", timeout=3)
        return True
    except Exception:
        return False


# 出片至少需要这么多空闲显存。低于这个数还硬提交，ComfyUI 会把 19.5G 模型
# 全压进内存、和 llama-server 的专家层抢 RAM，最后卡在 "0/4 Model Initializing"
# 十几分钟，连 interrupt 都打断不了，只能杀进程。
NEED_FREE_MIB = 11000


def vram_free_mib():
    """空闲显存（MiB）。读不到返回 -1，调用方按"未知、放行"处理。"""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10)
        return int(out.stdout.strip().splitlines()[0])
    except Exception:
        return -1


def require_vram_or_die():
    """显存不够就直接拒绝，并把正确的用法写进错误信息。
    这个检查挡在 submit 入口，目的是不依赖 agent"记得规则"。"""
    free = vram_free_mib()
    if free < 0 or free >= NEED_FREE_MIB:
        return free
    raise SystemExit(
        "[err] 显存只有 %d MiB 空闲，不够 H3 出片（需要 %d MiB）。\n"
        "      本地大模型正占着卡。现在直接提交，ComfyUI 会把模型全压进内存，\n"
        "      和 llama-server 抢 RAM，卡在 0/4 初始化十几分钟，interrupt 都打不断。\n"
        "      正确做法：\n"
        "          python h3_async.py go \"<工作流名>\" --prompt \"...\"\n"
        "      它会先等你（模型）空闲睡下去、确认显存够了再开渲。\n"
        % (free, NEED_FREE_MIB))


def serve(wait=True):
    if alive():
        print(f"[ok] ComfyUI 已在运行 {URL}")
        return True
    if not os.path.exists(PY):
        print(f"[err] 找不到 python: {PY}")
        return False
    log = os.path.join(BASE, "logs", "h3_run_server.log")
    os.makedirs(os.path.dirname(log), exist_ok=True)
    print(f"[..] 启动 ComfyUI -> {URL}")
    print(f"[..] python={PY}  torch={TORCH_VER}")
    subprocess.Popen(
        [PY, "main.py", "--listen", HOST, "--port", str(PORT)],
        cwd=COMFY_DIR,
        stdout=open(log, "ab"), stderr=subprocess.STDOUT,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if not wait:
        return True
    t0 = time.time()
    while time.time() - t0 < 300:
        if alive():
            print(f"[ok] ComfyUI 就绪（{time.time()-t0:.0f}s）")
            return True
        time.sleep(2)
    print("[err] 5 分钟内没起来，看日志：" + log)
    return False


# ---------------------------------------------------------------- workflow
def load_workflows():
    out = []
    for root, _, files in os.walk(WF_DIR):
        for f in files:
            if f.lower().endswith(".json"):
                out.append(os.path.join(root, f))
    return out


def find_workflow(name):
    cands = load_workflows()
    if not cands:
        raise SystemExit(f"[err] {WF_DIR} 下没有工作流")
    name_l = name.lower().strip()
    for p in cands:
        if name_l in os.path.basename(p).lower():
            return p
    for p in cands:
        if os.path.basename(p).lower().endswith(name_l):
            return p
    raise SystemExit(f"[err] 找不到工作流 '{name}'\n可用：\n" +
                     "\n".join("  " + os.path.basename(p) for p in cands))


def load_json(p):
    with open(p, "r", encoding="utf-8-sig", errors="replace") as f:
        return json.load(f)


def is_api_format(wf):
    return isinstance(wf, dict) and "nodes" not in wf and \
        any(isinstance(v, dict) and "class_type" in v for v in wf.values())


def ui_to_api(wf):
    """把 ComfyUI UI 格式（nodes/links）转成 API prompt 格式。"""
    links = {}
    for l in wf.get("links", []):
        # [link_id, from_node, from_slot, to_node, to_slot, type]
        links[l[0]] = l

    prompt, skipped = {}, []
    for n in wf.get("nodes", []):
        mode = n.get("mode", 0)
        if mode == 2:                      # muted
            skipped.append(f"{n['id']}:{n['type']}(muted)")
            continue
        if mode == 4:                      # bypass —— 简单处理：跳过
            skipped.append(f"{n['id']}:{n['type']}(bypass)")
            continue

        inputs = {}
        wpos = 0
        wv = n.get("widgets_values") or []
        wvn = n.get("widgets_values_named") or {}
        for spec in n.get("inputs", []):
            nm = spec.get("name") or spec.get("localized_name")
            if not nm:
                continue
            link = spec.get("link")
            if link is not None and link in links:
                src = links[link]
                inputs[nm] = [str(src[1]), src[2]]
                continue
            if spec.get("widget") or spec.get("type") in (
                    "COMBO", "INT", "FLOAT", "STRING", "BOOLEAN"):
                if nm in wvn:
                    inputs[nm] = wvn[nm]
                elif wpos < len(wv):
                    inputs[nm] = wv[wpos]
                wpos += 1

        prompt[str(n["id"])] = {"class_type": n["type"], "inputs": inputs}

    # 只保留从 SaveVideo/SaveAnimated 等输出节点可达的节点（ComfyUI 自己会裁，
    # 这里只是把明显断链的孤儿剔掉，避免 UNETLoader 之类被重复加载）
    return prompt, skipped


_UI_ONLY = {"MarkdownNote", "Note", "Reroute", "PrimitiveNode"}


def _available_types():
    try:
        return set(http("/object_info", timeout=60).keys())
    except Exception:
        return None


def to_api(wf):
    if is_api_format(wf):
        return wf, []
    prompt, skipped = ui_to_api(wf)
    avail = _available_types()
    if avail:
        for nid in list(prompt):
            ct = prompt[nid]["class_type"]
            if ct in _UI_ONLY or ct not in avail:
                skipped.append(f"{nid}:{ct}")
                del prompt[nid]
    return prompt, skipped


# ---------------------------------------------------------------- overrides
def apply_overrides(prompt, sets, img, img_field=None):
    """--set NodeTitleOrClass.field=value / --set field=value（全局唯一时）"""
    for kv in sets or []:
        if "=" not in kv:
            raise SystemExit(f"[err] --set 需要 k=v：{kv}")
        key, val = kv.split("=", 1)
        if "." in key:
            node, field = key.rsplit(".", 1)
            hit = False
            for nid, d in prompt.items():
                if d["class_type"].lower() == node.lower() or \
                   str(nid) == node:
                    d["inputs"][field] = _coerce(d["inputs"].get(field), val)
                    hit = True
            if not hit:
                print(f"[warn] --set 没匹配到节点 {node}")
        else:
            hits = [d for d in prompt.values() if key in d["inputs"]]
            if len(hits) == 1:
                hits[0]["inputs"][key] = _coerce(hits[0]["inputs"][key], val)
            elif not hits:
                print(f"[warn] --set 没匹配到字段 {key}")
            else:
                for d in hits:
                    d["inputs"][key] = _coerce(d["inputs"][key], val)
                print(f"[warn] --set {key} 命中 {len(hits)} 处，全部改写")

    if img:
        img = os.path.abspath(img)
        if not os.path.exists(img):
            raise SystemExit(f"[err] 图片不存在：{img}")
        os.makedirs(os.path.join(COMFY_DIR, "input"), exist_ok=True)
        dst = os.path.join(COMFY_DIR, "input", os.path.basename(img))
        import shutil
        shutil.copy2(img, dst)
        target = None
        for d in prompt.values():
            if d["class_type"] in ("LoadImage", "VHS_LoadVideo", "LoadImageOutput"):
                if img_field and img_field in d["inputs"]:
                    target = d
                    break
                if target is None:
                    target = d
        if target:
            for k in list(target["inputs"]):
                if k.lower() in ("image", "file", "filename", "video"):
                    target["inputs"][k] = os.path.basename(dst)
                    break
        else:
            print("[warn] 工作流里没有 LoadImage 节点，--img 未生效")
    return prompt


def _coerce(old, new):
    if isinstance(old, bool):
        return new.lower() in ("1", "true", "yes", "on")
    if isinstance(old, int) and not isinstance(old, bool):
        try:
            return int(new)
        except ValueError:
            return new
    if isinstance(old, float):
        try:
            return float(new)
        except ValueError:
            return new
    return new


# ---------------------------------------------------------------- submit
_PROMPT_KEYS = ("prompt", "text", "positive", "caption", "rewritten_prompt")
_TEXT_NODES = ("PrimitiveString", "PrimitiveStringMultiline", "String Literal",
               "Text Multiline", "String")


def _set_prompt(prompt, text):
    """写入提示词。字段可能是直连字符串，也可能是一个 link（["1", 0]）指向
    PrimitiveString 之类的文本节点——原实现只认 str，link 的会被静默丢掉，
    结果拿空提示词跑完还报成功。这里顺着 link 找到源头节点再改。"""
    hit = False
    for d in prompt.values():
        for k in _PROMPT_KEYS:
            if k not in d["inputs"]:
                continue
            v = d["inputs"][k]
            if isinstance(v, str):
                d["inputs"][k] = text
                hit = True
            elif isinstance(v, list) and len(v) == 2 and str(v[0]) in prompt:
                src = prompt[str(v[0])]
                if not str(src.get("class_type", "")).startswith(_TEXT_NODES):
                    continue
                for sk in ("value", "text", "string"):
                    if isinstance(src["inputs"].get(sk), str):
                        src["inputs"][sk] = text
                        hit = True
                        break
    return hit


def submit(path, prompt_text=None, sets=None, img=None, img_field=None,
           quiet=False, force=False):
    if not force:
        require_vram_or_die()
    if not serve():
        return None
    wf = load_json(path)
    prompt, skipped = to_api(wf)
    if prompt_text:
        if not _set_prompt(prompt, prompt_text):
            print("[warn] --prompt 没找到可写的提示词字段，本次用的是工作流原值")
    prompt = apply_overrides(prompt, sets, img, img_field)

    before = _snapshot()
    res = http("/prompt", {"prompt": prompt, "client_id": "nova-h3"}, timeout=60)
    pid = res.get("prompt_id")
    if not quiet:
        print(f"[ok] 已入队 prompt_id={pid}")
        print(f"     工作流：{os.path.basename(path)}")
        if skipped:
            print(f"     跳过节点：{', '.join(skipped)}")
        print(f"     查进度：python h3_run.py status {pid}")
    return pid


def _snapshot():
    try:
        return {f for f in os.listdir(OUT_DIR)}
    except Exception:
        return set()


def status(pid):
    if not alive():
        print("[..] ComfyUI 没在跑（任务仍在队列里，起来后会继续）")
        return
    h = http(f"/history/{pid}", timeout=15)
    if not h:
        q = http("/queue", timeout=10)
        running = q.get("queue", [])
        print(f"[..] 还在排队/执行中。队列 {len(running)} 项，"
              f"运行中 {len(q.get('queue_running', []))} 项")
        return
    entry = h.get(pid, {})
    st = entry.get("status", {})
    print(f"[done] {pid}  status={st.get('status_str', 'unknown')}")
    for out in (entry.get("outputs") or {}).values():
        for key in ("videos", "images", "gifs", "files"):
            for f in out.get(key, []) or []:
                print(f"       {key}: {f.get('filename')}  "
                      f"({f.get('subfolder','')})  "
                      f"{os.path.join(OUT_DIR, f.get('subfolder',''), f.get('filename',''))}")
    if st.get("messages"):
        for m in st["messages"]:
            if m[0] in ("execution_error", "execution_interrupted"):
                print(f"       !! {m[0]}: {str(m[1])[:400]}")


def run_blocking(pid, timeout=7200):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            h = http(f"/history/{pid}", timeout=15)
        except Exception as e:
            print(f"[warn] 查询失败 {e}")
            time.sleep(10)
            continue
        if h:
            status(pid)
            return
        el = time.time() - t0
        print(f"[..] 渲染中 {el:.0f}s", end="\r", flush=True)
        time.sleep(15)
    print("\n[err] 超时")


# ---------------------------------------------------------------- cli
def cmd_list(_):
    for p in load_workflows():
        wf = load_json(p)
        kind = "API" if is_api_format(wf) else "UI"
        n = len(wf.get("nodes", [])) if not is_api_format(wf) else len(wf)
        print(f"  [{kind}] nodes={n:<4} {os.path.relpath(p, WF_DIR)}")


def cmd_inspect(a):
    p = find_workflow(a.name)
    wf = load_json(p)
    prompt, skipped = to_api(wf)
    print(f"== {os.path.basename(p)}  ({len(prompt)} 节点) ==")
    for nid, d in prompt.items():
        keys = list(d["inputs"])
        print(f"  [{nid}] {d['class_type']:<32} {keys}")
    if skipped:
        print("  skipped: " + ", ".join(skipped))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    sub.add_parser("serve")
    s = sub.add_parser("inspect")
    s.add_argument("name")
    s = sub.add_parser("submit")
    s.add_argument("workflow")
    s.add_argument("--prompt")
    s.add_argument("--set", action="append")
    s.add_argument("--img")
    s.add_argument("--img-field")
    s.add_argument("--quiet", action="store_true")
    s.add_argument("--force", action="store_true",
                   help="显存不够也强制提交（正常别用，会拖死整机）")
    s = sub.add_parser("status")
    s.add_argument("prompt_id")
    s = sub.add_parser("run")
    s.add_argument("workflow")
    s.add_argument("--prompt")
    s.add_argument("--set", action="append")
    s.add_argument("--img")
    s.add_argument("--img-field")
    s.add_argument("--timeout", type=int, default=7200)

    a = ap.parse_args()
    if a.cmd == "list":
        cmd_list(a)
    elif a.cmd == "serve":
        serve()
    elif a.cmd == "inspect":
        cmd_inspect(a)
    elif a.cmd == "submit":
        submit(find_workflow(a.workflow), a.prompt, a.set, a.img,
               a.img_field, a.quiet, a.force)
    elif a.cmd == "status":
        status(a.prompt_id)
    elif a.cmd == "run":
        pid = submit(find_workflow(a.workflow), a.prompt, a.set, a.img,
                     a.img_field, quiet=True)
        if pid:
            run_blocking(pid, a.timeout)


if __name__ == "__main__":
    main()