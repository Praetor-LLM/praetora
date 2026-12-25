# Provider credentials (BYOK)

How a product lets its tenant administrators bring their own AI provider key (ADR 0005,
ADR 0006). Code: `src/credentials/`, `src/gateway/credential-provisioner.ts`,
`src/gateway/portkey/portkey-credential-provisioner.ts`.

## Who pays

With BYOK, **the customer generally pays the AI provider directly**: requests made with their key
are billed to their provider account under the provider's own terms and pricing. The platform
does not resell that usage. Platform quotas still apply, and who pays is recorded per request by
the billing policy (ADR 0006), so a product may choose to sponsor or re-bill usage
separately. Check the provider's terms for whether keys may be used through a third-party
gateway.

## Flow

```text
Product UI ──TLS──▶ Product backend ──platform API key──▶ Praetor LLM API ──provisioning key──▶ Portkey
                                                          │ trusted tenant context, authz
                                                          ▼
                                                  ai_credentials (opaque reference, hint, status)
```

- The **browser never calls Portkey** and never holds a Portkey key. The product backend calls
  Praetor LLM with its platform API key; Praetor LLM calls Portkey server to server.
- The submitted key is wrapped in a `Secret` at the HTTP boundary, sent to the gateway once, and
  dropped. It is **never** stored in our database, logged, audited, traced or returned. Later
  reads show only a short `keyHint` (the last four characters of Portkey's `masked_key`, or the
  last two of LiteLLM's masked value).
- **No validation call** is made before activation. A bad key shows up
  on first use: the provider's rejection becomes `invalid_credential` (HTTP 422 asking the product
  to update its key), and the credential moves to `invalid`.

## Ownership and authorization

- The owner is the caller's **trusted scope**: the product (no `x-customer-tenant-id`) or the
  customer tenant in that header, validated against the API key. Resource-scoped contexts are
  refused (`credential_scope_not_supported`): credentials belong to a product or a customer.
- One credential per owner and provider.
- Every query filters by the exact owner scope, and `AuthorizationService` checks the action.
  Another product, a sibling, a parent or a child customer gets **404**, indistinguishable from a
  missing credential. Hierarchy grants nothing.
- Scopes: `credentials:read` (list, get), `credentials:manage` (create, rotate, disable, enable,
  delete).
- `mode` is `customer_byok` for everything created through the API. `platform_managed` uses the
  same record and gateway flow later (ADR 0006).

## API

All responses carry `Cache-Control: no-store`.

| Method and path                                          | Scope                | Result                                                          |
| -------------------------------------------------------- | -------------------- | --------------------------------------------------------------- |
| `GET /v1/credentials`                                    | `credentials:read`   | `{credentials: [...]}` in the caller's scope                    |
| `POST /v1/credentials`                                   | `credentials:manage` | 201 credential; body `{provider, apiKey, defaultModel?}`        |
| `GET /v1/credentials/{id}`                               | `credentials:read`   | credential                                                      |
| `POST /v1/credentials/{id}/rotate`                       | `credentials:manage` | 200 credential; body `{apiKey}`                                 |
| `POST /v1/credentials/{id}/disable`                      | `credentials:manage` | 200 credential                                                  |
| `POST /v1/credentials/{id}/enable`                       | `credentials:manage` | 200 credential                                                  |
| `POST /v1/credentials/{id}/zero-retention-attestation`   | `credentials:manage` | 200 credential; body `{confirm: true}`. Active credentials only |
| `DELETE /v1/credentials/{id}/zero-retention-attestation` | `credentials:manage` | 200 credential                                                  |
| `DELETE /v1/credentials/{id}`                            | `credentials:manage` | 204                                                             |

`provider` is one of `openai`, `anthropic`, `google`, `mistral`, or `brave` and `tavily` for [web
search](guides/web.md) (key-only providers; Azure,
Bedrock and Vertex need structured configuration and come later). `apiKey` is 8–512 printable
ASCII characters without whitespace; validation errors never echo it.

```json
{
  "id": "6f1c…",
  "provider": "openai",
  "mode": "customer_byok",
  "status": "active",
  "keyHint": "1111",
  "defaultModel": "openai/gpt-4o-mini",
  "customerTenantId": "cust-a",
  "lastErrorCode": null,
  "createdAt": "2026-10-25T16:00:00.000Z",
  "updatedAt": "2026-10-25T16:00:00.000Z",
  "rotatedAt": null,
  "zeroRetentionAttestedAt": null
}
```

The gateway reference (Portkey provider slug) is never returned.

## States

