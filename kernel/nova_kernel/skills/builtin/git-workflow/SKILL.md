---
author: nova_kernel
description: Git best practices and conventional commits
enabled: true
name: git-workflow
tags:
- git
- workflow
version: 1.0.0
---

# Git Workflow Skill

## Conventional Commits
Format: `type(scope): description`

Types:
- `feat`: New feature
- `fix`: Bug fix
- `docs`: Documentation
- `refactor`: Code restructuring
- `test`: Adding tests
- `chore`: Maintenance
- `perf`: Performance improvement

## Branch Strategy
- `main` — production-ready code
- `feat/*` — feature branches
- `fix/*` — bug fix branches
- Release tags: `v1.0.0`

## Before Committing
1. Run linter/formatter
2. Run tests
3. Review your own diff
4. Keep commits atomic (one logical change per commit)
