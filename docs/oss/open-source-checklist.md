# Public release checklist

Use this list for each candidate. A public source release does not authorize a production deployment.

## Candidate checks

- Confirm Apache-2.0 in LICENSE, package.json and README. Preserve licenses on vendored code.
- From a clean checkout with Node 24, enable Corepack and run the pinned pnpm version.
  Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm audit` and `pnpm licenses:notices`.
  Check that regenerating THIRD_PARTY_NOTICES.md leaves no diff. Include the console's generated
  THIRD_PARTY_NOTICES.md, LICENSE.txt and qrcode-generator-LICENSE.txt when distributing the static bundle. Review optional sidecars separately.
- Run `bash scripts/rehearse-release.sh` with Docker. It creates a disposable PostgreSQL 16
  instance with pgvector and no external network. It checks the runtime role and tenant boundaries, races 12 clients for one slot, measures
  2,000 database admissions and restores a backup separately. These timings exclude the
  gateway, application, network and inference latency.
- Run the redactor tests with the pinned development dependencies and English and German OCR
  data. See .github/workflows/ci.yml for the job definitions.
- Build both images and run `node scripts/smoke/run.mjs` with Docker. It checks the console, the
  BYOK lifecycle through the real LiteLLM proxy, and redaction, against a stub provider.
- Use a full clone, fetch every branch and tag, then run
  `gitleaks git --redact --log-opts=--all .`. Review the allowlist, sample configuration,
  tracked files and release archive. A clean scan cannot guarantee the absence of secrets.
- Test the README quick start with the fake gateway. Verify the limits in [status](../status.md)
  and [organization access](../organizations.md). Avoid promising live provider compatibility
  beyond the evidence there.

## Before publishing

Verify the reporting instructions in SECURITY.md, the code of conduct, repository permissions and
required checks. Keep secrets out of pull-request jobs. Protect `v*` tags and add required
reviewers to the `release` environment: pushing a version tag starts the release workflow, which
publishes both images and a GitHub release with their digests once a reviewer approves. Measure end-to-end latency on a representative
deployment before opening access.
