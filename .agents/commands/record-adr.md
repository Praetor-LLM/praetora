---
description: Record a new Architecture Decision Record (or supersede an existing one).
argument-hint: short decision title
---

Record an ADR for the decision described in the argument (Claude Code:
`$ARGUMENTS`; Cursor: the text typed after the command).

Follow the `adr-authoring` skill:

1. Read `docs/adr/README.md` and related ADRs; confirm the decision is not
   already recorded.
2. Create `docs/adr/NNNN-short-title.md` from `docs/adr/template.md`.
3. Verify external facts and date them; list unknowns as open questions.
4. Update the ADR index and, if superseding, the old ADR's status line.
5. Summarize the decision and its revisit triggers in your reply.
