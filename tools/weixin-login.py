#!/usr/bin/env python3
"""微信（个人号）扫码登录 —— 走腾讯 iLink Bot API，不是逆向、不改客户端。

协议来自 hermes 的 `plugins/platforms/weixin/adapter.py`（腾讯自家端点）：
    GET  ilink/bot/get_bot_qrcode?bot_type=3   → {qrcode, qrcode_img_content}
    GET  ilink/bot/get_qrcode_status?qrcode=X  → wait / scaned / scaned_but_redirect / expired / confirmed
    confirmed 时回 {ilink_bot_id, bot_token, baseurl, ilink_user_id}

为什么要在浏览器里看二维码：微信扫的是 `qrcode_img_content` 那个 liteapp 链接，
不是裸 hex。终端 ASCII 二维码在这台机器上没法给用户看，所以直接渲染成 PNG，
落到 web 静态目录，用浏览器打开扫。

用法：
    kernel/.venv/bin/python tools/weixin-login.py
    # 打开输出的地址，用微信扫码并在手机上确认
"""
from __future__ import annotations

import io
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = os.environ.get("WEIXIN_BASE_URL", "https://ilinkai.weixin.qq.com")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_JSON = os.path.join(ROOT, "data", "channels", "weixin.json")
QR_PNG = os.path.join(ROOT, "apps", "shell", "web", "uploads", "weixin-qr.png")  # /uploads/ 是免令牌的静态前缀

APP_ID = "bot"
APP_VER = (2 << 16) | (2 << 8) | 0   # 2.2.0，和参考实现一致
CHANNEL_VERSION = "2.2.0"


def _get(endpoint: str, timeout: float = 35.0) -> dict:
    url = f"{BASE.rstrip('/')}/{endpoint}"
    req = urllib.request.Request(url, method="GET", headers={
        "iLink-App-Id": APP_ID,
        "iLink-App-ClientVersion": str(APP_VER),
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def fetch_qr(bot_type: str = "3") -> tuple[str, str]:
    d = _get(f"ilink/bot/get_bot_qrcode?bot_type={bot_type}")
    return str(d.get("qrcode") or ""), str(d.get("qrcode_img_content") or "")


QR_HTML = os.path.join(os.path.dirname(QR_PNG), "weixin-qr.html")
QR_PORT = int(os.environ.get("WEIXIN_QR_PORT", "53990"))


def build_qr_svg(payload: str) -> str:
    """生成 SVG 二维码（纯 Python，不依赖 Pillow —— 这台机器上装 Pillow 会超时）。"""
    import qrcode
    import qrcode.image.svg
    img = qrcode.make(payload, image_factory=qrcode.image.svg.SvgPathImage)
    buf = io.BytesIO()
    img.save(buf)
    return buf.getvalue().decode("utf-8")



def _png_chunk(tag: bytes, data: bytes) -> bytes:
    import binascii
    import struct
    return (struct.pack(">I", len(data)) + tag + data
            + struct.pack(">I", binascii.crc32(tag + data) & 0xFFFFFFFF))


def matrix_to_png(matrix, scale: int = 8, border: int = 4) -> bytes:
    """把二维码点阵写成灰阶 PNG。

    为什么不直接用 qrcode 的 make()：那需要 Pillow，这台机器上装不下来（pip 超时）。
    自己写 PNG 只要 zlib + CRC32，20 行搞定，产物 1-2KB，
    而且 .png 在 /uploads/ 的类型表里是 image/png —— 能直接贴进对话显示。
    """
    import struct
    import zlib
    n = len(matrix)
    side = (n + border * 2) * scale
    raw = bytearray()
    for y in range(side):
        raw.append(0)                      # 每行一个 filter 字节
        my = y // scale - border
        for x in range(side):
            mx = x // scale - border
            dark = 0 <= mx < n and 0 <= my < n and matrix[my][mx]
            raw.append(0 if dark else 255)
    ihdr = struct.pack(">IIBBBBB", side, side, 8, 0, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr)
            + _png_chunk(b"IDAT", zlib.compress(bytes(raw), 9))
            + _png_chunk(b"IEND", b""))


def build_qr_png(payload: str) -> bytes:
    import qrcode
    q = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, border=0)
    q.add_data(payload)
    q.make(fit=True)
    return matrix_to_png(q.get_matrix())

QR_PNG_PATH = os.path.join(ROOT, "data", "uploads", "weixin-qr.png")  # image/png，可直接在对话里显示  # /uploads/* 实际映射到 data/uploads


