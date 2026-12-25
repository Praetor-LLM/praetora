# 0005 — Portkey Integrations + Providers for BYOK; no legacy Virtual Keys API

- **Status:** Accepted
- **Date:** 2026-10-23 (Portkey facts verified on this date)

## Context

Portkey's current model (Model Catalog):

- An **Integration** stores the provider credential (`key`, or
  `configurations` for Azure/Vertex/Bedrock, or `secret_mappings` to an
  external secret manager). It is organisation-level, or workspace-level when
  created with `workspace_id` or with a workspace-scoped API key. The key is
  write-only and is never returned by the API (only `masked_key`).
- An integration must be **enabled for a workspace**
  (`PUT /integrations/{slug}/workspaces`, optionally with usage/rate limits)
  before a **Provider** can be created in that workspace.
- A **Provider** (`POST /providers`, workspace-scoped, bound to
  `integration_id`) is what inference references, as
  `model: "@{provider_slug}/{model}"`.
- Providers are the successor of Virtual Keys: Portkey migrated existing
  virtual keys into Model Catalog providers, `/providers` aliases
  `/virtual-keys`, and some scope names are still `virtual_keys.*`. The
  `virtual_key` request header still works but is legacy.

## Decision

1. **No new dependency on the legacy Virtual Keys surface**: we never call
   `/virtual-keys` endpoints, never send the `x-portkey-virtual-key` header or
   `virtual_key` config field, and never create keys inline on a virtual key.
   We use `/integrations`, `/integrations/{slug}/workspaces`,
   `/integrations/{slug}/models` and `/providers`, and address models as
   `@{provider_slug}/{model}`.
2. **Workspace topology:** one Portkey workspace **per platform environment**
   (e.g. `praetor-dev`, `praetor-prod`), not per tenant or hierarchy node.
   Tenant isolation is enforced by the platform (ADR 0003), not by Portkey
   workspaces. A dedicated workspace per tenant is an explicit, ADR-gated
   exception (e.g. contractual isolation).
3. **BYOK provisioning per credential:** create a **workspace-level
   integration** holding the customer key → ensure workspace access → create a
   provider in the environment workspace → store only opaque references
   (integration slug/ID, provider slug/ID, workspace ID), status and an
   optional last-four hint from `masked_key`.
4. **Naming:** Portkey slugs/names are derived from our opaque credential ID
   (e.g. `cred-<id>`), never from tenant names, emails or other PII.
5. **Rotation:** `PUT /integrations/{slug}` with the new key keeps the provider
   slug stable. **Deletion:** delete provider, then integration; reconcile
   orphans by our credential ID prefix.
6. **Least privilege:** the BYOK lifecycle uses a **workspace service API key**
   scoped to the environment workspace with only
   `workspace_integrations.*`, `providers.*` (and, if required by the API,
   `virtual_keys.*` aliases) scopes. Inference uses a separate workspace
   service key with completion access only. The organisation Admin API key is
   not used at runtime; it is reserved for one-time environment setup
   (workspace creation), ideally via Terraform.
7. **Metadata:** send minimal non-sensitive `x-portkey-metadata`
   (platform request ID, opaque product/customer tenant IDs, capability,
   environment). Values are strings ≤128 chars. No prompts, names or emails.
8. **Platform-managed credentials** (later) use the same flow, optionally via
   Portkey **secret references** (`secret_mappings`) to our own secret
   manager, so the platform key need not be stored in Portkey.

## Alternatives considered

- Workspace per product/customer tenant — multiplies Portkey resources and
  admin scope; Portkey workspaces would become a shadow tenancy model.
- Organisation-level integrations shared across tenants — mixes tenant keys at
  the org level and requires the org admin key at runtime.
- Legacy virtual keys with inline keys — deprecated path; excluded.

## Consequences

- One Portkey integration + provider per BYOK credential. Resource count and
  any per-workspace limits must be confirmed (open question).
- Partial provisioning (integration created, provider failed) requires
  idempotent retry and reconciliation.
- Key validation before activation: **none.** Portkey offers no validation call,
  so invalid keys surface on first inference as `invalid_credential`.

## Revisit when

- Portkey changes or removes any endpoint above.
- Portkey per-workspace resource limits block one-integration-per-credential.
- A tenant contract requires gateway-level isolation.
