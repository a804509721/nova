"""Nova 内核 — 核心层

只导出实际在运行的模块。裁剪原则：任何模块必须能从
`devagent.core.acp_server`（执行器入口）或 `code_agent.pipeline`（验证闭环）
静态可达，否则删除。原版这里把 personality / methodology / 1076 行旧 worktree
全部强行导入，导致删任何一个模块整个包都崩，冗余清不掉。
"""

from devagent.core.interfaces import (
    Provider, Tool, SessionStore, Plugin,
    Message, Role, ToolCall, ToolResult, AgentConfig,
    StreamChunk, ModelInfo, AgentMode,
)
from devagent.core.session import SessionManager, SQLiteSessionStore
from devagent.core.event_bus import EventBus
from devagent.core.tool_registry import ToolRegistry, ToolSource, ToolEntry
from devagent.core.memory_manager import MemoryManager
from devagent.core.prompt_builder import PromptBuilder
from devagent.core.mcp_client import MCPClient, MCPToolWrapper
from devagent.core.i18n import I18N
from devagent.core.skills import SkillManager, Skill
from devagent.core.cost_tracker import CostTracker, BudgetConfig
from devagent.core.sub_agent import SubAgentManager, SubAgent, SubAgentResult, DelegationRequest
from devagent.core.context_compressor import ContextCompressor, CompressionStrategy, CompressionStats
from devagent.core.agent_loop import AgentRunLoop, TokenUsage
from devagent.core.rule_loader import (
    Rule, RulePriority, RuleScope, RuleStore, RuleMatcher, MatchContext,
    RuleConflictDetector, RuleLearner, RuleLoader, get_builtin_rules,
)

__all__ = [
    "Provider", "Tool", "SessionStore", "Plugin",
    "Message", "Role", "ToolCall", "ToolResult", "AgentConfig",
    "StreamChunk", "ModelInfo", "AgentMode",
    "AgentRunLoop", "TokenUsage",
    "SessionManager", "SQLiteSessionStore",
    "EventBus", "ToolRegistry", "ToolSource", "ToolEntry",
    "MemoryManager", "PromptBuilder",
    "MCPClient", "MCPToolWrapper", "I18N",
    "SkillManager", "Skill", "CostTracker", "BudgetConfig",
    "SubAgentManager", "SubAgent", "SubAgentResult", "DelegationRequest",
    "ContextCompressor", "CompressionStrategy", "CompressionStats",
    "Rule", "RulePriority", "RuleScope", "RuleStore", "RuleMatcher", "MatchContext",
    "RuleConflictDetector", "RuleLearner", "RuleLoader", "get_builtin_rules",
]
