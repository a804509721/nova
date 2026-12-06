# -*- coding: utf-8 -*-
"""本地 ComfyUI 角色出图（Qwen-Image-Edit 2511 / 图生图改形象）

用法：
  python comfy_char.py --image ref.png --prompt "..." --prefix ch01 --seed 1001
  python comfy_char.py --prompt "..." --t2i --prefix t01        # 纯文生图（Qwen-Image 2.1）

设计要点（对照官方 image_qwen_image_edit_2511 模板）：
  UNETLoader -> ModelSamplingAuraFlow(3.1) -> CFGNorm(1.0)
  -> TextEncodeQwenImageEditPlus(image1=FluxKontextImageScale(ref)) 正/负各一
  -> FluxKontextMultiReferenceLatentMethod(index_timestep_zero)
  -> KSampler(latent=VAEEncode(ref)) -> VAEDecode -> SaveImage
"""
import argparse
import json
import os
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

COMFY = "http://127.0.0.1:8188"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _comfy_path import shared as _shared  # noqa: E402

INPUT_DIR = os.path.join(_shared(), "input")
OUTPUT_DIR = os.path.join(_shared(), "output")

UNET_EDIT = "qwen_image_edit_2511_fp8mixed.safetensors"
UNET_T2I = "qwen-image-2.1-UC-fp8.safetensors"
CLIP_NAME = "qwen_2.5_vl_7b_fp8_scaled.safetensors"
VAE_EDIT = "qwen_image_vae.safetensors"
VAE_T2I = "qwen_image_2.1_vae_bf16.safetensors"
LORA_SHEET = "Qwen21_CharacterSheet.safetensors"


