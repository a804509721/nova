---
name: debug-helper
description: Systematic debugging methodology and error analysis
version: 1.0.0
author: nova_kernel
tags: [debugging, troubleshooting, error-analysis]
enabled: true
---

# Debug Helper Skill

Assist with systematic debugging and error analysis.

## Debugging Methodology (DEDUCE)

1. **D**efine the problem — What exactly is failing? What's the expected vs actual behavior?
2. **E**xamine the evidence — Read error messages carefully, check logs, reproduce the issue
3. **D**etermine hypotheses — What could cause this? List possibilities from most to least likely
4. **U**ndercover the root cause — Test hypotheses systematically using tools
5. **C**raft a fix — Implement the minimal correct fix
6. **E**nsure it works — Verify the fix, check for regressions, add tests

## Error Analysis

When analyzing errors:
1. Read the FULL stack trace — the root cause is usually at the bottom
2. Identify the first frame that's in the user's code (not library code)
3. Check for recent changes (git log/diff) near the error location
4. Look for similar patterns that DON'T fail — what's different?

## Common Debug Techniques

### Python
```python
# Add strategic print/logging
import logging
logging.basicConfig(level=logging.DEBUG)

# Use breakpoint()
breakpoint()  # Drops into pdb

# Check types at runtime
print(f"type={type(x)}, repr={repr(x)}, value={x}")

# Trace function calls with sys.settrace
```

### JavaScript/TypeScript
```javascript
console.trace();  // Print call stack
console.table(data);  // Tabular display
debugger;  // Breakpoint in browser/devtools
```

### Shell
```bash
set -x  # Trace commands
bash -x script.sh  # Debug a script
strace -f command  # System call trace
lsof -p PID  # Open files
```

## Systematic Checks

When a program fails, check in this order:
1. **Syntax errors** — Typos, missing brackets, wrong indentation
2. **Import/dependency issues** — Missing modules, version conflicts
3. **Type errors** — Wrong types, null/undefined, casting issues
4. **Logic errors** — Wrong conditions, off-by-one, algorithm bugs
5. **State issues** — Race conditions, stale data, cache invalidation
6. **Environment issues** — Wrong paths, permissions, missing env vars
7. **Network issues** — DNS, firewall, timeout, connectivity

## Output Format

```
### 🔍 Diagnosis
**Error:** [error message summary]
**Likely Cause:** [most probable explanation]

### 📋 Analysis Steps
1. [What we checked]
2. [What we found]

### ✅ Fix
[The fix, with explanation]

### 🛡️ Prevention
[How to prevent this in the future]
```
