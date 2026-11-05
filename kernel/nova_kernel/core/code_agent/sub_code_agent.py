"""Sub-code agent for handling specific code tasks."""
import os
from typing import Optional


class SubCodeAgent:
    """Handles specific code tasks like review, analysis, and refactoring."""

    def __init__(self, parent_agent=None):
        self.parent_agent = parent_agent
        self.task_history = []

    def review_code(self, file_path: str, focus: str = None) -> dict:
        """Review code for issues and suggestions.

        Args:
            file_path: Path to the file to review
            focus: Specific focus area (security, performance, style, etc.)

        Returns:
            Review results with issues and suggestions
        """
        if not os.path.exists(file_path):
            return {'error': f'File not found: {file_path}'}

        with open(file_path, 'r', encoding='utf-8', errors='replace') as f:
            content = f.read()

        issues = []
        suggestions = []

        # Basic code analysis
        lines = content.split('\n')
        for i, line in enumerate(lines, 1):
            line_stripped = line.strip()

            # Check for TODO/FIXME comments
            if 'TODO' in line_stripped or 'FIXME' in line_stripped:
                issues.append({
                    'type': 'todo',
                    'line': i,
                    'message': line_stripped,
                    'severity': 'info'
                })

            # Check for long lines
            if len(line) > 120:
                suggestions.append({
                    'type': 'style',
                    'line': i,
                    'message': f'Line too long ({len(line)} > 120 characters)',
                    'severity': 'warning'
                })

            # Check for empty except blocks
            if line_stripped.startswith('except') and line_stripped.endswith(':'):
                # Check if next line is pass
                if i < len(lines) and lines[i].strip() == 'pass':
                    issues.append({
                        'type': 'security',
                        'line': i,
                        'message': 'Empty except block - may hide errors',
                        'severity': 'warning'
                    })

            # Check for hardcoded credentials
            lower_line = line_stripped.lower()
            if any(word in lower_line for word in ['password', 'secret', 'api_key', 'token']):
                if '=' in line_stripped and any(c in line_stripped for c in ['"', "'"]):
                    issues.append({
                        'type': 'security',
                        'line': i,
                        'message': 'Possible hardcoded credential',
                        'severity': 'high'
                    })

            # Check for print statements (should use logging)
            if line_stripped.startswith('print(') and focus == 'production':
                suggestions.append({
                    'type': 'style',
                    'line': i,
                    'message': 'Consider using logging instead of print()',
                    'severity': 'info'
                })

        return {
            'file': file_path,
            'issues': issues,
            'suggestions': suggestions,
            'summary': f'Found {len(issues)} issues and {len(suggestions)} suggestions'
        }

    def analyze_complexity(self, file_path: str) -> dict:
        """Analyze code complexity metrics."""
        if not os.path.exists(file_path):
            return {'error': f'File not found: {file_path}'}

        with open(file_path, 'r', encoding='utf-8', errors='replace') as f:
            content = f.read()

        lines = content.split('\n')
        total_lines = len(lines)
        code_lines = len([l for l in lines if l.strip() and not l.strip().startswith('#')])
        comment_lines = len([l for l in lines if l.strip().startswith('#')])
        blank_lines = len([l for l in lines if not l.strip()])

        # Count functions and classes
        functions = len([l for l in lines if l.strip().startswith('def ')])
        classes = len([l for l in lines if l.strip().startswith('class ')])

        # Calculate nesting depth
        max_depth = 0
        current_depth = 0
        for line in lines:
            if line.strip().startswith(('def ', 'class ', 'if ', 'for ', 'while ', 'try:')):
                current_depth += 1
                max_depth = max(max_depth, current_depth)
            elif line.strip() in ('return', 'break', 'continue', 'pass'):
                current_depth = max(0, current_depth - 1)

        return {
            'file': file_path,
            'metrics': {
                'total_lines': total_lines,
                'code_lines': code_lines,
                'comment_lines': comment_lines,
                'blank_lines': blank_lines,
                'functions': functions,
                'classes': classes,
                'max_nesting_depth': max_depth,
                'comment_ratio': comment_lines / max(1, code_lines) * 100,
            }
        }

    def suggest_refactoring(self, file_path: str) -> list[dict]:
        """Suggest refactoring opportunities."""
        if not os.path.exists(file_path):
            return [{'error': f'File not found: {file_path}'}]

        suggestions = []

        with open(file_path, 'r', encoding='utf-8', errors='replace') as f:
            content = f.read()

        lines = content.split('\n')

        # Find duplicate code blocks
        block_size = 3
        blocks = {}
        for i in range(len(lines) - block_size):
            block = '\n'.join(lines[i:i+block_size])
            if block.strip():
                if block in blocks:
                    blocks[block].append(i)
                else:
                    blocks[block] = [i]

        for block, locations in blocks.items():
            if len(locations) > 1:
                suggestions.append({
                    'type': 'duplicate',
                    'message': f'Duplicate code block found at lines {locations}',
                    'lines': locations,
                    'suggestion': 'Extract to a common function'
                })

        # Find long functions
        current_func = None
        func_start = 0
        for i, line in enumerate(lines):
            if line.strip().startswith('def '):
                if current_func and (i - func_start) > 50:
                    suggestions.append({
                        'type': 'complexity',
                        'message': f'Function {current_func} is too long ({i - func_start} lines)',
                        'start_line': func_start,
                        'end_line': i,
                        'suggestion': 'Break into smaller functions'
                    })
                current_func = line.strip().split('(')[0].replace('def ', '')
                func_start = i

        # Find deep nesting
        for i, line in enumerate(lines):
            indent = len(line) - len(line.lstrip())
            if indent > 16:  # More than 4 levels of indentation
                suggestions.append({
                    'type': 'nesting',
                    'line': i + 1,
                    'message': f'Deep nesting at line {i + 1} (indent level {indent // 4})',
                    'suggestion': 'Extract inner logic to a separate function'
                })

        return suggestions

    def find_similar_code(self, code_snippet: str, search_dir: str) -> list[dict]:
        """Find similar code patterns in the project."""
        import re

        # Extract meaningful tokens from the snippet
        tokens = set(re.findall(r'\b\w{3,}\b', code_snippet.lower()))
        if not tokens:
            return []

        matches = []
        for root, dirs, files in os.walk(search_dir):
            dirs[:] = [d for d in dirs if d not in ['__pycache__', 'node_modules', '.git']]
            for fname in files:
                if not fname.endswith(('.py', '.js', '.ts', '.java', '.go', '.rs')):
                    continue

                fpath = os.path.join(root, fname)
                try:
                    with open(fpath, 'r', encoding='utf-8', errors='replace') as f:
                        content = f.read()
                except:
                    continue

                # Check for token overlap
                file_tokens = set(re.findall(r'\b\w{3,}\b', content.lower()))
                overlap = len(tokens & file_tokens)
                if overlap > len(tokens) * 0.5:  # More than 50% overlap
                    matches.append({
                        'file': fpath,
                        'overlap': overlap,
                        'total_tokens': len(tokens),
                        'similarity': overlap / len(tokens) * 100
                    })

        return sorted(matches, key=lambda x: x['similarity'], reverse=True)[:10]

    def generate_docstring(self, function_code: str) -> str:
        """Generate a docstring for a function."""
        # Parse function signature
        lines = function_code.strip().split('\n')
        if not lines:
            return ""

        # Find function definition
        func_line = None
        for line in lines:
            if line.strip().startswith('def '):
                func_line = line.strip()
                break

        if not func_line:
            return ""

        # Extract function name and parameters
        match = re.match(r'def\s+(\w+)\s*\((.*?)\)', func_line)
        if not match:
            return ""

        func_name = match.group(1)
        params = match.group(2)

        # Parse parameters
        param_list = []
        if params:
            for param in params.split(','):
                param = param.strip()
                if param:
                    param_name = param.split(':')[0].split('=')[0].strip()
                    if param_name and param_name != 'self':
                        param_list.append(param_name)

        # Generate docstring
        doc = f'"""{func_name.replace("_", " ").title()}.\n\n'
        if param_list:
            doc += 'Args:\n'
            for param in param_list:
                doc += f'    {param}: Description of {param}\n'
        doc += '\nReturns:\n    Description of return value\n"""'

        return doc
