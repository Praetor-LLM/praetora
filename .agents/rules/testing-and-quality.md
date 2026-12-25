---
description: Testing and quality gate expectations for code, tests and CI changes.
globs:
  - src/**
  - test/**
  - scripts/**
  - .github/**
alwaysApply: false
---

# Testing and quality

- Every behavior change ships with tests: happy path, validation failures and,
  for tenant-owned data, cross-tenant denial.
- Tests are deterministic: no real provider/gateway calls or spend in default
  runs. Live integration tests are opt-in via an explicit env flag and must not
  print secrets.
- Fixtures, snapshots and logs never contain real keys, tokens or PII. Use
  obviously fake values (e.g. `sk-test-fake-0000`).
- Before finishing, run the quality checks (`run-quality-checks` command) and
  report the actual results. Do not claim checks passed that you did not run.
- Keep CI green; do not skip, disable or weaken a test to make it pass.
