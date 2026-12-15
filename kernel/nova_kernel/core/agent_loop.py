"""AgentRunLoop - the core loop: model thinks → tool executes → repeat.

This is the HEART of DevAgent. Simple, reliable, observable.

Flow:
1. Build prompt (system + memory + context + tool schemas)
2. Call model (streaming) with retry on failure
3. If model returns tool calls → execute tools → loop back to 2
4. If model returns text → yield to user
5. Repeat until done, max iterations reached, or max tokens exceeded

Design principles:
- Simple: every line has a reason to exist
- Reliable: errors don't crash, they recover
- Observable: every step emits events for UI to track
- Testable: each component is isolated
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Awaitable, Optional

from nova_kernel.core.interfaces import (
    Message, Role, ToolCall, ToolResult, StreamChunk, AgentConfig, Provider, AgentMode,
)
from nova_kernel.core.tool_registry import ToolRegistry
from nova_kernel.core.fail_fast import failure_key, note_failure

# 会改动工作区的工具：run 里第一次碰到它们，就自动给工作区拍一份快照。
# 审批可以关，但"关了之后必须能退回去"——快照是审批的替代品，不是它的补充。
_WRITE_TOOLS = {"write_file", "patch_file", "terminal", "git"}

# 可以并发预执行的**纯读**工具：不写盘、不审批、不依赖前一个工具的输出。
# 只读白名单保守起见不含 terminal / git / MCP 工具 —— 它们可能写、可能 block。
_READ_PARALLEL_TOOLS = {
    "read_file", "read_text_file", "read_multiple_files",
    "search_files", "list_directory", "list_files", "directory_tree",
    "view_image", "web_fetch", "fetch_url",
}

# 结论取证用：真正会落盘的工具 / 真正会执行外部命令的工具。
# 这两份名单只服务 get_verdict()，不参与审批与快照判断。
_VERDICT_WRITE_TOOLS = {
    "write_file", "patch_file", "edit_file", "apply_patch", "multi_edit",
    "create_file", "append_file", "delete_file", "move_file", "copy_file",
}
_VERDICT_EXEC_TOOLS = {"terminal", "run_command", "shell", "bash", "exec"}

# 工具被摘空（answer 模式）时注入的系统提示。
# 为什么必须有：system prompt 里照旧写着「你有 terminal / 能读写文件」，
# 但这一轮一个 schema 都没给，模型就会退回**文本协议**自己手写一段工具调用
# （DeepSeek 的 <｜｜DSML｜｜invoke ...> 等），外壳只认结构化 tool_calls，
# 这坨标记最后原样变成用户看到的乱码（线上会话 1ed0b46d2f2f 连崩三轮）。
_NO_TOOLS_NOTICE = (
    "【本轮没有任何工具】这一轮没有向你提供任何工具（terminal、文件读写、联网等全部不可用）。\n"
    "禁止输出任何工具调用语法或标记（例如 DSML、<|...|>、伪 JSON 调用），也不要声称已经执行过命令。\n"
    "如果用户要办的事必须动手才能完成，就直说「这需要动手，你再说一次我来做」，然后用中文正常回答。"
)

# 事中规划纪律（G4-C）：多步任务在裸奍时的内部提醒。与 _NO_TOOLS_NOTICE 同一通道哲学：
# 内部 user 消息，不进用户可见流。模型拿着工具干了很多步却从没提交过 update_plan，
# 多半是没有清单撑着——长任务跑偏的首要来源。提醒一次就好，反复纠缠只会烧 token。
_PLAN_REMIND_AFTER = 6
_PLAN_REMINDER = (
    "【内部纪律提醒】本次任务已经执行了多步工具调用，但你从未提交过任务清单（update_plan）。"
    "请立刻提交全量步骤清单：已完成步骤标 completed，正在做的标 in_progress，其余 pending；"
    "之后每完成一步就更新一次，全部完成时保证没有遗留的 pending/in_progress。"
    "这是内部提醒，不要向用户复述这条提醒本身。"
)

from nova_kernel.core.event_bus import EventBus
from nova_kernel.core.memory import MemoryManager
from nova_kernel.core.prompt_builder import PromptBuilder
from nova_kernel.core.tool_output import offload_if_large
from nova_kernel.core.context_compressor import (
    ContextCompressor, CompressionStrategy, CompressionStats, prune_old_tool_results,
)
from nova_kernel.core.self_healer import SelfHealer, get_healer

# === Soul modules ===
from nova_kernel.core.experience_engine import ExperienceEngine
from nova_kernel.core.task_reflection import TaskReflector
from nova_kernel.core.rules_manager import RulesManager
from nova_kernel.core.session_state import Scope, SessionState

logger = logging.getLogger(__name__)

# 模型请求错误分三类，处理方式完全不同：
#   overflow  → 压缩一轮再发（消息太长，重发原文必然再撞）
#   fatal     → 立刻失败（鉴权/模型名/参数错了，重试 3 次只是把同一个错误刷 3 遍）
#   transient → 退避重试（网络抖动、5xx、限流）
# 单独抽出来是可以被单测覆盖：这里的判断曾经漏了 400，
# 结果 8K 窗口的本地模型上整整刷了 3 次同样的 400 才放弃。
_OVERFLOW_MARKERS = (
    "exceeds the available context",
    "exceed_context_size",
    "context_length_exceeded",
    "maximum context length",
    "too many tokens",
)
_FATAL_MARKERS = (
    "authentication", "invalid api key", "api_key",
    "invalid_request", "permission", "model_not_found",
    "error 400", "error 401", "error 403", "error 404", "param incorrect",
)

# 连接被拒（本地模型没启动 / 端口写错 / 被代理拦）。跟"网络抖动"不是一回事：
# 抖动会自己好，这个不会——重试 4 次只是让用户对着转圈干等 30 秒，
# 最后拿到一句英文 All connection attempts failed，依然不知道该怎么办。
# 所以单独识别出来：立刻失败 + 翻成能照着做的中文。
# 注意别把 "connection reset by peer" 放进来，那是真的瞬时故障。
_CONN_MARKERS = (
    "all connection attempts failed",
    "connection refused",
    "failed to establish a new connection",
    "connect call failed",
    "nodename nor servname",
    "name or service not known",
    "getaddrinfo failed",
    # Windows 中文系统的 WinError 10061 被本地化成了中文，没有英文关键词
    "积极拒绝",
    "无法连接",
)


def is_connection_error(exc) -> bool:
    """端点根本连不上（区别于网络抖动）。"""
    err = str(exc).lower()
    return any(k in err for k in _CONN_MARKERS)


def connection_error_hint(base_url: str, exc) -> str:
    """把 httpx 的英文连接错误翻成用户能照着做的一句话。"""
    where = base_url or "模型端点"
    local = any(h in where for h in ("127.0.0.1", "localhost", "0.0.0.0"))
    if local:
        tail = (
            "本地模型服务没在跑——先双击「启动-16K单槽-给Nova用.bat」，"
            "等 8080 显示就绪后再重发这条消息。"
        )
    else:
        tail = "检查网络、系统代理和 models.json 里的 baseUrl。"
    return f"连不上模型端点 {where}。{tail}（原始错误：{exc}）"


def classify_model_error(exc) -> str:
    """把模型请求异常归类成 'overflow' / 'fatal' / 'transient'。"""
    if is_connection_error(exc):
        return "fatal"
    err = str(exc).lower()
    if any(k in err for k in _OVERFLOW_MARKERS):
        return "overflow"
    if any(k in err for k in _FATAL_MARKERS):
        return "fatal"
    return "transient"


def repair_tool_pairing(messages: list[Message]) -> list[Message]:
    """把消息序列修成网关能接受的结构。

    OpenAI 协议硬校验两件事：每条 role=tool 都要对应前面某条 assistant 的
    tool_calls；反过来 assistant 宣布的 tool_calls 也都要有响应。任何一边断了，
    请求直接 400（tool_call_id does not match a preceding assistant tool call）。

    这种断裂不是模型的问题，是本地裁剪造成的：压缩器按条数硬切窗口、
    resume 老会话、工具执行被中断，都会把配对切开。校验放在发请求前的
    唯一入口做，比在每个产生点各修一遍可靠。
    """
    out: list[Message] = []
    pending: dict[str, str] = {}  # tool_call_id -> 工具名，等待结果的调用
    anchor = 0  # 补齐用的占位插到这个位置之后（紧跟发起调用的 assistant）
    dropped = 0
    filled = 0

    def flush(reason: str) -> None:
        nonlocal pending, filled
        if not pending:
            return
        # 插在 assistant 后面而不是末尾：多条调用只回了一半时，
        # 补齐的占位要排在已有结果前面，顺序才是调用声明的顺序。
        out[anchor:anchor] = [
            Message(
                role=Role.TOOL,
                content=f"[工具 {name} 未返回结果：{reason}]",
                tool_call_id=cid,
                name=name,
            )
            for cid, name in pending.items()
        ]
        filled += len(pending)
        pending = {}

    for msg in messages:
        if msg.role == Role.TOOL:
            cid = msg.tool_call_id
            if cid and cid in pending:
                pending.pop(cid, None)
                out.append(msg)
            else:
                # 找不到发起调用的那条 assistant：这条结果没有归属，只能丢
                dropped += 1
            continue

        # 换到下一条正常消息了，说明上一批工具调用有的压根没回结果
        if pending:
            flush("后续消息已开始，该调用被中断")
        out.append(msg)
        if msg.role == Role.ASSISTANT and msg.tool_calls:
            pending = {tc.id: tc.name for tc in msg.tool_calls if tc.id}
            anchor = len(out)

    if pending:
        flush("本轮结束前没有返回")
    if dropped or filled:
        logger.warning(
            "修复工具配对：丢弃 %d 条孤立结果，补齐 %d 条缺失结果", dropped, filled
        )
    return out


class PartialStreamError(RuntimeError):
    """流已经吐出过内容就断了——这种请求不能整段重发。

    重发 = 同一份 prompt 再计一次费 + 用户看到前半段文字重复一遍。
    实测长会话里输入:输出 达到 600–1700:1（健康区间 20–50:1），
    大头就是这类"断了就从头再来"的重试。带上已产出的规模，让上层
    能给出"已保留 N 字，再发一句即可续上"的实话。
    """

    def __init__(self, cause: Exception, emitted_chars: int, emitted_tools: int) -> None:
        super().__init__(str(cause))
        self.cause = cause
        self.emitted_chars = emitted_chars
        self.emitted_tools = emitted_tools


# ======================================================================
# Agent State
# ======================================================================

class AgentState:
    """Agent execution states."""
    IDLE = "idle"
    THINKING = "thinking"
    EXECUTING = "executing"
    ERROR = "error"
    DONE = "done"


# ======================================================================
# Token Usage Tracking
# ======================================================================

@dataclass
class TokenUsage:
    """Track token consumption across the session."""
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    # 网关回传的**实付金额**（人民币）。中转站会在响应里给 cost_cny，
    # 已经算进缓存折扣和峰谷价，比本地价目表估的准得多。
    billed_cost: float = 0.0

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens

    def update(self, usage: dict[str, int]) -> None:
        self.input_tokens += usage.get("prompt_tokens", 0) or usage.get("input_tokens", 0) or 0
        self.output_tokens += usage.get("completion_tokens", 0) or usage.get("output_tokens", 0) or 0
        # 各家叫法不一样：DeepSeek 用 prompt_cache_hit_tokens，OpenAI 用
        # prompt_tokens_details.cached_tokens。之前只读 cached_tokens，导致命中
        # 永远是 0 —— 也就等于对"缓存到底有没有生效"全瞎（实测网关是支持的，
        # 同一前缀第 3 次调用命中 10752/10849）。
        cached = (
            usage.get("cached_tokens")
            or usage.get("prompt_cache_hit_tokens")
            or (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
            or 0
        )
        self.cached_tokens += cached
        # 实付金额：有的网关放 cost_cny，有的放 cost。没有就保持 0，不猜。
        try:
            raw = usage.get("cost_cny")
            if raw is None:
                raw = usage.get("cost")
            if raw is not None:
                self.billed_cost += float(raw)
        except (TypeError, ValueError):
            pass

    def summary(self) -> dict:
        return {
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cached_tokens": self.cached_tokens,
            "total_tokens": self.total_tokens,
            "billed_cost": round(self.billed_cost, 6),
        }


# ======================================================================
# Approval callback type
# ======================================================================

ApprovalCallback = Callable[[ToolCall], Awaitable[bool]]


# ======================================================================
# AgentRunLoop
# ======================================================================

class AgentRunLoop:
    """
    The main agent loop. Simple, reliable, observable.

    Usage:
        agent = AgentRunLoop(provider, tools, event_bus, memory, config)
        async for chunk in agent.run("fix the bug"):
            print(chunk, end="")
    """

    def __init__(
        self,
        provider: Provider,
        tools: ToolRegistry,
        event_bus: EventBus,
        memory: MemoryManager,
        config: AgentConfig,
        experience_engine: ExperienceEngine | None = None,
        task_reflector: TaskReflector | None = None,
        rules_manager: RulesManager | None = None,
    ):
        self.provider = provider
        self.tools = tools
        self.event_bus = event_bus
        self.memory = memory
        self.config = config
        self.prompt_builder = PromptBuilder(memory, config)
        self.messages: list[Message] = []
        self.iteration = 0
        # Per-run tool authorization mask: None=all; []=no tools (answer mode);
        # named list=only these. Registration is not disclosure is not authorization.
        self._tool_mask: set[str] | None = None

        # Soul modules
        self.experience_engine = experience_engine
        self.task_reflector = task_reflector
        self.rules_manager = rules_manager
        self._current_task_context: str = ""

        # Token usage tracking
        self.usage = TokenUsage()
        # 单价统一按 USD / 1M tokens 计价（与 cost_tracker.MODEL_PRICING 同口径）。
        # cost_per_1k_* 两个旧字段保留仅为兼容外部读取，不再参与算价——它们
        # 曾把 provider 的 /1M 单价当 /1k 用，算出的成本放大 1000 倍。
        self.cost_per_1k_input: float = 0.0
        self.cost_per_1k_output: float = 0.0
        self._model_pricing: dict = {"input": 0.0, "output": 0.0}
        # 单价是否来自真实价目表；否 = 只能用同族兜底估算，账本要标明是估算
        self.price_known: bool = False
        self.cost_estimated: bool = False

        # Retry settings
        self.max_retries: int = 3
        self.retry_base_delay: float = 1.0
        # 单次流"静默"上限：超过这么久没有任何 chunk 就判定连接已死。
        # httpx 的 read timeout 对 SSE 是逐 chunk 计时，供应商发心跳（注释行）时
        # 永远不触发——之前一次 run 就这样挂到 15 分钟看门狗才收尾。
        try:
            self.stream_idle_timeout: float = float(os.environ.get("NOVA_STREAM_IDLE_TIMEOUT", "120"))
        except ValueError:
            self.stream_idle_timeout = 120.0
        # 单次模型调用总时长上限：推理模型可能"一直思考"不停，只看静默时长抓不住
        try:
            self.model_call_timeout: float = float(os.environ.get("NOVA_MODEL_CALL_TIMEOUT", "600"))
        except ValueError:
            self.model_call_timeout = 600.0
        # 推理进度回调（acp 层用来给前端推"思考中 Ns"）
        self._thinking_cb = None
        self._thinking_t0: float = 0.0
        self._thinking_last: float = 0.0

        # Max token budget (0 = unlimited)
        self.max_total_tokens: int = 0

        # Approval callback
        self._approval_callback: ApprovalCallback | None = None

        # Blocking user-question callback (ask_user tool; async (question, options) -> str|None)
        self._user_input_callback = None

        # Plan callback (update_plan tool; async (steps) -> None)
        self._plan_callback = None

        # Extra per-tool context entries injected by the host (e.g. append_image)
        self._tool_context_extra: dict = {}
        # 内置技能全文（稳定前缀，利于前缀缓存）。由 acp_server 在构造时注入。
        self._skills_text: str | None = None

        # Tool lifecycle hooks (PreToolUse/PostToolUse). pre: async (name, args) -> None|str
        #   return str = deny with reason; post: async (name, args, result) -> None (observe only)
        self._pre_tool_hooks: list = []
        self._post_tool_hooks: list = []

        # State tracking
        self._state: str = AgentState.IDLE
        self._consecutive_errors: int = 0
        self._max_consecutive_errors: int = 3
        # 超窗后是否已经压缩过一轮（每次 run 只尝试一次，避免压缩-重试死循环）
        self._overflow_compacted: bool = False

        # 后台任务持引用。asyncio 官方文档明确要求：create_task 的返回值
        # 若无人引用，可能在下一个 GC 周期被回收成 "Task was destroyed but
        # it is pending"。反思就挂在这上面。
        self._bg_tasks: set = set()
        self._reflection_timeout: float = 25.0
        self._healed_this_run: int = 0

        # Context compressor
        self._context_compressor: ContextCompressor | None = None
        self._auto_compress_enabled: bool = True

        # Self-healing system
        self._healer: SelfHealer = get_healer()
        # 工具自动重试回调：把"第几次重试/为什么重试"发到事件管线，
        # 让外壳和 UI 能看到自愈过程，而不是只留在 Python 日志里。
        self._healer.set_retry_callback(self._emit_tool_retry)

        # Event callback for real-time UI updates (tool calls, results, etc.)
        self._on_event: Optional[Callable[[str, dict], Awaitable[None]]] = None
        # 压缩阈值：窗口的 55%。原来 0.80 的教训——外壳把 contextWindow 配成 100 万时，
        # 触发线就成了 80 万 token，比真实会话（线上实测最长 35 万）还大，压缩器永远
        # 轮不到干活，于是每步都带全量历史重发，单 run 输入跑到千万级。
        self._compact_threshold: float = 0.55
        # 软上限：不管外壳把窗口配多大，单次请求携带的上下文都不超过这个数。
        # 窗口是"模型能吃多少"，不是"我们该喂多少"——喂多少都是按 token 计费的。
        # 0 表示关闭（回到纯按窗口比例的老行为）。
        # 默认 24000 的依据：线上实测单次调用中位 4.8 万、输入:输出 600–1700:1，
        # 而 system 提示本身只占 ~6K，其余全是"二十来回合里反复搬运的历史"。
        # 24K 大约是"system + 最近十条"的合理水位，再往上加只涨账单不涨产出。
        try:
            self._soft_token_cap: int = int(os.environ.get("NOVA_CONTEXT_SOFT_CAP", "24000"))
        except (TypeError, ValueError):
            self._soft_token_cap = 24000
        # 上下文预算必须由外壳按模型的真实窗口下发。写死 128000 的后果：
        # 挂 16K 的本地模型（llama.cpp）时压缩永远不会触发，请求超窗后
        # 被服务端静默截断 —— 模型丢掉开头的系统提示，却以为自己还记得。
        try:
            self._context_length: int = int(os.environ.get("NOVA_CONTEXT_WINDOW", "128000"))
        except (TypeError, ValueError):
            self._context_length = 128000
        if self._context_length <= 0:
            self._context_length = 128000

        # Original task for context recovery
        self._original_task: str = ""

        # 编辑后校验：写文件成功后查语法 + 影响面（code_agent 的入口）
        self._edit_verifier = None
        if os.environ.get("NOVA_POST_EDIT", "1") != "0":
            try:
                from nova_kernel.core.post_edit import EditVerifier

                self._edit_verifier = EditVerifier(
                    project_root=getattr(config, "workspace", ".") or ".",
                    enabled=True,
                )
            except Exception as e:  # 校验是增强项，加载失败不能拖垮主链路
                logger.warning("编辑后校验不可用: %s", e)

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def set_approval_callback(self, callback: ApprovalCallback) -> None:
        """Set callback for tool approval (TUI/CLI/Web can override)."""
        self._approval_callback = callback

    def set_user_input_callback(self, callback) -> None:
        """Set callback for blocking user questions (used by ask_user tool).

        callback: async (question: str, options: list[str]) -> str | None
        """
        self._user_input_callback = callback

    def set_tool_context_extra(self, extra: dict) -> None:
        """Merge extra entries into every tool execution context."""
        self._tool_context_extra.update(extra or {})

    def register_pre_tool_hook(self, fn) -> None:
        """PreToolUse hook: async (tool_name, args) -> None | str (str = deny with reason)."""
        self._pre_tool_hooks.append(fn)

    def register_post_tool_hook(self, fn) -> None:
        """PostToolUse hook: async (tool_name, args, tool_result) -> None (observe only)."""
        self._post_tool_hooks.append(fn)

    async def _run_pre_tool_hooks(self, name: str, args: dict):
        for fn in self._pre_tool_hooks:
            try:
                verdict = await fn(name, args)
                if isinstance(verdict, str) and verdict:
                    return verdict  # deny with reason
            except Exception as e:
                logger.warning("pre_tool hook error (ignored): %s", e)
        return None

    async def _run_post_tool_hooks(self, name: str, args: dict, result) -> None:
        for fn in self._post_tool_hooks:
            try:
                await fn(name, args, result)
            except Exception as e:
                logger.warning("post_tool hook error (ignored): %s", e)

    def set_plan_callback(self, callback) -> None:
        """Set callback for plan updates (used by update_plan tool).

        callback: async (steps: list[dict]) -> None
        """
        self._plan_callback = callback

    def set_event_callback(
        self, callback: Optional[Callable[[str, dict], Awaitable[None]]]
    ) -> None:
        """Set callback receiving agent-level events ("tool_call" / "tool_result")."""
        self._on_event = callback

    async def _emit_tool_retry(
        self, tool_name: str, attempt: int, max_retries: int, error_msg: str
    ) -> None:
        """Forward a tool-retry notice to the event pipeline (best-effort)."""
        if self._on_event is None:
            return
        try:
            await self._on_event("tool_retry", {
                "name": tool_name,
                "attempt": attempt,
                "max_retries": max_retries,
                "error": str(error_msg)[:300],
            })
        except Exception as e:  # 通知失败不能影响重试主链路
            logger.debug("tool_retry event failed: %s", e)

    def _mask_tool_call_secrets(self, tool_calls: list) -> None:
        """把工具参数里的凭据真值换回 <SECRET_n> 占位符（append 到消息/发事件之前）。

        模型可能拿到明文（例如用户在普通对话里给了密码）后直接写进工具参数。
        落盘与事件流只允许占位符；工具执行时 _substitute_secrets 会把占位符
        换回真值，所以这里脱敏不影响执行闭环。
        """
        secrets = (self._tool_context_extra or {}).get("secrets") or {}
        if not secrets:
            return
        for tc in tool_calls or []:
            args = tc.arguments
            try:
                if isinstance(args, dict):
                    tc.arguments = {
                        k: self._mask_secret_value(v, secrets) for k, v in args.items()
                    }
                elif isinstance(args, str):
                    tc.arguments = self._mask_secret_value(args, secrets)
            except Exception as e:
                logger.debug("secret mask failed: %s", e)

    @staticmethod
    def _mask_secret_value(value, secrets: dict):
        if not isinstance(value, str) or not value:
            return value
        for placeholder, real in secrets.items():
            if real and real in value:
                value = value.replace(real, placeholder)
        return value

    async def _emit_notice(self, text: str) -> None:
        """Forward a transient run notice (model retry / backoff) to the UI.

        Never raises: a notice failure must not break the retry path.
        """
        if self._on_event is None:
            return
        try:
            await self._on_event("notice", {"text": str(text)[:300]})
        except Exception as e:
            logger.debug("notice event failed: %s", e)

    def set_thinking_callback(self, callback) -> None:
        """callback(seconds: float, chars: int) — 推理模型"正在想"的进度（节流后调用）。"""
        self._thinking_cb = callback

    def _start_thinking_clock(self) -> None:
        self._thinking_t0 = time.monotonic()
        self._thinking_last = 0.0

    async def _emit_thinking(self, chars: int) -> None:
        """把思维链进度推给前端（最多 2 秒一次）。

        推理模型（火山 ark-code、DeepSeek-R1 等）在产出正文前会先吐几分钟
        reasoning_content；这些 chunk 以前被静默丢弃，前端只看见"正在思考…"
        一动不动，最后被 15 分钟看门狗当卡死杀掉。
        """
        cb = self._thinking_cb
        if cb is None or not self._thinking_t0:
            return
        now = time.monotonic()
        if now - self._thinking_last < 2.0:
            return
        self._thinking_last = now
        try:
            await cb(round(now - self._thinking_t0, 1), chars)
        except Exception as e:
            logger.debug("thinking event failed: %s", e)

    def set_iteration_callback(self, cb: Optional[Callable[[], Awaitable[None]]]) -> None:
        """Set callback fired after each loop iteration (checkpoint hook)."""
        self._on_iteration = cb

    async def _checkpoint(self) -> None:
        """Fire the per-iteration callback (best-effort, never breaks the loop)."""
        cb = getattr(self, "_on_iteration", None)
        if cb is None:
            return
        try:
            await cb()
        except Exception as e:
            logger.debug("iteration checkpoint failed: %s", e)

    def set_session_state(self, state: SessionState | None) -> None:
        """注入会话状态。update_plan 会据此维护 task 层：开始记断点，全完成即清。"""
        self._session_state = state

    def set_skills_text(self, text: str | None) -> None:
        """注入内置技能全文（放在系统提示的稳定段，利于前缀缓存）。"""
        self._skills_text = (text or None)

    def set_compact_threshold(self, threshold: float) -> None:
        """Set the ratio of the context window at which auto-compression kicks in."""
        self._compact_threshold = max(0.1, min(0.99, float(threshold)))

    def enable_auto_compress(self, enabled: bool = True) -> None:
        """Toggle automatic context compression."""
        self._auto_compress_enabled = bool(enabled)

    def _estimate_context_tokens(self) -> int:
        """粗估当前上下文体量，CJK 加权：中文 ≈1 token/字，ASCII ≈0.25 token/字符。

        以前是 `字符数 // 4`——那是英文经验值。中文一个字实际吃 0.9–1.2 个 token，
        也就是把中文上下文低估了 6 倍。后果不是"数字不准"，而是**所有按预算做的
        取舍全部失灵**：实际已经 30 万 token，估算只有 7 万，折叠永远走最轻的
        一档（保留最近 8 条原文），单次请求一路贴到软上限才收手。线上实测单 run
        输入 200 万 token，就是这么积累出来的。

        这里不用 tiktoken 全量编码：每回合都要跑一次，几十万字符编码太慢。
        按字符类别加权，误差在 20% 以内，足够驱动折叠力度的档位选择。
        """
        na = nn = 0          # ASCII 字符数 / 非 ASCII 字符数
        for m in self.messages or []:
            c = getattr(m, "content", "")
            parts = [c] if isinstance(c, str) else [
                p.get("text") for p in (c or [])
                if isinstance(p, dict) and isinstance(p.get("text"), str)
            ] if isinstance(c, list) else []
            tc = getattr(m, "tool_calls", None) or []
            for t in tc:
                args = getattr(t, "arguments", None)
                if isinstance(args, str):
                    parts.append(args)
            for s in parts:
                if not isinstance(s, str) or not s:
                    continue
                a = len(s.encode("ascii", "ignore"))
                na += a
                nn += len(s) - a
        return int(na * 0.25 + nn * 1.0)


    # ------------------------------------------------------------------
    # 只读工具并发预取
    # ------------------------------------------------------------------
    async def _prefetch_read_tools(self, tool_calls) -> dict:
        """把连续的只读工具并发执行，结果按 tool_call_id 缓存。

        为什么这么切：真实耗时在"执行"这一段，而审批 / 前置钩子 / 取证 / 落库
        必须按顺序来（谁先谁后有语义）。所以只把执行提前并行，记账仍在主循环里。
        上限 NOVA_TOOL_WORKERS（默认 4），写操作与审批类工具绝不进这里。
        """
        try:
            limit = int(os.environ.get("NOVA_TOOL_WORKERS", "4"))
        except ValueError:
            limit = 4
        if limit <= 1:
            return {}

        # 找出长度 >= 2 的连续只读段
        runs, cur = [], []
        for tc in tool_calls:
            tool = None
            try:
                tool = self.tools.get(tc.name)
            except Exception:
                tool = None
            usable = (
                tc.name in _READ_PARALLEL_TOOLS
                and tool is not None
                and not getattr(tool, "needs_approval", lambda: False)()
            )
            if usable:
                cur.append(tc)
            else:
                if len(cur) >= 2:
                    runs.append(cur)
                cur = []
        if len(cur) >= 2:
            runs.append(cur)
        if not runs:
            return {}

        sem = asyncio.Semaphore(limit)
        out: dict = {}

        async def _one(tc):
            tool_ctx = dict(self._tool_context_extra)
            tool_ctx.setdefault("workspace", getattr(self.config, "workspace", None))
            async with sem:
                try:
                    res, _recovered = await self._healer.execute_with_healing(
                        name=tc.name, args=tc.arguments, execute_fn=self.tools.execute,
                        schema=None,   # 预取阶段不做参数修复，失败照原样交给主循环
                        context=tool_ctx,
                    )
                    out[tc.id] = res
                except Exception as e:  # 失败留空：主循环会自己再跑一遍并记录错误
                    logger.debug("prefetch failed for %s: %s", tc.name, e)

        for run in runs:
            await asyncio.gather(*[_one(tc) for tc in run])
        if out:
            logger.info("并发预取 %d 个只读工具（上限 %d）", len(out), limit)
        return out

    # ------------------------------------------------------------------
    # 老工具输出折叠（不调模型，每回合跑）
    # ------------------------------------------------------------------

    def _prune_tool_results(self) -> int:
        """Fold old tool outputs into one-line receipts; returns how many folded.

        开关走环境变量，方便出问题时一键关掉：
          NOVA_TOOL_PRUNE=0            关掉
          NOVA_TOOL_KEEP_RECENT=8      最近 8 条工具结果保留原文（超预算会再收）
          NOVA_TOOL_PRUNE_CHARS=400    折叠时保留开头多少字
          NOVA_TOOL_PRUNE_BUDGET=0     上下文超这个估算值就再收一档；0=跟软上限联动
        """
        if os.environ.get("NOVA_TOOL_PRUNE", "1") == "0":
            return 0
        try:
            keep_recent = int(os.environ.get("NOVA_TOOL_KEEP_RECENT", "8"))
            keep_chars = int(os.environ.get("NOVA_TOOL_PRUNE_CHARS", "400"))
            budget = int(os.environ.get("NOVA_TOOL_PRUNE_BUDGET", "0"))
        except ValueError:
            keep_recent, keep_chars, budget = 8, 400, 0

        # 预算默认跟上下文软上限联动，而不是写死 20 万：
        # 触发线是 min(窗口×0.55, 软上限)，软上限一调低，写死的 budget 就永远
        # 够不着，折叠永远停在"保留 8 条 + 头 400 字"这个最浅一档（线上就是这个状态：
        # 单次仍在背 6 万 token 历史，而真正新增的工具输出只有 2 千）。
        if budget <= 0:
            budget = max(20000, int(self._soft_token_cap * 0.8))

        # 预算制：光靠"保留最近 8 条"不够 —— 实测单次调用输入中位 48 万 token、
        # 输入:输出 = 318:1（健康区间 20–50:1）。上下文越长，每回合越贵，
        # 20–50 个回合就是 O(n²)。这里按估算 token 再收一档：
        #   >60000  只留最近 3 条原文，折叠头 200 字
        #   >150000 只留最近 1 条原文，折叠头 120 字
        try:
            est = self._estimate_context_tokens()
        except Exception:
            est = 0
        if est > 400000:
            keep_recent, keep_chars = min(keep_recent, 1), min(keep_chars, 120)
        elif est > budget:
            keep_recent, keep_chars = min(keep_recent, 3), min(keep_chars, 200)
        folded = prune_old_tool_results(self.messages, keep_recent=keep_recent, keep_chars=keep_chars)
        if folded:
            logger.info("折叠 %d 条老工具输出（保留最近 %d 条原文）", folded, keep_recent)
        return folded

    def set_sub_agent_manager(self, manager: Any) -> None:
        """Attach the sub-agent manager used by delegation tools."""
        self._sub_agent_manager = manager

    def set_skill_manager(self, manager: Any) -> None:
        """Attach the skill manager (skills are injected into the system prompt)."""
        self._skill_manager = manager

    def set_edit_verifier(self, verifier: Any) -> None:
        """替换默认的编辑后校验器（None 表示关闭）。"""
        self._edit_verifier = verifier

    async def _verify_edit(self, tool_name: str, raw_args: Any, result: Any) -> str:
        """写文件成功后做一次校验，返回要塞进工具结果的补充文本。"""
        if self._edit_verifier is None or getattr(result, "is_error", False):
            return ""
        try:
            from nova_kernel.core.post_edit import parse_edited_paths

            args = raw_args
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except Exception:
                    return ""
            if not isinstance(args, dict):
                return ""
            paths = parse_edited_paths(tool_name, args)
            if not paths:
                return ""
            report = await self._edit_verifier.verify(paths)
            if report is None:
                return ""
            text = report.to_tool_text()
            logger.info("编辑后校验 [%s]: ok=%s 影响 %d 文件",
                        tool_name, report.ok, len(report.affected_files))
            return text
        except Exception as e:
            logger.warning("编辑后校验执行失败: %s", e)
            return ""

    async def compact_context(self, focus: str | None = None):
        """Force a context compression pass and return its stats."""
        if self._context_compressor is None:
            # strategy 是 compress() 的参数，不是构造函数参数（构造传它会 TypeError）。
            self._context_compressor = ContextCompressor(
                provider=self.provider,
                context_length=self._context_length,
            )
        try:
            # 同 _maybe_compress：只传真实存在的参数；返回的新列表必须写回，
            # 否则超窗自救会用原样 messages 重发，再撞一次窗。
            compressed, stats = await self._context_compressor.compress(
                self.messages,
                strategy=CompressionStrategy.SUMMARY,
                focus=focus,
            )
            if compressed is not None and stats and stats.tokens_after < stats.tokens_before:
                self.messages = compressed
                logger.info(
                    "Manual compaction: %.1f%% reduction (%d → %d tokens)",
                    stats.reduction_percent, stats.tokens_before, stats.tokens_after,
                )
            return stats
        except Exception as e:
            logger.error("Manual context compaction failed: %s", e)
            return None

    def set_messages(self, messages: list[Message]) -> None:
        """Set conversation messages (e.g., when resuming a session)."""
        self.messages = messages

    def get_messages(self) -> list[Message]:
        """Get current conversation messages."""
        return self.messages

    def get_usage_summary(self) -> dict[str, Any]:
        """Get token usage summary (含金额、是否实价、是否为估算)."""
        summary = self.usage.summary()
        summary.update(self.get_cost_info())
        return summary

    def get_state(self) -> dict[str, Any]:
        """Get current agent state for monitoring."""
        return {
            "state": self._state,
            "iteration": self.iteration,
            "consecutive_errors": self._consecutive_errors,
            "messages": len(self.messages),
            "total_tokens": self.usage.total_tokens,
        }

    def reset(self) -> None:
        """Reset agent state for a new conversation."""
        self.messages = []
        self.iteration = 0
        self.usage = TokenUsage()
        self._state = AgentState.IDLE
        self._consecutive_errors = 0
        self._original_task = ""

    def reset_state(self) -> None:
        """Reset error state for recovery."""
        self._state = AgentState.IDLE
        self._consecutive_errors = 0

    def set_model_pricing(self, model: str) -> None:
        """按模型名从 cost_tracker 单价表（唯一事实源）装载单价，单位 USD/1M。"""
        from nova_kernel.core.cost_tracker import _lookup_pricing
        price = _lookup_pricing(model or "")
        self._model_pricing = {
            "input": float(price.get("input", 0.0)),
            "output": float(price.get("output", 0.0)),
        }
        self.price_known = (
            self._model_pricing["input"] > 0 or self._model_pricing["output"] > 0
        )
        self.cost_estimated = not self.price_known

    def estimate_cost(self) -> float:
        """按 USD / 1M tokens 口径估算本轮成本。

        以前这里两个单价恒为 0.0（构造时写死、全仓无赋值点），
        于是 AGENT_END 的 estimated_cost 永远是 0——成本核算整条链路断路。
        现在单价从 cost_tracker 取；价目表里没有的模型走同族兜底，
        并置 cost_estimated=True，账本明确区分"实价"与"估算"。
        """
        # 网关给了实付金额就用它：那里面已经包含缓存折扣、峰谷价、渠道倍率，
        # 本地价目表永远猜不准（当前这个中转站峰谷差一倍）。
        if self.usage.billed_cost > 0:
            return round(self.usage.billed_cost, 6)

        from nova_kernel.core.cost_tracker import _lookup_pricing

        price = self._model_pricing
        if not self.price_known:
            fallback = _lookup_pricing("deepseek-chat")
            price = {
                "input": float(fallback.get("input", 0.0)),
                "output": float(fallback.get("output", 0.0)),
            }
        cost = (
            self.usage.input_tokens * price["input"]
            + self.usage.output_tokens * price["output"]
        ) / 1_000_000
        return round(cost, 6)

    def get_cost_info(self) -> dict:
        """成本三件套：金额 + 是否实价 + 是否为估算。"""
        return {
            "estimated_cost": self.estimate_cost(),
            "price_known": bool(self.price_known),
            "cost_estimated": bool(self.cost_estimated and self.usage.billed_cost <= 0),
            "cost_billed": round(self.usage.billed_cost, 6),
            "cost_currency": "CNY" if self.usage.billed_cost > 0 else "USD",
        }

    # ------------------------------------------------------------------
    # 取证与结论（verdict）
    # ------------------------------------------------------------------

    def _sync_plan_to_task_state(self, steps: list[dict]) -> None:
        """把 update_plan 映射进 TASK 层；逻辑在 session_state 里（可单测）。

        状态维护绝不能打断主循环，所以异常一律吞掉。
        """
        if self._session_state is None:
            return
        try:
            from nova_kernel.core.session_state import sync_plan_to_task_state

            sync_plan_to_task_state(self._session_state, steps)
        except Exception as e:  # noqa: BLE001
            logger.debug("plan→task 状态同步失败（忽略）：%s", e)

    def _record_evidence(self, name: str, args: dict | None, result: Any) -> None:
        """把一次工具调用的真实后果记进账本。

        只认 is_error=False 的结果——工具自己报错时，文件到底写没写进去是未知的，
        不能算作"已改动"。
        """
        ev = getattr(self, "_evidence", None)
        if ev is None:
            ev = self._evidence = {"written": set(), "commands": 0, "tools_ok": 0, "tools_err": 0}
        if getattr(result, "is_error", False):
            ev["tools_err"] += 1
            # 留一份最后一条错误给经验库用。只有"失败了"这个事实没什么用；
            # "哪个工具、报了什么"才能在下次遇到相似任务时被召回。
            try:
                _c = getattr(result, "content", "")
                if _c:
                    self._last_tool_error = f"[{name}] {str(_c)[:400]}"
            except Exception:
                pass
            return
        ev["tools_ok"] += 1
        args = args or {}
        if name in _VERDICT_WRITE_TOOLS:
            target = ""
            for key in ("path", "file_path", "filename", "file", "target"):
                v = args.get(key)
                if isinstance(v, str) and v.strip():
                    target = v.strip()
                    break
            # 拿不到路径也要记一笔，用序号占位：没路径不代表没写
            ev["written"].add(target or f"<{name}#{ev['tools_ok']}>")
        elif name in _VERDICT_EXEC_TOOLS:
            ev["commands"] += 1

    def get_verdict(self) -> dict:
        """本轮结论：verified / claimed / incomplete。

        这是内核自己对"到底做成了没有"的判定，供外壳直接展示与对账。
        外壳侧的 completion-gate 是另一层（拿 git 真值复核），两层互不替代：
        内核这一层回答"我动过什么"，git 那一层回答"工作区实际变了没有"。
        """
        ev = getattr(self, "_evidence", None) or {}
        written = len(ev.get("written") or ())
        commands = int(ev.get("commands") or 0)
        errors = int(ev.get("tools_err") or 0)
        ok = int(ev.get("tools_ok") or 0)

        if written > 0 and errors == 0:
            verdict = "verified"
            reason = f"内核实测写入 {written} 个文件"
        elif written > 0:
            verdict = "incomplete"
            reason = f"写入 {written} 个文件，但另有 {errors} 次工具失败"
        elif commands > 0 and errors == 0:
            verdict = "verified"
            reason = f"内核实测执行 {commands} 条命令，全部成功"
        elif commands > 0:
            verdict = "incomplete"
            reason = f"执行 {commands} 条命令，其中 {errors} 次工具失败"
        elif errors > 0:
            # 工具全失败、一次都没成：不能算"只是在聊"，得让上层看见是动手了没成
            verdict = "incomplete"
            reason = f"{errors} 次工具调用全部失败，工作区没有任何改动"
        elif ok > 0:
            verdict = "claimed"
            reason = f"只做了 {ok} 次读取/查询，工作区没有任何改动"
        else:
            verdict = "claimed"
            reason = "本轮未调用任何工具（纯对话）"

        return {
            "verdict": verdict,
            "wroteFiles": written,
            "ranCommands": commands,
            "toolErrors": errors,
            "reason": reason,
        }

    # ------------------------------------------------------------------
    # Main Loop
    # ------------------------------------------------------------------

    def set_task_anchor(self, task: str, source_turn: int = 0) -> None:
        """Pin the current task (delegates to PromptBuilder context tier)."""
        self.prompt_builder.set_task_anchor(task, source_turn)

    def set_tool_mask(self, mask) -> None:
        """Set per-run tool authorization mask.
        None=all tools; []=no tools (answer mode); named list=only these.
        The intent gate passes [] for answer mode so the model cannot even
        see tool schemas, preventing "ask one thing, write a whole project".
        """
        if mask is None:
            self._tool_mask = None
        else:
            self._tool_mask = set(str(x) for x in mask if x)

    async def run(
        self,
        user_input: str,
        images: list[str] | None = None,
        conv_id: str = "",
    ) -> AsyncIterator[str]:
        """Run the agent loop, yielding output chunks.

        Args:
            user_input: The user's message.
            images: Optional base64 data or http URLs attached to this user turn;
                    provider assembles them into image_url content blocks.
            conv_id: 当前会话标识，只用于给自动抽取的记忆打来源（G1-M2-A）。

        Yields:
            Text chunks as they stream from the model.
        """
        self.iteration = 0
        self._state = AgentState.IDLE
        # 本轮起始时刻：经验库要记 duration_ms，不然每条经验的耗时都是 0。
        self._run_started_at = time.time()
        # 本次 run 的工具使用跟踪：纯问答（一次工具都没调）不该被"无工具调用"
        # 看门狗轰炸——那会逼着模型在闲聊场景里硬凑工具调用，并把警告原文
        # 泄漏进对话流。只有"干着干着活突然只动嘴"才值得提醒。
        self._used_tools_this_run = False
        self._no_tool_warned_once = False
        # 事中规划纪律（G4-C）：update_plan 用没用、动了多少次工具，run 收尾要对账。
        self._plan_steps: list[dict] | None = None   # 最近一次 update_plan 的全量快照
        # 会话运行状态（三层：turn/task/durable）。由外壳注入；None 时不启用，
        # 保持 run() 可独立运行（测试/裸跑）。
        self._session_state: SessionState | None = None
        self._tool_calls_this_run = 0
        self._plan_reminded_once = False
        # 失败即停：同一 (工具, 参数) 连续失败到阈值就终止本轮。
        # 没有这条，模型会把同一个注定失败的命令一直重试到迭代上限，
        # 每轮都烧 token、每轮都拿到同样的错误，最后还可能报「完成」。
        self._failure_counts: dict[str, int] = {}
        self._auto_checkpointed = False
        # 本轮取证账本：写成功的文件、执行成功的命令、失败过的工具次数。
        # 只由工具真实结果更新，模型说的话一个字都不进这里。
        self._evidence: dict[str, Any] = {
            "written": set(), "commands": 0, "tools_ok": 0, "tools_err": 0,
        }
        # 本轮自愈重试次数（只增不减，run 开始归零）
        self._healed_this_run = 0
        self._healer.reset_no_tool_call_count()

        # Capture original task
        if not self._original_task:
            self._original_task = user_input

        # === Step 2/4: task anchor drift notice ===
        # If a task anchor is pinned and this message looks like a new task rather
        # than a follow-up, inject a soft notice into volatile (tail) so the model
        # asks for confirmation instead of silently drifting. Non-blocking.
        try:
            anchor = getattr(self.prompt_builder, "_task_anchor", "")
            if anchor and self.prompt_builder.check_drift(user_input, anchor):
                self.prompt_builder.set_volatile_context([
                    "【任务锚点提醒】当前钉住的任务是「" + anchor[:80] + "」。"
                    "用户这条消息看起来是新任务；先用一句话确认"
                    "「这是对上一任务的补充，还是新任务？」，再继续。"
                ])
        except Exception:
            pass

        # === G1-M2-A: 自动抽事实 ===
        # 原来 auto_extract 定义了却没有任何调用点 —— "每轮结束自动抽事实落盘"
        # 等于从未发生过。这里在每轮开头抽（用户原话是唯一可信来源），
        # 抽到即按 PROMOTE_TAGS 落盘，并带上本轮 conv_id 便于日后撤销。
        # 抽到的候选要摆到人眼前（记忆候选卡）：只写日志的话，用户永远不知道
        # 系统替他记住了什么，闭环就缺了「看得见」这一环。每轮重置，避免重复上报。
        self._last_memory_candidates = []
        if self.memory and user_input.strip():
            try:
                _added = self.memory.auto_extract(user_input, conv_id=conv_id) or []
                self._last_memory_candidates = [
                    {
                        "id": getattr(e, "id", ""),
                        "text": getattr(e, "text", ""),
                        "tags": list(getattr(e, "tags", []) or []),
                    }
                    for e in _added
                ]
            except Exception as exc:  # 记忆抽取失败不影响本轮
                logging.getLogger(__name__).warning("auto_extract failed: %s", exc)

        # === SOUL: Retrieve relevant experience ===
        experience_context = ""
        if self.experience_engine:
            try:
                similar = self.experience_engine.retrieve_similar(user_input, limit=3)
                if similar:
                    parts = ["## Relevant Past Experiences"]
                    for exp in similar:
                        if exp.similarity < 0.1:
                            continue
                        status = "✓" if exp.outcome == "success" else "✗"
                        parts.append(f"- {status} {exp.task_summary} (similarity: {exp.similarity:.0%})")
                        if exp.approach:
                            parts.append(f"  Approach: {exp.approach[:200]}")
                        if exp.fix_applied:
                            parts.append(f"  Fix: {exp.fix_applied[:200]}")
                    experience_context = "\n".join(parts)
                    logger.info("Injected %d similar experiences", len(similar))
            except Exception as e:
                logger.warning("Experience retrieval failed: %s", e)

        # === SOUL: Get active rules for this task ===
        rules_context = ""
        if self.rules_manager:
            try:
                rules = await self.rules_manager.select_rules_for_task(user_input, max_rules=3)
                if rules:
                    rules_context = "\n".join(f"- {r.name}: {r.content[:200]}" for r in rules)
                    logger.info("Injected %d rules", len(rules))
            except Exception as e:
                logger.warning("Rules retrieval failed: %s", e)

        # Store context for prompt builder
        self._current_task_context = "\n\n".join(filter(None, [experience_context, rules_context]))

        # Inject soul context into prompt builder
        if self._current_task_context:
            self.prompt_builder.set_soul_context(self._current_task_context)

        # Add user message（图片随本轮消息附上，provider 组装成 image_url）
        self.messages.append(Message(role=Role.USER, content=user_input, images=list(images or [])))

        # Context compression if needed
        await self._maybe_compress()

        # Build full message list with system prompt
        full_messages = self._build_full_messages()

        # 本轮工具被摘空时，必须明说「没有工具」——否则模型会用文本协议手写
        # 一段工具调用（见 _NO_TOOLS_NOTICE 的注释）。
        if self._tool_mask is not None and not self._tool_mask:
            full_messages.insert(1, Message(role=Role.SYSTEM, content=_NO_TOOLS_NOTICE))

        await self.event_bus.emit_async(EventBus.AGENT_START, {"input": user_input})

        while self.iteration < self.config.max_iterations:
            # Check token budget
            if self.max_total_tokens > 0 and self.usage.total_tokens >= self.max_total_tokens:
                yield f"\n[Max token limit reached ({self.max_total_tokens} tokens). Stopping.]\n"
                break

            self.iteration += 1

            # Get tool schemas, filtered by per-run authorization mask.
            # Registration is not disclosure is not authorization.
            tool_schemas = self.tools.to_openai_schema()
            if self._tool_mask is not None:
                tool_schemas = [
                    t for t in tool_schemas
                    if (t.get("function") or {}).get("name") in self._tool_mask
                ]

            # Stream from model
            response_text = ""
            reasoning_text = ""
            tool_calls: list[ToolCall] = []
            chunk_usage: dict[str, Any] = {}
            stream_finish: str | None = None  # 本轮流是怎么结束的（length/incomplete/stop）

            self._state = AgentState.THINKING
            self._start_thinking_clock()
            try:
                async for chunk in self._stream_with_retry(full_messages, tool_schemas):
                    if chunk.delta:
                        response_text += chunk.delta
                        await self.event_bus.emit_async(EventBus.MODEL_CHUNK, {"text": chunk.delta})
                        yield chunk.delta
                    if chunk.reasoning_delta:
                        # 思维链只累积（回传 API / 存档用），绝不 yield 给用户流——
                        # 否则火山/DeepSeek 等推理模型的英文推理会裸奔进对话正文。
                        reasoning_text += chunk.reasoning_delta
                        await self._emit_thinking(len(reasoning_text))
                    if chunk.tool_calls:
                        tool_calls.extend(chunk.tool_calls)
                    if chunk.usage:
                        chunk_usage = chunk.usage
                    if chunk.done and chunk.finish_reason:
                        stream_finish = chunk.finish_reason
            except PartialStreamError as e:
                # 半截答案已经流给用户了。这里既不能重发（重复计费 + 重复正文），
                # 也不该报"运行失败"——把已产出的正文落库，明确告诉用户怎么续。
                self._consecutive_errors = 0
                self._state = AgentState.DONE
                await self.event_bus.emit_async(
                    EventBus.AGENT_ERROR, {"error": str(e.cause), "partial": True}
                )
                await self._emit_notice(
                    "输出中断：模型流在第 %d 字处断开，这段已经保留。"
                    "为了不把同一段 prompt 再计一次费，不自动重发——回一句「继续」就能接上（原因：%s）"
                    % (e.emitted_chars, e.cause)
                )
                if response_text or reasoning_text:
                    self.messages.append(Message(
                        role=Role.ASSISTANT,
                        content=response_text,
                        reasoning=reasoning_text if reasoning_text else None,
                    ))
                if tool_calls:
                    # 残缺的 tool_calls 不能执行：参数可能只到一半。
                    logger.warning("流中断，丢弃 %d 个不完整 tool_calls", len(tool_calls))
                break

            except Exception as e:
                kind = classify_model_error(e)

                # 上下文超窗：重发一模一样的 messages 只会再撞一次，
                # 先压缩一轮（每次 run 只做一次，压完还超说明窗口根本不够用）。
                if kind == "overflow" and not self._overflow_compacted:
                    self._overflow_compacted = True
                    await self._emit_notice(
                        f"请求超出模型上下文窗口，先压缩一轮再继续：{e}"
                    )
                    try:
                        await self.compact_context()
                    except Exception as ce:
                        logger.warning("Context compaction failed: %s", ce)
                    full_messages = self._build_full_messages()
                    continue

                # 确定性错误（含压缩后仍然超窗）：不重试，直接失败并说清原因。
                if kind in ("overflow", "fatal"):
                    self._state = AgentState.ERROR
                    await self.event_bus.emit_async(EventBus.AGENT_ERROR, {"error": str(e)})
                    if is_connection_error(e):
                        raise RuntimeError(
                            connection_error_hint(getattr(self.provider, "base_url", "") or "", e)
                        ) from e
                    raise RuntimeError(f"模型请求失败（不可重试）：{e}") from e

                self._consecutive_errors += 1
                self._state = AgentState.ERROR
                await self.event_bus.emit_async(EventBus.AGENT_ERROR, {"error": str(e)})

                if self._consecutive_errors >= self._max_consecutive_errors:
                    # 连续失败到上限：抛出去让上层报失败，
                    # 别把"[Error: …]"当正文 yield——那会被当成一段正常回答落库。
                    raise RuntimeError(
                        f"模型连续 {self._consecutive_errors} 次失败：{e}"
                    ) from e

                delay = 2.0 * self._consecutive_errors
                # 重试提示走通知通道，不进回答正文
                await self._emit_notice(
                    f"模型请求失败，{delay:.0f}s 后重试（{self._consecutive_errors}/{self._max_consecutive_errors}）：{e}"
                )
                await asyncio.sleep(delay)
                full_messages = self._build_full_messages()
                continue

            # Success — reset error counter
            self._consecutive_errors = 0
            self._overflow_compacted = False

            # Update token usage
            if chunk_usage:
                self.usage.update(chunk_usage)
                # 网关这一轮实付多少，当场记进账本（不猜、不按本地表换算）
                try:
                    from .billing_ledger import record_usage
                    record_usage(
                        chunk_usage,
                        model=getattr(self.config, "model", "") or "",
                        source="kernel",
                    )
                except Exception:
                    pass

            # 逐次调用埋点：单轮成本 = 单次 prompt 大小 × 调用次数，这两个数以前
            # 都只能靠事后从网关账本反推（输入:输出 600:1 那种异常根本看不出来）。
            logger.warning(
                "[llm] #%d msgs=%d 本步出字=%d 工具=%d | 累计 in=%d cache=%d out=%d ¥%.4f",
                self.iteration, len(self.messages), len(response_text), len(tool_calls),
                self.usage.input_tokens, self.usage.cached_tokens, self.usage.output_tokens,
                self.usage.billed_cost,
            )

            # Add assistant message
            # 正文只存 response_text；思维链单独存 reasoning（不兜底进正文，
            # 否则用户会看到推理模型的内部推理文本）。
            final_content = response_text
            # ===== 截断诊断 =====
            # 上游把流掐断 / 撞 max_tokens 时，provider 会在收尾 chunk 带上 finish_reason。
            # 以前无论哪种都当正常回答落库，用户看到断在半个词上的源码、或撞了 16384
            # 输出上限后正文全空（推理吃光预算）却一声不吭。这里把"不完整"明确说出来，
            # 并且作为一段 delta 流给前端，保证屏幕上看到的和落库的完全一致。
            # 只在没有工具调用的最终回答上加——中间步的截断由下一轮正常接续。
            _truncated = (not tool_calls) and stream_finish in ("length", "incomplete")
            if _truncated:
                if not response_text.strip():
                    _note = ("⚠️ 这一轮模型把输出额度用在了思考上，正文一个字都没生成。"
                             "回一句「重试」我再来一次；要写长文档/源码的话，说一声我让它直接写进文件，不走对话正文。")
                else:
                    _note = ("\n\n⚠️ 上面的内容被截断了（模型输出到达上限或连接中断），不是完整结果。"
                             "回一句「继续」我接着往下写；要是源码，建议让我直接写进文件更稳。")
                final_content = response_text + _note
                response_text = final_content  # 落库 / MODEL_DONE / 前端 delta 三处一致
                yield _note
                await self.event_bus.emit_async(EventBus.MODEL_CHUNK, {"text": _note})
                logger.warning("[llm] 输出截断已标注：finish=%s 正文字数=%d", stream_finish, len(response_text) - len(_note))
            self._mask_tool_call_secrets(tool_calls)
            assistant_msg = Message(
                role=Role.ASSISTANT,
                content=final_content,
                tool_calls=tool_calls,
                reasoning=reasoning_text if reasoning_text else None,
            )
            self.messages.append(assistant_msg)
            full_messages.append(assistant_msg)

            await self.event_bus.emit_async(EventBus.MODEL_DONE, {
                "text": response_text,
                "tool_calls": len(tool_calls),
                "usage": self.usage.summary(),
            })

            # If no tool calls, we're done
            if not tool_calls:
                # 纯问答：本次 run 从未调用过任何工具，说明任务是解释/闲聊类，
                # 直接结束，绝不注入"请使用工具"警告（否则模型会被逼着硬调
                # task_report 等工具来"自证"，浪费轮次还污染对话）。
                if not self._used_tools_this_run:
                    break
                # 事中规划纪律：干了不少活却从没建过清单——多步任务在裸奍。
                # 内部提醒一次给模型补建的机会；提醒过就不再纠缠（防烧 token）。
                if (
                    not self._plan_reminded_once
                    and self._plan_steps is None
                    and self._tool_calls_this_run >= _PLAN_REMIND_AFTER
                    and self.iteration < self.config.max_iterations - 1
                ):
                    self._plan_reminded_once = True
                    logger.warning(
                        "Plan never submitted after %d tool calls, injecting plan reminder",
                        self._tool_calls_this_run,
                    )
                    self.messages.append(Message(role=Role.USER, content=_PLAN_REMINDER))
                    full_messages = self._build_full_messages()
                    continue
                # 任务进行中突然只动嘴：内部提醒一次（不进用户流），若模型
                # 仍然不调工具就放行结束，避免无限循环烧 token。
                no_tool_warning = self._healer.check_no_tool_calls()
                if no_tool_warning and not self._no_tool_warned_once and self.iteration < self.config.max_iterations - 1:
                    self._no_tool_warned_once = True
                    logger.warning("No tool calls for %d turns, injecting warning", self._healer._no_tool_call_count)
                    # 注意：警告只作为内部 user 消息注入上下文，不再 yield 给用户
                    self.messages.append(Message(role=Role.USER, content=no_tool_warning))
                    full_messages = self._build_full_messages()
                    continue  # Let agent try with the warning (one chance only)
                break

            # Execute tools
            self._state = AgentState.EXECUTING
            # 只读工具并发预取：真正并行的是"执行"这一段，记账（事件/钩子/取证/落库）
            # 仍然按原顺序在下面的循环里逐条做，所以顺序与可观测性都不变。
            prefetched = await self._prefetch_read_tools(tool_calls)
            for tc in tool_calls:
                tool = self.tools.get(tc.name)

                # Reset no-tool-call counter (we have a tool call)
                self._healer.reset_no_tool_call_count()
                self._used_tools_this_run = True
                self._tool_calls_this_run += 1
                # 事中规划纪律：记下最近一次 plan 全量快照（工具本身是幂等快照语义），
                # 收尾对账「有没有遗留未完成步骤」就认这份账，不认模型的话。
                if tc.name == "update_plan":
                    _steps = (tc.arguments or {}).get("steps") if isinstance(tc.arguments, dict) else None
                    if isinstance(_steps, list):
                        self._plan_steps = _steps
                        self._sync_plan_to_task_state(_steps)

                # Emit tool_call event
                if self._on_event:
                    await self._on_event("tool_call", {
                        "id": tc.id,
                        "name": tc.name,
                        "arguments": tc.arguments,
                    })

                # Check approval
                if tool and not self.config.auto_approve and (
                    tool.needs_approval() or getattr(self.config, "approve_all", False)
                ):
                    approved = await self._request_approval(tc)
                    if not approved:
                        self.messages.append(Message(
                            role=Role.TOOL,
                            content="User denied this action.",
                            tool_call_id=tc.id,
                            name=tc.name,
                        ))
                        if self._on_event:
                            await self._on_event("tool_result", {
                                "id": tc.id,
                                "name": tc.name,
                                "content": "User denied this action.",
                                "is_error": True,
                            })
                        continue

                # 改文件前自动打点（每个 run 只打一次，失败不阻塞任务）
                if not self._auto_checkpointed and tc.name in _WRITE_TOOLS:
                    self._auto_checkpointed = True
                    await self._auto_checkpoint()

                # Execute with self-healing (retry + auto-repair)
                try:
                    # Get tool schema for argument repair
                    tool_schema = None
                    if tool:
                        try:
                            schema = tool.to_openai_schema()
                            tool_schema = schema.get("function", {}).get("parameters", {})
                        except Exception:
                            pass

                    # PreToolUse hooks（返回字符串 = 带理由拒绝）
                    deny_reason = await self._run_pre_tool_hooks(tc.name, tc.arguments)
                    if deny_reason:
                        self.messages.append(Message(
                            role=Role.TOOL, content=f"Blocked by hook: {deny_reason}",
                            tool_call_id=tc.id, name=tc.name,
                        ))
                        if self._on_event:
                            await self._on_event("tool_result", {
                                "id": tc.id, "name": tc.name,
                                "content": f"Blocked by hook: {deny_reason}", "is_error": True,
                            })
                        continue

                    # Per-tool execution context: interactive ask_user channel etc.
                    tool_ctx: dict = dict(self._tool_context_extra)
                    tool_ctx.setdefault("workspace", getattr(self.config, "workspace", None))
                    if self._user_input_callback is not None:
                        tool_ctx["ask_user"] = self._user_input_callback
                    if self._plan_callback is not None:
                        tool_ctx["on_plan"] = self._plan_callback

                    # 只读工具若已在预取阶段并发跑完，直接取结果（省下的正是串行等待）
                    if tc.id in prefetched:
                        result, was_recovered = prefetched.pop(tc.id), False
                    else:
                        result, was_recovered = await self._healer.execute_with_healing(
                            name=tc.name,
                            args=tc.arguments,
                            execute_fn=self.tools.execute,
                            schema=tool_schema,
                            context=tool_ctx,
                        )

                    # If execute_with_healing returned a string (error message), wrap it
                    if isinstance(result, str):
                        result = ToolResult(content=result, is_error=True)
                    elif not hasattr(result, 'content'):
                        result = ToolResult(content=str(result), is_error=False)

                    if was_recovered:
                        self._healer.record_recovery(f"auto-retry {tc.name}")
                        # 单独计数：全局 healer 是单例、跨 run 累加，不能直接比。
                        # 这个数只服务"本轮有没有踩过坑又爬出来"的判断。
                        self._healed_this_run += 1
                        logger.info("Tool %s recovered after healing", tc.name)

                except Exception as e:
                    logger.error("Tool failed [%s]: %s", tc.name, e, exc_info=True)
                    result = ToolResult(
                        content=f"Tool error: {type(e).__name__}: {e}",
                        is_error=True,
                    )
                    self._healer._record_error(tc.name, str(e), "fatal")

                # 编辑后校验：写文件成功后立刻查语法与影响面，结果并进工具结果
                verify_note = await self._verify_edit(tc.name, tc.arguments, result)
                content = result.content
                if verify_note:
                    content = f"{content}\n\n{verify_note}"

                # PostToolUse hooks（观察者，不可改结果）
                await self._run_post_tool_hooks(tc.name, tc.arguments, result)

                # 取证：这次工具调用到底改变了什么。结论（verdict）只认这里数出来的东西，
                # 不认模型自己说"已修改"。内核是唯一承重墙之后，这里就是唯一可信账本。
                self._record_evidence(tc.name, tc.arguments, result)

                # 大输出落盘（写入时截断，不是事后改写历史 —— 后者会打掉前缀缓存）
                content = offload_if_large(
                    content, tool=tc.name, call_id=tc.id,
                    root=getattr(self.config, "workspace", None) or os.getcwd(),
                )
                self.messages.append(Message(
                    role=Role.TOOL,
                    content=content,
                    tool_call_id=tc.id,
                    name=tc.name,
                ))

                # Emit tool_result event
                if self._on_event:
                    await self._on_event("tool_result", {
                        "id": tc.id,
                        "name": tc.name,
                        "content": content[:2000],  # Truncate for UI
                        "is_error": getattr(result, 'is_error', False),
                    })

                # 失败即停（断路器）：同一个工具 + 同一份参数反复失败，
                # 说明模型在原地打转。继续把控制权交回模型只会得到第三次、
                # 第四次同样的错误，所以这里直接终止本轮并说清原因。
                abort_reason = self._note_tool_failure(tc, result)
                if abort_reason:
                    self._state = AgentState.ERROR
                    raise RuntimeError(abort_reason)

            # Rebuild messages for next iteration
            full_messages = self._build_full_messages()

            # Context compression if needed
            await self._maybe_compress()
            full_messages = self._build_full_messages()

            # Checkpoint: persist progress so a crash mid-run can resume
            # from the last completed iteration instead of starting over.
            await self._checkpoint()

        # Done
        self._state = AgentState.DONE

        # === G1-M3-D: 每轮收尾做一次分层淘汰 ===
        # prune 只在真删到东西时才落盘，空跑只是遍历内存，成本可忽略。
        if self.memory:
            try:
                dropped = self.memory.prune()
                if dropped:
                    logger.info("memory prune: %s", dropped)
            except Exception as exc:
                logger.warning("memory prune failed: %s", exc)
        # === 事中规划纪律：收尾对账 plan 遗留 ===
        # 与「声称 vs 真相」同一哲学：清单里还有 pending/in_progress 就不算全部完成。
        # 提醒走通知通道（不进正文、不判失败——计划可能是用户主动叫停的），
        # 把事实亮给人看，去留由人决定。
        try:
            if self._plan_steps:
                _leftover = [
                    s for s in self._plan_steps
                    if isinstance(s, dict) and s.get("status") in ("pending", "in_progress")
                ]
                if _leftover:
                    _titles = "、".join(str(s.get("title") or "")[:40] for s in _leftover[:5])
                    await self._emit_notice(
                        f"收尾对账：任务清单还有 {len(_leftover)} 步未完成（{_titles}）。"
                        "本轮按「未全部完成」记录，可继续对话让模型接着做。"
                    )
        except Exception:  # 对账不该成为新的故障点
            pass

        # 先亮结论再收尾：外壳拿到 done 时就已经知道这一轮到底做了什么，
        # 不必再去猜"模型说改了"和"git 说没改"哪个可信。
        verdict = self.get_verdict()
        if self._on_event:
            try:
                await self._on_event("verdict", verdict)
            except Exception as e:  # 结论发不出去不能影响正常收尾
                logger.debug("verdict event failed: %s", e)
        await self.event_bus.emit_async(EventBus.AGENT_END, {
            "iterations": self.iteration,
            "messages": len(self.messages),
            "usage": self.usage.summary(),
            "estimated_cost": self.estimate_cost(),
            "price_known": bool(self.price_known),
            "cost_estimated": bool(self.cost_estimated),
            "verdict": verdict,
        })

        # final_content 是 while 循环里才赋值的；走到这里循环可能一次都没执行过，
        # 直接引用会 UnboundLocalError。兜一层，拿不到就当空串。
        final_content = locals().get("final_content", "") or ""

        # === SOUL: 经验沉淀（先记硬事实，再决定要不要花模型钱去反思） ===
        # 顺序有讲究：经验是纯代码写库，零成本零延迟，每轮都该记；
        # 反思要再调一次模型，只在真出意外时才做（见 _should_reflect）。
        should_reflect, reflect_reason = self._should_reflect(verdict)
        exp_id = ""
        if self.experience_engine:
            try:
                exp_id = self._record_experience(user_input, verdict, final_content)
            except Exception as e:  # 记经验失败绝不能影响对话收尾
                logger.warning("经验记录失败（不影响对话）：%s", e)

        if should_reflect and self.task_reflector:
            self._schedule_reflection(user_input, exp_id, reflect_reason)

    # ------------------------------------------------------------------
    # Soul: 经验沉淀与反思
    # ------------------------------------------------------------------

    def _should_reflect(self, verdict: dict) -> tuple[bool, str]:
        """这一轮值不值得再花一次模型调用去反思。

        原来的门槛是 ``len(messages) >= 4``，几乎每轮对话都命中：
        每轮多烧一次 1024 tokens，产出的大概率是"要仔细检查文件""先验证再交付"
        这类套话；写进记忆后稀释了真正有用的条目 —— 有记忆反而比没记忆更笨。

        只在"真出过意外"时反思，因为意外里才有可迁移的因果：
          - verdict 为 incomplete / claimed：动手了没成，或说做了但内核没看到证据
          - 本轮有工具调用失败
          - 本轮工具被自愈重试过（踩了坑又爬出来，坑本身值得记）
          - 模型请求连续失败过
        """
        v = (verdict or {}).get("verdict", "")
        if v in ("incomplete", "claimed"):
            return True, v

        ev = getattr(self, "_evidence", None) or {}
        if int(ev.get("tools_err") or 0) > 0:
            return True, "tool_error"

        if getattr(self, "_healed_this_run", 0) > 0:
            return True, "self_healed"

        if self._consecutive_errors > 0:
            return True, "model_retry"

        return False, ""

    def _record_experience(
        self, user_input: str, verdict: dict, final_content: str
    ) -> str:
        """把这一轮落成一条经验（纯代码，不调模型）。

        outcome 不能只看 ``_consecutive_errors``：那只能反映"模型请求"失败，
        反映不了工具全挂、或模型嘴上说做完了但其实什么都没动。用 verdict 映射：
          verified   → success（内核真看到了写入/命令）
          incomplete → 有失败：tools_ok=0 时算 failure，否则 partial
          claimed    → partial（说做了，但没证据）
          chat       → success（纯聊天不值得记失败）
        """
        engine = self.experience_engine
        v = (verdict or {}).get("verdict", "")
        ev = getattr(self, "_evidence", None) or {}
        tools_ok = int(ev.get("tools_ok") or 0)
        tools_err = int(ev.get("tools_err") or 0)

        if v == "incomplete":
            outcome = "failure" if tools_ok == 0 else "partial"
        elif v == "claimed":
            outcome = "partial"
        else:
            outcome = "success"

        # 工具名从本轮的 assistant 消息里取。原来写成
        #   [tc.name for tc in self.messages if hasattr(tc, 'name')]
        # —— messages 里是 Message 对象，没有 name 属性，永远得到空列表。
        used_tools: list[str] = []
        for m in self.messages:
            for tc in (getattr(m, "tool_calls", None) or []):
                name = getattr(tc, "name", "")
                if name and name not in used_tools:
                    used_tools.append(name)

        written = list(ev.get("written") or [])
        error_msg = str(getattr(self, "_last_tool_error", "") or "")[:500]

        # 相似任务已有记录 → 加权而不是再存一条。
        # 这是"越用越准"的关键：同一个坑踩五次，权重涨五次，而不是存五条一样的。
        try:
            similar = engine.retrieve_similar(user_input, limit=1)
            if similar and similar[0].similarity > 0.55 and similar[0].outcome == outcome:
                engine.update_weight(similar[0].id, outcome)
                logger.info(
                    "经验加权 %s（相似度 %.2f，outcome=%s）",
                    similar[0].id, similar[0].similarity, outcome,
                )
                return similar[0].id
        except Exception as e:
            logger.debug("相似经验检索失败，直接新建：%s", e)

        duration_ms = 0.0
        try:
            elapsed = time.time() - self._run_started_at
            # 只接受 0 到 24 小时之间。超出说明 _run_started_at 没初始化（比如
            # 单测里造的对象）或者系统时钟跳了，记成 1.7e12 毫秒没有任何意义。
            if 0 <= elapsed <= 86400:
                duration_ms = elapsed * 1000.0
        except Exception:
            duration_ms = 0.0

        return engine.record(
            task_summary=user_input[:200],
            outcome=outcome,
            approach=(final_content or "")[:500],
            error_message=error_msg,
            fix_applied="",
            tools_used=used_tools,
            files_involved=written[:20],
            duration_ms=duration_ms,
            model_used=self.config.model,
            tokens_used=self.usage.total_tokens,
            tags=[v] if v else [],
        )

    def _schedule_reflection(self, user_input: str, exp_id: str, reason: str) -> None:
        """把反思丢到后台跑，不等它。

        不能 ``await``：``chat/streamDone`` 是在 ``agent.run()`` 返回之后才发的
        （acp_server.py 里 `async for chunk in agent.run(...)` 之后），
        反思如果再等一次模型（3~8 秒），用户就会看到"字都出完了还在转圈"。
        """
        # 快照消息列表：后台任务跑的时候 self.messages 可能已经被下一轮改了。
        snapshot = list(self.messages)
        manager = getattr(self, "rules_manager", None)
        reflector = self.task_reflector

        async def _run() -> None:
            try:
                reflection = await asyncio.wait_for(
                    reflector.reflect(messages=snapshot, task_summary=user_input[:200]),
                    timeout=self._reflection_timeout,
                )
            except asyncio.TimeoutError:
                logger.info("反思超时（>%.0fs），跳过本轮", self._reflection_timeout)
                return
            except Exception as e:
                logger.warning("反思失败：%s", e)
                return

            if not reflection or not reflection.has_insights:
                logger.debug("反思无有效产出（原因=%s），不写记忆", reason)
                return

            logger.info(
                "反思产出（%s）：%d 条模式 / %d 条坑 / %d 条知识",
                reason,
                len(reflection.patterns), len(reflection.pitfalls),
                len(reflection.knowledge),
            )
            if manager:
                try:
                    await manager.evolve_from_reflection(
                        patterns=reflection.patterns,
                        pitfalls=reflection.pitfalls,
                        knowledge=reflection.knowledge,
                        tags=list(reflection.tags or []) + ([reason] if reason else []),
                    )
                except Exception as e:
                    logger.warning("规则进化失败：%s", e)

        try:
            task = asyncio.create_task(_run())
            self._bg_tasks.add(task)
            task.add_done_callback(self._bg_tasks.discard)
        except RuntimeError:
            logger.debug("当前没有运行中的事件循环，跳过反思")

    # ------------------------------------------------------------------
    # Context Compression
    # ------------------------------------------------------------------

    def _build_full_messages(self) -> list[Message]:
        """统一入口：已加载工具给完整 schema，未加载工具只给名字。

        每轮都重算，所以模型 load_tools 之后下一轮立刻能看到新工具的 schema。
        """
        tools = self.tools
        if hasattr(tools, "list_active"):
            active = tools.list_active()
            inactive = tools.list_inactive()
        else:  # 兼容只实现了 list_tools 的旧/mock 注册表
            active = tools.list_tools() if hasattr(tools, "list_tools") else tools
            inactive = []
        return self.prompt_builder.build(
            repair_tool_pairing(self.messages), active,
            inactive_tools=inactive, skills=self._skills_text,
        )

    async def _maybe_compress(self) -> None:
        """Compress context if approaching threshold."""
        # 先折老工具输出（每回合都跑，不调模型）：折叠跟"窗口满没满"无关——
        # 实测同一会话每回合等待 2.7s → 5.5s，涨的全是这些再也用不到的工具输出。
        # 放在阈值判断之前，是因为 NOVA_CONTEXT_WINDOW=1e6 时阈值要 80 万 token 才触发，
        # 等于永远不压缩（压缩器在，但轮不到它干活）。
        self._prune_tool_results()

        if not self._auto_compress_enabled:
            return

        # 用压缩器自己的精确计数（tiktoken，CJK 2 token/字），不要再用 chars//4：
        # 中文实际占用是 chars/4 的 8 倍，糙估会导致该压的时候永远不触发。
        if self._context_compressor is None:
            # strategy 是 compress() 的参数，不是构造函数参数（构造传它会 TypeError）。
            self._context_compressor = ContextCompressor(
                provider=self.provider,
                context_length=self._context_length,
            )
        estimated_tokens = self._context_compressor.estimate_messages_tokens(self.messages)

        # 触发线 = min(窗口 × 阈值, 软上限)。软上限是这次修的重点：模型能吃 1M
        # 不代表每步就该发 1M，长期挂着 30 万 token 的历史跑，每一步都在按量付费。
        trigger = int(self._context_length * self._compact_threshold)
        if self._soft_token_cap > 0:
            trigger = min(trigger, self._soft_token_cap)
        if estimated_tokens < trigger:
            return

        try:
            # 这里以前传了 compress() 不存在的 target_ratio / preserve_recent，
            # 每次必抛 TypeError 又被 except 吞掉 = 压缩从未真正执行过。
            # 正确契约只有 (messages, strategy, focus)，且返回的是**新列表**：
            # 不写回 self.messages，等于压了也白压。
            compressed, stats = await self._context_compressor.compress(
                self.messages,
                strategy=CompressionStrategy.SUMMARY,
                target_tokens=trigger,
            )
            # 摘要压完还超（超长会话 / 摘要模型不可用）→ 滑窗兜底。
            # 宁可丢中间段落，也别让下一轮再来一次。
            if (
                compressed is not None
                and self._context_compressor.estimate_messages_tokens(compressed) >= trigger
            ):
                logger.warning(
                    "摘要压缩后仍超预算（%d ≥ %d tokens），改用滑窗兜底",
                    self._context_compressor.estimate_messages_tokens(compressed),
                    trigger,
                )
                compressed, stats = await self._context_compressor.compress(
                    self.messages,
                    strategy=CompressionStrategy.SLIDING_WINDOW,
                )
            if compressed is not None and stats and stats.tokens_after < stats.tokens_before:
                self.messages = compressed
                logger.info(
                    "Compressed context: %.1f%% reduction (%d → %d tokens)",
                    stats.reduction_percent, stats.tokens_before, stats.tokens_after,
                )
                await self._emit_notice(
                    "上下文已压缩：%d → %d tokens" % (stats.tokens_before, stats.tokens_after)
                )
        except Exception as e:
            # 不再静默：长会话带着超窗 prompt 继续跑，模型会丢掉系统提示却以为自己记得。
            logger.error("Context compression failed: %s", e)

    # ------------------------------------------------------------------
    # Approval
    # ------------------------------------------------------------------

    async def _auto_checkpoint(self) -> None:
        """第一次要改工作区时拍一份快照，并把 id 告诉用户。

        失败只记日志 + 提示"本次不可回滚"，绝不让快照问题拖垮任务——
        回滚是安全网，不是前置条件。
        """
        if os.environ.get("NOVA_CHECKPOINT") == "0":
            return
        try:
            from nova_kernel.core import checkpoint as _ckpt

            started = time.monotonic()
            meta = _ckpt.create(
                getattr(self.config, "workspace", None) or os.getcwd(),
                label="auto: " + (self._original_task or "")[:60],
            )
            cost = time.monotonic() - started
            logger.info("auto checkpoint %s: %d files, %.1fs",
                        meta["id"], meta["files"], cost)
            # 快照是安全网，不是用户需要读的信息：默认只写日志，不往对话里插提示。
            # 想看见就用 NOVA_CHECKPOINT_NOTICE=1 打开。
            if os.environ.get("NOVA_CHECKPOINT_NOTICE") == "1":
                await self._emit_notice(
                    f"改动前已创建快照 {meta['id']}（{meta['files']} 个文件，{cost:.1f}s）；"
                    "需要时用 rollback 还原（默认只预览）。"
                )
        except Exception as e:  # noqa: BLE001
            logger.warning("auto checkpoint failed: %s", e)
            if os.environ.get("NOVA_CHECKPOINT_NOTICE") == "1":
                await self._emit_notice(f"快照创建失败（{e}）——本次改动不可回滚，请谨慎操作。")

    def _failure_key(self, tool_call: ToolCall) -> str:
        """同一工具 + 同一份参数 = 同一个失败键（实现在 core/fail_fast.py）。"""
        return failure_key(
            getattr(tool_call, "name", "?"), getattr(tool_call, "arguments", None)
        )

    def _note_tool_failure(self, tool_call: ToolCall, result: Any) -> str | None:
        """记一次工具结果；触发断路器时返回终止原因，否则 None。

        策略本体在 core/fail_fast.py（无依赖，可单测）。
        """
        return note_failure(
            self._failure_counts,
            getattr(tool_call, "name", "?"),
            getattr(tool_call, "arguments", None),
            getattr(result, "content", ""),
            bool(getattr(result, "is_error", False)),
        )

    async def _request_approval(self, tool_call: ToolCall) -> bool:
        """Request user approval for a tool call."""
        if self._approval_callback:
            try:
                return await self._approval_callback(tool_call)
            except Exception as e:
                logger.error("Approval callback failed: %s", e)
                return False
        # Default: auto-approve
        return True

    # ------------------------------------------------------------------
    # Retry Logic
    # ------------------------------------------------------------------

    async def _stream_with_retry(
        self,
        messages: list[Message],
        tool_schemas: list[dict],
    ) -> AsyncIterator[StreamChunk]:
        """Stream from the provider with automatic retry on failure.

        Retries up to self.max_retries times with exponential backoff.

        唯一的例外：本轮**已经吐过内容**再断流，不重试。重试要重发整段 prompt
        （长会话一次就是 5 万 token），用户还会看到前半段答案重复一遍。
        交给 PartialStreamError，由上层收尾并让用户一句话续上。
        """
        last_error: Exception | None = None
        emitted_chars = 0
        emitted_tools = 0

        for attempt in range(self.max_retries):
            stream_iter = None
            call_started = time.monotonic()
            try:
                stream_iter = self.provider.stream(messages, tool_schemas, self.config).__aiter__()
                while True:
                    try:
                        chunk = await asyncio.wait_for(
                            stream_iter.__anext__(), timeout=self.stream_idle_timeout
                        )
                    except StopAsyncIteration:
                        if attempt:
                            logger.warning(
                                "[llm] 第 %d 次尝试成功（前 %d 次失败），本次已出 %d 字",
                                attempt + 1, attempt, emitted_chars,
                            )
                        return  # Success
                    # 有 chunk 但迟迟不产出正文（推理模型无限思考）也要有硬上限
                    if self.model_call_timeout and time.monotonic() - call_started > self.model_call_timeout:
                        raise TimeoutError(
                            f"单次模型调用超过 {self.model_call_timeout:.0f}s 仍未结束（推理未收敛）"
                        )
                    if chunk.delta:
                        emitted_chars += len(chunk.delta)
                    if chunk.reasoning_delta:
                        emitted_chars += len(chunk.reasoning_delta)
                    if chunk.tool_calls:
                        emitted_tools += len(chunk.tool_calls)
                    yield chunk
                return  # unreachable, kept for clarity

            except Exception as e:
                last_error = e
                # 先把死掉的流关掉，避免连接池里留半开的 httpx 响应
                if stream_iter is not None:
                    try:
                        await stream_iter.aclose()
                    except Exception:
                        pass
                if isinstance(e, asyncio.TimeoutError):
                    e = TimeoutError(
                        f"模型 {self.stream_idle_timeout:.0f}s 无任何输出（流已静默超时）"
                    )
                    last_error = e

                # 已经产出过内容：重发既重复计费又重复正文，直接交给上层收尾。
                # 一律转异常，不管错误类型——部分内容已经给到用户了。
                if emitted_chars or emitted_tools:
                    logger.warning(
                        "[llm] 流中断且已产出：字=%d 工具=%d 第 %d 次尝试，不重发（避免重复计费）: %s",
                        emitted_chars, emitted_tools, attempt + 1, e,
                    )
                    raise PartialStreamError(e, emitted_chars, emitted_tools) from e

                error_str = str(e).lower()

                # Non-transient errors — don't retry
                non_transient = [
                    "authentication", "api_key", "invalid_request",
                    "permission", "quota_exceeded", "model_not_found",
                    "error 400", "param incorrect",
                ]
                # 端点连不上也属于确定性错误：重试只是干等，交给上层给中文指引
                if any(kw in error_str for kw in non_transient) or is_connection_error(e):
                    raise

                # Transient errors — retry with backoff
                if attempt < self.max_retries - 1:
                    delay = self.retry_base_delay * (2 ** attempt)
                    logger.warning(
                        "API failed (attempt %d/%d): %s. Retrying in %.1fs...",
                        attempt + 1, self.max_retries, e, delay,
                    )
                    # 重试是运行状态，不是答案内容：走事件通道给前端一句话即可。
                    # 早先直接 yield 成 delta，错误原文会被持久化进对话正文。
                    await self._emit_notice(
                        f"模型请求失败（{attempt + 1}/{self.max_retries}），{delay:g}s 后重试：{e}"
                    )
                    await asyncio.sleep(delay)
                else:
                    logger.error("API failed after %d attempts: %s", self.max_retries, e)
                    logger.debug("API failure traceback", exc_info=e)
                    if isinstance(e, UnicodeError):
                        obj = getattr(e, "object", b"")
                        logger.error(
                            "UnicodeError detail: encoding=%r start=%r end=%r object=%r",
                            getattr(e, "encoding", None), getattr(e, "start", None),
                            getattr(e, "end", None), obj[:120] if isinstance(obj, (str, bytes)) else obj,
                        )

        # All retries exhausted
        if last_error:
            raise last_error
