"""Diff visualizer for code changes."""
import re
from typing import Optional


class DiffVisualizer:
    """Visualizes code diffs in various formats."""

    def __init__(self):
        self.colors = {
            'add': '\033[32m',      # Green
            'remove': '\033[31m',   # Red
            'header': '\033[36m',   # Cyan
            'hunk': '\033[35m',     # Magenta
            'reset': '\033[0m',     # Reset
            'bold': '\033[1m',      # Bold
        }

    def parse_diff(self, diff_text: str) -> list[dict]:
        """Parse unified diff into structured format."""
        files = []
        current_file = None
        current_hunk = None

        for line in diff_text.split('\n'):
            # New file
            if line.startswith('--- a/') or line.startswith('--- /dev/null'):
                if current_file:
                    files.append(current_file)
                current_file = {
                    'old_file': line[6:] if not line.endswith('/dev/null') else '/dev/null',
                    'new_file': '',
                    'hunks': [],
                }
            elif line.startswith('+++ b/') or line.startswith('+++ /dev/null'):
                if current_file:
                    current_file['new_file'] = line[6:] if not line.endswith('/dev/null') else '/dev/null'
            # Hunk header
            elif line.startswith('@@'):
                match = re.match(r'@@ -(\d+),?(\d+) \+(\d+),?(\d+) @@(.*)', line)
                if match and current_file:
                    current_hunk = {
                        'old_start': int(match.group(1)),
                        'old_count': int(match.group(2)) if match.group(2) else 1,
                        'new_start': int(match.group(3)),
                        'new_count': int(match.group(4)) if match.group(4) else 1,
                        'header': match.group(5).strip(),
                        'lines': [],
                    }
                    current_file['hunks'].append(current_hunk)
            # Diff content
            elif current_hunk is not None:
                if line.startswith('+'):
                    current_hunk['lines'].append({'type': 'add', 'content': line[1:]})
                elif line.startswith('-'):
                    current_hunk['lines'].append({'type': 'remove', 'content': line[1:]})
                elif line.startswith(' '):
                    current_hunk['lines'].append({'type': 'context', 'content': line[1:]})
                elif line.startswith('\\'):
                    current_hunk['lines'].append({'type': 'info', 'content': line})

        if current_file:
            files.append(current_file)

        return files

    def format_colored(self, diff_text: str) -> str:
        """Format diff with ANSI colors for terminal display."""
        parsed = self.parse_diff(diff_text)
        output = []

        for file in parsed:
            output.append(f"\n{self.colors['header']}{'='*60}{self.colors['reset']}")
            output.append(f"{self.colors['bold']}{file['old_file']} → {file['new_file']}{self.colors['reset']}")
            output.append(f"{self.colors['header']}{'='*60}{self.colors['reset']}")

            for hunk in file['hunks']:
                output.append(f"\n{self.colors['hunk']}@@ -{hunk['old_start']},{hunk['old_count']} +{hunk['new_start']},{hunk['new_count']} @@{hunk['header']}{self.colors['reset']}")

                for line in hunk['lines']:
                    if line['type'] == 'add':
                        output.append(f"{self.colors['add']}+{line['content']}{self.colors['reset']}")
                    elif line['type'] == 'remove':
                        output.append(f"{self.colors['remove']}-{line['content']}{self.colors['reset']}")
                    elif line['type'] == 'context':
                        output.append(f" {line['content']}")
                    elif line['type'] == 'info':
                        output.append(f"{line['content']}")

        return '\n'.join(output)

    def format_html(self, diff_text: str) -> str:
        """Format diff as HTML for web display."""
        parsed = self.parse_diff(diff_text)
        output = ['<div class="diff-container">']

        for file in parsed:
            output.append(f'<div class="diff-file">')
            output.append(f'<div class="diff-header">{file["old_file"]} → {file["new_file"]}</div>')

            for hunk in file['hunks']:
                output.append(f'<div class="diff-hunk">')
                output.append(f'<div class="hunk-header">@@ -{hunk["old_start"]},{hunk["old_count"]} +{hunk["new_start"]},{hunk["new_count"]} @@{hunk["header"]}</div>')
                output.append('<div class="hunk-lines">')

                for i, line in enumerate(hunk['lines']):
                    line_num_old = hunk['old_start'] + i if line['type'] != 'add' else ''
                    line_num_new = hunk['new_start'] + i if line['type'] != 'remove' else ''

                    if line['type'] == 'add':
                        output.append(f'<div class="diff-line add"><span class="line-num">{line_num_old}</span><span class="line-num">{line_num_new}</span><span class="line-content">+{self._escape_html(line["content"])}</span></div>')
                    elif line['type'] == 'remove':
                        output.append(f'<div class="diff-line remove"><span class="line-num">{line_num_old}</span><span class="line-num">{line_num_new}</span><span class="line-content">-{self._escape_html(line["content"])}</span></div>')
                    elif line['type'] == 'context':
                        output.append(f'<div class="diff-line context"><span class="line-num">{line_num_old}</span><span class="line-num">{line_num_new}</span><span class="line-content"> {self._escape_html(line["content"])}</span></div>')

                output.append('</div>')
                output.append('</div>')

            output.append('</div>')

        output.append('</div>')
        return '\n'.join(output)

    def _escape_html(self, text: str) -> str:
        """Escape HTML special characters."""
        return (text
                .replace('&', '&amp;')
                .replace('<', '&lt;')
                .replace('>', '&gt;')
                .replace('"', '&quot;')
                .replace("'", '&#39;'))

    def format_summary(self, diff_text: str) -> dict:
        """Generate a summary of the diff."""
        parsed = self.parse_diff(diff_text)

        summary = {
            'files_changed': len(parsed),
            'additions': 0,
            'deletions': 0,
            'files': [],
        }

        for file in parsed:
            file_summary = {
                'name': file['new_file'] or file['old_file'],
                'additions': 0,
                'deletions': 0,
                'hunks': len(file['hunks']),
            }

            for hunk in file['hunks']:
                for line in hunk['lines']:
                    if line['type'] == 'add':
                        summary['additions'] += 1
                        file_summary['additions'] += 1
                    elif line['type'] == 'remove':
                        summary['deletions'] += 1
                        file_summary['deletions'] += 1

            summary['files'].append(file_summary)

        return summary

    def format_side_by_side(self, diff_text: str, width: int = 120) -> str:
        """Format diff as side-by-side comparison."""
        parsed = self.parse_diff(diff_text)
        output = []
        half_width = width // 2 - 2

        for file in parsed:
            output.append(f"\n{'='*width}")
            output.append(f"{file['old_file']} → {file['new_file']}")
            output.append(f"{'='*width}")

            for hunk in file['hunks']:
                output.append(f"\n@@ -{hunk['old_start']},{hunk['old_count']} +{hunk['new_start']},{hunk['new_count']} @@")

                old_lines = [l for l in hunk['lines'] if l['type'] in ('remove', 'context')]
                new_lines = [l for l in hunk['lines'] if l['type'] in ('add', 'context')]

                max_lines = max(len(old_lines), len(new_lines))

                for i in range(max_lines):
                    old_line = old_lines[i]['content'] if i < len(old_lines) else ''
                    new_line = new_lines[i]['content'] if i < len(new_lines) else ''

                    old_truncated = old_line[:half_width].ljust(half_width)
                    new_truncated = new_line[:half_width]

                    old_prefix = '-' if i < len(old_lines) and old_lines[i]['type'] == 'remove' else ' '
                    new_prefix = '+' if i < len(new_lines) and new_lines[i]['type'] == 'add' else ' '

                    output.append(f"{old_prefix}{old_truncated} | {new_prefix}{new_truncated}")

        return '\n'.join(output)

    def get_css(self) -> str:
        """Get CSS for HTML diff display."""
        return """
.diff-container {
    font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
    font-size: 12px;
    line-height: 1.4;
    background: #1e1e1e;
    color: #d4d4d4;
    padding: 10px;
    border-radius: 4px;
    overflow-x: auto;
}
.diff-file {
    margin-bottom: 20px;
}
.diff-header {
    background: #2d2d2d;
    padding: 8px 12px;
    border-radius: 4px;
    margin-bottom: 10px;
    font-weight: bold;
}
.diff-hunk {
    margin-bottom: 15px;
}
.hunk-header {
    color: #c586c0;
    padding: 4px 8px;
    background: #2d2d2d;
    border-radius: 2px;
    margin-bottom: 5px;
}
.hunk-lines {
    border-left: 3px solid #333;
}
.diff-line {
    display: flex;
    padding: 1px 0;
}
.diff-line.add {
    background: #1e3a1e;
}
.diff-line.remove {
    background: #3a1e1e;
}
.diff-line.context {
    background: transparent;
}
.line-num {
    color: #858585;
    min-width: 40px;
    text-align: right;
    padding-right: 10px;
    user-select: none;
}
.line-content {
    white-space: pre;
    flex: 1;
}
"""
