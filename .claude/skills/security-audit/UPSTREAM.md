# Upstream

Vendored, unmodified, from
[cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill)
(`skills/security-audit/`) at commit `c1c8a8c1471069fb0e188eeaff69b8e8db6564a8`
(2026-09-14). MIT licensed — see `LICENSE` in this directory.

To update: replace the files in this directory with the upstream
`skills/security-audit/` contents, keep `LICENSE` and this file, update the
commit above, then run `pnpm agents:sync` and `pnpm check`.

Run its validator tests with `node --test .agents/skills/security-audit/*.test.cjs`.
Full-audit output goes outside the repository by default
(`~/security-audit-skill/<repo-name>/run-<N>`); never commit audit reports.
