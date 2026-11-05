"""Code Agent Pipeline tool - orchestrates build validation, lint, impact analysis."""
import json
import os
from ..core.code_agent import CodeAgentPipeline


def validate_after_edit(modified_files: list[str], cwd: str = ".") -> str:
    """Validate build, run linters, and analyze impact after code edits."""
    pipeline = CodeAgentPipeline(cwd)
    results = pipeline.validate_after_edit(modified_files)
    return json.dumps(results, indent=2, ensure_ascii=False)


def get_edit_context(file_path: str, line_start: int, line_end: int, cwd: str = ".") -> str:
    """Get contextual information for a code edit location."""
    pipeline = CodeAgentPipeline(cwd)
    context = pipeline.get_edit_context(file_path, line_start, line_end)
    return json.dumps({
        'file_path': context.file_path,
        'line_start': context.line_start,
        'line_end': context.line_end,
        'current_scope': context.current_scope,
        'used_symbols': context.used_symbols[:5],  # Limit for display
        'imported_symbols': context.imported_symbols[:5],
        'relevant_files': context.relevant_files[:5],
        'context_summary': context.context_summary,
    }, indent=2, ensure_ascii=False)


def review_code(file_path: str, focus: str = None, cwd: str = ".") -> str:
    """Review code for issues and suggestions."""
    pipeline = CodeAgentPipeline(cwd)
    results = pipeline.review_code(file_path, focus)
    return json.dumps(results, indent=2, ensure_ascii=False)


def get_git_status(cwd: str = ".") -> str:
    """Get git status information."""
    pipeline = CodeAgentPipeline(cwd)
    status = pipeline.get_git_status()
    return json.dumps(status, indent=2, ensure_ascii=False)


def get_diff(staged: bool = False, format: str = "text", cwd: str = ".") -> str:
    """Get the diff of changes in specified format."""
    pipeline = CodeAgentPipeline(cwd)
    if format == "colored":
        return pipeline.get_diff_colored(staged)
    elif format == "html":
        return pipeline.get_diff_html(staged)
    elif format == "summary":
        return json.dumps(pipeline.get_diff_summary(staged), indent=2, ensure_ascii=False)
    else:
        return pipeline.get_diff(staged)


def stage_and_commit(files: list[str], message: str, cwd: str = ".") -> str:
    """Stage files and create a commit."""
    pipeline = CodeAgentPipeline(cwd)
    success = pipeline.stage_and_commit(files, message)
    return json.dumps({'success': success, 'message': message, 'files': files}, indent=2)


def get_project_overview(cwd: str = ".") -> str:
    """Get an overview of the project."""
    pipeline = CodeAgentPipeline(cwd)
    overview = pipeline.get_project_overview()
    return json.dumps(overview, indent=2, ensure_ascii=False)


TOOLS = [
    {
        "name": "validate_after_edit",
        "description": "Run the full code agent pipeline after editing files: auto-format, build validation, lint checks, and impact analysis. Returns all results and repair prompts if issues are found.",
        "parameters": {
            "type": "object",
            "properties": {
                "modified_files": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "List of modified file paths"
                },
                "cwd": {
                    "type": "string",
                    "description": "Working directory (default: current dir)"
                }
            },
            "required": ["modified_files"]
        }
    },
    {
        "name": "get_edit_context",
        "description": "Get contextual information for a code edit location, including current scope, used symbols, and related files.",
        "parameters": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Path to the file being edited"},
                "line_start": {"type": "integer", "description": "Start line of the edit"},
                "line_end": {"type": "integer", "description": "End line of the edit"},
                "cwd": {"type": "string", "description": "Working directory"}
            },
            "required": ["file_path", "line_start", "line_end"]
        }
    },
    {
        "name": "review_code",
        "description": "Review code for issues, suggestions, and potential improvements.",
        "parameters": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Path to the file to review"},
                "focus": {"type": "string", "description": "Focus area: security, performance, style, etc."},
                "cwd": {"type": "string", "description": "Working directory"}
            },
            "required": ["file_path"]
        }
    },
    {
        "name": "get_git_status",
        "description": "Get git status information including branch, modified files, and staged changes.",
        "parameters": {
            "type": "object",
            "properties": {
                "cwd": {"type": "string", "description": "Working directory"}
            }
        }
    },
    {
        "name": "get_diff",
        "description": "Get the diff of changes in various formats (text, colored, html, summary).",
        "parameters": {
            "type": "object",
            "properties": {
                "staged": {"type": "boolean", "description": "Get staged changes instead of unstaged"},
                "format": {"type": "string", "enum": ["text", "colored", "html", "summary"], "description": "Output format"},
                "cwd": {"type": "string", "description": "Working directory"}
            }
        }
    },
    {
        "name": "stage_and_commit",
        "description": "Stage files and create a git commit.",
        "parameters": {
            "type": "object",
            "properties": {
                "files": {"type": "array", "items": {"type": "string"}, "description": "Files to stage"},
                "message": {"type": "string", "description": "Commit message"},
                "cwd": {"type": "string", "description": "Working directory"}
            },
            "required": ["files", "message"]
        }
    },
    {
        "name": "get_project_overview",
        "description": "Get an overview of the project including branch, file counts, and worktrees.",
        "parameters": {
            "type": "object",
            "properties": {
                "cwd": {"type": "string", "description": "Working directory"}
            }
        }
    }
]
