---
author: nova_kernel
description: Security audit checklist for code review
enabled: true
name: security-audit
tags:
- security
- audit
version: 1.0.0
---

# Security Audit Skill

## Input Validation
- All user inputs are validated and sanitized
- Length limits on string inputs
- Type checking on numeric inputs
- Whitelist validation where possible

## Authentication & Authorization
- No hardcoded credentials
- Passwords are hashed (bcrypt/argon2)
- JWT tokens have expiration
- RBAC/ABAC properly enforced

## Data Protection
- Sensitive data encrypted at rest
- HTTPS for all external communication
- No secrets in logs or error messages
- PII handling follows data protection regulations

## Common Vulnerabilities
- SQL injection → use parameterized queries
- XSS → escape output, use CSP headers
- CSRF → use anti-CSRF tokens
- Path traversal → validate and normalize paths
- SSRF → validate and whitelist URLs
