#!/usr/bin/env python
"""身份块直出（给外壳用）：SOUL.md / USER.md 的**唯一**读入口。

为什么要有它
------------
身份逻辑曾经在 Node（apps/shell/src/memory-files.js）和 Python
（kernel/nova_kernel/core/identity.py）各写了一遍：预算 2048、行边界截断、
拼接格式……同一套规则两份实现。后果不是报错，是**两个我说两种话**——
纯对话路径注入的是「【你是谁】（SOUL.md，来自 x/.nova/SOUL.md）…」，
agent 路径注入的是「## Who You Are (SOUL.md)…」，同一个文件两种措辞。

现在规矩是：**解析只在 Python 一处（identity.py）**，Node 只写不解析。
外壳要身份块时调这个脚本，拿 JSON 走。谁想改格式，改 identity.py 一处，
两条路径同时变。

用法
----
    <python> scripts/identity-block.py --workspace DIR [--home DIR] [--budget N]

输出（stdout，UTF-8，不换行）
----
    {"ok":true,"block":"…","sha256":"…",
     "soul":{"source":"…","truncated":false,"bytes":12,"sha256":"…"},
     "user":{…}}

为什么要 sha256：客户端前缀缓存与"人格变更可见"都靠它——块没变就该命中，
块变了要能说出来是哪一份文件变的（P0.3 的稳定前缀指纹）。

零依赖：identity.py 只用标准库，所以这里用 importlib 直加载它，
不走 `import nova_kernel` ——那会连带拉起 sklearn/tiktoken 那一串，
把一个 20ms 的读数变成 1s 级。
"""
import argparse
import hashlib
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
IDENTITY_PY = os.path.join(ROOT, "kernel", "nova_kernel", "core", "identity.py")


def _load_identity_module():
    spec = importlib.util.spec_from_file_location("nova_identity", IDENTITY_PY)
    if spec is None or spec.loader is None:
        raise RuntimeError("找不到 identity.py: %s" % IDENTITY_PY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _entry_info(entry):
    entry = entry or {}
    text = entry.get("text") or ""
    return {
        "source": entry.get("source") or "",
        "truncated": bool(entry.get("truncated")),
        "bytes": len(text),
        "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest() if text else "",
    }


def build_payload(workspace="", home="", budget=0):
    ident = _load_identity_module()
    kwargs = {}
    if workspace:
        kwargs["workspace"] = workspace
    if home:
        kwargs["home"] = home
    if budget:
        kwargs["budget"] = int(budget)
    data = ident.load_identity(**kwargs)
    block = ident.format_block(data)
    return {
        "ok": True,
        "block": block,
        "sha256": hashlib.sha256(block.encode("utf-8")).hexdigest(),
        "soul": _entry_info(data.get("soul")),
        "user": _entry_info(data.get("user")),
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="输出 SOUL.md/USER.md 注入块（JSON）")
    ap.add_argument("--workspace", default="", help="项目根；决定 .nova/ 覆盖哪个全局目录")
    ap.add_argument("--home", default="", help="用户主目录（默认 $HOME）")
    ap.add_argument("--budget", type=int, default=0, help="单份文件注入预算（默认 identity.py 的 2048）")
    args = ap.parse_args(argv)

    try:
        payload = build_payload(args.workspace, args.home, args.budget)
    except Exception as e:  # noqa: BLE001 - 身份坏了不能拦住对话，如实报错给调用方
        payload = {"ok": False, "error": "%s: %s" % (type(e).__name__, e), "block": "", "sha256": ""}

    # 显式写 UTF-8 字节：Windows 控制台默认 cp936，中文 SOUL.md 会直接炸
    sys.stdout.buffer.write(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()