# 0033 — Embedding and organization administration

- **Status:** Accepted, refines 0020, 0021, 0030 and 0031
- **Date:** 2026-12-24

## Context

A standalone installation and an embedded installation need the same authorization rules. A verified identity does not imply a membership. An account that pays for a team gains no access through payment.

## Decision

Default to installation provisioning and local authentication. Expose a trusted, in-process host service for external enrollment, idempotent provisioning and revisioned policy updates. In host-managed mode refuse browser provisioning. Require a recent verified second factor or an existing local second factor. Use opaque immutable organization IDs as logical references.

Owners can add another owner before stepping down. Administrators manage ordinary memberships. Serialize seat allocation on the organization, including direct assignments and pending reservations for enrolled identities. Count customers per product. Keep feature policy local for workers. Filter reports on the server before grouping or exporting. Distribute a versioned core with worker and migration entry points and a full console package.

## Alternatives considered

- A proxy cannot enforce limits on concurrent writes or queued work.
- Direct host SQL would couple upgrades and require unnecessary privileges.

## Consequences

Keep separate schema roles and migration histories. The host owns delivery, authentication assurance and commercial policy. Local operators retain recovery access. Test public packages independently of any host.

## Revisit when

Reassess the trust boundary before supporting remote provisioning, moving policy decisions off PostgreSQL or charging from asynchronous usage records.
