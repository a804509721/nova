"""Git operations manager for code agent pipeline."""
import os
import subprocess
from typing import Optional

from ._shell import decode_output


class GitManager:
    """Manages Git operations for the code agent."""

    def __init__(self, project_root: str):
        self.project_root = os.path.abspath(project_root)
        self._git_root: Optional[str] = None

    def _run_git(self, args: list[str], cwd: str = None) -> tuple[int, str]:
        """Run a git command and return (return_code, output)."""
        cmd = ['git'] + args
        try:
            result = subprocess.run(
                cmd,
                cwd=cwd or self.project_root,
                capture_output=True,
                timeout=30, stdin=subprocess.DEVNULL)
            return result.returncode, decode_output(result.stdout).strip()
        except subprocess.TimeoutExpired:
            return -1, "Git command timed out"
        except Exception as e:
            return -1, str(e)

    def get_git_root(self) -> Optional[str]:
        """Get the root directory of the git repository."""
        if self._git_root is None:
            code, output = self._run_git(['rev-parse', '--show-toplevel'])
            if code == 0:
                self._git_root = output
        return self._git_root

    def is_git_repo(self) -> bool:
        """Check if current directory is a git repository."""
        return self.get_git_root() is not None

    def get_current_branch(self) -> str:
        """Get the current branch name."""
        code, output = self._run_git(['branch', '--show-current'])
        return output if code == 0 else "unknown"

    def get_latest_commit(self) -> Optional[str]:
        """Get the latest commit hash."""
        code, output = self._run_git(['rev-parse', 'HEAD'])
        return output if code == 0 else None

    def get_commit_message(self, commit_hash: str = 'HEAD') -> str:
        """Get the commit message for a commit."""
        code, output = self._run_git(['log', '-1', '--pretty=%B', commit_hash])
        return output if code == 0 else ""

    def show_file_at(self, rev: str, file_path: str) -> str:
        """取某个版本里的文件内容。

        影响分析需要改动前后的文本才能判断接口签名是否变了，
        而 git diff 本身不保证能覆盖全部情况，直接取版本内容更稳。
        """
        code, output = self._run_git(['show', f'{rev}:{file_path}'])
        return output if code == 0 else ""

    def get_diff(self, staged: bool = False) -> str:
        """Get the diff of changes."""
        args = ['diff']
        if staged:
            args.append('--cached')
        code, output = self._run_git(args)
        return output if code == 0 else ""

    def get_diff_between(self, commit1: str, commit2: str) -> str:
        """Get diff between two commits."""
        code, output = self._run_git(['diff', commit1, commit2])
        return output if code == 0 else ""

    def get_diff_file_list(self, staged: bool = False) -> list[str]:
        """Get list of changed files."""
        args = ['diff', '--name-only']
        if staged:
            args.append('--cached')
        code, output = self._run_git(args)
        return output.split('\n') if code == 0 and output else []

    def get_status(self) -> dict:
        """Get git status information."""
        status = {
            'branch': self.get_current_branch(),
            'is_dirty': False,
            'staged': [],
            'modified': [],
            'untracked': [],
        }

        code, output = self._run_git(['status', '--porcelain'])
        if code != 0:
            return status

        for line in output.split('\n'):
            if not line:
                continue
            status['is_dirty'] = True
            indicator = line[:2]
            filename = line[3:]

            if indicator.startswith('M') or indicator.startswith('A'):
                status['staged'].append(filename)
            elif indicator.startswith('??'):
                status['untracked'].append(filename)
            else:
                status['modified'].append(filename)

        return status

    def stage_files(self, files: list[str]) -> bool:
        """Stage files for commit."""
        if not files:
            return True
        code, _ = self._run_git(['add'] + files)
        return code == 0

    def unstage_files(self, files: list[str]) -> bool:
        """Unstage files."""
        if not files:
            return True
        code, _ = self._run_git(['reset', 'HEAD'] + files)
        return code == 0

    def commit(self, message: str, files: list[str] = None) -> bool:
        """Create a commit with the given message."""
        if files:
            if not self.stage_files(files):
                return False

        code, _ = self._run_git(['commit', '-m', message])
        return code == 0

    def create_branch(self, branch_name: str) -> bool:
        """Create a new branch."""
        code, _ = self._run_git(['checkout', '-b', branch_name])
        return code == 0

    def checkout_branch(self, branch_name: str) -> bool:
        """Checkout an existing branch."""
        code, _ = self._run_git(['checkout', branch_name])
        return code == 0

    def get_branches(self) -> list[str]:
        """Get list of all branches."""
        code, output = self._run_git(['branch', '-a'])
        if code != 0:
            return []
        branches = []
        for line in output.split('\n'):
            line = line.strip()
            if line and not line.startswith('*'):
                branches.append(line)
            elif line.startswith('*'):
                branches.append(line[2:])
        return branches

    def get_remote_url(self, remote: str = 'origin') -> Optional[str]:
        """Get the URL of a remote."""
        code, output = self._run_git(['remote', 'get-url', remote])
        return output if code == 0 else None

    def pull(self, remote: str = 'origin', branch: str = None) -> bool:
        """Pull changes from remote."""
        args = ['pull', remote]
        if branch:
            args.append(branch)
        code, _ = self._run_git(args)
        return code == 0

    def push(self, remote: str = 'origin', branch: str = None) -> bool:
        """Push changes to remote."""
        args = ['push', remote]
        if branch:
            args.append(branch)
        code, _ = self._run_git(args)
        return code == 0

    def stash(self, message: str = None) -> bool:
        """Stash current changes."""
        args = ['stash']
        if message:
            args.extend(['push', '-m', message])
        code, _ = self._run_git(args)
        return code == 0

    def stash_pop(self) -> bool:
        """Pop the latest stash."""
        code, _ = self._run_git(['stash', 'pop'])
        return code == 0

    def get_log(self, count: int = 10, oneline: bool = True) -> list[dict]:
        """Get git log entries."""
        format_str = '%H|%s|%an|%ai' if not oneline else '%h|%s'
        code, output = self._run_git(['log', f'-{count}', f'--pretty=format:{format_str}'])
        if code != 0:
            return []

        entries = []
        for line in output.split('\n'):
            if not line:
                continue
            parts = line.split('|', 1)
            if len(parts) >= 2:
                entries.append({
                    'hash': parts[0],
                    'message': parts[1],
                })
        return entries

    def revert_change(self, file_path: str) -> bool:
        """Revert changes to a file."""
        code, _ = self._run_git(['checkout', 'HEAD', file_path])
        return code == 0

    def detect_large_deletions(self, threshold: int = 50) -> list[dict]:
        """Detect files with large deletions that might be accidental."""
        diff = self.get_diff(staged=True)
        if not diff:
            return []

        large_deletions = []
        current_file = None
        deleted_lines = 0

        for line in diff.split('\n'):
            if line.startswith('+++ b/'):
                if current_file and deleted_lines >= threshold:
                    large_deletions.append({
                        'file': current_file,
                        'deleted_lines': deleted_lines
                    })
                current_file = line[6:]
                deleted_lines = 0
            elif line.startswith('-') and not line.startswith('---'):
                deleted_lines += 1

        # Check last file
        if current_file and deleted_lines >= threshold:
            large_deletions.append({
                'file': current_file,
                'deleted_lines': deleted_lines
            })

        return large_deletions

    def get_file_history(self, file_path: str, count: int = 10) -> list[dict]:
        """Get commit history for a specific file."""
        code, output = self._run_git([
            'log', f'-{count}', '--pretty=format:%H|%s|%ai', '--', file_path
        ])
        if code != 0:
            return []

        entries = []
        for line in output.split('\n'):
            if not line:
                continue
            parts = line.split('|', 2)
            if len(parts) >= 3:
                entries.append({
                    'hash': parts[0],
                    'message': parts[1],
                    'date': parts[2],
                })
        return entries

    def blame_file(self, file_path: str) -> str:
        """Get git blame output for a file."""
        code, output = self._run_git(['blame', file_path])
        return output if code == 0 else ""
