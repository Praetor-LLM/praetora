# 0010 — Canonical agent artifacts synchronized to Cursor and Claude Code

- **Status:** Accepted
- **Date:** 2026-10-23

## Context

Contributors use both Cursor and Claude Code. Both support repository rules,
skills and slash commands, but in different locations and with different rule
metadata. Symlinks are not reliably supported (Windows checkouts, tool
discovery), and hand-maintained copies drift.

## Decision

- `AGENTS.md` is the shared, tool-agnostic instruction file (read natively by
  Cursor and other agents). `CLAUDE.md` imports it with `@AGENTS.md` and adds
  only Claude-specific notes.
- `.agents/` is the **canonical source** for rules, skills and commands.
- `scripts/sync-agent-artifacts.mjs` (Node, no dependencies) generates:
  - `.cursor/rules/<name>.mdc` (Cursor metadata: `description`, `globs`,
    `alwaysApply`) and `.claude/rules/<name>.md` (Claude Code: `paths` for
    scoped rules, no frontmatter for always-on rules);
  - `.cursor/skills/<name>/SKILL.md` and `.claude/skills/<name>/SKILL.md`
    (identical copies);
  - `.claude/commands/<name>.md` (frontmatter kept) and
    `.cursor/commands/<name>.md` (frontmatter stripped; Cursor treats the body
    as the prompt).
- `--check` mode fails when generated files differ from the source or when
  stale generated files exist. It runs in CI and in `run-quality-checks`.
- Generated files carry a "do not edit" marker naming their source.

## Consequences

- Edit `.agents/` only, then run the sync script. Direct edits to generated
  files fail CI.
- Command argument handling differs: Claude Code substitutes `$ARGUMENTS`;
  Cursor passes text typed after the command as context. Commands are written
  to work with both (documented in `docs/agent-artifacts.md`).

## Revisit when

- Cursor and Claude Code converge on a shared skills/commands location.
