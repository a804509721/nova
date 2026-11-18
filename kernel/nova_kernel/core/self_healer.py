"""Self-Healing System for DevAgent

Jarvis的核心稳定性秘诀：不是不犯错，是犯了错能自己修。

三层防御：
1. Tool call validation + auto-repair (工具调用坏了自己修)
2. Execution error recovery (执行崩了自己恢复)
3. Health monitoring (持续自检)

Design principle: NEVER crash. Always recover. Always report.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
import traceback
from dataclasses import dataclass, field
from typing import Any, Callable, Awaitable, Optional

logger = logging.getLogger(__name__)


# ======================================================================
# Error Classification
# ======================================================================

class ErrorSeverity:
    """Error severity levels for triage."""
    TRANSIENT = "transient"      # Retry will fix it (timeout, rate limit)
    TOOL_MALFORMED = "malformed" # Tool call format is broken (can auto-fix)
    TOOL_FAILURE = "tool_fail"   # Tool execution failed (can retry/fallback)
    FATAL = "fatal"              # Cannot recover (auth, quota, model not found)

    @staticmethod
    def classify(error: Exception | str) -> str:
        """Classify error severity from exception or error string."""
        error_str = str(error).lower()

        # Fatal - don't retry
        fatal_keywords = [
            "authentication", "api_key", "invalid_request",
            "permission", "quota_exceeded", "model_not_found",
            "error 400", "param incorrect", "invalid_api_key",
        ]
        if any(kw in error_str for kw in fatal_keywords):
            return ErrorSeverity.FATAL

        # Transient - retry will fix
        transient_keywords = [
            "timeout", "rate_limit", "rate limit", "429", "503",
            "connection", "network", "temporary", "overloaded",
            "server_error", "500", "502", "504",
        ]
        if any(kw in error_str for kw in transient_keywords):
            return ErrorSeverity.TRANSIENT

        # Tool malformed - can auto-fix
        malformed_keywords = [
            "json", "parse", "format", "missing", "invalid",
            "malformed", "syntax", "decode",
        ]
        if any(kw in error_str for kw in malformed_keywords):
            return ErrorSeverity.TOOL_MALFORMED

        # Default: treat as tool failure (retryable)
        return ErrorSeverity.TOOL_FAILURE

    # "再跑一遍还是这样"的错误特征：命令/路径不存在、权限被拒、语法写错。
    # 这类错误原样重试纯属空转——把同一段报错刷三遍、白等几秒，还把真正的
    # 失败往后拖（现场案例：ssh 不在 PATH，重试三次后整轮挂死）。
    DETERMINISTIC_MARKERS = (
        "项识别为", "无法将", "commandnotfound", "is not recognized",
        "command not found", "no such file or directory", "cannot find path",
        "找不到路径", "找不到文件", "permission denied", "access is denied",
        "拒绝访问", "syntax error", "语法错误", "not a valid",
        "unsupportedmodel", "invalid model", "unknown option",
        "认证失败", "用户名或密码错误", "authentication failed",
    )

    @classmethod
    def is_deterministic(cls, error: Exception | str) -> bool:
        """True 表示这个错误重试不会变好，应当立刻返回让上层换路子。"""
        s = str(error).lower()
        return any(m in s for m in cls.DETERMINISTIC_MARKERS)


# ======================================================================
# Error Record
# ======================================================================

@dataclass
class ErrorRecord:
    """Record of an error for pattern detection."""
    timestamp: float
    severity: str
    tool_name: str
    error_message: str
    recovered: bool = False
    recovery_method: str = ""
    attempt: int = 1


@dataclass
class HealthStatus:
    """Current health status of the agent."""
    status: str = "healthy"           # healthy, degraded, critical
    consecutive_errors: int = 0
    total_errors: int = 0
    total_recoveries: int = 0
    last_error: str = ""
    last_recovery: str = ""
    uptime_start: float = field(default_factory=time.time)
    error_history: list[ErrorRecord] = field(default_factory=list)

    @property
    def recovery_rate(self) -> float:
        """Percentage of errors that were recovered."""
        if self.total_errors == 0:
            return 100.0
        return (self.total_recoveries / self.total_errors) * 100

    @property
    def uptime_seconds(self) -> float:
        return time.time() - self.uptime_start

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "consecutive_errors": self.consecutive_errors,
            "total_errors": self.total_errors,
            "total_recoveries": self.total_recoveries,
            "recovery_rate": f"{self.recovery_rate:.1f}%",
            "uptime_seconds": round(self.uptime_seconds, 1),
            "last_error": self.last_error[:200] if self.last_error else "",
            "last_recovery": self.last_recovery[:200] if self.last_recovery else "",
        }


# ======================================================================
# Self-Healer
# ======================================================================

# ----------------------------------------------------------------------
# 非幂等工具：失败后把同一次调用重跑一遍，是二次副作用，不是恢复。
#
# 现场形态：write_file 写成功但结果里带了警告 → 被判可重试 → 同一文件再写一遍；
# terminal 跑了 git commit 后超时 → 重试 → 报 "nothing to commit" 或真提交两次。
# 读类工具（read/grep/glob/list）重跑无副作用，照旧允许重试。
#
# 允许重试的唯一例外：本轮重试是因为**参数被修过**（repaired_args != args）。
# 那已经是一次不同的调用，不是把同一次重跑一遍。
NON_IDEMPOTENT_TOOLS = frozenset({
    "write_file", "patch_file", "edit_file", "apply_patch", "multi_edit",
    "create_file", "append_file", "delete_file", "move_file", "copy_file",
    "terminal", "run_command", "shell", "bash", "exec", "git",
})

_NON_IDEMPOTENT_PREFIXES = (
    "write_", "patch_", "edit_", "apply_", "delete_", "remove_",
    "move_", "rename_", "create_", "append_", "insert_", "replace_",
)


def is_non_idempotent(tool_name: str) -> bool:
    """True 表示这个工具重跑同一份参数可能造成第二次副作用。"""
    name = (tool_name or "").strip().lower()
    if not name:
        return False
    if name in NON_IDEMPOTENT_TOOLS:
        return True
    return name.startswith(_NON_IDEMPOTENT_PREFIXES)


class SelfHealer:
    """
    The resilience layer that wraps around the agent.

    Responsibilities:
    1. Validate and auto-repair tool calls before execution
    2. Handle execution errors with retry/fallback strategies
    3. Monitor health and detect error patterns
    4. Provide self-diagnosis capabilities
    """

    def __init__(
        self,
        max_consecutive_errors: int = 5,
        max_retries: int = 3,
        retry_base_delay: float = 1.0,
        no_tool_call_threshold: int = 3,
    ):
        self.max_consecutive_errors = max_consecutive_errors
        self.max_retries = max_retries
        self.retry_base_delay = retry_base_delay
        self.no_tool_call_threshold = no_tool_call_threshold

        # Health tracking
        self.health = HealthStatus()

        # No-tool-call tracking (Jarvis's _no_tool_call_count)
        self._no_tool_call_count: int = 0
        self._last_tool_call_time: float = 0.0

        # Error pattern detection
        self._error_patterns: dict[str, int] = {}

        # Recovery callbacks
        self._llm_fix_callback: Optional[Callable[[str, str], Awaitable[str | None]]] = None
        self._health_alert_callback: Optional[Callable[[str, HealthStatus], Awaitable[None]]] = None
        # 工具重试回调：每次自动重试前通知上层（UI 时间线可见），签名
        #   async (tool_name, attempt, max_retries, error_msg) -> None
        self._retry_callback: Optional[Callable[[str, int, int, str], Awaitable[None]]] = None

    # ------------------------------------------------------------------
    # Configuration
    # ------------------------------------------------------------------

    def set_llm_fix_callback(self, cb: Callable[[str, str], Awaitable[str | None]]):
        """Set callback for LLM-based tool call repair.

        Args:
            cb: async function(broken_content, error_msg) -> fixed_content or None
        """
        self._llm_fix_callback = cb

    def set_health_alert_callback(self, cb: Callable[[str, HealthStatus], Awaitable[None]]):
        """Set callback for health alerts."""
        self._health_alert_callback = cb

    def set_retry_callback(self, cb: Callable[[str, int, int, str], Awaitable[None]]):
        """Set callback fired before each automatic tool retry.

        Args:
            cb: async function(tool_name, attempt, max_retries, error_msg) -> None
        """
        self._retry_callback = cb

    async def _notify_retry(self, name: str, attempt: int, error_msg: str) -> None:
        """Fire the retry callback (best-effort, never breaks the retry loop)."""
        if self._retry_callback is None:
            return
        try:
            await self._retry_callback(name, attempt, self.max_retries, str(error_msg)[:300])
        except Exception as e:  # 回调出错不能影响重试本身
            logger.debug("retry callback failed: %s", e)

    # ------------------------------------------------------------------
    # Layer 1: Tool Call Validation & Auto-Repair
    # ------------------------------------------------------------------

    def validate_tool_call(self, name: str, arguments: dict[str, Any]) -> tuple[bool, str]:
        """Validate a tool call before execution.

        Returns:
            (is_valid, error_message)
        """
        if not name:
            return False, "Tool name is empty"

        if not isinstance(arguments, dict):
            return False, f"Arguments must be dict, got {type(arguments).__name__}"

        return True, ""

    def repair_tool_arguments(
        self, name: str, arguments: dict[str, Any], schema: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """Attempt to repair malformed tool arguments.

        Common fixes:
        - String numbers → int/float
        - Missing required fields → defaults
        - Nested JSON strings → parsed dicts
        """
        if not isinstance(arguments, dict):
            return arguments

        repaired = dict(arguments)

        # Fix type mismatches if schema available
        if schema and "properties" in schema:
            props = schema["properties"]
            for key, prop_schema in props.items():
                if key not in repaired:
                    continue
                val = repaired[key]
                expected_type = prop_schema.get("type")

                # String → int
                if expected_type == "integer" and isinstance(val, str):
                    try:
                        repaired[key] = int(val)
                    except ValueError:
                        pass

                # String → float
                elif expected_type == "number" and isinstance(val, str):
                    try:
                        repaired[key] = float(val)
                    except ValueError:
                        pass

                # String → bool
                elif expected_type == "boolean" and isinstance(val, str):
                    if val.lower() in ("true", "1", "yes"):
                        repaired[key] = True
                    elif val.lower() in ("false", "0", "no"):
                        repaired[key] = False

                # String JSON → dict
                elif expected_type == "object" and isinstance(val, str):
                    try:
                        repaired[key] = json.loads(val)
                    except (json.JSONDecodeError, ValueError):
                        pass

                # String JSON → list
                elif expected_type == "array" and isinstance(val, str):
                    try:
                        parsed = json.loads(val)
                        if isinstance(parsed, list):
                            repaired[key] = parsed
                    except (json.JSONDecodeError, ValueError):
                        pass

        return repaired

    # ------------------------------------------------------------------
    # Layer 2: Execution Error Recovery
    # ------------------------------------------------------------------

    async def execute_with_healing(
        self,
        name: str,
        args: dict[str, Any],
        execute_fn: Callable[[str, dict], Awaitable[Any]],
        schema: dict[str, Any] | None = None,
        context: dict[str, Any] | None = None,
    ) -> tuple[Any, bool]:
        """Execute a tool with automatic error recovery.

        Args:
            name: Tool name
            args: Tool arguments
            execute_fn: async function(name, args[, context]) -> result
            schema: Optional JSON schema for argument repair
            context: Optional execution context forwarded to every attempt

        Returns:
            (result, was_recovered)
        """
        # Step 1: Validate
        valid, error_msg = self.validate_tool_call(name, args)
        if not valid:
            logger.warning("Tool call validation failed [%s]: %s", name, error_msg)
            self._record_error(name, error_msg, ErrorSeverity.TOOL_MALFORMED)
            return f"Tool call error: {error_msg}", True

        # Step 2: Repair arguments
        repaired_args = self.repair_tool_arguments(name, args, schema)

        # 写类/执行类工具：只有「参数被修过」才允许重试一次。
        # 参数没变的情况下重跑，等于把同一次落盘/同一条命令做两遍。
        non_idempotent = is_non_idempotent(name)
        args_repaired = repaired_args != args

        # Step 3: Execute with retry
        last_error = None
        for attempt in range(1, self.max_retries + 1):
            try:
                try:
                    result = await execute_fn(name, repaired_args, context or {})
                except TypeError:
                    # Legacy execute_fn without a context parameter
                    result = await execute_fn(name, repaired_args)

                # Check if result is an error
                if hasattr(result, 'is_error') and result.is_error:
                    # 工具显式声明不可重试：比在报错文本里猜关键词可靠得多。
                    # （现场案例：ssh 凭据被拒后返回"不要再重试同样的登录"，
                    #   文案里没有任何已知关键词，于是被重试两次，每次都弹一次审批）
                    if bool((getattr(result, "metadata", None) or {}).get("no_retry")):
                        self._record_error(name, result.content, ErrorSeverity.TOOL_FAILURE)
                        return result, False

                    severity = ErrorSeverity.classify(result.content)

                    if severity == ErrorSeverity.FATAL:
                        # Don't retry fatal errors
                        self._record_error(name, result.content, severity)
                        return result, False

                    # 确定性失败：同样的 args 重跑一遍一定还是同样的结果
                    if ErrorSeverity.is_deterministic(result.content):
                        self._record_error(name, result.content, ErrorSeverity.TOOL_FAILURE)
                        return result, False

                    # 非幂等工具 + 参数没修过 → 不重试，直接把失败交回模型
                    if non_idempotent and not args_repaired:
                        self._record_error(name, result.content, severity)
                        logger.info(
                            "Tool %s 属非幂等工具，参数未变，不重试（避免二次副作用）", name
                        )
                        return result, False

                    if attempt < self.max_retries:
                        delay = self.retry_base_delay * (2 ** (attempt - 1))
                        logger.info(
                            "Tool %s failed (attempt %d/%d), retrying in %.1fs: %s",
                            name, attempt, self.max_retries, delay, result.content[:100],
                        )
                        await self._notify_retry(name, attempt, result.content)
                        await asyncio.sleep(delay)
                        last_error = result.content
                        continue

                    # All retries exhausted
                    self._record_error(name, result.content, severity)
                    return result, False

                # Success!
                self.health.consecutive_errors = 0
                self._last_tool_call_time = time.time()
                return result, False

            except Exception as e:
                last_error = str(e)
                severity = ErrorSeverity.classify(e)

                if severity == ErrorSeverity.FATAL:
                    self._record_error(name, last_error, severity)
                    raise

                # 确定性异常也不重试：重跑同样的调用只会同样炸
                if ErrorSeverity.is_deterministic(e):
                    self._record_error(name, last_error, ErrorSeverity.TOOL_FAILURE)
                    return f"Tool {name} failed: {last_error}", True

                # 非幂等工具抛异常（超时最常见：命令其实已经跑完了）→ 不重试。
                # 这条比结果里的 no_retry 更要紧：抛异常时根本没有 metadata 可看。
                if non_idempotent and not args_repaired:
                    self._record_error(name, last_error, severity)
                    logger.info(
                        "Tool %s 属非幂等工具，抛异常且参数未变，不重试（可能已产生副作用）", name
                    )
                    return f"Tool {name} failed（非幂等操作，未自动重试）：{last_error}", True

                if attempt < self.max_retries:
                    delay = self.retry_base_delay * (2 ** (attempt - 1))
                    logger.warning(
                        "Tool %s exception (attempt %d/%d), retrying in %.1fs: %s",
                        name, attempt, self.max_retries, delay, e,
                    )
                    await self._notify_retry(name, attempt, str(e))
                    await asyncio.sleep(delay)
                    continue

        # All retries exhausted
        self._record_error(name, last_error or "Unknown error", ErrorSeverity.TOOL_FAILURE)
        return f"Tool {name} failed after {self.max_retries} attempts: {last_error}", True

    # ------------------------------------------------------------------
    # Layer 3: Health Monitoring
    # ------------------------------------------------------------------

    def _record_error(self, tool_name: str, error_msg: str, severity: str) -> None:
        """Record an error and update health status."""
        record = ErrorRecord(
            timestamp=time.time(),
            severity=severity,
            tool_name=tool_name,
            error_message=str(error_msg)[:500],
        )
        self.health.error_history.append(record)
        self.health.total_errors += 1
        self.health.consecutive_errors += 1
        self.health.last_error = f"[{severity}] {tool_name}: {error_msg[:200]}"

        # Keep only last 100 errors
        if len(self.health.error_history) > 100:
            self.health.error_history = self.health.error_history[-100:]

        # Track error patterns
        pattern_key = f"{tool_name}:{severity}"
        self._error_patterns[pattern_key] = self._error_patterns.get(pattern_key, 0) + 1

        # Update health status
        if self.health.consecutive_errors >= self.max_consecutive_errors:
            self.health.status = "critical"
        elif self.health.consecutive_errors >= 2:
            self.health.status = "degraded"

        logger.warning(
            "Health: %s | Error #%d [%s] %s: %s",
            self.health.status, self.health.total_errors, severity, tool_name, error_msg[:100],
        )

    def record_recovery(self, method: str) -> None:
        """Record a successful recovery."""
        self.health.total_recoveries += 1
        self.health.consecutive_errors = 0
        self.health.last_recovery = method
        if self.health.status != "healthy":
            self.health.status = "healthy"
            logger.info("Health recovered: %s", method)

    def check_no_tool_calls(self) -> str | None:
        """Check if agent has gone too long without tool calls.

        Returns:
            Warning message if threshold exceeded, None otherwise.
        """
        self._no_tool_call_count += 1

        if self._no_tool_call_count >= self.no_tool_call_threshold:
            return (
                f"⚠️ 连续 {self._no_tool_call_count} 轮没有工具调用。"
                f"请使用工具来完成任务，或者如果任务已完成，请明确说明。"
            )
        return None

    def reset_no_tool_call_count(self) -> None:
        """Reset the no-tool-call counter (called when a tool is used)."""
        self._no_tool_call_count = 0

    # ------------------------------------------------------------------
    # Self-Diagnosis
    # ------------------------------------------------------------------

    def diagnose(self) -> dict[str, Any]:
        """Run self-diagnosis and return health report."""
        diagnosis = {
            "health": self.health.to_dict(),
            "error_patterns": dict(sorted(
                self._error_patterns.items(),
                key=lambda x: x[1], reverse=True,
            )[:10]),
            "recommendations": [],
        }

        # Generate recommendations
        if self.health.status == "critical":
            diagnosis["recommendations"].append(
                "🔴 系统处于临界状态，连续错误过多。建议检查API连接和工具配置。"
            )

        if self.health.consecutive_errors >= 3:
            diagnosis["recommendations"].append(
                "⚠️ 连续错误较多，可能是API不稳定或工具配置问题。"
            )

        # Check for error patterns
        for pattern, count in self._error_patterns.items():
            if count >= 3:
                tool_name, severity = pattern.split(":", 1)
                diagnosis["recommendations"].append(
                    f"🔄 工具 '{tool_name}' 反复出错 ({count}次, 类型: {severity})，建议检查配置。"
                )

        if self.health.recovery_rate < 50 and self.health.total_errors > 5:
            diagnosis["recommendations"].append(
                f"📉 恢复率偏低 ({self.health.recovery_rate:.0f}%)，系统稳定性需要改善。"
            )

        if not diagnosis["recommendations"]:
            diagnosis["recommendations"].append("✅ 系统运行正常，无需干预。")

        return diagnosis

    def reset(self) -> None:
        """Reset healer state for a new session."""
        self.health = HealthStatus()
        self._no_tool_call_count = 0
        self._error_patterns.clear()


# ======================================================================
# Global instance
# ======================================================================

_global_healer: SelfHealer | None = None

def get_healer() -> SelfHealer:
    """Get or create the global SelfHealer instance."""
    global _global_healer
    if _global_healer is None:
        _global_healer = SelfHealer()
    return _global_healer

def reset_healer() -> None:
    """Reset the global healer."""
    global _global_healer
    if _global_healer:
        _global_healer.reset()
