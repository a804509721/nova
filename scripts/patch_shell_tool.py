# -*- coding: utf-8 -*-
"""Patch shell_tool.py: Windows PowerShell-first execution."""
import io

p = 'kernel/nova_kernel/tools/shell_tool.py'
s = io.open(p, encoding='utf-8').read()

anchor = 'from nova_kernel.tools.approval import (\n'
assert anchor in s, 'import anchor missing'
addition = '''import shutil

_WINDOWS_SHELL_CACHE: list = []

def _windows_shell():
    """Windows: prefer pwsh v7, fall back to built-in PS; None = COMSPEC cmd."""
    if _WINDOWS_SHELL_CACHE:
        return _WINDOWS_SHELL_CACHE[0]
    for name in ("pwsh.exe", "powershell.exe"):
        found = shutil.which(name)
        if found:
            _WINDOWS_SHELL_CACHE.append(found)
            return found
    _WINDOWS_SHELL_CACHE.append(None)
    return None

def _build_shell_argv(command: str):
    """Returns (argv_list|None, shell_name|None). Windows uses PS argv; POSIX / no-PS uses shell=True."""
    if os.name != "nt":
        return None, None
    sh = _windows_shell()
    if not sh:
        return None, "cmd"
    return [sh, "-NoProfile", "-NonInteractive", "-Command", command], os.path.basename(sh)

'''
s = s.replace(anchor, addition + anchor, 1)

old = '''        def _sync_run() -> "subprocess.CompletedProcess":
            return subprocess.run(
                command,
                shell=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                cwd=workdir,
                env=env,
                timeout=timeout,
            )'''
new = '''        argv, shell_name = _build_shell_argv(command)

        def _sync_run() -> "subprocess.CompletedProcess":
            return subprocess.run(
                argv if argv else command,
                shell=argv is None,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                cwd=workdir,
                env=env,
                timeout=timeout,
            )'''
assert old in s, 'sync_run anchor'
s = s.replace(old, new)

old = '''            if proc.returncode != 0:
                return ToolResult(
                    content=f"Exit code {proc.returncode}:\\n{output}",
                    is_error=True,
                    metadata={"exit_code": proc.returncode},
                )'''
new = '''            if proc.returncode != 0:
                # Label the actual shell on errors so a wrong-dialect command self-corrects
                if shell_name:
                    output = f"[Shell: {shell_name}]\\n" + output
                return ToolResult(
                    content=f"Exit code {proc.returncode}:\\n{output}",
                    is_error=True,
                    metadata={"exit_code": proc.returncode, "shell": shell_name},
                )'''
assert old in s, 'returncode anchor'
s = s.replace(old, new)

old = '''        try:
            if use_pty:'''
new = '''        argv, _ = (None, None) if use_pty else _build_shell_argv(command)

        try:
            if use_pty:'''
assert old in s, 'spawn anchor'
s = s.replace(old, new)

old = '''            else:
                session.process = subprocess.Popen(
                    command,
                    shell=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    cwd=cwd,
                    preexec_fn=preexec,'''
new = '''            else:
                session.process = subprocess.Popen(
                    argv if argv else command,
                    shell=argv is None,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    cwd=cwd,
                    preexec_fn=preexec,'''
assert old in s, 'popen anchor'
s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('shell_tool patched')
