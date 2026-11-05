---
name: git-workflow
description: Git workflow automation and best practices for version control
version: 1.0.0
author: nova_kernel
tags: [git, workflow, version-control, collaboration]
enabled: true
---

# Git Workflow Skill

Assist with git operations following best practices.

## Commit Guidelines

### Commit Message Format (Conventional Commits)
```
<type>(<scope>): <subject>

[optional body]

[optional footer]
```

Types:
- `feat`: New feature
- `fix`: Bug fix
- `docs`: Documentation only
- `style`: Formatting, missing semicolons, etc.
- `refactor`: Code change that neither fixes a bug nor adds a feature
- `perf`: Performance improvement
- `test`: Adding or correcting tests
- `chore`: Build process or auxiliary tool changes
- `ci`: CI/CD changes

### Rules
- Subject line: imperative mood, max 72 chars, no period
- Body: explain *what* and *why*, not *how*
- Reference issues with `Fixes #123` or `Closes #456`

## Branch Naming
```
feature/short-description
fix/issue-number-description
hotfix/critical-fix
release/v1.2.0
```

## Workflow Assistance

When helping with git:
1. Always check current branch and status first
2. Show `git diff` before staging changes
3. Suggest appropriate commit messages
4. For merges, explain conflict resolution
5. For rebases, warn about rewriting shared history
6. Never force-push without explicit confirmation

## Common Patterns

### Sync with upstream
```bash
git fetch upstream
git rebase upstream/main
```

### Clean up local branches
```bash
git branch --merged main | grep -v main | xargs git branch -d
```

### Stash workflow
```bash
git stash push -m "description"
git stash list
git stash pop stash@{0}
```

### Interactive rebase
```bash
git rebase -i HEAD~3  # Squash last 3 commits
```
