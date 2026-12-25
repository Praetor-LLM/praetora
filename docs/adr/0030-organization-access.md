# 0030 — Organization ownership and delegated administration

- **Status:** Accepted
- **Refines:** 0020 and 0021

## Context

A single installation may serve several teams. Administrators need to manage
their own products without gaining access to the entire installation.

## Decision

Assign each product one immutable organization. Use the built-in `default`
organization for the CLI and installation-level product creation. Generate
opaque product IDs for organization-selected creation and enforce alias
uniqueness within that organization.

Require explicit authority at the repository boundary. Derive product scope
from the stored row and authorize each request using live membership and
customer-specific grants. Reserve installation holds and platform payer
assignment for installation operators. Keep global account management,
reporting and reconciliation at installation scope.

Bind sessions to their authentication method and authority revision. Changes
to role, permissions or status invalidate sessions. Link external identities
by issuer and subject and require MFA. Revoke personal keys on removal of the
relevant authority. Track service keys separately.

## Consequences

An organization header cannot grant authority by itself. Product keys identify
only their own product. Organization selection is explicit so a user belonging
to several teams can work within one team at a time.

See [organization access](../organizations.md), [request resolution](../tenancy-and-authorization.md)
and [runtime governance](0031-live-governance.md).
