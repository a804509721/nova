"""Core interfaces - implement these to extend DevAgent"""
from __future__ import annotations
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from enum import Enum
from typing import AsyncIterator, Any
import time


class AgentMode(str, Enum):
    """Agent execution modes."""
    PLAN = "plan"      # Analyze → create plan → execute step by step
    AGENT = "agent"    # Normal: think → act → observe loop
    YOLO = "yolo"      # Auto-approve all tool calls, no confirmations


class Role(str, Enum):
    SYSTEM = "system"
    USER = "user"
    ASSISTANT = "assistant"
    TOOL = "tool"


@dataclass
class Message:
    role: Role
    content: str | list[dict]  # str for text, list for multimodal (vision)
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str | None = None
    name: str | None = None
    reasoning: str | None = None  # thinking/reasoning content
    images: list[str] = field(default_factory=list)  # base64-encoded images or URLs
    timestamp: float = field(default_factory=time.time)
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any]


@dataclass
class ToolResult:
    content: str
    is_error: bool = False
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class StreamChunk:
    """A chunk from model streaming"""
    delta: str = ""
    reasoning_delta: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    done: bool = False
    usage: dict[str, int] = field(default_factory=dict)
    # 收尾诊断：done=True 时说明这一路是怎么结束的。
    #   'stop'      正常收到 [DONE] 且 finish_reason 为 stop
    #   'length'    撞 max_tokens（正文/推理被硬截断）
    #   'incomplete' 上游流提前断开，没收到 [DONE]
    #   'tool_calls' 正常以工具调用结束
    # None 表示未知/非收尾 chunk。上层据此判别"回答是否完整"。
    finish_reason: str | None = None


@dataclass
class ModelInfo:
    """Information about a model"""
    id: str
    name: str
    provider: str
    context_length: int = 128000
    supports_tools: bool = True
    supports_streaming: bool = True
    supports_reasoning: bool = False
    supports_vision: bool = False
    cost_per_1k_input: float = 0.0
    cost_per_1k_output: float = 0.0


@dataclass
class AgentConfig:
    """Agent configuration"""
    model: str = "auto"
    max_iterations: int = 50
    max_tokens: int = 16384  # Increased from 4096 for longer responses
    temperature: float = 0.0
    system_prompt: str = ""
    auto_approve: bool = False  # YOLO mode
    approve_all: bool = False   # 全部工具调用都走审批回调（审批模式=全部都要审批）
    mode: AgentMode = AgentMode.AGENT
    workspace: str = "."
    rules: list[str] = field(default_factory=list)


# ===== Abstract Base Classes =====

class Provider(ABC):
    """LLM Provider interface - implement this to add a new model provider"""

    @abstractmethod
    def name(self) -> str:
        """Provider name"""
        ...

    @abstractmethod
    async def chat(
        self, messages: list[Message], tools: list[dict] | None = None, config: AgentConfig | None = None
    ) -> Message:
        """Non-streaming chat completion"""
        ...

    @abstractmethod
    async def stream(
        self, messages: list[Message], tools: list[dict] | None = None, config: AgentConfig | None = None
    ) -> AsyncIterator[StreamChunk]:
        """Streaming chat completion"""
        ...

    @abstractmethod
    def models(self) -> list[ModelInfo]:
        """List available models"""
        ...

    def supports_model(self, model_id: str) -> bool:
        """Check if this provider supports a model"""
        return any(m.id == model_id for m in self.models())


class Tool(ABC):
    """Tool interface - implement this to add a new tool"""

    @abstractmethod
    def name(self) -> str:
        """Tool name (used in function calls)"""
        ...

    @abstractmethod
    def description(self) -> str:
        """Human-readable description"""
        ...

    @abstractmethod
    def parameters_schema(self) -> dict:
        """JSON Schema for parameters"""
        ...

    @abstractmethod
    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        """Execute the tool"""
        ...

    def needs_approval(self) -> bool:
        """Whether this tool needs user approval before execution"""
        return False

    def approval_level(self) -> str:
        """审批门槛（在 needs_approval() 之上再分一层）。

        needs_approval() 只回答"愿不愿意进审批通道"，但通道里到底问不问，
        是审批守卫按关键词决定的。于是像 ssh_exec 这种"出网 + 远程执行"的工具，
        声明了 needs_approval=True 依然可能一声不响直接连服务器。

        - "danger"：进通道，命中危险关键词才打断（默认，适合 shell/写文件）
        - "always"：进通道，每次都问，无视关键词（适合出网、远程执行、破坏性操作）
        - "never" ：不进通道

        守卫按 tri-state 决定，工具自己的声明不会再被无声吃掉。
        """
        return "danger" if self.needs_approval() else "never"

    def to_openai_schema(self) -> dict:
        """Convert to OpenAI function calling schema"""
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": self.parameters_schema(),
            }
        }


class SessionStore(ABC):
    """Session persistence interface"""

    @abstractmethod
    async def save(self, session_id: str, messages: list[Message], metadata: dict) -> None:
        ...

    @abstractmethod
    async def load(self, session_id: str) -> tuple[list[Message], dict] | None:
        ...

    @abstractmethod
    async def list_sessions(self) -> list[dict]:
        ...

    @abstractmethod
    async def delete(self, session_id: str) -> None:
        ...


class Plugin(ABC):
    """Plugin interface - implement this to create extensions"""

    @abstractmethod
    def name(self) -> str:
        ...

    @abstractmethod
    def version(self) -> str:
        ...

    def tools(self) -> list[Tool]:
        """Tools provided by this plugin"""
        return []

    def providers(self) -> list[Provider]:
        """Providers provided by this plugin"""
        return []

    async def init(self, app_context: dict) -> None:
        """Initialize the plugin"""
        pass

    async def shutdown(self) -> None:
        """Cleanup when the plugin is unloaded"""
        pass
