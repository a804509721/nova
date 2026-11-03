"""Cost tracker — real-time API cost monitoring with budget alerts.

Features:
  - Per-call token usage and cost tracking
  - Model pricing for GPT-4o, Claude, DeepSeek, Qwen, and more
  - Session / daily / monthly aggregation
  - Budget alerts with configurable limits
  - Cost report export (JSON / Markdown)
  - Breakdown by provider / model / tool
"""
from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

logger = logging.getLogger(__name__)

_COST_DB_DIR = Path(os.path.expanduser("~/.devagent"))
_COST_DB_FILE = _COST_DB_DIR / "cost_history.jsonl"


# ======================================================================
# Model Pricing (per 1M tokens, USD)
# ======================================================================

MODEL_PRICING: dict[str, dict[str, float]] = {
    # OpenAI
    "gpt-4o":          {"input": 2.50,   "output": 10.00},
    "gpt-4o-mini":     {"input": 0.15,   "output": 0.60},
    "gpt-4-turbo":     {"input": 10.00,  "output": 30.00},
    "gpt-4":           {"input": 30.00,  "output": 60.00},
    "gpt-3.5-turbo":   {"input": 0.50,   "output": 1.50},
    "o1":              {"input": 15.00,  "output": 60.00},
    "o1-mini":         {"input": 3.00,   "output": 12.00},
    "o1-preview":      {"input": 15.00,  "output": 60.00},
    "o3-mini":         {"input": 1.10,   "output": 4.40},

    # Anthropic
    "claude-opus-4":      {"input": 15.00, "output": 75.00},
    "claude-sonnet-4":    {"input": 3.00,  "output": 15.00},
    "claude-3.5-sonnet":  {"input": 3.00,  "output": 15.00},
    "claude-3.5-haiku":   {"input": 0.80,  "output": 4.00},
    "claude-3-opus":      {"input": 15.00, "output": 75.00},
    "claude-3-sonnet":    {"input": 3.00,  "output": 15.00},
    "claude-3-haiku":     {"input": 0.25,  "output": 1.25},

    # DeepSeek
    "deepseek-chat":    {"input": 0.27,  "output": 1.10},
    "deepseek-coder":   {"input": 0.27,  "output": 1.10},
    "deepseek-reasoner":{"input": 0.55,  "output": 2.19},

    # Qwen (Alibaba)
    "qwen-max":         {"input": 1.60,  "output": 6.40},
    "qwen-plus":        {"input": 0.40,  "output": 1.20},
    "qwen-turbo":       {"input": 0.05,  "output": 0.20},

    # Google
    "gemini-2.0-flash": {"input": 0.10,  "output": 0.40},
    "gemini-1.5-pro":   {"input": 1.25,  "output": 5.00},
    "gemini-1.5-flash": {"input": 0.075, "output": 0.30},

    # Meta / Llama (via API providers, approximate)
    "llama-3.1-405b":   {"input": 3.00,  "output": 3.00},
    "llama-3.1-70b":    {"input": 0.90,  "output": 0.90},

    # Mistral
    "mistral-large":    {"input": 2.00,  "output": 6.00},
    "mistral-medium":   {"input": 2.70,  "output": 8.10},
    "mistral-small":    {"input": 0.20,  "output": 0.60},

    # Gemini 2.5
    "gemini-2.5-pro":   {"input": 1.25,  "output": 10.00},
    "gemini-2.5-flash": {"input": 0.15,  "output": 0.60},

    # Bedrock Claude
    "anthropic.claude-sonnet-4-20250514-v1:0": {"input": 3.00,  "output": 15.00},
    "anthropic.claude-opus-4-20250514-v1:0":   {"input": 15.00, "output": 75.00},
    "anthropic.claude-3-5-sonnet":             {"input": 3.00,  "output": 15.00},

    # OpenRouter (same as base model pricing, included for completeness)
    "anthropic/claude-sonnet-4":   {"input": 3.00,  "output": 15.00},
    "anthropic/claude-opus-4":     {"input": 15.00, "output": 75.00},
    "openai/gpt-4o":               {"input": 2.50,  "output": 10.00},
    "google/gemini-2.5-pro":       {"input": 1.25,  "output": 10.00},
    "deepseek/deepseek-chat":      {"input": 0.14,  "output": 0.28},
    "deepseek/deepseek-r1":        {"input": 0.55,  "output": 2.19},
}


