"""Code Agent Pipeline - orchestrates all code analysis and modification components."""
import os
import json
from typing import Optional
from ..code_analyzer.context_manager import ContextManager, EditContext
from .git_manager import GitManager
from .worktree_manager import WorktreeManager
from .diff_visualizer import DiffVisualizer
from .sub_code_agent import SubCodeAgent
from .build_validator import BuildValidationManager
from .lint_manager import LintManager
from .impact_analyzer import ImpactAnalyzer
from .postprocess_manager import PostProcessManager


class CodeAgentPipeline:
    """Orchestrates the full code agent pipeline for code modifications."""

    def __init__(self, project_root: str = None):
        self.project_root = os.path.abspath(project_root or os.getcwd())

        # Initialize all managers
        self.context_manager = ContextManager(self.project_root)
        self.git_manager = GitManager(self.project_root)
        self.worktree_manager = WorktreeManager(self.project_root)
        self.diff_visualizer = DiffVisualizer()
        self.sub_code_agent = SubCodeAgent()
        self.build_validator = BuildValidationManager()
        self.lint_manager = LintManager()
        self.impact_analyzer = ImpactAnalyzer(self.project_root)
        self.postprocess_manager = PostProcessManager()

    def get_edit_context(self, file_path: str, line_start: int, line_end: int) -> EditContext:
        """Get context for a specific edit location."""
        return self.context_manager.get_edit_context(file_path, line_start, line_end)

    def validate_after_edit(self, modified_files: list[str]) -> dict:
        """Run the full validation pipeline after editing files."""
        results = {
            'files': modified_files,
            'build': None,
            'lint': None,
            'impact': None,
            'postprocess': None,
            'diff': None,
            'overall_success': True
        }

        # 1. Post-process (format) first
        pp_results = self.postprocess_manager.format_files(modified_files, self.project_root)
        results['postprocess'] = self.postprocess_manager.format_summary(pp_results)

        # 2. Diff summary（原来调了两遍 git diff，且 parse_diff 的结果被丢弃）
        diff_text = self.git_manager.get_diff()
        results['diff'] = self.diff_visualizer.format_summary(diff_text)

        # 3. Build validation
        build_result = self.build_validator.validate_build_after_edit(modified_files, self.project_root)
        results['build'] = build_result.to_dict()
        if not build_result.success:
            results['overall_success'] = False
            results['build_repair_prompt'] = self.build_validator.get_build_error_prompt(build_result)

        # 4. Lint
        lint_results = self.lint_manager.run_lint_batch(modified_files, self.project_root)
        failures = [r for r in lint_results if not r.success]
        results['lint'] = {
            'total': len(lint_results),
            'passed': len(lint_results) - len(failures),
            'failed': len(failures),
            'summary': self.lint_manager.format_results(lint_results)
        }
        if failures:
            results['lint_repair_prompt'] = self.lint_manager.get_repair_prompt(lint_results)

        # 5. Impact analysis
        try:
            edit_objects = self._build_edits(modified_files)
            impact = self.impact_analyzer.analyze_edits(edit_objects)
            results['impact'] = impact.to_dict()
            if impact.risk_level.value == 'high':
                results['impact_prompt'] = self.impact_analyzer.get_impact_prompt(impact)
        except Exception as e:
            results['impact'] = {'error': str(e)}

        return results

    def _build_edits(self, modified_files: list[str]):
        """从 HEAD 版本与当前内容构造 Edit，带上 before/after。

        没有 before/after 时 ImpactAnalyzer 判断不了接口签名是否变化，
        会把所有改动一律当低风险。
        """
        from .impact_analyzer import Edit

        edits = []
        for f in modified_files:
            before = self.git_manager.show_file_at("HEAD", f)
            abs_path = f if os.path.isabs(f) else os.path.join(self.project_root, f)
            after = ""
            if os.path.exists(abs_path):
                try:
                    with open(abs_path, "r", encoding="utf-8", errors="replace") as fh:
                        after = fh.read()
                except (IOError, OSError):
                    after = ""
            line_count = max(after.count("\n") + 1, 1) if after else 1000
            edits.append(Edit(
                file_path=f, line_start=1, line_end=line_count,
                before=before, after=after, edit_type="modify"
            ))
        return edits

    def review_code(self, file_path: str, focus: str = None) -> dict:
        """Review code for issues and suggestions."""
        return self.sub_code_agent.review_code(file_path, focus)

    def analyze_complexity(self, file_path: str) -> dict:
        """Analyze code complexity metrics."""
        return self.sub_code_agent.analyze_complexity(file_path)

    def suggest_refactoring(self, file_path: str) -> list[dict]:
        """Suggest refactoring opportunities."""
        return self.sub_code_agent.suggest_refactoring(file_path)

    def get_git_status(self) -> dict:
        """Get git status information."""
        return self.git_manager.get_status()

    def get_diff(self, staged: bool = False) -> str:
        """Get the diff of changes."""
        return self.git_manager.get_diff(staged)

    def get_diff_colored(self, staged: bool = False) -> str:
        """Get colored diff for terminal display."""
        diff = self.get_diff(staged)
        return self.diff_visualizer.format_colored(diff)

    def get_diff_html(self, staged: bool = False) -> str:
        """Get HTML diff for web display."""
        diff = self.get_diff(staged)
        return self.diff_visualizer.format_html(diff)

    def get_diff_summary(self, staged: bool = False) -> dict:
        """Get a summary of the diff."""
        diff = self.get_diff(staged)
        return self.diff_visualizer.format_summary(diff)

    def stage_and_commit(self, files: list[str], message: str) -> bool:
        """Stage files and create a commit."""
        return self.git_manager.commit(message, files)

    def create_feature_branch(self, feature_name: str) -> Optional[str]:
        """Create a new feature branch with worktree."""
        return self.worktree_manager.create_feature_worktree(feature_name)

    def list_worktrees(self) -> list[dict]:
        """List all worktrees."""
        return self.worktree_manager.list_worktrees()

    def review_and_suggest(self, file_path: str) -> dict:
        """Comprehensive review with suggestions."""
        review = self.review_code(file_path)
        complexity = self.analyze_complexity(file_path)
        refactoring = self.suggest_refactoring(file_path)

        return {
            'review': review,
            'complexity': complexity,
            'refactoring': refactoring,
            'summary': {
                'issues': len(review.get('issues', [])),
                'suggestions': len(review.get('suggestions', [])),
                'refactoring_opportunities': len(refactoring),
                'complexity_score': complexity.get('metrics', {}).get('max_nesting_depth', 0)
            }
        }

    def get_project_overview(self) -> dict:
        """Get an overview of the project."""
        status = self.get_git_status()
        worktrees = self.list_worktrees()

        # Count files by type
        file_counts = {}
        for root, dirs, files in os.walk(self.project_root):
            dirs[:] = [d for d in dirs if d not in ['__pycache__', 'node_modules', '.git', '.venv']]
            for f in files:
                ext = os.path.splitext(f)[1]
                file_counts[ext] = file_counts.get(ext, 0) + 1

        return {
            'root': self.project_root,
            'branch': status.get('branch', 'unknown'),
            'is_dirty': status.get('is_dirty', False),
            'modified_files': len(status.get('modified', [])),
            'staged_files': len(status.get('staged', [])),
            'untracked_files': len(status.get('untracked', [])),
            'worktrees': len(worktrees),
            'file_types': file_counts
        }

    def format_for_display(self, data: dict, format: str = 'text') -> str:
        """Format data for display."""
        if format == 'json':
            return json.dumps(data, indent=2, ensure_ascii=False)
        elif format == 'html':
            return self._format_as_html(data)
        else:
            return self._format_as_text(data)

    def _format_as_text(self, data: dict) -> str:
        """Format data as plain text."""
        lines = []
        for key, value in data.items():
            if isinstance(value, dict):
                lines.append(f"\n{key}:")
                for k, v in value.items():
                    lines.append(f"  {k}: {v}")
            elif isinstance(value, list):
                lines.append(f"\n{key}:")
                for item in value:
                    lines.append(f"  - {item}")
            else:
                lines.append(f"{key}: {value}")
        return '\n'.join(lines)

    def _format_as_html(self, data: dict) -> str:
        """Format data as HTML."""
        html = ['<div class="code-agent-results">']
        for key, value in data.items():
            html.append(f'<div class="section">')
            html.append(f'<h3>{key}</h3>')
            if isinstance(value, dict):
                html.append('<ul>')
                for k, v in value.items():
                    html.append(f'<li><strong>{k}:</strong> {v}</li>')
                html.append('</ul>')
            elif isinstance(value, list):
                html.append('<ul>')
                for item in value:
                    html.append(f'<li>{item}</li>')
                html.append('</ul>')
            else:
                html.append(f'<p>{value}</p>')
            html.append('</div>')
        html.append('</div>')
        return '\n'.join(html)