```text
            create                        rotate (new key)
provisioning ──────▶ active ◀──────────────────────────── invalid
     │                │  ▲                                   ▲
     │ gateway error  │  │ enable           provider rejects │ key on use
     ▼                ▼  │                                   │
   failed          disabled ─────────────────────────────────┘
     │ create again (same ID, idempotent)
     ▼
provisioning

any state ──delete──▶ deleting ──gateway cleanup──▶ (row removed)
```

| Status         | Usable for inference | Notes                                                       |
| -------------- | -------------------- | ----------------------------------------------------------- |
| `provisioning` | no                   | Gateway calls in progress                                   |
| `active`       | yes                  |                                                             |
| `disabled`     | no                   | Gateway resources kept; rotate allowed; `enable` → `active` |
| `invalid`      | no                   | Provider rejected the key; rotate → `active`                |
| `failed`       | no                   | Provisioning failed; `POST` again retries with the same ID  |
| `deleting`     | no                   | `DELETE` again (or reconciliation) finishes the cleanup     |

`lastErrorCode` explains `failed`, `invalid` and stuck `deleting` rows with a safe code:
`provisioning_unavailable`, `provisioning_rate_limited`, `provisioning_unauthorized`,
`provisioning_rejected`, `provisioning_malformed`, `provisioning_interrupted`,
`provider_rejected_key`.

## Failures, retries and rotation

| Situation                                                | Behaviour                                                                                                                                 |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway down or throttling                               | 503 `gateway_unavailable`, `retryable: true`; credential `failed` (create) or unchanged (rotate)                                          |
| Platform gateway key wrong / unexpected reject           | 502 `credential_provisioning_failed`, `retryable: false`                                                                                  |
| Partial provisioning (integration created, provider not) | `failed`; retrying `POST` re-runs every step idempotently: existing integration gets the newly submitted key, existing provider is reused |
| Request interrupted mid-provisioning                     | Row stays `provisioning`; after 5 minutes a retry may reclaim it, and `credentials:reconcile` marks it `failed`                           |
| Deletion interrupted                                     | Row stays `deleting` with `lastErrorCode`; `DELETE` again or reconciliation resumes                                                       |
| Abandoned `failed` row                                   | Reconciliation removes gateway state and the row after 24 hours                                                                           |
| Concurrent lifecycle calls                               | State changes are conditional on the expected status; the loser gets 409 `credential_state_conflict`                                      |
| Duplicate create                                         | 409 `credential_exists`: rotate to change the key                                                                                         |

The database row is written **before** any gateway call and removed only **after** gateway
cleanup succeeds, so the gateway never holds a credential the database does not know about.
Portkey slugs derive from the credential ID (`cred-<id>`), so every retry addresses the same
resources.

**Rotation** replaces the key on the Portkey integration; the provider slug, and so every route,
stays the same. Whether requests already in flight survive the swap is covered by the opt-in live
test in `docs/portkey-adapter.md` and has **not yet been confirmed**. Until it is, treat rotation
as non-atomic: the inference path retries once on `invalid_credential` when the
credential's `rotatedAt` is recent, before marking it invalid.

### Reconciliation

Run periodically (or after an incident) with the operator CLI; it is safe to repeat:

```bash
node dist/cli/admin.js credentials:reconcile
```

## Audit

Each change appends an audit event in the owner's scope with the provider and mode only:
`credential.created`, `credential.rotated`, `credential.disabled`, `credential.enabled`,
`credential.deleted` (success or failure, with a safe `reason`), and `credential.marked_invalid`.

## For the inference path

- `CredentialService.findActive(scope, provider)` returns the `AICredentialRef` of an active
  credential for exactly that owner. Which owner's credential a request may use (customer first,
  then a permitted product fallback) is the router's binding decision (docs/model-policy.md).
- `CredentialService.markInvalid(ref, correlationId)` records a provider rejection.

## Open questions

- Portkey's status for a duplicate integration/provider slug is undocumented (409 or 400); the
  provisioner looks the resource up on either before deciding.
- In-flight behaviour during rotation (live test pending).
- Orphan sweep of `cred-*` resources in Portkey that have no row (only possible after manual
  deletion in Portkey) needs the integrations list API; not implemented.

## Zero retention attestation (personal data)

Requests marked `dataClass: 'personal'` are served only on a credential whose owner has attested that zero
data retention is enabled on the provider account behind the key (ADR 0027). The platform cannot verify this:
it records who attested and when (`credential.zero_retention_attested` audit event) and the attestation is
cleared when the key is rotated. Arrange zero retention with the provider first; it is set per provider
organization.
