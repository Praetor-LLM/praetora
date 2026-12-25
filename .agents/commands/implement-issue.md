---
description: Implement a Praetor LLM issue end to end, respecting ADRs and acceptance criteria.
argument-hint: issue or request
---

Implement the request given as the argument (Claude Code: `$ARGUMENTS`;
Cursor: the text typed after the command).

1. Follow the `github-issue-workflow` skill: read the issue fully and check its dependencies.
2. Read `AGENTS.md`, the ADRs relevant to the issue, `docs/concepts/architecture.md`
   and the existing code in the affected modules.
3. Write a short plan mapping each acceptance criterion to evidence.
4. Implement in small commits with descriptive messages. Add tests with every
   behavior change, including cross-tenant denial where tenant data is touched.
5. If you introduce a new convention, add or update the matching artifact in
   `.agents/` and run `node scripts/sync-agent-artifacts.mjs`. If you change an
   architectural decision, use the `adr-authoring` skill.
6. Run `/run-quality-checks` and, for security-relevant changes,
   `/security-review`.
7. Report: files changed, checks run with real results, criteria met/unmet,
   open questions. Report completion only when every criterion is met.
