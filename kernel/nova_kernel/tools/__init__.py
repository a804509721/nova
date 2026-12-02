"""Built-in tools for DevAgent.

File tools:    ReadFileTool, WriteFileTool, PatchFileTool, SearchFileTool, ListDirectoryTool
Shell tools:   ShellTool, ProcessManagementTool
Git tool:      GitTool
Web tools:     WebSearchTool, WebFetchTool, URLExtractTool
Approval:      Approval system for dangerous command detection
Sub-agent:     DelegateTaskTool, DelegateBatchTool
"""

from nova_kernel.tools.file_tools import (
    ReadFileTool,
    WriteFileTool,
    PatchFileTool,
    SearchFileTool,
    ListDirectoryTool,
)
from nova_kernel.tools.shell_tool import ShellTool, ProcessManagementTool
from nova_kernel.tools.git_tool import GitTool
from nova_kernel.tools.web_tools import WebSearchTool, WebFetchTool, URLExtractTool
from nova_kernel.tools.approval import (
    detect_dangerous_command,
    detect_git_dangerous,
    SafetyLevel,
)
from nova_kernel.tools.sub_agent_tool import DelegateTaskTool, DelegateBatchTool
from nova_kernel.tools.task_report import TaskReportTool
from nova_kernel.tools.chat_history_tool import ChatSearchTool
from nova_kernel.tools.ask_user_tool import AskUserTool
from nova_kernel.tools.plan_tool import UpdatePlanTool
from nova_kernel.tools.view_image_tool import ViewImageTool
from nova_kernel.tools.screenshot_tool import ScreenshotTool
from nova_kernel.tools.ui_action_tool import UIActionTool
from nova_kernel.tools.browser_tool import BrowserTool
from nova_kernel.tools.checkpoint_tools import CheckpointTool, RollbackTool
from nova_kernel.tools.memory_tool import RememberTool
from nova_kernel.tools.forget_tool import ForgetTool
from nova_kernel.tools.ssh_tool import SSHTool
from nova_kernel.tools.load_tools_tool import LoadToolsTool
from nova_kernel.tools.skill_tool import LoadSkillTool
from nova_kernel.tools.image_tool import GenerateImageTool
from nova_kernel.tools.artifact_tool import SaveArtifactTool
from nova_kernel.tools.send_file_tool import SendFileTool

__all__ = [
    # File tools
    "ReadFileTool",
    "WriteFileTool",
    "PatchFileTool",
    "SearchFileTool",
    "ListDirectoryTool",
    # Shell tools
    "ShellTool",
    "ProcessManagementTool",
    # Git
    "GitTool",
    # Longrun
    "TaskReportTool",
    # Chat history
    "ChatSearchTool",
    # Interactive
    "AskUserTool",
    # Planning
    "UpdatePlanTool",
    # Vision
    "ViewImageTool",
    # Desktop（截图 + 鼠标键盘）
    "ScreenshotTool",
    "UIActionTool",
    # 内置浏览器（Playwright 无头 Chromium）
    "BrowserTool",
    # 快照与回滚
    "CheckpointTool",
    "RollbackTool",
    # 跨会话记忆
    "RememberTool",
    "ForgetTool",
    # Remote
    "SSHTool",
    # Tool loading (Tool Search 简化版)
    "LoadToolsTool",
    # Skill loading (Skill Search：索引常驻、正文按需)
    "LoadSkillTool",
    "GenerateImageTool",
    "SaveArtifactTool",
    # 把文件作为附件气泡发到对话里
    "SendFileTool",
    # Web
    "WebSearchTool",
    "WebFetchTool",
    "URLExtractTool",
    # Approval
    "detect_dangerous_command",
    "detect_git_dangerous",
    "SafetyLevel",
    # Sub-agent delegation
    "DelegateTaskTool",
    "DelegateBatchTool",
]
