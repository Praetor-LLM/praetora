---
name: github-issue-workflow
description: Use when starting, updating or completing a Praetor LLM GitHub issue — reading scope, tracking acceptance criteria, reporting findings and deciding whether the issue can be closed.
---

# GitHub issue workflow

## When to use

Starting work on, reporting progress on, or closing a GitHub issue in this repository.

## Steps

1. **Read** the issue in full, including its comments, acceptance criteria and linked issues. If
   something it depends on is still open, stop and report.
2. **Plan** against the acceptance criteria: list each criterion and how you will prove it
   (test, file, doc, command output).
3. **Implement** on a branch, in small commits that reference the issue.
4. **Verify** each criterion with evidence. Run the quality checks.
5. **Open a pull request** that links the issue and lists:
   - what changed and why
   - checks run and their actual results
   - decisions (link ADRs) and open questions
   - each acceptance criterion: met / not met, with evidence
6. **Close** the issue only if every criterion is met. Otherwise leave it open and say what
   remains or what blocks it.

## Guardrails

- Never report completion on partial work or unrun checks.
- If GitHub is unreachable, say exactly which access is missing.
- Never paste secrets, tokens or customer data into an issue or pull request.
- Report suspected vulnerabilities as `SECURITY.md` describes, never in a public issue.
