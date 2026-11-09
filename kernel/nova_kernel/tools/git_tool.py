"""Native Git integration using GitPython.

Implements git operations using the GitPython library instead of shell wrapping.
Supports: diff, status, commit, branch, log, stash, blame, add, push, pull, etc.

Dangerous operations (push, force push, reset --hard, etc.) require approval
through the approval system.
"""

from __future__ import annotations

import logging
import os
from datetime import datetime
from typing import Any, Optional

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.tools.approval import (
    SafetyLevel,
    detect_git_dangerous,
    is_approved,
    approve_session,
    approve_permanent,
)

logger = logging.getLogger(__name__)

# Lazy import to avoid hard dependency if gitpython is not installed
_git = None


def _get_git():
    """Lazy import of git module."""
    global _git
    if _git is None:
        try:
            import git as _git_mod
            _git = _git_mod
        except ImportError:
            raise ImportError("gitpython is required. Install with: pip install gitpython")
    return _git


def _get_repo(path: str):
    """Get a Git repo object, walking up to find .git."""
    git = _get_git()
    try:
        return git.Repo(path, search_parent_directories=True)
    except git.InvalidGitRepositoryError:
        raise ValueError(f"Not a git repository: {path}")


def _short_hash(commit) -> str:
    return commit.hexsha[:8]


def _format_time(timestamp) -> str:
    return datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d %H:%M")


