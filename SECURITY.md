# Security policy

## Reporting a vulnerability

Report privately through the repository's **Security** tab: choose **Report a vulnerability**.
Include the affected version or commit, deployment mode and a minimal example using synthetic data. Do not open a public issue. Include
steps to reproduce and the impact you expect. Do not include real customer data or live
credentials.

We aim to acknowledge reports within 3 business days and to share a remediation plan after
triage.

## Scope and design

The platform is multi-tenant. Isolation, secret handling and privacy controls are described in:

- [`docs/tenancy-and-authorization.md`](docs/tenancy-and-authorization.md)
- [`docs/credentials.md`](docs/credentials.md) (provider keys are never stored in our database)
- [`docs/observability.md`](docs/observability.md) (redaction, gateway content storage disabled)
- [`docs/security-test-matrix.md`](docs/security-test-matrix.md) (scenarios and tests)

The project makes no compliance certification claims.
