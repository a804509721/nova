---
author: nova_kernel
description: Code review best practices and checklist
enabled: true
name: code-review
tags:
- code-quality
- review
version: 1.0.0
---

# Code Review Skill

When reviewing code, follow this checklist:

## Correctness
- Does the code do what it's supposed to?
- Are edge cases handled?
- Are error conditions handled gracefully?

## Security
- No hardcoded secrets or credentials
- Input validation and sanitization
- SQL injection / XSS prevention
- Proper authentication/authorization checks

## Performance
- No N+1 queries or unnecessary loops
- Appropriate data structures
- Memory leaks or resource leaks
- Caching where appropriate

## Maintainability
- Clear naming (variables, functions, classes)
- DRY — no unnecessary duplication
- Single Responsibility Principle
- Adequate comments for complex logic

## Testing
- Unit tests for new functionality
- Edge case coverage
- No flaky or timing-dependent tests
