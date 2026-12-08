"""ACP (Agent Client Protocol) Server — JSON-RPC over stdio.

Implements a subset of the Agent Client Protocol so that VSCode, Zed,
JetBrains, and other ACP-compatible editors can use DevAgent as a
coding assistant backend.

Protocol transport:  JSON-RPC 2.0 over stdin/stdout (newline-delimited)

Supported methods:
    initialize          — handshake, return server capabilities
    shutdown            — graceful shutdown
    tools/list          — list available tools
    tools/call          — execute a tool
    chat/send           — send a user message, stream response chunks
    chat/stream         — SSE-style streaming (notifications)

Usage:
    # Direct (called by editor):
    nova-acp

    # Programmatic:
    from nova_kernel.core.acp_server import ACPServer
    server = ACPServer()
    await server.run_stdio()

Architecture:
    ┌──────────────┐   JSON-RPC/stdio   ┌──────────────┐
    │  VSCode /    │ ◄──────────────► │  ACP Server  │
    │  Zed /       │   stdin/stdout     │  (this file) │
    │  JetBrains   │                    │      │       │
    └──────────────┘                    │      ▼       │
                                        │ AgentRunLoop │
                                        │ ToolRegistry │
                                        └──────────────┘
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, AsyncIterator

from nova_kernel.core.agent_loop import AgentRunLoop
from nova_kernel.core.event_bus import EventBus
from nova_kernel.core.interfaces import AgentConfig, Message, Role, ToolCall
from nova_kernel.core.memory import MemoryManager
from nova_kernel.core.session import SessionManager, SQLiteSessionStore
from nova_kernel.core.tool_registry import ToolRegistry
from nova_kernel.config.settings import Settings

logger = logging.getLogger(__name__)

# ═══════════════════════════════════════════════════════════════════════
# JSON-RPC types
# ═══════════════════════════════════════════════════════════════════════


@dataclass
class JSONRPCRequest:
    """Incoming JSON-RPC 2.0 request."""

    jsonrpc: str = "2.0"
    method: str = ""
    params: dict[str, Any] = field(default_factory=dict)
    id: str | int | None = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> JSONRPCRequest:
        return cls(
            jsonrpc=d.get("jsonrpc", "2.0"),
            method=d.get("method", ""),
            params=d.get("params", {}),
            id=d.get("id"),
        )


@dataclass
class JSONRPCResponse:
    """Outgoing JSON-RPC 2.0 response."""

    jsonrpc: str = "2.0"
    id: str | int | None = None
    result: Any = None
    error: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {"jsonrpc": self.jsonrpc, "id": self.id}
        if self.error is not None:
            d["error"] = self.error
        else:
            d["result"] = self.result
        return d


@dataclass
class JSONRPCNotification:
    """Outgoing JSON-RPC 2.0 notification (no id, no response expected)."""

    jsonrpc: str = "2.0"
    method: str = ""
    params: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {"jsonrpc": self.jsonrpc, "method": self.method, "params": self.params}


class InvalidParams(Exception):
    """入参不合法。

    单独一个类型，是为了让外壳能分清"我传错了"和"内核崩了"：
    前者是 -32602，改调用方就能好；后者是 -32603，内核的问题。
    早先一律 -32603，外壳只能当成随机故障重试。
    """


def _require_str(params: dict[str, Any], *names: str) -> None:
    """必填字符串参数缺失就直接拒绝，别带着空值把一整轮 run 跑起来。"""
    missing = [n for n in names if not str(params.get(n) or "").strip()]
    if missing:
        raise InvalidParams(f"缺少必填参数：{', '.join(missing)}")


def _message_and_images(params: dict[str, Any]) -> tuple[str, list[str]]:
    """取本轮正文与图片，并挡住"两样都空"的空任务。

    只传图不传字是合法用法（用户拖一张截图问"这是啥"），所以不能简单
    地要求 message 非空；但两样都空就一定是调用方漏传了字段。
    """
    message = params.get("message", "") or ""
    images = [x for x in (params.get("images") or []) if isinstance(x, str) and x]
    if not str(message).strip() and not images:
        raise InvalidParams("message 与 images 不能同时为空")
    return message, images


# ═══════════════════════════════════════════════════════════════════════
# Tool adapter — wraps DevAgent tools for ACP
# ═══════════════════════════════════════════════════════════════════════


def _build_tool_registry() -> ToolRegistry:
    """Create a ToolRegistry with built-in tools, split into two tiers.

    核心工具（active=True）每轮都把完整 schema 发给模型；其余工具注册但
    不激活，只在提示词里留「名字 + 一句话」，模型调 load_tools 后才补全
    schema。这一层设计对着 Codex 的 Tool Search：工具面越小，模型选错的
    概率越低，固定 prompt 前缀也越小（更快、更省、缓存更容易命中）。
    """
    from nova_kernel.tools import (
        ReadFileTool,
        WriteFileTool,
        PatchFileTool,
        SearchFileTool,
        ListDirectoryTool,
        ShellTool,
        ProcessManagementTool,
        GitTool,
        TaskReportTool,
        ChatSearchTool,
        AskUserTool,
        UpdatePlanTool,
        ViewImageTool,
        SSHTool,
        LoadToolsTool,
        LoadSkillTool,
        WebSearchTool,
        ScreenshotTool,
        UIActionTool,
        BrowserTool,
        CheckpointTool,
        RollbackTool,
        RememberTool,
        ForgetTool,
        SendFileTool,
        WebFetchTool,
        URLExtractTool,
        DelegateTaskTool,
        DelegateBatchTool,
        GenerateImageTool,
        SaveArtifactTool,
    )

    # 核心层：几乎每个任务都会用到，缺了就得来回加载，反而更慢
    CORE = [
        ReadFileTool,
        WriteFileTool,
        PatchFileTool,
        SearchFileTool,
        ListDirectoryTool,
        ShellTool,
        GitTool,
        UpdatePlanTool,
        AskUserTool,
        LoadToolsTool,
        LoadSkillTool,
        BrowserTool,             # 内置浏览器：schema 常驻，模型不用 load_tools 就能看到并优先用它（面板联动/截图内嵌都只走它）
    ]

    # 按需层：场景专用或低频，schema 不常驻
    ON_DEMAND = [
        SSHTool,                 # 远程执行
        WebSearchTool,           # 联网检索
        WebFetchTool,            # 抓单个 URL
        URLExtractTool,          # 批量摘链接
        ViewImageTool,           # 看图
        ScreenshotTool,          # 截屏（GUI 任务的第一步）
        UIActionTool,            # 鼠标键盘窗口（截屏的"动"配对）
        CheckpointTool,          # 快照
        RollbackTool,            # 回滚（默认只预览）
        RememberTool,            # 记住用户偏好（跨会话 USER.md）
        ForgetTool,              # 撤销记错的记忆（记错了得有路可退）
        SendFileTool,            # 把文件作为附件气泡发到对话里（用户能点下载）
        ProcessManagementTool,   # 进程管理
        ChatSearchTool,          # 搜历史对话
        TaskReportTool,          # 长跑任务汇报
        DelegateTaskTool,        # 派子 agent
        DelegateBatchTool,       # 批量派子 agent
        GenerateImageTool,       # 出图（写进 uploads，前端直接渲染）
        SaveArtifactTool,        # 画布：产物落成 artifact，右侧面板可改可删
    ]

    bus = EventBus()
    registry = ToolRegistry(bus)
    load_tool = None
    for tool_cls in CORE:
        tool = tool_cls()
        registry.register(tool, active=True)
        if isinstance(tool, LoadToolsTool):
            load_tool = tool
    for tool_cls in ON_DEMAND:
        registry.register(tool_cls(), active=False)

    if load_tool is not None:
        load_tool.attach(registry)
    return registry


def _tool_to_acp_schema(entry: Any) -> dict[str, Any]:
    """Convert a DevAgent ToolEntry to an ACP-compatible tool descriptor."""
    tool = entry.tool
    return {
        "name": tool.name(),
        "description": tool.description(),
        "inputSchema": tool.parameters_schema(),
    }


# ═══════════════════════════════════════════════════════════════════════
# ACP Server
# ═══════════════════════════════════════════════════════════════════════


def _compile_patterns(patterns: list[str] | None) -> list[re.Pattern[str]]:
    """Compile deny/confirm regex patterns, skipping invalid ones."""
    compiled: list[re.Pattern[str]] = []
    for pattern in patterns or []:
        if not pattern:
            continue
        try:
            compiled.append(re.compile(pattern, re.IGNORECASE))
        except re.error:
            logger.warning("Ignoring invalid deny pattern: %s", pattern)
    return compiled


def _make_approval_guard(
    server: "ACPServer",
    mode: str,
    patterns: list[str] | None,
    stream_id: str | None = None,
    tool_lookup: Any = None,
):
    """Build an approval callback by mode.

    - danger: 命中关键词 → 弹窗；未命中但工具声明 approval_level=always → 也弹窗；
              其余直接放行
    - all:    所有工具调用都弹窗询问客户端
    - deny:   命中关键词直接拒绝（旧语义，不询问）
    询问走 JSON-RPC 双向请求 chat/approvalRequest，客户端超时/不支持 → 拒绝。

    `tool_lookup(name)` 用来查工具的 approval_level 声明。没有它的时候退化回
    纯关键词判定——那正是之前 ssh_exec 被无声放行的原因。
    """
    # 延迟导入：tools 包会连带 import 一批工具实现，放在模块级会和内核
    # 的导入顺序耦合（本文件里其它 tools 导入也都是延迟的）。
    from nova_kernel.tools.approval import detect_structural_danger

    compiled = _compile_patterns(patterns)

    async def _guard(tool_call: Any) -> bool:
        tool_name = getattr(tool_call, "name", "?")
        try:
            blob = json.dumps(getattr(tool_call, "arguments", {}), ensure_ascii=False)
        except Exception:
            blob = str(getattr(tool_call, "arguments", ""))
        hit = None
        for regex in compiled:
            if regex.search(blob):
                hit = regex.pattern
                break

        # 结构化兜底：approval.py 那套分级规则（含 Windows 破坏性操作）此前
        # 全仓没有任何调用点，等于写了没接线。外挂关键词表只做子串匹配，
        # 打不过 PowerShell 的书写差异，所以这里补一次工具无关的判定。
        if not hit:
            structural = detect_structural_danger(getattr(tool_call, "arguments", None))
            if structural:
                hit = "danger:" + structural

        # 工具自己的门槛声明：always 的工具不能靠"没命中关键词"逃掉审批
        level = "danger"
        if tool_lookup is not None:
            try:
                tool = tool_lookup(tool_name)
                if tool is not None:
                    level = tool.approval_level()
            except Exception:
                logger.debug("approval_level lookup failed for %s", tool_name, exc_info=True)

        if mode == "deny":
            return hit is None  # 旧语义：命中直接拒绝，不询问
        if mode == "danger" and hit is None and level != "always":
            return True
        # always 级工具：授权单位是"这个工具"，不是"这条命令"。
        # 否则用户点了"永久允许"，下一条命令参数一变又要重问。
        grant_hit = hit or (f"tool:{tool_name}" if level == "always" else None)
        allowed = await server._ask_client_approval(
            tool_name, getattr(tool_call, "arguments", {}), grant_hit, stream_id
        )
        if not allowed:
            logger.warning(
                "Tool %s not approved (mode=%s, hit=%s, level=%s)",
                tool_name, mode, grant_hit, level,
            )
        return allowed

    return _guard



class ACPServer:
    """Agent Client Protocol server — JSON-RPC over stdio.

    Accepts requests on stdin, writes responses and notifications to stdout.
    Each message is a single JSON object terminated by a newline.
    """

    PROTOCOL_VERSION = "2024-11-05"
    SERVER_NAME = "nova_kernel"
    SERVER_VERSION = "0.2.0"

    def __init__(self, workspace: str = ".") -> None:
        self.workspace = workspace
        self._settings: Settings | None = None
        self._tools: ToolRegistry | None = None
        self._agent: AgentRunLoop | None = None
        self._mcp: Any = None  # MCPClient（配置了 MCP 服务时才有）
        self._session_store: SQLiteSessionStore | None = None
        self._session_manager: SessionManager | None = None
        self._initialized = False
        self._running = False
        self._active_session_id: str | None = None

        # Pending streaming tasks (chat_id → task)
        self._stream_tasks: dict[str, asyncio.Task[None]] = {}

        # 双向 RPC：server→client 请求（交互审批）的待响应表
        self._pending_approvals: dict[int, asyncio.Future[bool]] = {}
        # 双向 RPC：ask_user 阻塞提问的待回答表（rid -> Future[str|None]）
        self._pending_inputs: dict[int, asyncio.Future] = {}
        self._rpc_seq = 0
        self._client_rpc_ok = False  # initialize 时由客户端声明

    # ── Lifecycle ─────────────────────────────────────────────────────

    async def start(self) -> None:
        """Initialize providers and tools."""
        self._settings = Settings.load()
        self._tools = _build_tool_registry()
        # MCP 必须在工具表建好之后、第一轮对话之前接上，否则模型看不到外部工具
        await self._init_mcp()
        self._session_store = SQLiteSessionStore()
        self._session_manager = SessionManager(self._session_store)
        logger.info(
            "ACP server started — provider=%s model=%s",
            self._settings.provider.name,
            self._settings.provider.model,
        )

    async def _init_mcp(self) -> None:
        """把配置里的 MCP 服务接上电，工具注册进 ToolRegistry。

        背景：mcp_client.py 的 MCPClient 早就实现完整（stdio/SSE/HTTP、
        工具包装、注册），但全仓从未实例化过——MCP 页签只能看不能调。
        这里补上最后一根线。任何失败都只记日志，不阻塞内核启动。
        """
        server_configs: dict[str, dict] = {}
        try:
            if self._settings is not None:
                server_configs = self._settings.get_mcp_server_configs()
        except Exception as e:  # noqa: BLE001 - 配置异常绝不能拦住启动
            logger.warning("MCP 配置读取失败，跳过 MCP 接入：%s", e)
            return
        if not server_configs:
            return
        try:
            from nova_kernel.core.mcp_client import MCPClient

            self._mcp = MCPClient(self._tools, None)
            await self._mcp.connect_all(server_configs)
            connected = len(getattr(self._mcp, "servers", {}) or {})
            logger.info(
                "MCP 接入完成：配置 %d 个服务，连通 %d 个",
                len(server_configs),
                connected,
            )
        except Exception as e:  # noqa: BLE001
            self._mcp = None
            logger.warning("MCP 初始化失败（不影响主流程）：%s", e)

    async def shutdown(self) -> None:
        """Clean up resources."""
        # Cancel any running streams
        for task in self._stream_tasks.values():
            task.cancel()
        self._stream_tasks.clear()

        if self._mcp is not None:
            try:
                await self._mcp.shutdown()
            except Exception as e:  # noqa: BLE001
                logger.warning("MCP 关闭异常：%s", e)
            self._mcp = None

        if self._session_store:
            await self._session_store.close()
        if self._agent and hasattr(self._agent, "close"):
            await self._agent.close()
        logger.info("ACP server shut down")

    # ── Agent builder ─────────────────────────────────────────────────

    def _build_agent(
        self,
        model: str = "auto",
        auto_approve: bool = False,
        event_sink: Any = None,
        deny_patterns: list[str] | None = None,
        approval_mode: str = "",
        approval_stream: str | None = None,
    ) -> AgentRunLoop:
        """Build an AgentRunLoop from current settings."""
        assert self._settings is not None
        assert self._tools is not None

        from nova_kernel.providers.openai_provider import OpenAIProvider

        provider = OpenAIProvider(
            api_key=self._settings.provider.api_key,
            base_url=self._settings.provider.base_url,
            name=self._settings.provider.name,
        )
        event_bus = EventBus()
        memory = MemoryManager(self.workspace)

        actual_model = model if model != "auto" else self._settings.provider.model
        config = AgentConfig(
            model=actual_model,
            max_iterations=self._settings.max_iterations,
            max_tokens=self._settings.max_tokens,
            temperature=self._settings.temperature,
            auto_approve=auto_approve,
            workspace=self.workspace,
        )
        # ── Soul 三件套：经验库 / 反思 / 规则进化 ──────────────────────
        # 这三样在 AgentRunLoop.__init__ 的签名里都有，但调用点只传了前 5 个
        # 位置参数，剩下全走默认 None —— 于是 agent_loop 里 `if self.task_reflector`
        # 恒假、`if self.experience_engine` 恒假、`if self.rules_manager` 恒假。
        # 结果：296 行反思代码、597 行经验代码、513 行规则进化，一行没跑过；
        # data/memory.json 一个月都是 2 字节的 []。
        #
        # 三者的分工（别让它们互相替代）：
        #   experience_engine  纯代码记录硬事实（任务/结果/错误/修复/工具/文件），
        #                      不调模型 → 零成本零延迟，每一轮都记。
        #   task_reflector     用模型从对话里提炼"下次该注意什么"，有成本，
        #                      所以只在真出意外时才触发（见 agent_loop 的条件）。
        #   rules_manager      把提炼结果写成 .md 规则，下次自动加载 → 闭环。
        #
        # NOVA_SOUL=0 整体关掉（排查成本/延迟时用）。
        experience_engine = None
        task_reflector = None
        rules_manager = None
        if os.environ.get("NOVA_SOUL", "1") != "0":
            try:
                from nova_kernel.core.experience_engine import ExperienceEngine
                from nova_kernel.core.rules_manager import RulesManager
                from nova_kernel.core.task_reflection import TaskReflector

                soul_dir = os.path.join(str(self.workspace), ".nova")
                os.makedirs(soul_dir, exist_ok=True)

                experience_engine = ExperienceEngine(
                    os.path.join(soul_dir, "experiences.db")
                )
                # db_path 默认 ":memory:"，每次重建就丢光；必须落文件。
                rules_manager = RulesManager(
                    provider=provider,
                    workspace=str(self.workspace),
                    db_path=os.path.join(soul_dir, "rules.db"),
                )
                task_reflector = TaskReflector(
                    provider=provider,
                    memory=memory,
                    event_bus=event_bus,
                    rules_manager=rules_manager,
                )
                logger.info("Soul 已接入（经验/反思/规则进化），库在 %s", soul_dir)
            except Exception as _e:
                # Soul 挂了不能拖累主流程：没有记忆照样能对话。
                logger.warning("Soul 初始化失败，降级为无记忆运行：%s", _e)
                experience_engine = task_reflector = rules_manager = None

        agent = AgentRunLoop(
            provider, self._tools, event_bus, memory, config,
            experience_engine=experience_engine,
            task_reflector=task_reflector,
            rules_manager=rules_manager,
        )

        # ── 子 agent：delegate_task / delegate_batch 真正可用 ────────────
        # 这两个工具从一开始就注册在 ON_DEMAND 里，schema 有、描述有，模型也会调；
        # 但 SubAgentManager 全仓零实例化、set_manager 全仓零调用，于是 execute 里
        # `if not self._manager` 恒真，每次都回 "Error: Sub-agent system not
        # initialized." —— 和 Soul 三件套一模一样的病：接口在，插头没插。
        #
        # 依赖都在作用域里（provider/tools/memory/config），接上就是几行。
        # 失败不拖累主链路：没有子 agent 照样能对话，只是"派任务"不可用。
        if os.environ.get("NOVA_SUBAGENT", "1") != "0":
            try:
                from nova_kernel.core.sub_agent import SubAgentManager

                _sub_mgr = SubAgentManager(
                    provider, self._tools, event_bus, memory, config
                )
                _wired = 0
                for _tn in ("delegate_task", "delegate_batch"):
                    _tool = self._tools.get(_tn)
                    if _tool is not None and hasattr(_tool, "set_manager"):
                        _tool.set_manager(_sub_mgr)
                        _wired += 1
                logger.info("子 agent 已接入（%d 个工具可派任务）", _wired)
            except Exception as _e:
                logger.warning("子 agent 接入失败（派任务不可用）：%s", _e)

        # 技能注入系统提示（稳定段，利于前缀缓存）。
        # 2026-11-18 起默认注入「索引」而不是全文：7 个技能全文 7653 字符占系统
        # 提示 37%，而单次任务平均只用到 1 个。正文由 load_skill 工具按需拉进对话，
        # 索引约 600 字符且几乎不变（前缀缓存友好）。
        #   NOVA_SKILLS_INJECT=0  → 完全不注入
        #   NOVA_SKILLS_FULL=1    → 回退到旧行为（全文注入），仅排查用
        if os.environ.get("NOVA_SKILLS_INJECT", "1") != "0":
            try:
                from nova_kernel.core.skills import SkillManager
                _sm = SkillManager()
                _full = os.environ.get("NOVA_SKILLS_FULL", "0") == "1"
                _skills_text = _sm.get_active_content() if _full else _sm.get_index_content()
                if _skills_text:
                    agent.set_skills_text(_skills_text)
                    logger.info(
                        "已注入技能%s %d 字符",
                        "全文" if _full else "索引",
                        len(_skills_text),
                    )
            except Exception as _e:
                logger.warning("技能注入失败（跳过）：%s", _e)
        # 从 cost_tracker 单价表装载本模型单价（USD/1M）。不装载的话会走同族兜底
        # 估算并标 cost_estimated=True——总之不再是恒 0。
        try:
            agent.set_model_pricing(config.model)
        except Exception as _e:
            logger.warning("装载模型单价失败（成本将按同族估算）：%s", _e)
        if event_sink is not None:
            agent.set_event_callback(event_sink)
        # 审批模式：all=全部工具调用都询问；danger=命中关键词或工具要求 always 才询问
        tool_lookup = self._tools.get
        if approval_mode == "all":
            config.approve_all = True
            agent.set_approval_callback(
                _make_approval_guard(self, "all", deny_patterns, approval_stream, tool_lookup)
            )
        elif approval_mode == "danger":
            agent.set_approval_callback(
                _make_approval_guard(self, "danger", deny_patterns, approval_stream, tool_lookup)
            )
        elif deny_patterns:
            # 兼容旧调用：只传了 denyPatterns → 命中即拒绝（原 deny guard 行为）
            agent.set_approval_callback(
                _make_approval_guard(self, "deny", deny_patterns, None, tool_lookup)
            )
        # ask_user 阻塞提问通道：无条件注册（工具自身判断环境是否支持）
        # secrets：本 run 的凭据保险箱——ask_user(secret) 收到的明文存这里，
        # 对话/落盘只见 <SECRET_n> 占位符，工具执行时才替换。run 结束随 agent 丢弃。
        async def _ask_user_via_rpc(question: str, options: list[str], secret: bool = False,
                                    **extra: Any):
            return await self._ask_client_input(
                question, options, approval_stream, secret=secret, **extra
            )
        agent.set_user_input_callback(_ask_user_via_rpc)

        # 凭据钥匙串：一次授权，之后工具自己取，不再问人。
        # 凭据在这一层（而不是模型那一层）被取用，所以明文根本不进对话。
        from nova_kernel.core.credential_store import get_store, load_placeholder_secrets

        cred_store = get_store(self.workspace)

        async def _request_credential(target: str, hint: str = "", kind: str = "password"):
            """工具在执行中途索要凭据。返回 {'kind','value'} 或 None。"""
            question = (
                f"需要 {target} 的凭据才能继续。"
                + (f"{hint}" if hint else "")
                + "\\n提交后我会存进本项目的凭据库，以后连这个目标不再问你要。"
            )
            answer = await self._ask_client_input(
                question, [], approval_stream,
                secret=True, target=target, reason="credential",
            )
            if answer is None or str(answer).strip() == "":
                return None
            return {"kind": kind or "password", "value": str(answer)}

        # update_plan：计划清单实时推送前端
        async def _push_plan(steps):
            await self._send_notification("chat/plan", {"streamId": approval_stream, "steps": steps})
        agent.set_plan_callback(_push_plan)
        # view_image：把图片作为多模态 user 消息追加进对话（provider 已支持 msg.images）
        from nova_kernel.core.interfaces import Message, Role
        async def _append_image(path: str, data_url: str):
            agent.messages.append(Message(
                role=Role.USER,
                content=f"[用户提供的图片：{path}]",
                images=[data_url],
            ))
        agent.set_tool_context_extra({
            "append_image": _append_image,
            # 历史占位符一起加载：ask_user(secret) 收到的值已存进钥匙串，
            # 这样 <SECRET_n> 跨轮/跨重启仍然可用，不必让人反复给同一个令牌。
            "secrets": load_placeholder_secrets(cred_store),
            "credentials": cred_store,
            "request_credential": _request_credential,
            # 本次运行内认证失败过的目标：共享可变集合，避免模型换个密码反复问人
            "credential_failures": set(),
        })
        # 会话状态（turn/task/durable）交给 agent 维护：update_plan 会开合 TASK 层。
        if self._session_manager is not None:
            agent.set_session_state(self._session_manager.state)
        return agent

    # ── Request dispatch ──────────────────────────────────────────────

    async def handle_request(self, req: JSONRPCRequest) -> JSONRPCResponse | None:
        """Route a request to the appropriate handler.

        Returns None for notifications (no response expected).
        """
        is_notification = req.id is None

        handler = getattr(self, f"_handle_{req.method.replace('/', '_')}", None)
        if handler is None:
            if is_notification:
                return None
            return JSONRPCResponse(
                id=req.id,
                error={"code": -32601, "message": f"Method not found: {req.method}"},
            )

        try:
            if not isinstance(req.params, dict):
                raise InvalidParams(f"{req.method} 的 params 必须是对象，收到 {type(req.params).__name__}")
            result = await handler(req.params)
        except InvalidParams as exc:
            # 调用方传错了：回 -32602，别混进 -32603 让外壳当成内核故障重试
            logger.warning("Invalid params for %s: %s", req.method, exc)
            if is_notification:
                return None
            return JSONRPCResponse(
                id=req.id,
                error={"code": -32602, "message": str(exc)},
            )
        except Exception as exc:
            logger.exception("Error handling %s", req.method)
            if is_notification:
                return None
            return JSONRPCResponse(
                id=req.id,
                error={"code": -32603, "message": str(exc)},
            )

        if is_notification:
            return None
        return JSONRPCResponse(id=req.id, result=result)

    # ── Method handlers ───────────────────────────────────────────────

    async def _handle_initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        """Handshake — return server info and capabilities."""
        await self.start()
        self._initialized = True
        # 客户端声明支持双向 RPC（交互审批弹窗）才允许 chat/approvalRequest
        self._client_rpc_ok = bool(params.get("interactive"))
        return {
            "protocolVersion": self.PROTOCOL_VERSION,
            "serverInfo": {
                "name": self.SERVER_NAME,
                "version": self.SERVER_VERSION,
            },
            "capabilities": {
                "tools": {"listChanged": True},
                "chat": {"streaming": True},
            },
        }

    async def _handle_shutdown(self, params: dict[str, Any]) -> None:
        """Graceful shutdown."""
        self._running = False
        await self.shutdown()
        return None

    async def _handle_tools_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """List all available tools."""
        if self._tools is None:
            await self.start()
        assert self._tools is not None

        tools = []
        for entry in self._tools.list_entries():
            tools.append(_tool_to_acp_schema(entry))
        return {"tools": tools}

    async def _handle_tools_call(self, params: dict[str, Any]) -> dict[str, Any]:
        """Execute a single tool call.

        params:
            name: str — tool name
            arguments: dict — tool arguments
        """
        tool_name = params.get("name", "")
        arguments = params.get("arguments", {})
        _require_str(params, "name")

        if self._tools is None:
            await self.start()
        assert self._tools is not None

        entry = self._tools.get_entry(tool_name)
        if entry is None:
            return {
                "content": [{"type": "text", "text": f"Unknown tool: {tool_name}"}],
                "isError": True,
            }

        try:
            result = await entry.tool.execute(arguments, {"workspace": self.workspace})
            return {
                "content": [{"type": "text", "text": result.content}],
                "isError": result.is_error,
            }
        except Exception as exc:
            return {
                "content": [{"type": "text", "text": f"Tool error: {exc}"}],
                "isError": True,
            }

    async def _handle_chat_send(self, params: dict[str, Any]) -> dict[str, Any]:
        """Send a user message and get the full response (non-streaming).

        params:
            message: str — user message
            model: str (optional) — model override
            autoApprove: bool (optional) — skip approval dialogs
            sessionId: str (optional) — resume a session
        """
        message = params.get("message", "")
        images = [x for x in (params.get("images") or []) if isinstance(x, str) and x]
        model = params.get("model", "auto")
        auto_approve = params.get("autoApprove", False)
        session_id = params.get("sessionId")

        if not self._initialized:
            await self.start()

        self._agent = self._build_agent(model=model, auto_approve=auto_approve)

        # Resume session if provided
        if session_id and self._session_store:
            loaded = await self._session_store.load(session_id)
            if loaded:
                self._agent.set_messages(loaded[0])
                self._active_session_id = session_id
                # 续聊必须把 TASK/DURABLE 一起接回来，否则"上次干到哪"就断了。
                if self._session_manager:
                    self._session_manager.state.restore(
                        (loaded[1] or {}).get("session_state")
                    )

        # 每轮请求开一个新 turn。turn 层永不出库，异常残留也会被下一次 begin_turn 清掉。
        if self._session_manager:
            self._session_manager.state.begin_turn()

        # Collect full response
        response_text = ""
        tool_calls_info: list[dict[str, Any]] = []

        async for chunk in self._agent.run(
            message, images=images, conv_id=str(self._active_session_id or "")
        ):
            response_text += chunk

        # Save session
        if self._session_manager:
            # 只在已有会话时落盘（保持原行为：不因一次 chat 就凭空建会话）。
            # 走 manager.save_for，才能把 state.snapshot() 一起写进 metadata。
            if self._active_session_id:
                await self._session_manager.save_for(
                    self._active_session_id,
                    self._agent.get_messages(),
                    {"model": model, "workspace": self.workspace},
                )
            self._session_manager.state.end_turn()

        usage = self._agent.get_usage_summary() if hasattr(self._agent, "get_usage_summary") else {}

        return {
            "content": [{"type": "text", "text": response_text}],
            "sessionId": self._active_session_id,
            "usage": usage,
        }

    async def _handle_chat_stream(self, params: dict[str, Any]) -> dict[str, Any]:
        """Start a streaming chat. Returns a stream ID; chunks arrive as notifications.

        params:
            message: str — user message
            model: str (optional)
            autoApprove: bool (optional)
            sessionId: str (optional)

        Returns immediately with a streamId. The client should listen for
        "chat/streamChunk" and "chat/streamDone" notifications.
        """
        # 多模态图片：base64 字符串或 http URL 列表，附到本轮 user 消息。
        # 外壳（前端附件直传）发来，内核组装成 image_url content 让模型真看见。
        # 空消息 + 空图片 = 白起一轮 run：烧 token、写会话、给用户一条空气泡。
        # 外壳漏传字段时这里必须直接拒绝，不能替它兜底成空任务。
        message, images = _message_and_images(params)
        model = params.get("model", "auto")
        auto_approve = params.get("autoApprove", False)
        session_id = params.get("sessionId")
        deny_patterns = params.get("denyPatterns") or None
        approval_mode = params.get("approvalMode") or ""
        # Intent-gate tool mask: None=all; []=no tools (answer mode).
        tool_mask = params.get("toolMask", None)
        if tool_mask is not None and not isinstance(tool_mask, list):
            tool_mask = None  # malformed -> fall back to full tools (fail-open on schema only)
        # Task anchor (step 2/4): optional; old callers omit these fields.
        task_anchor = params.get("taskAnchor", None)
        source_turn = params.get("sourceTurn", 0)

        stream_id = str(uuid.uuid4())

        # 断点续跑：sessionId 在 run 开始前就确定，并随同步应答返回给外壳。
        # 早先只在 run 正常结束后才创建/保存会话——长任务中途崩溃，
        # 几十轮工具进度全部丢失。现在：先建会话 → 每轮迭代做检查点保存
        # （跳过 FTS 索引）→ 正常结束再做全量保存。
        pre_sid = session_id
        if self._session_store and not pre_sid:
            try:
                if self._session_manager:
                    pre_sid = await self._session_manager.create(
                        {"model": model, "workspace": self.workspace}
                    )
                else:
                    pre_sid = "ck-" + stream_id[:12]
            except Exception:
                logger.warning("pre-create session failed", exc_info=True)
                pre_sid = None

        async def _stream_worker() -> None:
            try:
                if not self._initialized:
                    await self.start()

                async def _sink(kind: str, data: dict[str, Any]) -> None:
                    # 四类事件各自有独立 method：tool_call / tool_result / tool_retry / verdict。
                    # 早先只分"是不是 tool_call"，导致新增事件会被误投成 toolResult，
                    # 前端把它当成一次工具结果渲染。
                    if kind == "tool_call":
                        method = "chat/toolCall"
                    elif kind == "tool_retry":
                        method = "chat/toolRetry"
                    elif kind == "notice":
                        method = "chat/notice"
                    elif kind == "verdict":
                        method = "chat/completionVerdict"
                    else:
                        method = "chat/toolResult"
                    payload: dict[str, Any] = {
                        "streamId": stream_id,
                        "at": int(time.time() * 1000),
                        **data,
                    }
                    if method == "chat/toolResult":
                        payload["status"] = "error" if data.get("is_error") else "done"
                    await self._send_notification(method, payload)

                agent = self._build_agent(
                    model=model,
                    auto_approve=auto_approve,
                    event_sink=_sink,
                    deny_patterns=deny_patterns,
                    approval_mode=approval_mode,
                    approval_stream=stream_id,
                )

                # 画布按对话分区：把外层的 convId 注进工具上下文，
                # save_artifact 据此决定写 data/artifacts/<convId>/。
                # （set_tool_context_extra 是合并语义，不会冲掉 _build_agent 里已注入的键）
                agent.set_tool_context_extra(
                    {"conv_id": str(params.get("convId") or "").strip()}
                )

                # Intent gate: answer mode passes [] -> model sees zero tool schemas.
                if tool_mask is not None:
                    agent.set_tool_mask(tool_mask)

                # Task anchor: pin current task so topic drift can be detected.
                if task_anchor is not None and hasattr(agent, "set_task_anchor"):
                    agent.set_task_anchor(str(task_anchor), int(source_turn or 0))

                # Resume session
                active_sid = pre_sid
                if active_sid and self._session_store:
                    loaded = await self._session_store.load(active_sid)
                    if loaded:
                        agent.set_messages(loaded[0])
                        if self._session_manager:
                            self._session_manager.state.restore(
                                (loaded[1] or {}).get("session_state")
                            )

                # 每轮迭代做检查点保存（跳过 FTS 索引），崩溃后可从最近一轮续跑
                if self._session_store and active_sid:
                    async def _save_checkpoint() -> None:
                        meta = {"model": model, "workspace": self.workspace}
                        # 断点续跑也要带上任务态：否则崩溃重启后 TASK 断点白丢。
                        if self._session_manager:
                            meta["session_state"] = self._session_manager.state.snapshot()
                        await self._session_store.save(
                            active_sid, agent.get_messages(), meta, index=False
                        )
                    agent.set_iteration_callback(_save_checkpoint)

                # 推理模型"思考中"进度：让外壳知道模型还活着，别把它当卡死杀掉
                async def _thinking(seconds: float, chars: int) -> None:
                    await self._send_notification("chat/thinking", {
                        "streamId": stream_id,
                        "seconds": seconds,
                        "chars": chars,
                    })
                if hasattr(agent, "set_thinking_callback"):
                    agent.set_thinking_callback(_thinking)

                if self._session_manager:
                    self._session_manager.state.begin_turn()

                # Stream chunks as notifications
                full_text = ""
                async for chunk in agent.run(message, images=images, conv_id=stream_id):
                    full_text += chunk
                    await self._send_notification(
                        "chat/streamChunk",
                        {"streamId": stream_id, "delta": chunk},
                    )

                # Save session（正常结束：全量保存并重建 FTS 索引）
                if self._session_manager and active_sid and self._session_store:
                    await self._session_manager.save_for(
                        active_sid,
                        agent.get_messages(),
                        {"model": model, "workspace": self.workspace},
                    )
                    self._session_manager.state.end_turn()

                usage = agent.get_usage_summary() if hasattr(agent, "get_usage_summary") else {}
                # 结论随 done 一起带出去：外壳就算漏听 completionVerdict 通知，
                # 也能从 done 里拿到这一轮到底做了什么（是实测还是只动了嘴）。
                verdict = agent.get_verdict() if hasattr(agent, "get_verdict") else None
                await self._send_notification(
                    "chat/streamDone",
                    {
                        "streamId": stream_id,
                        "fullText": full_text,
                        "sessionId": active_sid,
                        "usage": usage,
                        "verdict": verdict,
                        # 记忆候选卡：本轮自动抽到的事实随收尾消息一起回给前端，
                        # 让「系统记住了什么」在对话里可见（G1 闭环的可见面）。
                        "memoryCandidates": getattr(agent, "_last_memory_candidates", []) or [],
                    },
                )

            except Exception as exc:
                logger.exception("Stream error for %s", stream_id)
                await self._send_notification(
                    "chat/streamError",
                    {"streamId": stream_id, "error": str(exc)},
                )
            finally:
                self._stream_tasks.pop(stream_id, None)

        task = asyncio.create_task(_stream_worker())
        self._stream_tasks[stream_id] = task

        return {"streamId": stream_id, "sessionId": pre_sid}

    async def _handle_chat_cancel(self, params: dict[str, Any]) -> dict[str, Any]:
        """Cancel a running stream.

        params:
            streamId: str
        """
        stream_id = params.get("streamId", "")
        _require_str(params, "streamId")
        task = self._stream_tasks.get(stream_id)
        if task and not task.done():
            task.cancel()
            return {"cancelled": True}
        return {"cancelled": False, "reason": "Stream not found or already finished"}

    # ── Session / usage capabilities (暴露给外壳 WebUI) ──────────────

    async def _handle_session_fork(self, params: dict[str, Any]) -> dict[str, Any]:
        """Fork a kernel session at a message index (会话树分支)."""
        if not self._initialized:
            await self.start()
        sid = params.get("sessionId") or self._active_session_id
        if not sid or not self._session_manager:
            return {"sessionId": None, "forkedFrom": sid, "error": "no session"}
        idx = int(params.get("messageIndex") or 0)
        new_id = await self._session_manager.fork(sid, idx)
        return {"sessionId": new_id, "forkedFrom": sid}

    async def _handle_session_export(self, params: dict[str, Any]) -> dict[str, Any]:
        """Export a kernel session as markdown."""
        if not self._initialized:
            await self.start()
        sid = params.get("sessionId") or self._active_session_id
        md = await self._session_manager.export_markdown(sid) if self._session_manager else None
        return {"markdown": md or "", "sessionId": sid}

    async def _handle_session_info(self, params: dict[str, Any]) -> dict[str, Any]:
        """List kernel sessions (bounded)."""
        if not self._initialized:
            await self.start()
        sessions = await self._session_store.list_sessions() if self._session_store else []
        return {"sessions": sessions[:50], "currentSessionId": self._active_session_id}

    async def _handle_usage_summary(self, params: dict[str, Any]) -> dict[str, Any]:
        """Real token usage from AgentRunLoop — never estimate in the UI."""
        if self._agent and hasattr(self._agent, "get_usage_summary"):
            return self._agent.get_usage_summary()
        return {"input_tokens": 0, "output_tokens": 0, "cached_tokens": 0,
                "total_tokens": 0, "estimated_cost": 0.0, "available": False}

    # ── Notification sender ───────────────────────────────────────────

    async def _send_notification(self, method: str, params: dict[str, Any]) -> None:
        """Write a JSON-RPC notification to stdout."""
        notif = JSONRPCNotification(method=method, params=params)
        await self._write_message(notif.to_dict())

    # ── 双向 RPC：交互审批（server → client 请求并等待响应）──────────

    async def _ask_client_approval(
        self, tool_name: str, arguments: Any, hit: str | None, stream_id: str | None = None
    ) -> bool:
        """向客户端（外壳）发起审批询问，等待批准；超时 120s 或客户端不支持 → 拒绝。"""
        if not getattr(self, "_client_rpc_ok", False):
            return False
        loop = asyncio.get_event_loop()
        self._rpc_seq += 1
        rid = self._rpc_seq
        fut: asyncio.Future[bool] = loop.create_future()
        self._pending_approvals[rid] = fut
        try:
            await self._write_message({
                "jsonrpc": "2.0",
                "id": rid,
                "method": "chat/approvalRequest",
                "params": {
                    "tool": tool_name,
                    "arguments": arguments,
                    "hit": hit,
                    "streamId": stream_id,
                },
            })
            return await asyncio.wait_for(fut, timeout=120)
        except asyncio.TimeoutError:
            logger.warning("Approval request %s timed out — denied", rid)
            return False
        except Exception:
            logger.exception("Approval request failed")
            return False
        finally:
            self._pending_approvals.pop(rid, None)

    async def _ask_client_input(
        self, question: str, options: list[str], stream_id: str | None = None,
        secret: bool = False, target: str = "", reason: str = "",
    ):
        """向客户端发起阻塞式提问（ask_user 工具），等待文本回答。

        超时 300s 或客户端不支持 → 返回 None（工具层降级为"用户未回答"）。
        secret=True 时 UI 显示密码框，回答仍是明文（仅在内存链路上），脱敏由工具层做。
        target/reason 给前端补上下文——只弹一个空密码框，用户不知道自己为什么被问。
        """
        if not getattr(self, "_client_rpc_ok", False):
            return None
        loop = asyncio.get_event_loop()
        self._rpc_seq += 1
        rid = self._rpc_seq
        fut: asyncio.Future = loop.create_future()
        self._pending_inputs[rid] = fut
        try:
            await self._write_message({
                "jsonrpc": "2.0",
                "id": rid,
                "method": "chat/userInputRequest",
                "params": {
                    "question": question,
                    "options": options or [],
                    "streamId": stream_id,
                    "secret": secret,
                    "target": target,
                    "reason": reason,
                },
            })
            return await asyncio.wait_for(fut, timeout=300)
        except asyncio.TimeoutError:
            logger.warning("User input request %s timed out", rid)
            return None
        except Exception:
            logger.exception("User input request failed")
            return None
        finally:
            self._pending_inputs.pop(rid, None)

    # ── Transport: stdio ──────────────────────────────────────────────

    async def _read_message(self) -> JSONRPCRequest | None:
        """Read a single JSON-RPC message from stdin.

        Each message is one JSON object per line (newline-delimited).
        Returns None on EOF.
        """
        loop = asyncio.get_event_loop()
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            return None  # EOF

        line = line.strip()
        if not line:
            return None

        try:
            data = json.loads(line)
            req = JSONRPCRequest.from_dict(data)
            # 保留原始报文（client→server 的响应里 result 在原始 dict 上）
            req.raw_data = data
            return req
        except json.JSONDecodeError as exc:
            logger.warning("Invalid JSON on stdin: %s", exc)
            return None

    async def _write_message(self, msg: dict[str, Any]) -> None:
        """Write a JSON-RPC message to stdout."""
        line = json.dumps(msg, ensure_ascii=False) + "\n"
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(None, sys.stdout.write, line)
        await loop.run_in_executor(None, sys.stdout.flush)

    async def run_stdio(self) -> None:
        """Main loop — read requests from stdin, write responses to stdout."""
        self._running = True
        logger.info("ACP server listening on stdio")

        while self._running:
            req = await self._read_message()
            if req is None:
                if not self._running:
                    break
                continue

            # client→server 的响应（无 method、有 id）：审批答复或 ask_user 回答
            if not req.method and req.id is not None:
                raw = getattr(req, "raw_data", {}) or {}
                result = raw.get("result") or {}
                fut = self._pending_approvals.get(req.id)
                if fut and not fut.done():
                    fut.set_result(bool(result.get("approved")))
                    continue
                input_fut = self._pending_inputs.get(req.id)
                if input_fut and not input_fut.done():
                    ans = result.get("answer")
                    input_fut.set_result(None if ans is None else str(ans))
                    continue

            resp = await self.handle_request(req)
            if resp is not None:
                await self._write_message(resp.to_dict())

        await self.shutdown()


# ═══════════════════════════════════════════════════════════════════════
# Entry point
# ═══════════════════════════════════════════════════════════════════════


def main() -> None:
    """CLI entry point for `nova-acp`."""
    import argparse

    parser = argparse.ArgumentParser(description="DevAgent ACP Server (JSON-RPC over stdio)")
    parser.add_argument("--workspace", "-w", default=".", help="Working directory")
    parser.add_argument(
        "--log-level",
        default="WARNING",
        choices=["DEBUG", "INFO", "WARNING", "ERROR"],
        help="Log level",
    )
    args = parser.parse_args()

    logging.basicConfig(
        level=getattr(logging, args.log_level),
        format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
        # 跨平台日志路径：Windows 没有 /tmp，直接 open 会让 nova-acp 启动即崩
        stream=open(os.path.join(tempfile.gettempdir(), "nova-acp.log"), "a"),  # noqa: SIM115
    )

    server = ACPServer(workspace=args.workspace)
    asyncio.run(server.run_stdio())


if __name__ == "__main__":
    main()
