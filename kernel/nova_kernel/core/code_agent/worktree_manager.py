"""Git worktree manager for parallel development workflows."""
import os
import subprocess
from typing import Optional


class WorktreeManager:
    """Manages Git worktrees for parallel development."""

    def __init__(self, project_root: str):
        self.project_root = os.path.abspath(project_root)
        self._worktree_dir = os.path.join(project_root, '.worktrees')

    def _run_git(self, args: list[str], cwd: str = None) -> tuple[int, str]:
        """Run a git command and return (return_code, output)."""
        cmd = ['git'] + args
        try:
            result = subprocess.run(
                cmd,
                cwd=cwd or self.project_root,
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=30, stdin=subprocess.DEVNULL)
            return result.returncode, result.stdout.strip()
        except subprocess.TimeoutExpired:
            return -1, "Git command timed out"
        except Exception as e:
            return -1, str(e)

    def list_worktrees(self) -> list[dict]:
        """List all worktrees."""
        code, output = self._run_git(['worktree', 'list', '--porcelain'])
        if code != 0:
            return []

        worktrees = []
        current = {}

        for line in output.split('\n'):
            if not line:
                if current:
                    worktrees.append(current)
                    current = {}
                continue

            if line.startswith('worktree '):
                current['path'] = line[9:]
            elif line.startswith('HEAD '):
                current['head'] = line[5:]
            elif line.startswith('branch '):
                # porcelain 给的是完整 ref（refs/heads/feature/a），
                # 下游一律按短名比较，这里统一剥掉前缀
                branch_ref = line[7:].strip()
                if branch_ref.startswith('refs/heads/'):
                    branch_ref = branch_ref[len('refs/heads/'):]
                current['branch'] = branch_ref
            elif line.startswith('detached'):
                current['detached'] = True

        if current:
            worktrees.append(current)

        return worktrees

    def create_worktree(self, name: str, branch: str = None, new_branch: bool = False) -> Optional[str]:
        """Create a new worktree.

        Args:
            name: Name for the worktree directory
            branch: Branch to checkout
            new_branch: Create a new branch

        Returns:
            Path to the new worktree, or None on failure
        """
        # Ensure worktree directory exists
        os.makedirs(self._worktree_dir, exist_ok=True)

        worktree_path = os.path.join(self._worktree_dir, name)

        # Check if worktree already exists
        if os.path.exists(worktree_path):
            return worktree_path

        args = ['worktree', 'add']
        if new_branch:
            args.extend(['-b', branch or name])
        elif branch:
            args.append(branch)

        args.append(worktree_path)

        code, output = self._run_git(args)
        if code != 0:
            return None

        return worktree_path

    def remove_worktree(self, name: str) -> bool:
        """Remove a worktree."""
        worktree_path = os.path.join(self._worktree_dir, name)
        if not os.path.exists(worktree_path):
            return True

        code, _ = self._run_git(['worktree', 'remove', worktree_path])
        return code == 0

    def prune_worktrees(self) -> int:
        """Prune stale worktree references."""
        code, output = self._run_git(['worktree', 'prune'])
        return 0 if code == 0 else -1

    def get_worktree_path(self, name: str) -> Optional[str]:
        """Get the path for a worktree."""
        path = os.path.join(self._worktree_dir, name)
        return path if os.path.exists(path) else None

    def lock_worktree(self, name: str) -> bool:
        """Lock a worktree to prevent accidental removal."""
        worktree_path = os.path.join(self._worktree_dir, name)
        if not os.path.exists(worktree_path):
            return False

        code, _ = self._run_git(['worktree', 'lock', worktree_path])
        return code == 0

    def unlock_worktree(self, name: str) -> bool:
        """Unlock a worktree."""
        worktree_path = os.path.join(self._worktree_dir, name)
        if not os.path.exists(worktree_path):
            return False

        code, _ = self._run_git(['worktree', 'unlock', worktree_path])
        return code == 0

    def move_worktree(self, name: str, new_name: str) -> bool:
        """Move a worktree to a new location."""
        old_path = os.path.join(self._worktree_dir, name)
        new_path = os.path.join(self._worktree_dir, new_name)

        if not os.path.exists(old_path):
            return False

        if os.path.exists(new_path):
            return False

        code, _ = self._run_git(['worktree', 'move', old_path, new_path])
        return code == 0

    def get_worktree_status(self, name: str) -> Optional[dict]:
        """Get status of a worktree."""
        worktree_path = os.path.join(self._worktree_dir, name)
        if not os.path.exists(worktree_path):
            return None

        status = {
            'name': name,
            'path': worktree_path,
            'branch': None,
            'is_dirty': False,
            'modified_files': [],
        }

        # Get branch
        code, output = self._run_git(
            ['rev-parse', '--abbrev-ref', 'HEAD'],
            cwd=worktree_path
        )
        if code == 0:
            status['branch'] = output

        # Get status
        code, output = self._run_git(['status', '--porcelain'], cwd=worktree_path)
        if code == 0 and output:
            status['is_dirty'] = True
            status['modified_files'] = output.split('\n')

        return status

    def create_feature_worktree(self, feature_name: str, base_branch: str = 'main') -> Optional[str]:
        """Create a worktree for a new feature."""
        branch_name = f"feature/{feature_name}"
        return self.create_worktree(
            name=feature_name,
            branch=branch_name,
            new_branch=True
        )

    def create_bugfix_worktree(self, bug_name: str, base_branch: str = 'main') -> Optional[str]:
        """Create a worktree for a bug fix."""
        branch_name = f"bugfix/{bug_name}"
        return self.create_worktree(
            name=bug_name,
            branch=branch_name,
            new_branch=True
        )

    def create_experiment_worktree(self, experiment_name: str) -> Optional[str]:
        """Create a worktree for an experiment."""
        branch_name = f"experiment/{experiment_name}"
        return self.create_worktree(
            name=experiment_name,
            branch=branch_name,
            new_branch=True
        )

    def merge_worktree(self, name: str, target_branch: str = 'main') -> bool:
        """Merge a worktree's branch into the target branch."""
        worktree_path = os.path.join(self._worktree_dir, name)
        if not os.path.exists(worktree_path):
            return False

        # Get the branch name from the worktree
        status = self.get_worktree_status(name)
        if not status or not status['branch']:
            return False

        source_branch = status['branch']

        # Switch to target branch in main worktree
        code, _ = self._run_git(['checkout', target_branch])
        if code != 0:
            return False

        # Merge the source branch
        code, _ = self._run_git(['merge', source_branch])
        return code == 0

    def list_feature_worktrees(self) -> list[dict]:
        """List all feature worktrees."""
        worktrees = self.list_worktrees()
        return [w for w in worktrees if w.get('branch', '').startswith('feature/')]

    def list_bugfix_worktrees(self) -> list[dict]:
        """List all bugfix worktrees."""
        worktrees = self.list_worktrees()
        return [w for w in worktrees if w.get('branch', '').startswith('bugfix/')]

    def cleanup_merged_worktrees(self) -> int:
        """Remove worktrees whose branches have been merged."""
        worktrees = self.list_worktrees()
        removed = 0

        # 一次查询即可，别在循环里反复跑 git
        code, output = self._run_git(['branch', '--merged', 'main'])
        if code != 0:
            return 0
        # 注意：git 会给"正被其他 worktree 检出"的分支加 + 前缀，
        # 当前分支加 *，两者都要剥掉才能匹配短名
        merged_branches = {
            line.strip().lstrip('*+ ').strip()
            for line in output.split('\n') if line.strip()
        }

        for worktree in worktrees:
            # 主工作树永远不能删，git 本身也会拒绝
            if os.path.abspath(worktree.get('path', '')) == self.project_root:
                continue

            branch = worktree.get('branch', '')
            if not branch or branch not in merged_branches:
                continue

            name = os.path.basename(worktree['path'])
            if self.remove_worktree(name):
                removed += 1

        return removed