def _lookup_pricing(model: str) -> dict[str, float]:
    """Look up pricing for a model, with fuzzy matching.

    Args:
        model: Model identifier (e.g. "openai/gpt-4o", "gpt-4o-mini").

    Returns:
        Dict with "input" and "output" keys (per 1M tokens).
    """
    # Normalize: strip provider prefix
    model_lower = model.lower().strip()
    for prefix in ("openai/", "anthropic/", "deepseek/", "google/", "qwen/", "mistral/",
                    "meta-llama/", "mistralai/", "cohere.", "ai21."):
        if model_lower.startswith(prefix):
            model_lower = model_lower[len(prefix):]
            break

    # Exact match
    if model_lower in MODEL_PRICING:
        return MODEL_PRICING[model_lower]

    # Fuzzy: find the longest matching key
    best_match = ""
    for key in MODEL_PRICING:
        if key in model_lower or model_lower in key:
            if len(key) > len(best_match):
                best_match = key

    if best_match:
        return MODEL_PRICING[best_match]

    # Unknown model — return zeros
    logger.debug("No pricing data for model '%s', cost will be $0.00", model)
    return {"input": 0.0, "output": 0.0}


# ======================================================================
# Data Structures
# ======================================================================


@dataclass
class CallRecord:
    """Record of a single API call."""

    timestamp: float = 0.0
    session_id: str = ""
    model: str = ""
    provider: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    cost_usd: float = 0.0
    tool_name: str = ""  # If triggered by a tool call
    iteration: int = 0


@dataclass
class BudgetConfig:
    """Budget limits and alert thresholds."""

    session_limit: float = 0.0   # Per-session limit in USD (0 = unlimited)
    daily_limit: float = 0.0     # Per-day limit in USD (0 = unlimited)
    monthly_limit: float = 0.0   # Per-month limit in USD (0 = unlimited)
    alert_threshold: float = 0.8 # Alert when 80% of limit reached

    @classmethod
    def from_config(cls, config: dict[str, Any] | None) -> BudgetConfig:
        if not config:
            return cls()
        return cls(
            session_limit=config.get("session_limit", 0.0),
            daily_limit=config.get("daily_limit", 0.0),
            monthly_limit=config.get("monthly_limit", 0.0),
            alert_threshold=config.get("alert_threshold", 0.8),
        )


# ======================================================================
# Cost Tracker
# ======================================================================