def http_post(path, payload, timeout=120):
    req = urllib.request.Request(
        COMFY + path,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        print(f"[HTTP {e.code}] {body[:1500]}", flush=True)
        raise


def http_upload(filepath, timeout=120):
    """走 /upload/image 上传参考图，避免依赖服务端的 input 目录在哪。
    （Comfy-Desktop 会把 input 指到 ComfyUI-Shared\\input，直接拷贝文件会 Invalid image file）"""
    boundary = "----novaboundary" + uuid.uuid4().hex
    name = os.path.basename(filepath)
    with open(filepath, "rb") as f:
        data = f.read()
    body = b""
    body += f"--{boundary}\r\n".encode()
    body += f'Content-Disposition: form-data; name="image"; filename="{name}"\r\n'.encode()
    body += b"Content-Type: image/png\r\n\r\n"
    body += data + b"\r\n"
    body += f"--{boundary}\r\n".encode()
    body += b'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n'
    body += f"--{boundary}--\r\n".encode()
    req = urllib.request.Request(
        COMFY + "/upload/image", data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        j = json.loads(r.read().decode())
    sub = j.get("subfolder") or ""
    return (sub + "/" + j["name"]) if sub else j["name"]


def http_download(info, dst, timeout=180):
    q = urllib.parse.urlencode({
        "filename": info.get("filename"),
        "subfolder": info.get("subfolder", ""),
        "type": info.get("type", "output"),
    })
    with urllib.request.urlopen(f"{COMFY}/view?{q}", timeout=timeout) as r:
        blob = r.read()
    with open(dst, "wb") as f:
        f.write(blob)
    return dst


def http_get(path, timeout=60):
    with urllib.request.urlopen(COMFY + path, timeout=timeout) as r:
        raw = r.read()
    try:
        return json.loads(raw.decode())
    except Exception:
        return raw


def build_edit_wf(image_name, prompt, negative, seed, steps, cfg, image_name2=""):
    wf = {
        "1": {"class_type": "UNETLoader",
              "inputs": {"unet_name": UNET_EDIT, "weight_dtype": "default"}},
        "2": {"class_type": "ModelSamplingAuraFlow",
              "inputs": {"model": ["1", 0], "shift": 3.1}},
        "3": {"class_type": "CFGNorm",
              "inputs": {"model": ["2", 0], "strength": 1.0}},
        "4": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": CLIP_NAME, "type": "qwen_image", "device": "default"}},
        "5": {"class_type": "VAELoader", "inputs": {"vae_name": VAE_EDIT}},
        "6": {"class_type": "LoadImage", "inputs": {"image": image_name}},
        "7": {"class_type": "FluxKontextImageScale", "inputs": {"image": ["6", 0]}},
        "8": {"class_type": "TextEncodeQwenImageEditPlus",
              "inputs": {"clip": ["4", 0], "vae": ["5", 0], "image1": ["7", 0],
                         "prompt": prompt}},
        "9": {"class_type": "TextEncodeQwenImageEditPlus",
              "inputs": {"clip": ["4", 0], "vae": ["5", 0], "image1": ["7", 0],
                         "prompt": negative}},
        "10": {"class_type": "FluxKontextMultiReferenceLatentMethod",
               "inputs": {"conditioning": ["8", 0],
                          "reference_latents_method": "index_timestep_zero"}},
        "11": {"class_type": "FluxKontextMultiReferenceLatentMethod",
               "inputs": {"conditioning": ["9", 0],
                          "reference_latents_method": "index_timestep_zero"}},
        "12": {"class_type": "VAEEncode", "inputs": {"pixels": ["7", 0], "vae": ["5", 0]}},
        "13": {"class_type": "KSampler",
               "inputs": {"model": ["3", 0], "positive": ["10", 0], "negative": ["11", 0],
                          "latent_image": ["12", 0], "seed": seed, "steps": steps,
                          "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                          "denoise": 1.0}},
        "14": {"class_type": "VAEDecode", "inputs": {"samples": ["13", 0], "vae": ["5", 0]}},
        "15": {"class_type": "SaveImage", "inputs": {"images": ["14", 0], "filename_prefix": ""}},
    }
    if image_name2:
        wf["16"] = {"class_type": "LoadImage", "inputs": {"image": image_name2}}
        wf["17"] = {"class_type": "FluxKontextImageScale", "inputs": {"image": ["16", 0]}}
        wf["8"]["inputs"]["image2"] = ["17", 0]
        wf["9"]["inputs"]["image2"] = ["17", 0]
    return wf


def build_t2i_wf(prompt, negative, seed, steps, cfg, width, height, lora_strength):
    wf = {
        "1": {"class_type": "UNETLoader",
              "inputs": {"unet_name": UNET_T2I, "weight_dtype": "default"}},
        "2": {"class_type": "ModelSamplingAuraFlow",
              "inputs": {"model": ["1", 0], "shift": 3.1}},
        "3": {"class_type": "CFGNorm",
              "inputs": {"model": ["2", 0], "strength": 1.0}},
        "4": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": CLIP_NAME, "type": "qwen_image", "device": "default"}},
        "5": {"class_type": "VAELoader", "inputs": {"vae_name": VAE_T2I}},
        "6": {"class_type": "TextEncodeQwenImage21",
              "inputs": {"clip": ["4", 0], "prompt": prompt}},
        "7": {"class_type": "TextEncodeQwenImage21",
              "inputs": {"clip": ["4", 0], "prompt": negative}},
        "8": {"class_type": "EmptyLatentImage",
              "inputs": {"width": width, "height": height, "batch_size": 1}},
        "9": {"class_type": "KSampler",
              "inputs": {"model": ["3", 0], "positive": ["6", 0], "negative": ["7", 0],
                         "latent_image": ["8", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                         "denoise": 1.0}},
        "10": {"class_type": "VAEDecode", "inputs": {"samples": ["9", 0], "vae": ["5", 0]}},
        "11": {"class_type": "SaveImage", "inputs": {"images": ["10", 0], "filename_prefix": ""}},
    }
    if lora_strength > 0:
        wf["12"] = {"class_type": "LoraLoaderModelOnly",
                    "inputs": {"model": ["3", 0], "lora_name": LORA_SHEET,
                               "strength_model": lora_strength}}
        wf["9"]["inputs"]["model"] = ["12", 0]
    return wf


def wait(pid, timeout=1800, quiet=False):
    t0 = time.time()
    last = 0
    while time.time() - t0 < timeout:
        try:
            h = http_get("/history/" + pid)
        except urllib.error.HTTPError:
            h = {}
        if pid in h:
            st = h[pid].get("status", {})
            if st.get("completed") or st.get("status_str") == "success":
                files = []
                for o in h[pid].get("outputs", {}).values():
                    for f in o.get("images", []) + o.get("gifs", []):
                        files.append(f)          # 保留完整信息，后面用 /view 下载
                return files
            if st.get("status_str") == "error":
                return {"error": st}
        if not quiet and time.time() - last > 20:
            last = time.time()
            try:
                q = http_get("/queue")
                run = len(q.get("queue_running", []))
                pend = len(q.get("queue_pending", []))
            except Exception:
                run = pend = -1
            print(f"   ...{int(time.time()-t0)}s  running={run} pending={pend}", flush=True)
        time.sleep(3)
    return {"error": "timeout"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--image", default="", help="参考图（编辑模式）")
    ap.add_argument("--image2", default="", help="第二参考图（服装/鞋袜样式）")
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--negative", default="")
    ap.add_argument("--prefix", default="ch")
    ap.add_argument("--seed", type=int, default=1001)
    ap.add_argument("--steps", type=int, default=20)
    ap.add_argument("--cfg", type=float, default=4.0)
    ap.add_argument("--t2i", action="store_true", help="纯文生图模式")
    ap.add_argument("--width", type=int, default=832)
    ap.add_argument("--height", type=int, default=1216)
    ap.add_argument("--lora", type=float, default=0.0, help="角色设定图 LoRA 强度")
    ap.add_argument("--out", default=r"C:\Users\zhaoxg\WorkBuddy\2026-11-25-07-09-27\charcand\local")
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    neg = args.negative or (
        "背景出现房间、室内、家具、地板、窗户、深色背景、其他人物、阴影、文字、水印；"
        "半身像、特写、裁切、脚被裁掉、多余的手、多余的腿、三条腿、手变形")
    prefix = f"{args.prefix}_{args.seed}"

    if args.t2i:
        wf = build_t2i_wf(args.prompt, neg, args.seed, args.steps, args.cfg,
                          args.width, args.height, args.lora)
        mode = "t2i"
    else:
        if not args.image:
            print("编辑模式需要 --image")
            return 2
        src = args.image
        name = http_upload(src)
        name2 = ""
        if args.image2:
            name2 = http_upload(args.image2)
        wf = build_edit_wf(name, args.prompt, neg, args.seed, args.steps, args.cfg, name2)
        mode = f"edit({name}{'+' + name2 if name2 else ''})"

    wf["15" if not args.t2i else "11"]["inputs"]["filename_prefix"] = prefix
    print(f"[{mode}] seed={args.seed} steps={args.steps} cfg={args.cfg} prefix={prefix}", flush=True)

    t0 = time.time()
    res = http_post("/prompt", {"prompt": wf, "client_id": "nova_char"})
    pid = res.get("prompt_id")
    if not pid:
        print("提交失败:", json.dumps(res, ensure_ascii=False)[:800])
        return 1
    out = wait(pid)
    if isinstance(out, dict):
        print("失败:", json.dumps(out, ensure_ascii=False)[:800])
        return 1
    for f in out:
        # f 是 history 里的图片信息 dict；走 /view 下载，不依赖服务端 output 目录
        if isinstance(f, dict):
            dst = os.path.join(args.out, f.get("filename", "out.png"))
            http_download(f, dst)
            print(f"OK {int(time.time()-t0)}s -> {dst}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
