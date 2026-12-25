# Gateway credentials and customer BYOK

How operators configure the gateway (Portkey, or the self-hosted LiteLLM proxy), and how products
let customers bring their own provider keys, without exposing secrets (ADR 0005, ADR 0024,
docs/credentials.md, docs/portkey-adapter.md, docs/litellm-adapter.md). LiteLLM setup steps are in
docs/litellm-adapter.md; the BYOK flow below is the same for both gateways.

## Credential classes (never mixed)

| Class                                                                                           | Held where                                               | Who handles it                                                                |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Platform API keys (product → Praetor LLM)                                                       | SHA-256 hash in `platform_api_keys`                      | Operator issues with the CLI; product stores it                               |
| Gateway keys (Portkey workspace keys, or LiteLLM inference, provisioning, master and salt keys) | Render secrets (`PORTKEY_*` or `LITELLM_*`)              | Operator                                                                      |
| Provider BYOK keys                                                                              | Portkey integrations or LiteLLM credentials (write-only) | Customer → product backend → Praetor LLM API → gateway; never in our database |

## Portkey setup (one workspace per environment)

1. In Portkey, create a workspace per platform environment (`praetor-dev`, `praetor-prod`). Use
   the organisation Admin API key **only** for this one-time step, never at runtime.
2. In each workspace, create two **workspace service keys**:
   - **inference:** completion APIs only → `PORTKEY_INFERENCE_API_KEY`;
   - **provisioning:** `workspace_integrations.*` and `providers.*` only →
     `PORTKEY_PROVISIONING_API_KEY`.
3. Set `PORTKEY_WORKSPACE_ID`. Leave `PORTKEY_STORE_CONTENT=false`, so Portkey keeps metrics but
   not prompts or outputs.
4. **Verify before relying on it:**
   - run the opt-in live tests against the workspace
     (`PORTKEY_LIVE=1 pnpm test:live`, docs/portkey-adapter.md);
   - they prove least privilege, the BYOK lifecycle, one inference call, invalid-key handling
     and in-flight rotation;
   - they create and delete their own `praetor-live-*` resources.

## LiteLLM setup (one proxy per environment)

The blueprint deploys `praetor-litellm` with its own database. Create its inference and
provisioning keys and set `LITELLM_*` on the API and worker as in
[the LiteLLM adapter guide](../litellm-adapter.md#setting-up-an-environment).

Each `LITELLM_*` key belongs to one service:

| Variable                       | Set it on                                  | Purpose                                     |
| ------------------------------ | ------------------------------------------ | ------------------------------------------- |
| `LITELLM_INFERENCE_API_KEY`    | API and worker (and a separate data plane) | Makes model calls                           |
| `LITELLM_PROVISIONING_API_KEY` | API and worker                             | Stores and rotates customers' provider keys |
| `LITELLM_MASTER_KEY`           | LiteLLM only                               | Root admin key, used for setup              |
| `LITELLM_SALT_KEY`             | LiteLLM only                               | Encrypts the stored provider keys           |

The tested LiteLLM version is **v1.113.2**. Other versions are unsupported. Keep
`LITELLM_SALT_KEY` safe and never change it once provider keys are stored: they could no longer be decrypted. Give the service no provider keys of its own.

## Customer BYOK (product integration)

The product's backend calls Praetor LLM with its platform API key. The browser never calls the gateway.

```http
POST /v1/credentials
Authorization: Bearer <platform API key>
x-customer-tenant-id: acme
Content-Type: application/json

{"provider": "openai", "apiKey": "<customer key>"}
```

- Responses never include the key; they show only a short `keyHint` (the last four characters
  with Portkey, the last two with LiteLLM).
- To change a key, rotate it (`POST /v1/credentials/{id}/rotate`). To stop using it, disable or
  delete it.
- No validation call happens at creation. A key the provider rejects surfaces on first use as
  HTTP 422 `ai_invalid_credential` ("update the provider key"), and the credential becomes
  `invalid` until rotated.
- **Billing:** with BYOK the customer generally pays the provider directly, subject to provider
  terms (docs/credentials.md). Platform quotas still apply.
- **Product-level key:** omit the customer header to configure a product-level credential.
  Customers can use it only if the product's model policy sets `credentialFallback: product`;
  a customer policy cannot enable it on its own.

## Operator checks

- `GET /v1/credentials` (with the product's key) lists status and hints only.
- `node dist/cli/admin.js credentials:reconcile` retries stuck provisioning and deletion. It is
  safe to run repeatedly and after a database restore.
- Never paste keys into tickets, chat or logs. Portkey's dashboard shows `masked_key` only;
  LiteLLM returns stored keys masked (`ab****yz`).
