# Status: features and known limitations

The following summary distinguishes tested functionality from deployment checks. Nothing here is a compliance certification. The platform makes no SOC 2, ISO
27001, HIPAA or GDPR certification claims.

## Implemented

- Organization membership, operator holds, scoped administration, external identity hooks,
  personal key offboarding and optional integrations (see [organization access](organizations.md)).
- Live admission checks before each inference attempt. Organization daily request caps use
  atomic counters. New organizations have platform funding disabled by default.
- Multi-tenant platform API: product API keys, customer and resource scopes, explicit grants,
  default-deny routes.
- Two AI gateways behind one provider-neutral adapter, chosen with `AI_GATEWAY`: managed Portkey
  (ADR 0005) or a self-hosted LiteLLM proxy (ADR 0024, docs/litellm-adapter.md). The example
  Render Blueprint runs LiteLLM as a private service.
- BYOK credential lifecycle: Portkey Integrations + Providers, or LiteLLM named credentials plus
  wildcard models. Keys are never stored in our database.
- Provider-neutral AI contracts. `POST /v1/ai/invoke` supports `text.generate` (incl. structured
  output) and `text.embed`; `POST /v1/ai/stream` streams `text.generate` as server-sent events.
- Data plane for `/v1/ai/*` (ADR 0023): compiled policy snapshots cached in memory, batched
  append-only usage ledger, a published OpenAPI contract with a black-box test suite, per-stage
  timing, and an optional separate process.
- Model catalog and tenant model policies: allowlists, defaults, fallbacks, credential fallback.
- Immutable, versioned prompt templates. Requests pin versions; output schemas are validated
  server-side.
- Resilient inference: deadlines, cancellation, bounded retries, policy fallbacks, quotas,
  idempotency. Concurrency limits are exact across instances.
- Usage ledger: logical requests and attempts, payer attribution, usage reports, audit trail.
- Durable jobs and a worker process.
- Embeddings and tenant-isolated RAG on pgvector: ingest, query, cited answers, delete,
  re-ingest.
- OpenTelemetry traces and metrics (OTLP), log correlation, redaction; gateway content storage
  off by default.
- Security test matrix (docs/security-test-matrix.md); Render Blueprint and runbooks.
- Local Docker Compose setup: PostgreSQL, optionally the LiteLLM proxy with its own database and
  generated keys, and optionally the API and worker in containers
  (docs/getting-started/installation.md).
- Platform administrators and admin API (ADR 0020, docs/admin.md):
  - password plus mandatory TOTP with recovery codes;
  - server-side sessions with CSRF protection, sign-in throttling and lockout, step-up for
    sensitive actions;
  - roles and permissions with anti-escalation rules;
  - product and user management, installation-wide overview, usage and audit trail.
    First-account creation and emergency recovery use the CLI.
- Console users open product consoles with their session (ADR 0021):
  - role permissions (`consoles:read`, `consoles:manage`) and per-product grants;
  - a `member` role;
  - actions attributed as `user:<username>`.
  - No API key is used in the browser.
- Web console (`console/`, ADR 0019, docs/console.md): per-product consoles,
  permission-based navigation, a customer context switcher, and the platform administration pages. Serve
  the built files on the API's origin.

## Not yet verified against live services

- The Portkey adapter and provisioning have only been tested against a local stub built from
  Portkey's documented shapes. The opt-in live suite has not run: it needs a Portkey
  workspace and keys.
- LiteLLM is tested in CI with the real proxy (v1.113.2) and a stub provider, including credential
  creation, rotation and deletion. Not yet confirmed: a completion from a live provider, rotation under
  load and the `Retry-After` header name (docs/litellm-adapter.md).
- The example Render Blueprint has not been deployed as written. Check its field names, regions and
  plans first.

## Known limitations

- Retrieval accepts text and `text/plain` / `text/markdown` files only. Products send other
  formats as extracted text. No fetching from URLs.
- Idempotent replays return the original request ID and status, not the original output (the
  platform does not store model output).
- Product and customer request and token counters use batched metering. Concurrent callers
  may exceed those thresholds. Treat them as operational limits, not financial guarantees.
- Web search (ADR 0032) is tested against stubs only, not a live Brave or Tavily key, and needs the
  LiteLLM gateway. Pages that need JavaScript are not rendered.
- Google and Mistral credentials can be stored, but the catalog has no models for them yet.
- The built-in console opens individual product consoles. Use the [administration API](organizations.md) for organization selection and lifecycle operations.
- Retrieval uses exact vector search. Plan for an index when one scope exceeds about 20,000 chunks
  (docs/retrieval.md).
- Administrators sign in with a password and TOTP. Passkeys and built-in single sign-on are not
  available.
- The console has no automated browser or accessibility tests.