class CostTracker:
    """Real-time API cost tracking with budget management.

    Usage:
        tracker = CostTracker(budget_config)
        tracker.record_call(session_id, model, provider, input_tokens, output_tokens)
        print(tracker.get_session_summary(session_id))
    """

    def __init__(self, budget: BudgetConfig | None = None):
        self._budget = budget or BudgetConfig()
        self._calls: list[CallRecord] = []
        self._alert_callbacks: list[Any] = []  # callable(record, message)

    # ------------------------------------------------------------------
    # Recording
    # ------------------------------------------------------------------

    def record_call(
        self,
        session_id: str,
        model: str,
        provider: str = "",
        input_tokens: int = 0,
        output_tokens: int = 0,
        cached_tokens: int = 0,
        tool_name: str = "",
        iteration: int = 0,
    ) -> CallRecord:
        """Record an API call and compute its cost.

        Args:
            session_id: Session identifier.
            model: Model name/id used.
            provider: Provider name.
            input_tokens: Number of input tokens.
            output_tokens: Number of output tokens.
            cached_tokens: Number of cached input tokens.
            tool_name: If this was a tool-mediated call.
            iteration: Agent iteration number.

        Returns:
            The created CallRecord.
        """
        pricing = _lookup_pricing(model)
        # Cached tokens are typically cheaper (e.g., 50% off for OpenAI)
        billable_input = input_tokens - cached_tokens if cached_tokens > 0 else input_tokens
        cached_cost = cached_tokens * pricing["input"] / 1_000_000 * 0.5  # assume 50% discount
        cost = (billable_input * pricing["input"] / 1_000_000) + cached_cost + \
               (output_tokens * pricing["output"] / 1_000_000)

        record = CallRecord(
            timestamp=time.time(),
            session_id=session_id,
            model=model,
            provider=provider,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cached_tokens=cached_tokens,
            cost_usd=cost,
            tool_name=tool_name,
            iteration=iteration,
        )
        self._calls.append(record)

        # Persist to history
        self._append_to_history(record)

        # Check budget alerts
        self._check_budget_alerts(session_id)

        return record

    # ------------------------------------------------------------------
    # Queries
    # ------------------------------------------------------------------

    def get_session_calls(self, session_id: str) -> list[CallRecord]:
        """Get all calls for a session."""
        return [c for c in self._calls if c.session_id == session_id]

    def get_session_summary(self, session_id: str) -> dict[str, Any]:
        """Get summary stats for a session."""
        calls = self.get_session_calls(session_id)
        return self._summarize_calls(calls, label=f"session:{session_id}")

    def get_today_summary(self) -> dict[str, Any]:
        """Get summary for today's calls."""
        today_start = datetime.now(timezone.utc).replace(
            hour=0, minute=0, second=0, microsecond=0
        ).timestamp()
        calls = [c for c in self._calls if c.timestamp >= today_start]
        return self._summarize_calls(calls, label="today")

    def get_month_summary(self) -> dict[str, Any]:
        """Get summary for this month's calls."""
        now = datetime.now(timezone.utc)
        month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp()
        calls = [c for c in self._calls if c.timestamp >= month_start]
        return self._summarize_calls(calls, label="month")

    def get_breakdown(self, session_id: str | None = None) -> dict[str, Any]:
        """Get breakdown by provider / model / tool.

        Args:
            session_id: If provided, limit to this session.

        Returns:
            Dict with 'by_provider', 'by_model', 'by_tool' breakdowns.
        """
        calls = self._calls
        if session_id:
            calls = [c for c in calls if c.session_id == session_id]

        by_provider: dict[str, float] = {}
        by_model: dict[str, float] = {}
        by_tool: dict[str, float] = {}

        for c in calls:
            by_provider[c.provider] = by_provider.get(c.provider, 0.0) + c.cost_usd
            by_model[c.model] = by_model.get(c.model, 0.0) + c.cost_usd
            if c.tool_name:
                by_tool[c.tool_name] = by_tool.get(c.tool_name, 0.0) + c.cost_usd

        return {
            "by_provider": dict(sorted(by_provider.items(), key=lambda x: -x[1])),
            "by_model": dict(sorted(by_model.items(), key=lambda x: -x[1])),
            "by_tool": dict(sorted(by_tool.items(), key=lambda x: -x[1])),
        }

    def get_budget_status(self, session_id: str | None = None) -> dict[str, Any]:
        """Get current budget status vs limits.

        Returns:
            Dict with session/daily/monthly cost vs limits and alert flags.
        """
        session_cost = sum(c.cost_usd for c in self.get_session_calls(session_id)) if session_id else 0.0
        today_cost = self.get_today_summary()["total_cost"]
        month_cost = self.get_month_summary()["total_cost"]

        def _check(current: float, limit: float) -> dict[str, Any]:
            if limit <= 0:
                return {"current": current, "limit": 0, "remaining": 0, "pct": 0, "alert": False, "exceeded": False}
            pct = current / limit
            return {
                "current": current,
                "limit": limit,
                "remaining": max(0, limit - current),
                "pct": pct,
                "alert": pct >= self._budget.alert_threshold,
                "exceeded": current >= limit,
            }

        return {
            "session": _check(session_cost, self._budget.session_limit),
            "daily": _check(today_cost, self._budget.daily_limit),
            "monthly": _check(month_cost, self._budget.monthly_limit),
        }

    # ------------------------------------------------------------------
    # Alert callbacks
    # ------------------------------------------------------------------

    def add_alert_callback(self, callback: Any) -> None:
        """Register a callback for budget alerts.

        The callback receives (record_or_none, alert_message: str).
        """
        self._alert_callbacks.append(callback)

    def _check_budget_alerts(self, session_id: str) -> None:
        """Check budget limits and fire alert callbacks if needed."""
        status = self.get_budget_status(session_id)
        for period in ("session", "daily", "monthly"):
            info = status[period]
            if info["exceeded"]:
                msg = f"🚫 Budget {period} limit exceeded! ${info['current']:.4f} / ${info['limit']:.2f}"
                self._fire_alert(msg)
            elif info["alert"]:
                msg = f"⚠ Budget {period} alert: ${info['current']:.4f} / ${info['limit']:.2f} ({info['pct']:.0%})"
                self._fire_alert(msg)

    def _fire_alert(self, message: str) -> None:
        for cb in self._alert_callbacks:
            try:
                cb(None, message)
            except Exception as e:
                logger.error("Alert callback error: %s", e)

    # ------------------------------------------------------------------
    # Export
    # ------------------------------------------------------------------

    def export_json(self, session_id: str | None = None, path: str | None = None) -> str:
        """Export cost data as JSON.

        Args:
            session_id: Limit to session, or None for all.
            path: File path to write, or None to return string.

        Returns:
            JSON string.
        """
        data = {
            "summary": self.get_session_summary(session_id) if session_id else self.get_month_summary(),
            "breakdown": self.get_breakdown(session_id),
            "budget": self.get_budget_status(session_id),
            "calls": [
                {
                    "timestamp": c.timestamp,
                    "session_id": c.session_id,
                    "model": c.model,
                    "provider": c.provider,
                    "input_tokens": c.input_tokens,
                    "output_tokens": c.output_tokens,
                    "cached_tokens": c.cached_tokens,
                    "cost_usd": round(c.cost_usd, 8),
                    "tool_name": c.tool_name,
                    "iteration": c.iteration,
                }
                for c in (self.get_session_calls(session_id) if session_id else self._calls)
            ],
        }
        result = json.dumps(data, indent=2, ensure_ascii=False)
        if path:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            with open(path, "w") as f:
                f.write(result)
        return result

    def export_markdown(self, session_id: str | None = None, path: str | None = None) -> str:
        """Export cost report as Markdown.

        Args:
            session_id: Limit to session, or None for all.
            path: File path to write, or None to return string.

        Returns:
            Markdown string.
        """
        summary = self.get_session_summary(session_id) if session_id else self.get_month_summary()
        breakdown = self.get_breakdown(session_id)
        budget = self.get_budget_status(session_id)

        lines = ["# DevAgent Cost Report", ""]

        if session_id:
            lines.append(f"**Session:** {session_id}")
        lines.append(f"**Generated:** {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
        lines.append("")

        # Summary
        lines.append("## Summary")
        lines.append(f"- **Total Cost:** ${summary['total_cost']:.6f}")
        lines.append(f"- **Input Tokens:** {summary['input_tokens']:,}")
        lines.append(f"- **Output Tokens:** {summary['output_tokens']:,}")
        lines.append(f"- **Cached Tokens:** {summary['cached_tokens']:,}")
        lines.append(f"- **API Calls:** {summary['call_count']}")
        lines.append("")

        # By Provider
        if breakdown["by_provider"]:
            lines.append("## By Provider")
            lines.append("| Provider | Cost (USD) |")
            lines.append("|----------|-----------|")
            for provider, cost in breakdown["by_provider"].items():
                lines.append(f"| {provider or 'unknown'} | ${cost:.6f} |")
            lines.append("")

        # By Model
        if breakdown["by_model"]:
            lines.append("## By Model")
            lines.append("| Model | Cost (USD) |")
            lines.append("|-------|-----------|")
            for model, cost in breakdown["by_model"].items():
                lines.append(f"| {model} | ${cost:.6f} |")
            lines.append("")

        # By Tool
        if breakdown["by_tool"]:
            lines.append("## By Tool")
            lines.append("| Tool | Cost (USD) |")
            lines.append("|------|-----------|")
            for tool, cost in breakdown["by_tool"].items():
                lines.append(f"| {tool} | ${cost:.6f} |")
            lines.append("")

        # Budget
        lines.append("## Budget Status")
        for period in ("session", "daily", "monthly"):
            info = budget[period]
            if info["limit"] > 0:
                status_emoji = "🟢" if not info["alert"] else ("🔴" if info["exceeded"] else "🟡")
                lines.append(
                    f"- {status_emoji} **{period.title()}:** "
                    f"${info['current']:.4f} / ${info['limit']:.2f} "
                    f"({info['pct']:.0%}) — remaining: ${info['remaining']:.4f}"
                )
        lines.append("")

        result = "\n".join(lines)
        if path:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            with open(path, "w") as f:
                f.write(result)
        return result

    # ------------------------------------------------------------------
    # History persistence
    # ------------------------------------------------------------------

    @staticmethod
    def _append_to_history(record: CallRecord) -> None:
        """Append a call record to the persistent history file."""
        _COST_DB_DIR.mkdir(parents=True, exist_ok=True)
        entry = {
            "ts": record.timestamp,
            "sid": record.session_id,
            "model": record.model,
            "provider": record.provider,
            "in": record.input_tokens,
            "out": record.output_tokens,
            "cached": record.cached_tokens,
            "cost": round(record.cost_usd, 8),
            "tool": record.tool_name,
            "iter": record.iteration,
        }
        try:
            with open(_COST_DB_FILE, "a") as f:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")
        except Exception as e:
            logger.error("Failed to write cost history: %s", e)

    def load_history(self, days: int = 30) -> None:
        """Load recent history from disk into memory."""
        if not _COST_DB_FILE.exists():
            return
        cutoff = time.time() - (days * 86400)
        try:
            with open(_COST_DB_FILE) as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                        if entry.get("ts", 0) >= cutoff:
                            self._calls.append(CallRecord(
                                timestamp=entry.get("ts", 0),
                                session_id=entry.get("sid", ""),
                                model=entry.get("model", ""),
                                provider=entry.get("provider", ""),
                                input_tokens=entry.get("in", 0),
                                output_tokens=entry.get("out", 0),
                                cached_tokens=entry.get("cached", 0),
                                cost_usd=entry.get("cost", 0.0),
                                tool_name=entry.get("tool", ""),
                                iteration=entry.get("iter", 0),
                            ))
                    except json.JSONDecodeError:
                        continue
        except Exception as e:
            logger.error("Failed to load cost history: %s", e)

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _summarize_calls(calls: list[CallRecord], label: str = "") -> dict[str, Any]:
        """Aggregate call records into a summary dict."""
        total_cost = sum(c.cost_usd for c in calls)
        input_tokens = sum(c.input_tokens for c in calls)
        output_tokens = sum(c.output_tokens for c in calls)
        cached_tokens = sum(c.cached_tokens for c in calls)
        return {
            "label": label,
            "total_cost": total_cost,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cached_tokens": cached_tokens,
            "total_tokens": input_tokens + output_tokens,
            "call_count": len(calls),
        }
