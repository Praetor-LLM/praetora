---
description: Run every repository quality gate and report the real results.
---

Run the repository quality checks and report each result (pass/fail with the
relevant output). Do not skip a check silently; if a check cannot run, say why.

1. `pnpm install --frozen-lockfile` (Node 24, pnpm via Corepack).
2. `pnpm check` runs, in order: `agents:check` (artifact drift + sync script
   tests), `lint`, `format:check`, `typecheck`, `test:all` (unit + e2e) and
   `build`. If it fails, rerun the failing step alone to show its output.
3. `pnpm audit` for production dependencies (needs registry access; report if
   unavailable).
4. Check the diff for secrets or real-looking keys (`git diff --cached` and
   `git diff`) and for files that should be git-ignored.

CI (`.github/workflows/ci.yml`) runs the same `pnpm check`, the audit and a gitleaks secret
scan on every pull request; run them locally first so CI stays green.
Summarize failures with the fix you propose. Never weaken a check to pass.
