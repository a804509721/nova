"""Settings management - shares config with Hermes Agent.

Extended to support MCP servers, plugins, i18n, skills, and budget.
"""
from __future__ import annotations
import json
import os
import yaml
from pathlib import Path
from dataclasses import dataclass, field


def _load_env_file(path: str) -> dict[str, str]:
    """Load .env file into dict"""
    result = {}
    if os.path.exists(path):
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, _, value = line.partition("=")
                    result[key.strip()] = value.strip()
    return result


@dataclass
class ProviderConfig:
    """Provider configuration"""
    name: str = "custom"
    api_key: str = ""
    base_url: str = ""
    model: str = ""
    max_tokens: int = 4096


@dataclass
class MCPServerConfig:
    """Configuration for a single MCP server."""
    name: str = ""
    # Stdio transport
    command: str = ""
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    # HTTP transport
    url: str = ""
    headers: dict[str, str] = field(default_factory=dict)
    # Timeouts
    timeout: int = 120
    connect_timeout: int = 60
    max_retries: int = 3

    def to_dict(self) -> dict:
        """Convert to dict format expected by MCPClient."""
        d: dict = {}
        if self.command:
            d["command"] = self.command
            d["args"] = self.args
            if self.env:
                d["env"] = self.env
        elif self.url:
            d["url"] = self.url
            if self.headers:
                d["headers"] = self.headers
        d["timeout"] = self.timeout
        d["connect_timeout"] = self.connect_timeout
        d["max_retries"] = self.max_retries
        return d


@dataclass
class PluginConfig:
    """Configuration for a plugin."""
    name: str = ""
    enabled: bool = True
    settings: dict = field(default_factory=dict)


@dataclass
class BudgetSettings:
    """Budget limits and alert thresholds."""
    session_limit: float = 0.0   # Per-session USD limit (0 = unlimited)
    daily_limit: float = 0.0     # Per-day USD limit (0 = unlimited)
    monthly_limit: float = 0.0   # Per-month USD limit (0 = unlimited)
    alert_threshold: float = 0.8 # Alert when 80% of limit reached


@dataclass
class SkillsSettings:
    """Skills system configuration."""
    enabled: bool = True
    auto_load_builtin: bool = True
    extra_dirs: list[str] = field(default_factory=list)
    active_skills: list[str] = field(default_factory=list)