class GitTool(Tool):
    """Native Git operations via GitPython with subcommand dispatch."""

    # Subcommands that need approval
    DANGEROUS_SUBCOMMANDS = {
        "push": "push",
        "reset": "reset",
        "clean": "clean_force",
        "branch_delete": "branch_delete_force",
        "stash_drop": "stash_drop",
        "checkout_force": "checkout_force",
        "rebase": "rebase",
        "merge_abort": "merge_abort",
    }

    def name(self) -> str:
        return "git"

    def description(self) -> str:
        return (
            "Native Git operations. Subcommands: status, diff, log, commit, add, "
            "branch, checkout, stash, blame, push, pull, merge, rebase, reset, "
            "remote, tag, show, rev-parse. "
            "Dangerous operations (push/force/reset) require approval."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "subcommand": {
                    "type": "string",
                    "description": (
                        "Git subcommand. Supported: status, diff, log, commit, add, "
                        "branch, checkout, stash, blame, push, pull, merge, rebase, "
                        "reset, remote, tag, show, rev-parse"
                    ),
                },
                "args": {
                    "type": "string",
                    "description": "Additional arguments for the subcommand",
                },
                "path": {
                    "type": "string",
                    "description": "Path within the repository (defaults to workspace root)",
                },
            },
            "required": ["subcommand"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        subcommand = args["subcommand"]
        extra_args = args.get("args", "")
        path_arg = args.get("path")
        repo_path = path_arg or context.get("workspace", ".")

        # 边界校验：模型显式给的 path 才是攻击面（此前裸取 path，给工作区外
        # 的绝对路径即可对任意仓库执行 commit/push/reset）。缺省走宿主信任链，
        # 不强制 resolve。NOVA_ALLOW_OUTSIDE_WORKSPACE=1 可显式豁免。
        if path_arg:
            try:
                from nova_kernel.tools.path_guard import resolve_within_workspace
                repo_path = resolve_within_workspace(path_arg)
            except ValueError as e:
                return ToolResult(content=str(e), is_error=True)

        # Dispatch to subcommand handler
        handler_name = f"_cmd_{subcommand.replace('-', '_')}"
        handler = getattr(self, handler_name, None)

        if handler is None:
            return ToolResult(
                content=(
                    f"Unknown git subcommand: {subcommand}\n"
                    f"Supported: status, diff, log, commit, add, branch, checkout, "
                    f"stash, blame, push, pull, merge, rebase, reset, remote, tag, show, rev-parse"
                ),
                is_error=True,
            )

        try:
            repo = _get_repo(repo_path)
        except ValueError as e:
            return ToolResult(content=str(e), is_error=True)
        except Exception as e:
            return ToolResult(content=f"Git error: {e}", is_error=True)

        try:
            return handler(repo, extra_args, context)
        except Exception as e:
            logger.exception(f"Git {subcommand} failed")
            return ToolResult(content=f"Git {subcommand} error: {e}", is_error=True)

    # ─── Status ────────────────────────────────────────────────────────

    def _cmd_status(self, repo, extra_args: str, context: dict) -> ToolResult:
        git = _get_git()
        lines = ["Git Status\n"]

        # Branch info
        try:
            branch = repo.active_branch.name
            tracking = repo.active_branch.tracking_branch()
            if tracking:
                behind = sum(1 for _ in repo.iter_commits(f'{tracking}..{branch}'))
                ahead = sum(1 for _ in repo.iter_commits(f'{branch}..{tracking}'))
                lines.append(f"Branch: {branch} (tracking: {tracking.name})")
                if ahead > 0 or behind > 0:
                    lines.append(f"  Ahead: {ahead}, Behind: {behind}")
            else:
                lines.append(f"Branch: {branch} (no tracking)")
        except TypeError:
            lines.append("Branch: HEAD (detached)")

        # Staged changes
        staged = repo.index.diff("HEAD") if not repo.head.is_valid() else repo.index.diff("HEAD")
        if staged:
            lines.append(f"\nStaged changes ({len(list(staged))}):")
            for diff in staged:
                change_type = self._diff_change_type(diff)
                lines.append(f"  {change_type} {diff.a_path}")

        # Unstaged changes
        unstaged = repo.index.diff(None)
        if unstaged:
            lines.append(f"\nUnstaged changes ({len(list(unstaged))}):")
            for diff in unstaged:
                change_type = self._diff_change_type(diff)
                lines.append(f"  {change_type} {diff.a_path}")

        # Untracked files
        untracked = repo.untracked_files
        if untracked:
            lines.append(f"\nUntracked files ({len(untracked)}):")
            for f in untracked[:50]:
                lines.append(f"  {f}")
            if len(untracked) > 50:
                lines.append(f"  ... and {len(untracked) - 50} more")

        if not staged and not unstaged and not untracked:
            lines.append("\nWorking tree clean")

        return ToolResult(content='\n'.join(lines))

    def _diff_change_type(self, diff) -> str:
        if diff.new_file:
            return "A"  # Added
        elif diff.deleted_file:
            return "D"  # Deleted
        elif diff.renamed_file:
            return "R"  # Renamed
        elif diff.copied_file:
            return "C"  # Copied
        else:
            return "M"  # Modified

    # ─── Diff ──────────────────────────────────────────────────────────

    def _cmd_diff(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []
        staged = "--staged" in args_parts or "--cached" in args_parts
        paths = [a for a in args_parts if not a.startswith("-")]

        if staged:
            diffs = repo.index.diff("HEAD")
            header = "Staged diff"
        else:
            diffs = repo.index.diff(None)
            header = "Unstaged diff"

        if paths:
            diffs = [d for d in diffs if d.a_path in paths or d.b_path in paths]

        if not diffs:
            return ToolResult(content=f"{header}: no changes")

        output_parts = [f"{header} ({len(list(diffs))} files)\n"]

        for diff in diffs:
            try:
                diff_text = diff.diff.decode(errors="replace") if diff.diff else ""
            except AttributeError:
                diff_text = str(diff.diff) if diff.diff else ""

            change = self._diff_change_type(diff)
            output_parts.append(f"--- {change} {diff.a_path}")
            if diff.b_path and diff.b_path != diff.a_path:
                output_parts.append(f"+++ {diff.b_path}")
            if diff_text:
                output_parts.append(diff_text)

        output = '\n'.join(output_parts)
        if len(output) > 10000:
            output = output[:10000] + "\n... (diff truncated)"
        return ToolResult(content=output)

    # ─── Log ───────────────────────────────────────────────────────────

    def _cmd_log(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []
        count = 20
        for a in args_parts:
            if a.startswith("-n"):
                try:
                    count = int(a[2:])
                except ValueError:
                    pass

        count = min(count, 100)

        commits = list(repo.iter_commits(max_count=count))
        if not commits:
            return ToolResult(content="No commits found")

        lines = [f"Git Log (last {len(commits)} commits)\n"]
        for c in commits:
            short = _short_hash(c)
            time_str = _format_time(c.committed_date)
            author = c.author.name or "Unknown"
            message = c.message.strip().split('\n')[0][:80]
            lines.append(f"  {short}  {time_str}  {author}  {message}")

        return ToolResult(content='\n'.join(lines))

    # ─── Commit ────────────────────────────────────────────────────────

    def _cmd_commit(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        message = None
        all_flag = False
        amend = False
        paths = []

        i = 0
        while i < len(args_parts):
            if args_parts[i] in ("-m", "--message") and i + 1 < len(args_parts):
                # Handle quoted messages
                msg_parts = [args_parts[i + 1]]
                i += 2
                while i < len(args_parts) and not args_parts[i].startswith("-"):
                    msg_parts.append(args_parts[i])
                    i += 1
                message = ' '.join(msg_parts).strip('"').strip("'")
                continue
            elif args_parts[i] in ("-a", "--all"):
                all_flag = True
            elif args_parts[i] == "--amend":
                amend = True
            elif not args_parts[i].startswith("-"):
                paths.append(args_parts[i])
            i += 1

        if not message:
            return ToolResult(content="Commit message required. Use args: -m 'your message'", is_error=True)

        try:
            if all_flag:
                repo.git.add(A=True)
            elif paths:
                repo.index.add(paths)

            if amend:
                commit = repo.index.commit(message, amend=True)
            else:
                commit = repo.index.commit(message)

            return ToolResult(
                content=f"Committed {_short_hash(commit)}: {message}\n"
                        f"  Files: {len(commit.stats.files)}"
            )
        except Exception as e:
            return ToolResult(content=f"Commit failed: {e}", is_error=True)

    # ─── Add ───────────────────────────────────────────────────────────

    def _cmd_add(self, repo, extra_args: str, context: dict) -> ToolResult:
        if not extra_args:
            return ToolResult(content="No files specified. Use args: path1 path2 ...", is_error=True)

        args_parts = extra_args.split()
        all_flag = "--all" in args_parts or "-A" in args_parts or "-u" in args_parts
        paths = [a for a in args_parts if not a.startswith("-")]

        try:
            if all_flag:
                repo.git.add(A=True)
                return ToolResult(content="Staged all changes")
            else:
                repo.index.add(paths)
                return ToolResult(content=f"Staged: {', '.join(paths)}")
        except Exception as e:
            return ToolResult(content=f"Git add failed: {e}", is_error=True)

    # ─── Branch ────────────────────────────────────────────────────────

    def _cmd_branch(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        # List branches
        if not args_parts or args_parts[0] in ("-l", "-a", "-r", "--list", "--all", "--remotes"):
            branches = []
            show_all = "-a" in args_parts or "--all" in args_parts
            show_remote = "-r" in args_parts or "--remotes" in args_parts

            for branch in repo.branches:
                marker = "* " if branch == repo.active_branch else "  "
                branches.append(f"{marker}{branch.name}")

            if show_all or show_remote:
                for remote in repo.remotes:
                    for ref in remote.refs:
                        branches.append(f"  {remote.name}/{ref.remote_head}")

            if not branches:
                return ToolResult(content="No branches found")
            return ToolResult(content=f"Branches:\n" + '\n'.join(branches))

        # Create branch
        delete_force = "-D" in args_parts
        delete = "-d" in args_parts and not delete_force
        checkout = "-b" in args_parts or "--checkout" in args_parts

        name = None
        for a in args_parts:
            if not a.startswith("-"):
                name = a
                break

        if not name:
            return ToolResult(content="Branch name required", is_error=True)

        try:
            if delete_force:
                repo.delete_head(name, force=True)
                return ToolResult(content=f"Force deleted branch: {name}")
            elif delete:
                repo.delete_head(name)
                return ToolResult(content=f"Deleted branch: {name}")
            elif checkout:
                new_branch = repo.create_head(name)
                new_branch.checkout()
                return ToolResult(content=f"Created and checked out branch: {name}")
            else:
                repo.create_head(name)
                return ToolResult(content=f"Created branch: {name}")
        except Exception as e:
            return ToolResult(content=f"Branch operation failed: {e}", is_error=True)

    # ─── Checkout ──────────────────────────────────────────────────────

    def _cmd_checkout(self, repo, extra_args: str, context: dict) -> ToolResult:
        if not extra_args:
            return ToolResult(content="No target specified. Use args: branch_or_path", is_error=True)

        args_parts = extra_args.split()
        force = "-f" in args_parts or "--force" in args_parts
        new_branch = "-b" in args_parts
        paths = [a for a in args_parts if not a.startswith("-")]

        if not paths:
            return ToolResult(content="No target specified", is_error=True)

        try:
            target = paths[0]
            if new_branch and len(paths) > 1:
                target = paths[1]

            if new_branch:
                repo.git.checkout("-b", target)
                return ToolResult(content=f"Created and checked out: {target}")
            elif force:
                repo.git.checkout("-f", target)
                return ToolResult(content=f"Force checked out: {target}")
            elif len(paths) == 1:
                # Try as branch first, then as path
                try:
                    repo.git.checkout(target)
                    return ToolResult(content=f"Switched to: {target}")
                except Exception:
                    repo.git.checkout("--", target)
                    return ToolResult(content=f"Restored file: {target}")
            else:
                repo.git.checkout("--", *paths)
                return ToolResult(content=f"Restored: {', '.join(paths)}")
        except Exception as e:
            return ToolResult(content=f"Checkout failed: {e}", is_error=True)

    # ─── Stash ─────────────────────────────────────────────────────────

    def _cmd_stash(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        if not args_parts or args_parts[0] == "list":
            stash_list = repo.git.stash("list")
            if not stash_list:
                return ToolResult(content="No stashes")
            return ToolResult(content=f"Stashes:\n{stash_list}")

        action = args_parts[0]

        try:
            if action == "push":
                msg = ' '.join(args_parts[1:]) if len(args_parts) > 1 else ""
                if msg:
                    result = repo.git.stash("push", "-m", msg)
                else:
                    result = repo.git.stash("push")
                return ToolResult(content=result or "Stashed changes")

            elif action == "pop":
                args_for_pop = args_parts[1:] if len(args_parts) > 1 else []
                result = repo.git.stash("pop", *args_for_pop)
                return ToolResult(content=result or "Stash popped")

            elif action == "apply":
                args_for_apply = args_parts[1:] if len(args_parts) > 1 else []
                result = repo.git.stash("apply", *args_for_apply)
                return ToolResult(content=result or "Stash applied")

            elif action == "drop":
                args_for_drop = args_parts[1:] if len(args_parts) > 1 else []
                result = repo.git.stash("drop", *args_for_drop)
                return ToolResult(content=result or "Stash dropped")

            elif action == "clear":
                result = repo.git.stash("clear")
                return ToolResult(content="All stashes cleared")

            elif action == "show":
                args_for_show = args_parts[1:] if len(args_parts) > 1 else []
                result = repo.git.stash("show", *args_for_show)
                return ToolResult(content=result)

            else:
                return ToolResult(content=f"Unknown stash action: {action}", is_error=True)

        except Exception as e:
            return ToolResult(content=f"Stash error: {e}", is_error=True)

    # ─── Blame ─────────────────────────────────────────────────────────

    def _cmd_blame(self, repo, extra_args: str, context: dict) -> ToolResult:
        if not extra_args:
            return ToolResult(content="File path required for blame", is_error=True)

        args_parts = extra_args.split()
        filepath = args_parts[0]
        line_range = None
        for a in args_parts[1:]:
            if a.startswith("-L"):
                line_range = a[2:]

        try:
            blame_args = ["--porcelain"]
            if line_range:
                blame_args.extend(["-L", line_range])
            blame_args.append(filepath)

            result = repo.git.blame(*blame_args)

            # Parse porcelain output into human-readable format
            lines = []
            current_commit = None
            for line in result.split('\n'):
                if line and not line.startswith('\t') and ' ' in line:
                    parts = line.split()
                    current_commit = parts[0][:8]
                elif line.startswith('\t'):
                    content = line[1:]
                    lines.append(f"  {current_commit}  {content}")

            if len(lines) > 200:
                lines = lines[:200]
                lines.append(f"... (showing first 200 lines)")

            return ToolResult(content=f"Blame: {filepath}\n" + '\n'.join(lines))

        except Exception as e:
            return ToolResult(content=f"Blame failed: {e}", is_error=True)

    # ─── Push ──────────────────────────────────────────────────────────

    def _cmd_push(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []
        force = "--force" in args_parts or "-f" in args_parts

        remote = "origin"
        branch = None
        push_args = []

        for a in args_parts:
            if a.startswith("-"):
                push_args.append(a)
            elif remote == "origin" and not branch:
                remote = a
            elif not branch:
                branch = a

        try:
            if not branch:
                branch = repo.active_branch.name

            cmd_args = [remote, branch] + [a for a in push_args if a not in (remote, branch)]
            result = repo.git.push(*cmd_args)
            return ToolResult(content=result or f"Pushed {branch} to {remote}")
        except Exception as e:
            return ToolResult(content=f"Push failed: {e}", is_error=True)

    # ─── Pull ──────────────────────────────────────────────────────────

    def _cmd_pull(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        try:
            result = repo.git.pull(*args_parts) if args_parts else repo.git.pull()
            return ToolResult(content=result or "Pull completed")
        except Exception as e:
            return ToolResult(content=f"Pull failed: {e}", is_error=True)

    # ─── Merge ─────────────────────────────────────────────────────────

    def _cmd_merge(self, repo, extra_args: str, context: dict) -> ToolResult:
        if not extra_args:
            return ToolResult(content="Branch name required for merge", is_error=True)

        args_parts = extra_args.split()
        abort = "--abort" in args_parts
        branches = [a for a in args_parts if not a.startswith("-")]

        try:
            if abort:
                repo.git.merge("--abort")
                return ToolResult(content="Merge aborted")

            if not branches:
                return ToolResult(content="No branch specified", is_error=True)

            result = repo.git.merge(*branches)
            return ToolResult(content=result or f"Merged {', '.join(branches)}")
        except Exception as e:
            return ToolResult(content=f"Merge failed: {e}", is_error=True)

    # ─── Rebase ────────────────────────────────────────────────────────

    def _cmd_rebase(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        try:
            if "--abort" in args_parts:
                repo.git.rebase("--abort")
                return ToolResult(content="Rebase aborted")
            elif "--continue" in args_parts:
                repo.git.rebase("--continue")
                return ToolResult(content="Rebase continued")

            result = repo.git.rebase(*args_parts) if args_parts else repo.git.rebase()
            return ToolResult(content=result or "Rebase completed")
        except Exception as e:
            return ToolResult(content=f"Rebase failed: {e}", is_error=True)

    # ─── Reset ─────────────────────────────────────────────────────────

    def _cmd_reset(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        try:
            result = repo.git.reset(*args_parts) if args_parts else repo.git.reset()
            mode = "hard" if "--hard" in args_parts else "mixed" if "--mixed" in args_parts else "soft"
            return ToolResult(content=result or f"Reset ({mode}) completed")
        except Exception as e:
            return ToolResult(content=f"Reset failed: {e}", is_error=True)

    # ─── Remote ────────────────────────────────────────────────────────

    def _cmd_remote(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        if not args_parts:
            # List remotes
            remotes = []
            for remote in repo.remotes:
                urls = [url for url in remote.urls]
                remotes.append(f"  {remote.name}: {', '.join(urls)}")
            if not remotes:
                return ToolResult(content="No remotes configured")
            return ToolResult(content="Remotes:\n" + '\n'.join(remotes))

        try:
            result = repo.git.remote(*args_parts)
            return ToolResult(content=result or "Remote operation completed")
        except Exception as e:
            return ToolResult(content=f"Remote failed: {e}", is_error=True)

    # ─── Tag ───────────────────────────────────────────────────────────

    def _cmd_tag(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        if not args_parts:
            tags = [str(t) for t in repo.tags]
            if not tags:
                return ToolResult(content="No tags")
            return ToolResult(content=f"Tags ({len(tags)}):\n" + '\n'.join(f"  {t}" for t in tags[-50:]))

        try:
            result = repo.git.tag(*args_parts)
            return ToolResult(content=result or "Tag operation completed")
        except Exception as e:
            return ToolResult(content=f"Tag failed: {e}", is_error=True)

    # ─── Show ──────────────────────────────────────────────────────────

    def _cmd_show(self, repo, extra_args: str, context: dict) -> ToolResult:
        args_parts = extra_args.split() if extra_args else []

        try:
            if not args_parts:
                # Show latest commit
                commit = repo.head.commit
                return self._format_commit(commit)

            target = args_parts[0]
            # Try as commit
            try:
                commit = repo.commit(target)
                return self._format_commit(commit)
            except Exception:
                pass

            # Try as tag
            try:
                tag = repo.tags[target]
                return self._format_commit(tag.commit)
            except Exception:
                pass

            # Show as diff
            result = repo.git.show(*args_parts)
            output = result[:10000] if len(result) > 10000 else result
            return ToolResult(content=output)

        except Exception as e:
            return ToolResult(content=f"Show failed: {e}", is_error=True)

    def _format_commit(self, commit) -> ToolResult:
        """Format a commit into a readable string."""
        lines = [
            f"Commit: {commit.hexsha}",
            f"Author: {commit.author.name} <{commit.author.email}>",
            f"Date: {_format_time(commit.committed_date)}",
            f"Message: {commit.message.strip()}",
        ]
        try:
            stats = commit.stats
            lines.append(f"\nFiles changed: {len(stats.files)}")
            for path, stat_dict in list(stats.files.items())[:30]:
                lines.append(f"  {path} (+{stat_dict['insertions']}, -{stat_dict['deletions']})")
            if len(stats.files) > 30:
                lines.append(f"  ... and {len(stats.files) - 30} more files")
            lines.append(f"\nTotal: +{stats.total['insertions']} -{stats.total['deletions']}")
        except Exception:
            pass

        return ToolResult(content='\n'.join(lines))

    # ─── Rev-parse ─────────────────────────────────────────────────────

    def _cmd_rev_parse(self, repo, extra_args: str, context: dict) -> ToolResult:
        if not extra_args:
            return ToolResult(content="Argument required for rev-parse", is_error=True)

        try:
            result = repo.git.rev_parse(*extra_args.split())
            return ToolResult(content=result)
        except Exception as e:
            return ToolResult(content=f"rev-parse failed: {e}", is_error=True)
