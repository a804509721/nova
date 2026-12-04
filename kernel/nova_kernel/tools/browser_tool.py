"""BrowserTool — 内置浏览器（Playwright 无头 Chromium），CodeBuddy 式"AI 直接操作网页"。

和既有工具的分工：
  - web_tools.WebFetchTool：纯 HTTP 抓取，不渲染 JS、不能交互 —— 读文档够用；
  - ui_action_tool：桌面鼠标键盘，动的是本地应用窗口；
  - 本工具：真浏览器。渲染 JS、保留会话状态，模型用「快照里带 [n] 引用号的
    可交互元素清单」来精确定位，click/fill 不用赌坐标。动作闭环：
    open → snapshot（看）→ click/fill（动）→ screenshot（核对）。

内存纪律（服务器 3.6G 偏紧）：浏览器懒启动 + 单实例 + 闲置 180s 自动关闭，
不在浏览器上浪费常驻内存。Playwright 未安装时工具还能注册，只是调用时
返回带安装指引的错误 —— 不能让一个可选依赖拖垮内核启动。
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.tools import _desktop

try:  # 可选依赖：没装 playwright 内核照常启动，调用时才报错
    from playwright.async_api import async_playwright

    _PW_IMPORT_ERROR: str | None = None
except Exception as _e:  # noqa: BLE001 - ImportError 之外的怪环境也兜住
    async_playwright = None  # type: ignore[assignment]
    _PW_IMPORT_ERROR = str(_e)

IDLE_CLOSE_SECONDS = 180.0
GOTO_TIMEOUT_MS = 30_000
ACTION_TIMEOUT_MS = 10_000
SNAPSHOT_MAX = 120
PANEL_DIRNAME = os.path.join('.nova', 'browser')  # 面板直播文件（面板轮询它）

# 在页面里给可交互元素打 [n] 引用号（data-nref），模型报 ref 我就能唯一定位。
# 纯 DOM 遍历不引外部库；隐藏元素（无尺寸 / display:none 子树）直接跳过。
_SNAPSHOT_JS = """
() => {
  const out = [];
  let ref = 0;
  const els = document.querySelectorAll(
    'a, button, input, select, textarea, summary, [tabindex], [role=button], [role=link], [role=tab], [onclick]'
  );
  for (const el of els) {
    if (out.length >= __MAX__) break;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (!r.width || el.closest('[aria-hidden="true"]')) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const name = (
      el.getAttribute('aria-label') || el.innerText || el.value
      || el.getAttribute('placeholder') || el.getAttribute('title')
      || el.getAttribute('alt') || ''
    ).trim().replace(/\\s+/g, ' ').slice(0, 70);
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    el.setAttribute('data-nref', String(ref));
    out.push('[' + ref + '] ' + role + (name ? ' "' + name + '"' : ''));
    ref += 1;
  }
  return out;
}
""".replace("__MAX__", str(SNAPSHOT_MAX))


class BrowserTool(Tool):
    """Drive a headless Chromium: open pages, read structure, click, fill, screenshot."""

    _pw = None          # playwright 实例（模块级单例，跨调用复用）
    _browser = None     # 已启动的浏览器
    _context = None     # 浏览器上下文（cookie/存储保留）
    _page = None        # 当前标签页
    _console_buf: list[str] = []
    _idle_handle = None
    _last_used = 0.0
    _panel_dir = None
    # 人工接管：用户在浏览器面板上点「我来操作」后，AI 的 browser 动作暂缓，
    # 避免两边同时抢同一个 page（Playwright 的 page 不是并发安全的）。
    _manual_mode = False
    _ai_gate: asyncio.Event | None = None

    @classmethod
    def _gate(cls) -> asyncio.Event:
        if cls._ai_gate is None:
            cls._ai_gate = asyncio.Event()
            cls._ai_gate.set()   # 默认放行 AI
        return cls._ai_gate

    @classmethod
    async def _await_ai_slot(cls) -> bool:
        """AI 动作进入前等人工交还。超时放回错误给模型，绝不无限挂住。"""
        try:
            await asyncio.wait_for(cls._gate().wait(), timeout=90)
            return True
        except asyncio.TimeoutError:
            return False

    def name(self) -> str:
        return "browser"

    def description(self) -> str:
        return (
            "操作内置浏览器（真渲染 JS、保留登录态、默认真实浏览器 UA）。"
            "**凡是要打开网页、点击、填表、截图的任务，优先用本工具，不要用 mcp_playwright**："
            "本工具的截图会直接内嵌到对话里，而且用户能在「浏览器面板」里实时看到你操作的页面，"
            "MCP playwright 这两者都做不到。动作闭环：browser open 打开网页 → "
            "browser snapshot 拿到带 [n] 引用号的可交互元素清单 → browser click/fill 用 ref 操作 → "
            "browser screenshot 截图核对。纯读文档用 web_fetch 更轻；动桌面应用用 screenshot+ui_action。"
        )

    def needs_approval(self) -> bool:
        # 和 screenshot/ui_action 同一定位：私人助理的常规操作面，
        # 用户在对话里看得见每一步工具调用，不弹窗打断"丝滑"。
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["open", "snapshot", "click", "fill", "press", "scroll",
                             "screenshot", "console", "close"],
                    "description": "open=打开/跳转网址；snapshot=列出可交互元素（带 [n] 引用号）；"
                                   "click=点元素；fill=填输入框/下拉；press=按键；scroll=滚动；"
                                   "screenshot=截图（默认注入对话）；console=看页面控制台报错；close=关浏览器",
                },
                "url": {"type": "string", "description": "（open）要打开的网址，需带 http(s)://"},
                "ref": {"type": "integer", "description": "（click/fill）snapshot 清单里的 [n] 引用号"},
                "selector": {"type": "string", "description": "（click/fill）CSS 选择器，ref 拿不到时的备选"},
                "text": {"type": "string", "description": "（fill）要填入的文字"},
                "key": {"type": "string", "description": "（press）键名，如 Enter、Escape、Tab"},
                "dy": {"type": "number", "description": "（scroll）滚动距离像素，正数向下，默认 600"},
                "full_page": {"type": "boolean", "description": "（screenshot）是否截整页，默认只截视口"},
                "inject": {"type": "boolean", "description": "（screenshot）截图是否注入对话，默认 true"},
            },
            "required": ["action"],
        }

    def to_openai_schema(self) -> dict:
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": self.parameters_schema(),
            },
        }

    # ── 生命周期 ──────────────────────────────────────────────────────────

    @classmethod
    async def _ensure(cls, ctx_err: dict) -> None:
        """懒启动浏览器。启动失败的原因写进 ctx_err['msg'] 供调用方返回。"""
        if cls._page is not None:
            try:
                if not cls._page.is_closed():
                    return
            except Exception:  # noqa: BLE001
                pass
        if async_playwright is None:
            ctx_err["msg"] = (
                f"playwright 未安装（{_PW_IMPORT_ERROR}）。"
                "在内核环境执行：pip install playwright && playwright install chromium"
            )
            return
        try:
            if cls._pw is None:
                cls._pw = await async_playwright().start()
            if cls._browser is None or not cls._browser.is_connected():
                cls._browser = await cls._pw.chromium.launch(headless=True)
                cls._context = None
            if cls._context is None:
                cls._context = await cls._browser.new_context(
                    viewport={"width": 1440, "height": 900}, locale="zh-CN",
                    # 真实桌面 Chrome UA + 抹掉 navigator.webdriver：百度等站点会把无头浏览器重定向到安全验证页
                    user_agent=("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                                "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
                )
                cls._context.set_default_timeout(ACTION_TIMEOUT_MS)
                await cls._context.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined});")
                cls._context.on("page", cls._on_new_page)
            if cls._page is None or cls._page.is_closed():
                cls._page = await cls._context.new_page()
                cls._wire_page(cls._page)
        except Exception as e:  # noqa: BLE001 - 启动失败要能读懂（缺系统依赖等）
            ctx_err["msg"] = f"浏览器启动失败：{e}"
        return

    @classmethod
    def _on_new_page(cls, page) -> None:
        """target=_blank 弹的新标签页接管为当前页。"""
        cls._page = page
        cls._wire_page(page)

    @classmethod
    def _wire_page(cls, page) -> None:
        page.on("console", lambda m: cls._push_log(f"[{m.type}] {m.text[:200]}"))
        page.on("pageerror", lambda e: cls._push_log(f"[pageerror] {str(e)[:200]}"))

    @classmethod
    def _push_log(cls, line: str) -> None:
        buf = cls._console_buf
        buf.append(line)
        del buf[:-40]  # 只留最近 40 条

    @classmethod
    def _touch(cls) -> None:
        """每次动作后续命；调度闲置自动关闭，回收 ~300MB 内存。"""
        cls._last_used = time.monotonic()
        loop = asyncio.get_event_loop()
        if cls._idle_handle is not None:
            cls._idle_handle.cancel()
        cls._idle_handle = loop.call_later(IDLE_CLOSE_SECONDS, cls._schedule_shutdown)

    @classmethod
    def _schedule_shutdown(cls) -> None:
        try:
            asyncio.get_event_loop().create_task(cls._shutdown())
        except Exception:  # noqa: BLE001 - 事件循环已关等场景，静默
            pass

    @classmethod
    async def _panel_capture(cls, workspace: str, action: str) -> None:
        """面板直播：每次动作后把画面落成小 JPEG + 状态 JSON，Nova UI 的浏览器面板轮询它。
        附加体验，任何失败都静默（绝不能因面板拖垮主流程）。"""
        try:
            page = cls._page
            if page is None or page.is_closed():
                return
            d = os.path.join(workspace, PANEL_DIRNAME)
            os.makedirs(d, exist_ok=True)
            await page.screenshot(path=os.path.join(d, 'panel.jpg'), type='jpeg', quality=70, timeout=10_000)
            state = {'active': True, 'url': page.url, 'title': await page.title(),
                     'action': action, 'manual': cls._manual_mode, 'ts': int(time.time())}
            with open(os.path.join(d, 'state.json'), 'w', encoding='utf-8') as f:
                json.dump(state, f, ensure_ascii=False)
            cls._panel_dir = d
        except Exception:  # noqa: BLE001
            pass

    @classmethod
    def _panel_clear(cls) -> None:
        """浏览器关闭时把面板置回空闲。"""
        try:
            d = cls._panel_dir
            if d:
                with open(os.path.join(d, 'state.json'), 'w', encoding='utf-8') as f:
                    json.dump({'active': False, 'url': '', 'title': '', 'action': '', 'manual': False, 'ts': int(time.time())}, f, ensure_ascii=False)
        except Exception:  # noqa: BLE001
            pass

    @classmethod
    async def _media_playing(cls) -> bool:
        """页面里有正在播放的 <video>/<audio> 就别回收——用户让它「播放个东西」，
        光看着不动也会在 idle 到期时被关掉视频。查询失败一律按非播放处理。"""
        try:
            page = cls._page
            if page is None or page.is_closed():
                return False
            return bool(await page.evaluate(
                "() => [...document.querySelectorAll('video,audio')].some("
                "m => !m.paused && !m.ended && m.readyState > 2)"
            ))
        except Exception:  # noqa: BLE001
            return False

    @classmethod
    async def _shutdown(cls) -> None:
        # 视频/音频还在播 → 跳过这次回收，过 IDLE_CLOSE_SECONDS 再看。
        # 只给媒体页面续命，普通静态页照旧 180s 回收内存。
        try:
            if await cls._media_playing():
                cls._idle_handle = asyncio.get_event_loop().call_later(
                    IDLE_CLOSE_SECONDS, cls._schedule_shutdown)
                return
        except Exception:  # noqa: BLE001
            pass
        try:
            if cls._browser is not None:
                await cls._browser.close()
        except Exception:  # noqa: BLE001
            pass
        cls._browser = cls._context = cls._page = None
        cls._idle_handle = None
        # 浏览器关了就别再把 AI 锁在门外（用户没点交还可能正好赶上自动回收）
        cls._manual_mode = False
        cls._gate().set()
        cls._panel_clear()

    # ── 定位 ─────────────────────────────────────────────────────────────

    @classmethod
    def _resolve(cls, args: dict[str, Any]) -> str | None:
        """ref 优先，selector 兜底。返回 playwright 选择器；都没有返回 None。"""
        ref = args.get("ref")
        if ref is not None and str(ref).strip() != "":
            return f'[data-nref="{int(ref)}"]'
        sel = str(args.get("selector") or "").strip()
        return sel or None

    # ── 人工接管（用户在浏览器面板上直接操作） ───────────────────────────

    @classmethod
    def _write_manual_state(cls) -> None:
        """只更新面板状态里的 manual 字段，不重新截图（前端靠它同步接管态）。"""
        try:
            d = cls._panel_dir
            if not d:
                return
            p = os.path.join(d, 'state.json')
            with open(p, 'r', encoding='utf-8') as f:
                s = json.load(f)
            s['manual'] = cls._manual_mode
            with open(p, 'w', encoding='utf-8') as f:
                json.dump(s, f, ensure_ascii=False)
        except Exception:  # noqa: BLE001 - 附加状态，失败不影响操作本身
            pass

    @classmethod
    def _takeover(cls) -> str:
        cls._manual_mode = True
        cls._gate().clear()
        cls._write_manual_state()
        return "已接管浏览器：AI 的后续动作会等你交还。"

    @classmethod
    def _release(cls) -> str:
        cls._manual_mode = False
        cls._gate().set()
        cls._write_manual_state()
        return "已交还浏览器：AI 可以继续操作。"

    @classmethod
    async def _act_click_xy(cls, page, args) -> str:
        x = float(args.get("x") or 0)
        y = float(args.get("y") or 0)
        if x < 0 or y < 0 or x > 1440 or y > 900:
            return "坐标超出页面视口（0..1440 × 0..900），没点。"
        await page.mouse.click(x, y)
        return f"已点击页面坐标 ({x:.0f}, {y:.0f})。"

    @classmethod
    async def _act_type(cls, page, args) -> str:
        text = str(args.get("text") or "")
        if not text:
            return "没有文字可输入。"
        await page.keyboard.type(text, delay=8)
        return f"已输入 {len(text)} 个字符。"

    @classmethod
    async def _act_wheel(cls, page, args) -> str:
        x = float(args.get("x") if args.get("x") is not None else 720)
        y = float(args.get("y") if args.get("y") is not None else 450)
        dy = float(args.get("dy") or 0)
        if not dy:
            return "没有滚动距离。"
        await page.mouse.move(x, y)
        await page.mouse.wheel(0, dy)
        return f"已滚动 {dy:+.0f}px。"

    # ── 主入口 ───────────────────────────────────────────────────────────

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        action = str(args.get("action") or "").strip().lower()
        manual = bool(args.get("manual"))

        # 接管/交还只切门闩，不碰浏览器：用户可能在浏览器已关掉之后才点交还。
        if action == "takeover":
            return ToolResult(content=type(self)._takeover())
        if action == "release":
            return ToolResult(content=type(self)._release())

        if _PW_IMPORT_ERROR is not None:
            return ToolResult(
                content=("浏览器工具不可用：playwright 未安装。"
                         "修复：内核环境执行 pip install playwright && playwright install chromium"),
                is_error=True, metadata={"no_retry": True},
            )

        # AI 的动作在人工接管期间排队等交还；人工自己的操作直通，不等自家的门闩。
        if not manual and not await type(self)._await_ai_slot():
            return ToolResult(
                content="用户正在浏览器面板上亲自操作，等待 90 秒仍未交还，本步跳过。",
                is_error=True, metadata={"no_retry": True},
            )

        ctx_err: dict = {}
        await self._ensure(ctx_err)
        if ctx_err.get("msg"):
            return ToolResult(content=ctx_err["msg"], is_error=True, metadata={"no_retry": True})

        page = type(self)._page
        try:
            if action == "open":
                out = await self._act_open(page, args)
            elif action == "snapshot":
                out = await self._act_snapshot(page)
            elif action == "click":
                out = await self._act_click(page, args)
            elif action == "fill":
                out = await self._act_fill(page, args)
            elif action == "press":
                out = await self._act_press(page, args)
            elif action == "scroll":
                out = await self._act_scroll(page, args)
            elif action == "click_xy":
                out = await self._act_click_xy(page, args)
            elif action == "type":
                out = await self._act_type(page, args)
            elif action == "wheel":
                out = await self._act_wheel(page, args)
            elif action == "screenshot":
                out = await self._act_screenshot(page, args, context or {})
            elif action == "console":
                out = self._act_console()
            elif action == "close":
                await self._shutdown()
                self._panel_clear()
                out = "浏览器已关闭，内存已回收。"
            else:
                return ToolResult(content=f"未知动作 {action!r}，可用：open/snapshot/click/fill/press/scroll/click_xy/type/wheel/screenshot/console/close", is_error=True)
        except Exception as e:  # noqa: BLE001 - 页面跳走/超时等，给模型可读的原因
            return ToolResult(content=f"browser {action} 失败：{e}", is_error=True)
        finally:
            self._touch()
        # 动作成功后面板直播一张（人工 click_xy/type/wheel 也走这条，用户立刻看到反馈）
        if action != "console":
            label = ("人工·" + action) if manual else action
            await self._panel_capture((context or {}).get("workspace") or os.getcwd(), label)
        return ToolResult(content=out)

    # ── 各动作 ───────────────────────────────────────────────────────────

    async def _act_open(self, page, args) -> str:
        url = str(args.get("url") or "").strip()
        if not url:
            return "缺 url。示例：browser open https://example.com"
        if not url.startswith(("http://", "https://", "file://", "data:", "about:")):
            url = "https://" + url
        await page.goto(url, wait_until="domcontentloaded", timeout=GOTO_TIMEOUT_MS)
        title = await page.title()
        refs = await self._snapshot_lines(page)
        return (
            f"已打开：{title or url}\n{url}\n\n{refs}\n\n"
            "接下来：browser click/fill 用 [n] 引用号操作；browser screenshot 看渲染效果。"
        )

    async def _act_snapshot(self, page) -> str:
        title = await page.title()
        url = page.url
        refs = await self._snapshot_lines(page)
        return f"页面：{title or '(无标题)'}\nURL：{url}\n\n{refs}\n\n用 browser click ref / browser fill ref+text 操作。"

    async def _snapshot_lines(self, page) -> str:
        try:
            lines = await page.evaluate(_SNAPSHOT_JS)
        except Exception:  # noqa: BLE001 - 跳转中的页面，等一拍再试一次
            await page.wait_for_timeout(800)
            lines = await page.evaluate(_SNAPSHOT_JS)
        if not lines:
            return "（本页没有发现可交互元素；可能是纯文本页。用 screenshot 看渲染，或用 web_fetch 抓正文）"
        body = ""
        try:
            body = await page.evaluate(
                "() => (document.body ? document.body.innerText : '').trim().replace(/\\s{3,}/g, '　').slice(0, 400)"
            )
        except Exception:  # noqa: BLE001
            pass
        text = "\n".join(lines)
        if body:
            text += f"\n\n正文开头：{body}…"
        return text

    async def _act_click(self, page, args) -> str:
        sel = self._resolve(args)
        if not sel:
            return "缺目标：给 ref（snapshot 清单里的 [n]）或 selector。"
        loc = page.locator(sel).first
        await loc.click(timeout=ACTION_TIMEOUT_MS)
        try:
            await page.wait_for_load_state("domcontentloaded", timeout=8_000)
        except Exception:  # noqa: BLE001 - 没触发跳转也正常
            pass
        head = await self._snapshot_head(page)
        return f"已点击 {sel}。当前页：{await page.title()} | {page.url}\n{head}"

    async def _act_fill(self, page, args) -> str:
        sel = self._resolve(args)
        text = str(args.get("text") if args.get("text") is not None else "")
        if not sel:
            return "缺目标：给 ref 或 selector。"
        loc = page.locator(sel).first
        tag = (await loc.evaluate("el => el.tagName.toLowerCase()")).strip()
        if tag == "select":
            try:  # 先按 value，再按可见文本
                await loc.select_option(value=text, timeout=ACTION_TIMEOUT_MS)
            except Exception:  # noqa: BLE001
                await loc.select_option(label=text, timeout=ACTION_TIMEOUT_MS)
            return f"已下拉选择 {sel} = {text!r}。"
        # 电商站（京东/淘宝）的搜索框是 React 延迟渲染：snapshot 时元素在 DOM 里，
        # 但 fill 时它还不可见/不可编辑，硬等 10s 必超时。先短等可见，再退到 JS 原生
        # setter 赋值（React 受控组件只认原生 value setter 派发的 input/change 事件）。
        filled = False
        try:
            await loc.wait_for(state="visible", timeout=2_500)
            await loc.fill(text, timeout=3_000)
            filled = True
        except Exception:  # noqa: BLE001 - 不可见或被遮挡，走 JS 兜底
            pass
        if not filled:
            # 选择器压根没匹配到元素时，loc.evaluate 会继承 context 默认 10s 超时，
            # 白等一轮还报 "Locator.evaluate: Timeout"。先 count 一下，零命中立刻
            # 明确失败，让模型换 selector，而不是干等。
            try:
                if await loc.count() == 0:
                    return f"browser fill 失败：选择器没匹配到元素：{sel}。先 browser snapshot 拿正确的 [n] 引用号。"
            except Exception:  # noqa: BLE001 - count 本身失败就继续走兜底
                pass
            js = (
                "(el, v) => {"
                " const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;"
                " Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);"
                " el.dispatchEvent(new Event('input', {bubbles: true}));"
                " el.dispatchEvent(new Event('change', {bubbles: true}));"
                "}"
            )
            try:
                await loc.evaluate(js, text)
                filled = True
                via = "（JS 赋值兜底）"
            except Exception as e:  # noqa: BLE001
                return f"browser fill 失败：元素不可见且 JS 赋值也失败：{e}"
        else:
            via = ""
        return f"已填入 {sel} ← {text[:50]!r}{via}。需要的话 browser press Enter 提交。"

    async def _act_press(self, page, args) -> str:
        key = str(args.get("key") or "Enter").strip()
        await page.keyboard.press(key)
        try:
            await page.wait_for_load_state("domcontentloaded", timeout=8_000)
        except Exception:  # noqa: BLE001
            pass
        return f"已按键 {key}。当前页：{await page.title()} | {page.url}"

    async def _act_scroll(self, page, args) -> str:
        dy = float(args.get("dy") or 600)
        await page.mouse.wheel(0, dy)
        await page.wait_for_timeout(300)
        return f"已滚动 {dy:+.0f}px。要看得更准可 browser screenshot。"

    async def _act_screenshot(self, page, args, ctx) -> str:
        workspace = ctx.get("workspace") or os.getcwd()
        target = _desktop.default_shot_path(workspace)
        await page.screenshot(path=target, full_page=bool(args.get("full_page")), timeout=20_000)
        width, height = _desktop.png_size(target)
        size_kb = os.path.getsize(target) / 1024.0
        note = ""
        if args.get("inject", True) is not False:
            append_image = ctx.get("append_image")
            if callable(append_image):
                import base64
                with open(target, "rb") as f:
                    b64 = base64.b64encode(f.read()).decode("ascii")
                try:
                    await append_image(target, f"data:image/png;base64,{b64}")
                    note = "已注入对话，可以直接看图。"
                except Exception as e:  # noqa: BLE001
                    note = f"图片注入失败（{e}），只能按路径引用。"
            else:
                note = "当前环境没有视觉通道，只能按路径引用。"
        return (
            f"已截图（{'整页' if args.get('full_page') else '视口'}）：{target}\n"
            f"尺寸 {width}x{height}，{size_kb:.0f}KB。{note}\n"
            "先描述看到的界面再决定下一步；看不清局部就用 full_page 或先 scroll。"
        )

    def _act_console(self) -> str:
        buf = type(self)._console_buf
        if not buf:
            return "控制台没有消息（页面很干净，或还没触发报错）。"
        return "控制台最近消息：\n" + "\n".join(buf[-20:])

    async def _snapshot_head(self, page) -> str:
        try:
            lines = await page.evaluate(_SNAPSHOT_JS)
        except Exception:  # noqa: BLE001
            return "（页面结构暂取不到，可 browser snapshot 重取）"
        return "\n".join(lines[:20]) + ("\n…（browser snapshot 看全量）" if len(lines) > 20 else "")
