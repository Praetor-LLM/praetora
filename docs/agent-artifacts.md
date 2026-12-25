# Agent artifacts

Rules, skills and commands for coding agents are first-class repository
artifacts (ADR 0010). One canonical source feeds both Cursor and Claude Code.

## Layout

| What                   | Canonical source (edit here)     | Claude Code (generated)                 | Cursor (generated)               |
| ---------------------- | -------------------------------- | --------------------------------------- | -------------------------------- |
| Repo-wide instructions | `AGENTS.md`                      | `CLAUDE.md` imports it via `@AGENTS.md` | read natively                    |
| Rules                  | `.agents/rules/<name>.md`        | `.claude/rules/<name>.md`               | `.cursor/rules/<name>.mdc`       |
| Skills                 | `.agents/skills/<name>/SKILL.md` | `.claude/skills/<name>/SKILL.md`        | `.cursor/skills/<name>/SKILL.md` |
| Commands               | `.agents/commands/<name>.md`     | `.claude/commands/<name>.md`            | `.cursor/commands/<name>.md`     |

Generated files start with (or, when frontmatter is required, follow it with)
a `GENERATED ... Do not edit` marker naming the source.

## Source formats

**Rule** (`.agents/rules/<kebab-name>.md`):

```markdown
---
description: One sentence; Cursor shows it and uses it to decide relevance.
globs: # omit for always-on rules
  - src/**
alwaysApply: false # true = always loaded
---

# Title

Concise, imperative rules.
```

Mapping: Cursor gets `description`/`globs` (comma-separated)/`alwaysApply`.
Claude Code gets no frontmatter for always-on rules, or `paths:` with the globs
for scoped rules. A rule must be `alwaysApply: true` or list globs.

**Skill** (`.agents/skills/<kebab-name>/SKILL.md`): frontmatter `name` (must
equal the directory name) and `description` (say _when_ to use it), then
sections: When to use, Steps, Guardrails, Validation. Extra files in the skill
directory are copied verbatim.

**Command** (`.agents/commands/<kebab-name>.md`): frontmatter `description`
(and optional `argument-hint`), then the prompt. Claude Code keeps the
frontmatter; Cursor's copy has it stripped.

## Invocation

|          | Claude Code                                                         | Cursor                                                                                                                                                                                                                |
| -------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rules    | Auto-loaded; scoped rules when matching files are in context        | Always / auto-attached by globs / agent-requested by description                                                                                                                                                      |
| Skills   | Model invokes by description, or ask for it by name                 | Agent invokes by description, or mention it by name                                                                                                                                                                   |
| Commands | `/implement-issue #123` — text after the command fills `$ARGUMENTS` | `/implement-issue #123` — text after the command is passed along as context; `$ARGUMENTS` is not substituted, so command prompts say "the argument (Claude Code: `$ARGUMENTS`; Cursor: text typed after the command)" |

Discovery details differ between tool versions; if a command or skill does not
appear, check the installed version's docs for the supported location.

## Current artifacts

- Rules: `project-conventions`, `security-and-tenancy` (always on);
  `architecture`, `testing-and-quality` (scoped to code/tests/CI).
- Skills: `github-issue-workflow`, `adr-authoring`, `portkey-integration`,
  `nestjs-module`, `tenant-isolation`, `database-migrations`, `ai-gateway-adapter`.
- Vendored skills: `security-audit` (Cloudflare's
  [security-audit-skill](https://github.com/cloudflare/security-audit-skill), MIT).
  Kept byte-identical to upstream, so it does not follow the section layout above
  and is excluded from ESLint and Prettier; provenance and update steps are in
  `.agents/skills/security-audit/UPSTREAM.md`. Use it for full or focused
  security audits; the `/security-review` command remains the quick
  repo-specific review of a diff.
- Commands: `implement-issue`, `add-nestjs-module`, `create-migration`,
  `add-gateway-adapter`, `record-adr`, `run-quality-checks`, `security-review`.

Add an artifact only when its domain exists — no speculative rules.

## Add or update an artifact

1. Edit or create the file under `.agents/`.
2. Run `pnpm agents:sync` (writes generated copies and
   deletes stale generated files; it never deletes hand-written files).
3. Run `pnpm agents:check` (drift check + sync script tests).
4. Commit the source and generated files together.

## Drift check

`node scripts/sync-agent-artifacts.mjs --check` exits non-zero when a generated
file is missing, edited by hand, stale, or when an unmanaged file sits in a
generated directory. It runs in `pnpm check` (`agents:check`), and therefore in CI
(`.github/workflows/ci.yml`) on every pull request.

## Never

Put secrets, live credentials, customer data, internal hostnames or
environment-specific tokens in any artifact or example.
