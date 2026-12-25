# CLAUDE.md

@AGENTS.md

## Claude Code specifics

- Rules in `.claude/rules/` load automatically (scoped ones by `paths`).
  Skills are in `.claude/skills/`; slash commands in `.claude/commands/`
  (`/implement-issue #123`, `/add-nestjs-module`, `/create-migration`, `/add-gateway-adapter`, `/record-adr`,
  `/run-quality-checks`, `/security-review`).
- These files are generated from `.agents/`. Edit the source, then run
  `pnpm agents:sync`.
- If GitHub is unreachable, say so explicitly instead of assuming work is
  complete.
