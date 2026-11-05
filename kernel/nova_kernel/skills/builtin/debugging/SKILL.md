---
author: nova_kernel
description: Systematic debugging methodology
enabled: true
name: debugging
tags:
- debug
- troubleshooting
version: 1.0.0
---

# Debugging Skill

## Systematic Approach
1. **Reproduce** — find the minimal steps to trigger the bug
2. **Isolate** — narrow down where the bug occurs (binary search)
3. **Identify** — understand the root cause
4. **Fix** — implement the minimal correct fix
5. **Verify** — confirm fix works and doesn't break anything else

## Tools
- Read error messages carefully (top of traceback)
- Add strategic print/log statements
- Use `git bisect` to find the breaking commit
- Check recent changes that might be related
- Read the actual error, not what you expect it to be

## Common Pitfalls
- Fixing symptoms instead of root cause
- Making multiple changes at once
- Not checking if the bug exists in production vs dev
- Assuming the problem is where you think it is
