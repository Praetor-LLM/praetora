# Policy snapshot contract (version 2)

The control plane compiles each product's configuration into resolved documents. The data plane
(`/v1/ai/*`) uses these documents with live dispatch admission (ADR 0031). Any data-plane
implementation, in Node or Go, reads exactly this format.

- **Source of truth for the shape:** `src/data-plane/contracts/policy-snapshot.ts` (Zod schemas
  `apiKeySnapshotSchema`, `scopeSnapshotSchema`).
- **Writer:** `SnapshotCompiler` (`src/policy-snapshots/`).
- **Readers:** `PostgresSnapshotReader` (`src/data-plane/adapters/`).

Both documents require organization with id and positive integer revision. Reject mismatched pairs.
The compatibility reader maps v1 to default revision 1. A live database check denies a different
owner or revision before dispatch.
Notifications retain envelope version 1.

## Storage

Table `policy_snapshots`, primary key `(kind, snapshot_key)`:

| Column              | Meaning                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| `kind`              | `api_key` or `scope`                                                       |
| `snapshot_key`      | `api_key`: the key ID. `scope`: `<product>` or `<product>/<customer>`      |
| `product_tenant_id` | Owning product (foreign key, cascades on product deletion)                 |
| `snapshot_version`  | Format version of `document` (currently `2`)                               |
| `catalog_version`   | Model catalog version the document was compiled against                    |
| `document`          | The JSON document below                                                    |
| `stale`             | Set by trigger when a source row changed; readers must not use a stale row |
| `compiled_at`       | When the compiler wrote it                                                 |

`policy_snapshot_dirty(product_tenant_id, marked_at)` lists products waiting for recompilation.

## Documents

### `api_key`

| Field                      | Type                  | Meaning                                                   |
| -------------------------- | --------------------- | --------------------------------------------------------- |
| `snapshotVersion`          | `2`                   |                                                           |
| `kind`                     | `"api_key"`           |                                                           |
| `keyId`                    | 24 hex                | Public key identifier (middle segment of `prt_…`)         |
| `secretHash`               | 64 hex                | SHA-256 of the key secret. The secret is never stored     |
| `productTenantId`          | string                | The product the key authenticates. Tenant identity source |
| `productActive`            | boolean               | `false`: every request is denied                          |
| `status`                   | `active` \| `revoked` |                                                           |
| `expiresAt`                | ISO time \| null      |                                                           |
| `scopes`                   | string[]              | Platform actions (`ai:invoke`, …)                         |
| `allowedCustomerTenantIds` | string[] \| null      | `null`: any customer of the product; `[]`: none           |
| `allowedResourceTypes`     | string[] \| null      | `null`: any type; `[]`: none                              |

### `scope` (one for the product, one per customer)

| Field             | Meaning                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `active`          | Product active and, for a customer scope, customer active                                     |
| `catalog`         | Platform catalog (disabled models removed): tells "not on this platform" from "not allowed"   |
| `allowedModelIds` | Catalog ∩ product policy ∩ customer policy, in catalog order                                  |
| `defaults`        | Default model per routable capability (`chat`, `embeddings`): customer → product → platform   |
| `fallbacks`       | Ordered fallback models per capability, already narrowed to the allowlist                     |
| `credentials`     | Per provider: the credential this scope uses, after the credential fallback rule              |
| `quotas`          | Product-wide limits and, for a customer scope, the customer's own (`level`, `window`, limits) |
| `payers`          | Who pays per credential mode: customer → product billing policy → platform default            |
| `prompts`         | `"<name>@<version>"` → template, or `{ "status": "inactive" }` for draft/retired versions     |

## Resolution rules applied by the compiler

These rules are the same as the control plane's (`docs/model-policy.md`, `docs/credentials.md`,
ADR 0016):

- **Policies only narrow.** The effective allowlist is the intersection of catalog, product policy
  and customer policy.
- **Credentials.** A customer scope uses the customer's own active, provisioned credential for a
  provider. It uses the product's credential only when the effective policy's
  `credentialFallback` is `product` and `fallbackProviders` covers the provider. Hierarchy grants nothing: a parent customer's credential is
  never used for a child.
- **Prompts.** A customer scope contains the product's versions and the customer's own; the
  customer's shadow the product's with the same name and version. Another customer's versions
  are never included.
- **Quotas.** A request is checked against every quota in its scope document. Consumption comes
  from `usage_counters` (`docs/contracts/usage-ledger.md`). `maxConcurrent` is enforced per
  data-plane process.

## Change propagation

1. Triggers on the source tables (`product_tenants`, `customer_tenants`, `platform_api_keys`,
   `model_policies`, `ai_credentials`, `usage_quotas`, `billing_policies`, `prompt_versions`) run
   on any insert, update or delete. Each trigger:
   - upserts the product into `policy_snapshot_dirty`;
   - sets the product's snapshots `stale = true`;
   - sends `NOTIFY praetor_config_changed, '<productTenantId>'`.
2. The compiler drains dirty products. It runs on that notification, after every mutating
   control-plane HTTP request (read-your-writes) and on a poll (`SNAPSHOT_COMPILE_POLL_MS`). It
   rewrites all of a product's documents in one repeatable-read transaction, clears the dirty
   mark, then sends `NOTIFY praetor_snapshots, '{"v":1,"productTenantId":"…"}'`.
3. Readers cache documents in memory for `DATA_PLANE_SNAPSHOT_TTL_MS` (30 s) and evict a
   product's entries on either notification. If they lose the listener connection, they drop the
   whole cache.

## Reader obligations (fail closed)

- Reject a document whose `snapshotVersion` is unknown, or that does not match the schema.
- Do not serve a `stale` document. Do not treat "no row" as "no such key" while the product, or
  any product when looking up a key, is marked dirty. Wait up to `DATA_PLANE_SNAPSHOT_WAIT_MS`
  (2 s), then answer `503 service_unavailable` (retryable).
- Verify `secretHash` with a constant-time compare even for unknown keys, so timing does not
  reveal whether a key ID exists.

## Compatibility

- Adding an optional field is compatible.
- Anything else (renaming, removing, changing meaning) requires a new `snapshotVersion`.
- Ship readers that accept the new version before the compiler writes it.
- At startup the compiler recompiles every product whose snapshots were written with another
  `snapshotVersion` or `catalogVersion`.

Snapshots never contain secrets. API keys appear only as SHA-256 hashes, credentials only as
opaque gateway references. They do contain product-authored prompt templates, like
`prompt_versions`.