@dataclass
class Settings:
    """Global settings - shares with Hermes Agent config"""
    # Provider
    provider: ProviderConfig = field(default_factory=ProviderConfig)
    
    # Behavior
    default_model: str = "auto"
    auto_approve: bool = False
    max_iterations: int = 50
    max_tokens: int = 16384  # Increased from 4096
    temperature: float = 0.0
    
    # Ollama
    ollama_url: str = "http://localhost:11434"

    # Google Gemini
    gemini_api_key: str = ""
    gemini_enable_grounding: bool = False

    # AWS Bedrock
    aws_access_key: str = ""
    aws_secret_key: str = ""
    aws_session_token: str = ""
    aws_region: str = "us-east-1"

    # Azure OpenAI
    azure_api_key: str = ""
    azure_endpoint: str = ""
    azure_api_version: str = "2024-12-01-preview"
    azure_deployment_map: dict[str, str] = field(default_factory=dict)

    # OpenRouter
    openrouter_api_key: str = ""
    openrouter_site_name: str = "DevAgent"
    
    # UI
    theme: str = "dark"
    language: str = "en"  # i18n: en, zh-CN, ja

    # MCP servers
    mcp_servers: dict[str, MCPServerConfig] = field(default_factory=dict)

    # Plugins
    plugins: dict[str, PluginConfig] = field(default_factory=dict)
    plugins_enabled: bool = True  # Global plugin system toggle
    plugin_dirs: list[str] = field(default_factory=list)  # Additional plugin directories

    # Skills
    skills: SkillsSettings = field(default_factory=SkillsSettings)

    # Budget
    budget: BudgetSettings = field(default_factory=BudgetSettings)

    @classmethod
    def load(cls) -> "Settings":
        """Load settings from Hermes-compatible config"""
        settings = cls()
        
        # 1. Load from ~/.hermes/.env (shared API keys)
        hermes_env = _load_env_file(os.path.expanduser("~/.hermes/.env"))
        
        # Also read from environment variables (higher priority)
        for key in ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL", "ANTHROPIC_API_KEY"]:
            if key in os.environ and key not in hermes_env:
                hermes_env[key] = os.environ[key]
        
        # Try to resolve API key from hermes runtime provider
        if not hermes_env.get("OPENAI_API_KEY"):
            try:
                import sys
                sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
                from hermes_cli.runtime_provider import resolve_runtime_provider
                runtime = resolve_runtime_provider()
                if runtime and runtime.get("api_key"):
                    hermes_env["OPENAI_API_KEY"] = runtime["api_key"]
                if runtime and runtime.get("base_url"):
                    hermes_env["OPENAI_BASE_URL"] = runtime["base_url"]
            except Exception:
                pass
        
        # 2. Load from ~/.hermes/config.yaml (shared provider config)
        hermes_config_path = os.path.expanduser("~/.hermes/config.yaml")
        hermes_config = {}
        if os.path.exists(hermes_config_path):
            with open(hermes_config_path) as f:
                hermes_config = yaml.safe_load(f) or {}

        # 3. Build provider config from Hermes settings
        model_cfg = hermes_config.get("model", {})
        
        settings.provider = ProviderConfig(
            name=model_cfg.get("provider", "custom"),
            api_key=hermes_env.get("OPENAI_API_KEY", ""),
            base_url=model_cfg.get("base_url", hermes_env.get("OPENAI_BASE_URL", "")),
            model=model_cfg.get("default", hermes_env.get("OPENAI_MODEL", "gpt-4o-mini")),
            max_tokens=settings.max_tokens,
        )

        # 4. Load MCP servers from Hermes config (shared)
        hermes_mcp = hermes_config.get("mcp_servers", {})
        for server_name, server_cfg in hermes_mcp.items():
            if isinstance(server_cfg, dict):
                settings.mcp_servers[server_name] = MCPServerConfig(
                    name=server_name,
                    command=server_cfg.get("command", ""),
                    args=server_cfg.get("args", []),
                    env=server_cfg.get("env", {}),
                    url=server_cfg.get("url", ""),
                    headers=server_cfg.get("headers", {}),
                    timeout=server_cfg.get("timeout", 120),
                    connect_timeout=server_cfg.get("connect_timeout", 60),
                    max_retries=server_cfg.get("max_retries", 3),
                )

        # 5. Load DevAgent-specific overrides (if exist)
        nova_kernel_config_path = os.path.expanduser("~/.nova/config.yaml")
        if os.path.exists(nova_kernel_config_path):
            with open(nova_kernel_config_path) as f:
                overrides = yaml.safe_load(f) or {}
                if "auto_approve" in overrides:
                    settings.auto_approve = overrides["auto_approve"]
                if "max_iterations" in overrides:
                    settings.max_iterations = overrides["max_iterations"]
                if "ollama_url" in overrides:
                    settings.ollama_url = overrides["ollama_url"]
                if "temperature" in overrides:
                    settings.temperature = overrides["temperature"]

                # Google Gemini settings
                if "gemini_api_key" in overrides:
                    settings.gemini_api_key = overrides["gemini_api_key"]
                if "gemini_enable_grounding" in overrides:
                    settings.gemini_enable_grounding = overrides["gemini_enable_grounding"]

                # AWS Bedrock settings
                if "aws_access_key" in overrides:
                    settings.aws_access_key = overrides["aws_access_key"]
                if "aws_secret_key" in overrides:
                    settings.aws_secret_key = overrides["aws_secret_key"]
                if "aws_session_token" in overrides:
                    settings.aws_session_token = overrides["aws_session_token"]
                if "aws_region" in overrides:
                    settings.aws_region = overrides["aws_region"]

                # Azure OpenAI settings
                if "azure_api_key" in overrides:
                    settings.azure_api_key = overrides["azure_api_key"]
                if "azure_endpoint" in overrides:
                    settings.azure_endpoint = overrides["azure_endpoint"]
                if "azure_api_version" in overrides:
                    settings.azure_api_version = overrides["azure_api_version"]
                if "azure_deployment_map" in overrides:
                    settings.azure_deployment_map = overrides["azure_deployment_map"]

                # OpenRouter settings
                if "openrouter_api_key" in overrides:
                    settings.openrouter_api_key = overrides["openrouter_api_key"]
                if "openrouter_site_name" in overrides:
                    settings.openrouter_site_name = overrides["openrouter_site_name"]

                # Language setting
                if "language" in overrides:
                    settings.language = overrides["language"]

                # Load DevAgent-specific MCP servers (overrides/extends Hermes config)
                nova_kernel_mcp = overrides.get("mcp_servers", {})
                for server_name, server_cfg in nova_kernel_mcp.items():
                    if isinstance(server_cfg, dict):
                        settings.mcp_servers[server_name] = MCPServerConfig(
                            name=server_name,
                            command=server_cfg.get("command", ""),
                            args=server_cfg.get("args", []),
                            env=server_cfg.get("env", {}),
                            url=server_cfg.get("url", ""),
                            headers=server_cfg.get("headers", {}),
                            timeout=server_cfg.get("timeout", 120),
                            connect_timeout=server_cfg.get("connect_timeout", 60),
                            max_retries=server_cfg.get("max_retries", 3),
                        )

                # Load plugin configuration
                plugins_cfg = overrides.get("plugins", {})
                if isinstance(plugins_cfg, dict):
                    settings.plugins_enabled = plugins_cfg.get("enabled", True)
                    settings.plugin_dirs = plugins_cfg.get("dirs", [])

                    # Per-plugin settings
                    for plugin_name, plugin_cfg in plugins_cfg.items():
                        if plugin_name in ("enabled", "dirs"):
                            continue
                        if isinstance(plugin_cfg, dict):
                            settings.plugins[plugin_name] = PluginConfig(
                                name=plugin_name,
                                enabled=plugin_cfg.get("enabled", True),
                                settings=plugin_cfg.get("settings", {}),
                            )
                        elif isinstance(plugin_cfg, bool):
                            settings.plugins[plugin_name] = PluginConfig(
                                name=plugin_name,
                                enabled=plugin_cfg,
                            )

                # Load skills configuration
                skills_cfg = overrides.get("skills", {})
                if isinstance(skills_cfg, dict):
                    settings.skills.enabled = skills_cfg.get("enabled", True)
                    settings.skills.auto_load_builtin = skills_cfg.get("auto_load_builtin", True)
                    settings.skills.extra_dirs = skills_cfg.get("extra_dirs", [])
                    settings.skills.active_skills = skills_cfg.get("active_skills", [])

                # Load budget configuration
                budget_cfg = overrides.get("budget", {})
                if isinstance(budget_cfg, dict):
                    settings.budget.session_limit = budget_cfg.get("session_limit", 0.0)
                    settings.budget.daily_limit = budget_cfg.get("daily_limit", 0.0)
                    settings.budget.monthly_limit = budget_cfg.get("monthly_limit", 0.0)
                    settings.budget.alert_threshold = budget_cfg.get("alert_threshold", 0.8)

        # 6. Nova 外壳注入的 MCP 注册表（data/mcp-extra.json，数组格式）
        #    此前 mcp-extra.json 只有外壳读（MCP 页签展示/试连），内核读不到，
        #    于是配置了的 MCP 工具永远进不了 agent 的工具表。外壳 spawn 内核时
        #    通过 NOVA_MCP_EXTRA_FILE 下发路径，这里合并（优先级最高）。
        extra_path = os.environ.get("NOVA_MCP_EXTRA_FILE", "")
        if extra_path and os.path.exists(extra_path):
            try:
                with open(extra_path, encoding="utf-8") as f:
                    extra_servers = json.load(f)
                if isinstance(extra_servers, dict):  # 兼容 {name: cfg} 写法
                    extra_servers = [
                        dict(cfg, name=name)
                        for name, cfg in extra_servers.items()
                        if isinstance(cfg, dict)
                    ]
                for item in extra_servers or []:
                    if not isinstance(item, dict):
                        continue
                    name = str(item.get("name") or "").strip()
                    if not name:
                        continue
                    env_cfg = item.get("env")
                    if not isinstance(env_cfg, dict):
                        env_cfg = {}
                    settings.mcp_servers[name] = MCPServerConfig(
                        name=name,
                        command=str(item.get("command") or ""),
                        args=[str(a) for a in (item.get("args") or [])],
                        env=env_cfg,
                        url=str(item.get("url") or ""),
                        headers=item.get("headers") if isinstance(item.get("headers"), dict) else {},
                        timeout=int(item.get("timeout") or 120),
                        connect_timeout=int(item.get("connect_timeout") or 60),
                        max_retries=int(item.get("max_retries") or 3),
                    )
            except Exception:
                # 配置坏了不能拖垮内核启动，静默降级（外壳侧仍可看到原始 JSON）
                pass

        return settings

    def get_mcp_server_configs(self) -> dict[str, dict]:
        """Get MCP server configs as dicts for MCPClient."""
        return {
            name: config.to_dict()
            for name, config in self.mcp_servers.items()
        }

    def get_plugin_config(self, plugin_name: str) -> dict:
        """Get configuration for a specific plugin."""
        plugin_cfg = self.plugins.get(plugin_name)
        if plugin_cfg:
            return plugin_cfg.settings
        return {}

    def is_plugin_enabled(self, plugin_name: str) -> bool:
        """Check if a plugin is enabled."""
        if not self.plugins_enabled:
            return False
        plugin_cfg = self.plugins.get(plugin_name)
        if plugin_cfg:
            return plugin_cfg.enabled
        return True  # Default to enabled

    def save_nova_kernel_overrides(self):
        """Save DevAgent-specific settings (not touching Hermes config)"""
        path = os.path.expanduser("~/.nova/config.yaml")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        data = {
            "auto_approve": self.auto_approve,
            "max_iterations": self.max_iterations,
            "ollama_url": self.ollama_url,
            "temperature": self.temperature,
            "language": self.language,
            # Gemini
            "gemini_api_key": self.gemini_api_key,
            "gemini_enable_grounding": self.gemini_enable_grounding,
            # Bedrock
            "aws_access_key": self.aws_access_key,
            "aws_secret_key": self.aws_secret_key,
            "aws_session_token": self.aws_session_token,
            "aws_region": self.aws_region,
            # Azure
            "azure_api_key": self.azure_api_key,
            "azure_endpoint": self.azure_endpoint,
            "azure_api_version": self.azure_api_version,
            "azure_deployment_map": self.azure_deployment_map,
            # OpenRouter
            "openrouter_api_key": self.openrouter_api_key,
            "openrouter_site_name": self.openrouter_site_name,
        }

        # Save MCP servers
        if self.mcp_servers:
            data["mcp_servers"] = {
                name: config.to_dict()
                for name, config in self.mcp_servers.items()
            }

        # Save plugin config
        plugins_data: dict = {
            "enabled": self.plugins_enabled,
        }
        if self.plugin_dirs:
            plugins_data["dirs"] = self.plugin_dirs
        for name, cfg in self.plugins.items():
            plugins_data[name] = {
                "enabled": cfg.enabled,
                "settings": cfg.settings,
            }
        data["plugins"] = plugins_data

        # Save skills config
        data["skills"] = {
            "enabled": self.skills.enabled,
            "auto_load_builtin": self.skills.auto_load_builtin,
            "extra_dirs": self.skills.extra_dirs,
            "active_skills": self.skills.active_skills,
        }

        # Save budget config
        data["budget"] = {
            "session_limit": self.budget.session_limit,
            "daily_limit": self.budget.daily_limit,
            "monthly_limit": self.budget.monthly_limit,
            "alert_threshold": self.budget.alert_threshold,
        }

        with open(path, "w") as f:
            yaml.dump(data, f, allow_unicode=True)
