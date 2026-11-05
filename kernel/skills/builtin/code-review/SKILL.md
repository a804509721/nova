---
name: code-review
description: Code review best practices and systematic analysis methodology
version: 1.0.0
author: nova_kernel
tags: [code-quality, review, best-practices]
enabled: true
---

# Code Review Skill

When performing code reviews, follow this systematic approach:

## Review Checklist

### Correctness
- Does the code correctly implement the intended functionality?
- Are edge cases handled (null, empty, overflow, boundary values)?
- Are error conditions properly caught and handled?
- Is the logic flow correct (no off-by-one, infinite loops, dead code)?

### Security
- Is user input validated and sanitized?
- Are there SQL injection, XSS, or command injection risks?
- Are secrets/credentials hardcoded?
- Is authentication/authorization properly enforced?
- Are file paths validated against path traversal?

### Performance
- Are there N+1 query patterns?
- Can any O(n²) algorithms be optimized?
- Are expensive operations (I/O, network) properly cached or batched?
- Are there memory leaks or unbounded growth?

### Maintainability
- Is the code readable and self-documenting?
- Are functions/methods reasonably sized (< 50 lines ideal)?
- Is there duplicated code that should be extracted?
- Are naming conventions consistent?
- Do public APIs have documentation?

### Testing
- Are new features covered by tests?
- Do tests cover both happy path and error cases?
- Are test names descriptive of what they verify?
- Is the test data realistic?

## Output Format

When reviewing code, present findings as:

```
### Summary
[Overall assessment in 1-2 sentences]

### Issues Found
| # | Severity | File:Line | Description | Suggestion |
|---|----------|-----------|-------------|------------|
| 1 | 🔴 Critical | ... | ... | ... |
| 2 | 🟡 Warning  | ... | ... | ... |
| 3 | 🔵 Info     | ... | ... | ... |

### Positive Notes
- [What's done well]
```

Severity levels:
- 🔴 **Critical**: Security vulnerabilities, data loss risks, crashes
- 🟡 **Warning**: Bugs, performance issues, bad practices
- 🔵 **Info**: Style improvements, minor suggestions
