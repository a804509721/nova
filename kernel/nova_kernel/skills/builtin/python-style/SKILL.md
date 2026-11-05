---
author: nova_kernel
description: Python coding style and best practices
enabled: true
name: python-style
tags:
- python
- style
version: 1.0.0
---

# Python Style Skill

## General
- Follow PEP 8
- Use type hints for function signatures
- Prefer f-strings over .format()
- Use pathlib over os.path
- Use dataclasses or Pydantic for data structures

## Error Handling
- Catch specific exceptions, never bare `except:`
- Use context managers (`with`) for resource cleanup
- Log exceptions with context

## Modern Python (3.10+)
- Use `match` statements for complex dispatch
- Use `X | Y` union syntax instead of `Union[X, Y]`
- Use `list[x]` instead of `List[x]`
- Walrus operator `:=` where it improves readability

## Async
- Use `asyncio.gather()` for parallel tasks
- Never mix sync blocking calls in async code
- Use `asyncio.TaskGroup` (3.11+) for structured concurrency
