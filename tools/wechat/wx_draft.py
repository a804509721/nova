#!/usr/bin/env python3
"""Nova · 公众号草稿流水线

把 Markdown 变成一篇进了草稿箱的公众号文章：排版 HTML + 生成封面 + 上传素材 + 建草稿。
发布那一下微信不给未认证号开接口（48001），必须人工在后台点。

用法
    python3 wx_draft.py --file post.md                 # 标题取文内第一个 # 标题
    python3 wx_draft.py --file post.md --title "标题"
    python3 wx_draft.py --file post.md --digest "摘要"
    python3 wx_draft.py --file post.md --author "老赵"
    python3 wx_draft.py --file post.md --dry-run       # 只生成 HTML 和封面，不调接口
    echo "# 标题\n正文" | python3 wx_draft.py -       # 从 stdin 读

凭据
    ~/.config/nova/wechat.env   WX_APPID / WX_SECRET（chmod 600）
    可用 --env 指定其他文件。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.parse

import requests

API = "https://api.weixin.qq.com/cgi-bin"
DEFAULT_ENV = os.path.expanduser("~/.config/nova/wechat.env")

# ---------------------------------------------------------------- 排版样式
ACCENT = "#3B82F6"
S = {
    "p": "margin:0 0 22px;font-size:16px;line-height:1.85;color:#333;letter-spacing:.4px;text-align:justify;",
    "h2": f"margin:36px 0 18px;font-size:20px;font-weight:bold;color:#111;line-height:1.5;border-left:4px solid {ACCENT};padding-left:12px;",
    "h3": "margin:28px 0 14px;font-size:17px;font-weight:bold;color:#1a1a1a;line-height:1.5;",
    "quote": "margin:0 0 22px;padding:16px 20px;background:#f7f8fa;border-left:3px solid #d9dee5;color:#5b6472;font-size:15px;line-height:1.85;",
    "li": "margin:0 0 10px;font-size:16px;line-height:1.85;color:#333;",
    "ul": "margin:0 0 22px;padding-left:22px;",
    "code": "background:#f2f4f7;padding:2px 6px;border-radius:3px;font-size:14px;color:#c7254e;font-family:Menlo,Consolas,monospace;",
    "pre": "margin:0 0 22px;padding:16px;background:#f6f8fa;border-radius:6px;overflow-x:auto;",
    "pre_code": "font-size:13px;line-height:1.7;color:#24292f;font-family:Menlo,Consolas,monospace;white-space:pre;",
    "hr": "margin:32px 0;border:none;border-top:1px solid #e8ecf1;",
    "img": "max-width:100%;height:auto;display:block;margin:0 0 22px;border-radius:4px;",
    "a": f"color:{ACCENT};text-decoration:none;",
}


def esc(t: str) -> str:
    return (t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))


def inline(t: str) -> str:
    """行内元素：转义 -> 粗体/斜体/行内代码/链接。"""
    t = esc(t)
    codes: list[str] = []

    def stash(m):
        codes.append(m.group(1))
        return f"\x00{len(codes) - 1}\x00"

    t = re.sub(r"`([^`]+)`", stash, t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", t)
    t = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<em>\1</em>", t)
    t = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", rf'<a style="{S["a"]}" href="\2">\1</a>', t)
    t = re.sub(r"\x00(\d+)\x00", lambda m: f'<code style="{S["code"]}">{codes[int(m.group(1))]}</code>', t)
    return t


def md_to_html(md: str) -> str:
    """把 Markdown 转成公众号能吃的内联样式 HTML。"""
    lines = md.replace("\r\n", "\n").split("\n")
    out: list[str] = []
    i, n = 0, len(lines)

    def close_list():
        if out and out[-1] == "__UL__":
            out.pop()
            out.append("</ul>")

    while i < n:
        ln = lines[i]
        s = ln.strip()

        # 代码块
        if s.startswith("```"):
            close_list()
            buf = []
            i += 1
            while i < n and not lines[i].strip().startswith("```"):
                buf.append(esc(lines[i]))
                i += 1
            i += 1
            out.append(f'<pre style="{S["pre"]}"><code style="{S["pre_code"]}">'
                       + "\n".join(buf) + "</code></pre>")
            continue

        # 空行
        if not s:
            close_list()
            i += 1
            continue

        # 分隔线
        if re.fullmatch(r"[-*_]{3,}", s):
            close_list()
            out.append(f'<hr style="{S["hr"]}"/>')
            i += 1
            continue

        # 标题
        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            close_list()
            level, text = len(m.group(1)), inline(m.group(2).strip())
            if level == 1:
                out.append(f'<h1 style="margin:0 0 24px;font-size:22px;font-weight:bold;color:#111;line-height:1.5;">{text}</h1>')
            elif level == 2:
                out.append(f'<h2 style="{S["h2"]}">{text}</h2>')
            else:
                out.append(f'<h3 style="{S["h3"]}">{text}</h3>')
            i += 1
            continue

        # 引用（可多行）
        if s.startswith(">"):
            close_list()
            buf = []
            while i < n and lines[i].strip().startswith(">"):
                buf.append(re.sub(r"^\s*>\s?", "", lines[i]))
                i += 1
            body = "<br/>".join(inline(x) for x in buf if x.strip())
            out.append(f'<blockquote style="{S["quote"]}">{body}</blockquote>')
            continue

        # 无序列表
        if re.match(r"^[-*+]\s+", s):
            if not (out and out[-1] == "__UL__"):
                out.append("__UL__")
                out.append(f'<ul style="{S["ul"]}">')
            item = re.sub(r"^[-*+]\s+", "", s)
            out.append(f'<li style="{S["li"]}">{inline(item)}</li>')
            i += 1
            continue

        # 有序列表
        if re.match(r"^\d+[.)]\s+", s):
            close_list()
            buf = []
            while i < n and re.match(r"^\d+[.)]\s+", lines[i].strip()):
                buf.append(re.sub(r"^\d+[.)]\s+", "", lines[i].strip()))
                i += 1
            items = "".join(f'<li style="{S["li"]}">{inline(x)}</li>' for x in buf)
            out.append(f'<ol style="{S["ul"]}">{items}</ol>')
            continue

        # 图片（外链在公众号会被过滤，这里保留标签并提示）
        m = re.match(r"^!\[([^\]]*)\]\(([^)]+)\)\s*$", s)
        if m:
            close_list()
            out.append(f'<img style="{S["img"]}" src="{esc(m.group(2))}" alt="{esc(m.group(1))}"/>')
            i += 1
            continue

        # 段落：合并连续非空行
        close_list()
        buf = [s]
        i += 1
        while i < n:
            nx = lines[i].strip()
            if (not nx or nx.startswith(("#", ">", "```", "![", "- ", "* ", "+ "))
                    or re.match(r"^\d+[.)]\s", nx) or re.fullmatch(r"[-*_]{3,}", nx)):
                break
            buf.append(nx)
            i += 1
        out.append(f'<p style="{S["p"]}">{"<br/>".join(inline(x) for x in buf)}</p>')

    close_list()
    return "\n".join(x for x in out if x != "__UL__")


# ---------------------------------------------------------------- 封面
FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
]


def _load_font(size: int):
    from PIL import ImageFont
    for path in FONT_CANDIDATES:
        if not os.path.exists(path):
            continue
        for idx in range(4):
            try:
                f = ImageFont.truetype(path, size, index=idx)
                box = f.getbbox("中文")
                if box[2] - box[0] > size * 0.5:  # 这个 index 能画出中文字形
                    return f
            except Exception:
                continue
    raise RuntimeError("找不到可用的中文字体，请装 fonts-noto-cjk")


# 行首禁则：这些标点不允许出现在行首
PUNCT_LEAD = "，。、；：？！）》」』】…,.;:?!)]}"


def make_cover(title: str, out_path: str, accent: str = ACCENT) -> str:
    """900x383 渐变封面：按像素宽度断行，居中偏上，底部短线收口。"""
    from PIL import Image, ImageDraw

    W, H = 900, 383
    img = Image.new("RGB", (W, H), accent)
    d = ImageDraw.Draw(img)

    # 纵向渐变：accent -> 半亮度同色
    r0, g0, b0 = img.getpixel((0, 0))
    r1, g1, b1 = int(r0 * 0.5), int(g0 * 0.5), int(b0 * 0.5)
    for y in range(H):
        k = y / (H - 1)
        d.line([(0, y), (W, y)], fill=(int(r0 + (r1 - r0) * k),
                                       int(g0 + (g1 - g0) * k),
                                       int(b0 + (b1 - b0) * k)))

    # 右上角柔光：在 RGBA 上画再合成，RGB 直接传 alpha 会糊成纯白
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    for rad in (340, 250, 170):
        od.ellipse([W - rad, -rad, W + rad, rad], fill=(255, 255, 255, 9))
    img = Image.alpha_composite(img.convert("RGBA"), overlay).convert("RGB")
    d = ImageDraw.Draw(img)

    # 按真实像素宽度断行，避免超出安全边距
    pad = 90
    max_w = W - pad * 2
    size = 56 if len(title) <= 16 else 46 if len(title) <= 26 else 38
    font = _load_font(size)
    lines: list[str] = []
    cur = ""
    for ch in title:
        if d.textlength(cur + ch, font=font) <= max_w:
            cur += ch
        else:
            lines.append(cur)
            cur = ch
    if cur:
        lines.append(cur)
    k = len(lines)

    # 贪心断行常留下孤字行，重排成等长（保持行数不变、每行都不超宽）
    if k > 1:
        for per in range(1, len(title) + 1):
            cand = [title[i:i + per] for i in range(0, len(title), per)]
            if (len(cand) == k
                    and all(d.textlength(c, font=font) <= max_w for c in cand)
                    and all(c[0] not in PUNCT_LEAD for c in cand)):  # 标点不落行首
                lines = cand
                break
    lines = lines[:4]

    line_h = int(size * 1.4)
    total = line_h * len(lines)
    y = (H - total) // 2 - 26
    for ln in lines:
        tw = d.textlength(ln, font=font)
        d.text(((W - tw) / 2, y), ln, font=font, fill=(255, 255, 255))
        y += line_h

    # 底部短线
    bar_w, bar_h = 64, 4
    by = min(H - 40, (H + total) // 2 + 10)
    d.rectangle([(W - bar_w) // 2, by, (W + bar_w) // 2, by + bar_h], fill=(255, 255, 255))

    img.save(out_path, "PNG")
    return out_path


# ---------------------------------------------------------------- 接口
def load_env(path: str) -> tuple[str, str]:
    if not os.path.exists(path):
        sys.exit(f"缺少凭据文件 {path}（需含 WX_APPID / WX_SECRET）")
    conf = {}
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            conf[k.strip()] = v.strip().strip('"').strip("'")
    appid = os.environ.get("WX_APPID") or conf.get("WX_APPID")
    secret = os.environ.get("WX_SECRET") or conf.get("WX_SECRET")
    if not appid or not secret:
        sys.exit("WX_APPID / WX_SECRET 不全")
    return appid, secret


def get_token(appid: str, secret: str) -> str:
    cache = os.path.expanduser("~/.config/nova/.wx_token.json")
    try:
        c = json.load(open(cache))
        if c.get("appid") == appid and c.get("expire", 0) > time.time() + 300:
            return c["token"]
    except Exception:
        pass
    # stable_token：重复调用不会把旧 token 踢下线（普通 /token 会互相踢）
    r = requests.post(f"{API}/stable_token", json={
        "grant_type": "client_credential", "appid": appid,
        "secret": secret, "force_refresh": False}, timeout=20).json()
    if "access_token" not in r:
        sys.exit(f"取 token 失败: {r}")
    try:
        json.dump({"appid": appid, "token": r["access_token"],
                   "expire": time.time() + r.get("expires_in", 7200)}, open(cache, "w"))
        os.chmod(cache, 0o600)
    except Exception:
        pass
    return r["access_token"]


def upload_cover(token: str, path: str) -> str:
    with open(path, "rb") as f:
        r = requests.post(f"{API}/material/add_material",
                          params={"access_token": token, "type": "image"},
                          files={"media": (os.path.basename(path), f, "image/png")},
                          timeout=45).json()
    if "media_id" not in r:
        sys.exit(f"封面上传失败: {r}")
    return r["media_id"]


def upload_inline_image(token: str, path: str) -> str:
    """正文内嵌图：走 media/uploadimg，返回 mmbiz 地址（不会占永久素材配额）。"""
    mime = "image/png" if path.lower().endswith(".png") else "image/jpeg"
    with open(path, "rb") as f:
        r = requests.post(f"{API}/media/uploadimg", params={"access_token": token},
                          files={"media": (os.path.basename(path), f, mime)},
                          timeout=60).json()
    if "url" not in r:
        print(f"[warn] 正文图上传失败 {path}: {r}")
        return ""
    return r["url"]


def inline_images(token: str, md: str, base_dir: str) -> str:
    """把本地图片路径换成公众号可显示的 mmbiz 地址；外链原样保留。"""
    def repl(m):
        alt, src = m.group(1), m.group(2)
        if src.startswith(("http://", "https://")):
            return m.group(0)
        p = src if os.path.isabs(src) else os.path.join(base_dir, src)
        if not os.path.exists(p):
            print(f"[warn] 图片不存在，已跳过: {src}")
            return ""
        url = upload_inline_image(token, p)
        return f"![{alt}]({url})" if url else ""
    return re.sub(r"!\[([^\]]*)\]\(([^)]+)\)", repl, md)


def add_draft(token: str, title: str, author: str, digest: str,
              content: str, thumb: str, source_url: str = "") -> dict:
    payload = {"articles": [{
        "title": title[:64],
        "author": author[:8],
        "digest": digest[:120],
        "content": content,
        "content_source_url": source_url,
        "thumb_media_id": thumb,
        "need_open_comment": 1,
        "only_fans_can_comment": 0,
    }]}
    return requests.post(f"{API}/draft/add", params={"access_token": token},
                         data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                         timeout=45).json()


def to_plain(md: str, limit: int = 118) -> str:
    t = re.sub(r"^#{1,6}\s*", "", md, flags=re.M)
    t = re.sub(r"```.*?```", "", t, flags=re.S)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"[*_>`#\-]", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t[:limit]


# ---------------------------------------------------------------- main
def main() -> None:
    global ACCENT
    ap = argparse.ArgumentParser(description="Markdown -> 公众号草稿")
    ap.add_argument("--file", "-f", help="Markdown 文件，- 表示 stdin")
    ap.add_argument("--title", "-t", default="")
    ap.add_argument("--digest", "-d", default="")
    ap.add_argument("--author", "-a", default="老赵")
    ap.add_argument("--accent", default=ACCENT, help="主色，如 #3B82F6")
    ap.add_argument("--env", default=DEFAULT_ENV)
    ap.add_argument("--dry-run", action="store_true", help="只生成 HTML/封面，不调接口")
    ap.add_argument("--out", default="/tmp/wx_preview.html")
    ap.add_argument("--cover", default="/tmp/wx_cover.png")
    args = ap.parse_args()

    if args.file == "-" or (not args.file and not sys.stdin.isatty()):
        md = sys.stdin.read()
    elif args.file:
        md = open(args.file, encoding="utf-8").read()
    else:
        ap.error("需要 --file 或 stdin")

    if not md.strip():
        sys.exit("内容为空")

    ACCENT = args.accent
    for k, v in list(S.items()):
        S[k] = v.replace("#3B82F6", ACCENT)
    S["h2"] = S["h2"].replace("#3B82F6", ACCENT)
    S["a"] = f"color:{ACCENT};text-decoration:none;"

    title = args.title.strip()
    if not title:
        m = re.search(r"^#\s+(.+)$", md, flags=re.M)
        title = m.group(1).strip() if m else "未命名文章"
        if m:
            md = md[:m.start()] + md[m.end():]

    base_dir = (os.path.dirname(os.path.abspath(args.file))
                if args.file and args.file != "-" else os.getcwd())

    if args.dry_run:
        html = md_to_html(md)
        cover = make_cover(title, args.cover, ACCENT)
        open(args.out, "w", encoding="utf-8").write(
            f'<meta charset="utf-8"><div style="max-width:677px;margin:0 auto;'
            f'font-family:-apple-system,sans-serif;padding:20px;">{html}</div>')
        print(f"[dry-run] 标题: {title}")
        print(f"[dry-run] HTML: {args.out}  ({len(html)} 字节)")
        print(f"[dry-run] 封面: {cover}")
        return

    appid, secret = load_env(args.env)
    token = get_token(appid, secret)
    md = inline_images(token, md, base_dir)      # 本地图 -> mmbiz 地址
    html = md_to_html(md)
    cover = make_cover(title, args.cover, ACCENT)
    thumb = upload_cover(token, cover)
    digest = args.digest.strip() or to_plain(md)
    r = add_draft(token, title, args.author, digest, html, thumb)
    if r.get("media_id"):
        print("✅ 已进草稿箱")
        print(f"   media_id: {r['media_id']}")
        print(f"   标题: {title}")
        print("   下一步: 公众平台 → 草稿箱 → 打开这篇 → 插商品卡 / 点发布")
        print("   后台: https://mp.weixin.qq.com/")
    else:
        print(f"❌ 建草稿失败: {r}")
        sys.exit(1)


if __name__ == "__main__":
    main()