def write_png(payload: str) -> bool:
    """把二维码写成 PNG 落到 data/uploads/（/uploads/* 免令牌），好在对话里直接显示。"""
    try:
        os.makedirs(os.path.dirname(QR_PNG_PATH), exist_ok=True)
        with open(QR_PNG_PATH, "wb") as f:
            f.write(build_qr_png(payload))
        return True
    except Exception as e:
        print(f"（二维码落盘失败：{e}）", file=sys.stderr)
        return False


def serve_qr(svg: str) -> str:
    """起一个临时页面把二维码显示出来，返回给人点的地址。

    为什么不复用工作台的静态目录：/uploads/ 返回的是 application/octet-stream，
    浏览器会当成下载；而且二维码不该长期留在 web 目录里。这里用完即关。
    """
    html = ("<!doctype html><meta charset=utf-8><title>微信扫码登录</title>"
            "<body style='margin:0;display:grid;place-items:center;height:100vh;background:#f6f7f8;"
            "font:14px -apple-system,sans-serif;color:#181a1e'>"
            "<div style='text-align:center;background:#fff;padding:28px;border-radius:14px;"
            "box-shadow:0 8px 24px rgba(16,24,40,.08)'>"
            "<div style='font-weight:600;margin-bottom:14px'>用手机微信扫码并确认</div>"
            f"<div style='width:280px;height:280px'>{svg}</div>"
            "<div style='margin-top:12px;color:#6b7280;font-size:12px'>登录成功后本页自动失效</div>"
            "</div></body>")

    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            body = html.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    try:
        srv = ThreadingHTTPServer(("0.0.0.0", QR_PORT), H)
    except OSError as e:
        print(f"（二维码页面起不来：{e}，直接用下面的链接）", file=sys.stderr)
        return ""
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f":{QR_PORT}/"


def main() -> int:
    qr_value, qr_url = fetch_qr()
    if not qr_value:
        print("拿不到二维码：接口没回 qrcode", file=sys.stderr)
        return 2
    write_png(qr_url or qr_value)
    where = serve_qr(build_qr_svg(qr_url or qr_value))
    print("二维码页面：http://<这台机器的地址>%s" % (where or "(起不来)"))
    print("图片直链：/uploads/weixin-qr.png")
    print("原始链接：" + (qr_url or "(无)"))
    print("等待扫码…", end="", flush=True)

    base, deadline, refreshed = BASE, time.monotonic() + 480, 0
    while time.monotonic() < deadline:
        try:
            st = _get(f"ilink/bot/get_qrcode_status?qrcode={urllib.parse.quote(qr_value)}")
        except Exception:
            time.sleep(1)
            continue
        status = str(st.get("status") or "wait")
        if status == "wait":
            print(".", end="", flush=True)
        elif status == "scaned":
            print("\n已扫码，请在手机微信里点确认…", end="", flush=True)
        elif status == "scaned_but_redirect" and st.get("redirect_host"):
            base = f"https://{st['redirect_host']}"
        elif status == "expired":
            refreshed += 1
            if refreshed > 3:
                print("\n二维码多次过期，重跑一次登录。")
                return 3
            qr_value, qr_url = fetch_qr()
            write_png(qr_url or qr_value)
            print(f"\n二维码已刷新（{refreshed}/3），回到页面重新扫一次", end="", flush=True)
        elif status == "confirmed":
            creds = {
                "account_id": str(st.get("ilink_bot_id") or ""),
                "token": str(st.get("bot_token") or ""),
                "base_url": str(st.get("baseurl") or BASE),
                "user_id": str(st.get("ilink_user_id") or ""),
                "channel_version": CHANNEL_VERSION,
            }
            if not creds["account_id"] or not creds["token"]:
                print("\n已确认，但凭据字段不完整：" + json.dumps(st, ensure_ascii=False)[:200])
                return 4
            os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
            with open(OUT_JSON, "w", encoding="utf-8") as f:
                json.dump(creds, f, ensure_ascii=False, indent=2)
            os.chmod(OUT_JSON, 0o600)
            print(f"\n登录成功。account_id={creds['account_id']}  凭据已写入 data/channels/weixin.json（600）")
            return 0
        time.sleep(1)
    print("\n超时（480s），重跑一次登录。")
    return 5


if __name__ == "__main__":
    sys.exit(main())
