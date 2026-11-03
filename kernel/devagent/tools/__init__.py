"""Built-in tools for DevAgent.

File tools:    ReadFileTool, WriteFileTool, PatchFileTool, SearchFileTool, ListDirectoryTool
Shell tools:   ShellTool, ProcessManagementTool
Git tool:      GitTool
Web tools:     WebSearchTool, WebFetchTool, URLExtractTool
Approval:      Approval system for dangerous command detection
Sub-agent:     DelegateTaskTool, DelegateBatchTool
"""

from devagent.tools.file_tools import (
    ReadFileTool,
    WriteFileTool,
    PatchFileTool,
    SearchFileTool,
    ListDirectoryTool,
)
from devagent.tools.shell_tool import ShellTool, ProcessManagementTool
from devagent.tools.git_tool import GitTool
from devagent.tools.web_tools import WebSearchTool, WebFetchTool, URLExtractTool
from devagent.tools.approval import (
    detect_dangerous_command,
    detect_git_dangerous,
    SafetyLevel,
)
from devagent.tools.sub_agent_tool import DelegateTaskTool, DelegateBatchTool
from devagent.tools.task_report import TaskReportTool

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
