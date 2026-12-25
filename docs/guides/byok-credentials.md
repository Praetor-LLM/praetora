# Bring your own key (BYOK)

Let a customer connect their own AI provider key, so their usage runs on (and is billed to) their
own provider account. The key goes to the AI gateway once; the platform never stores, logs or
returns it.

**Supported providers:** `openai`, `anthropic`, `google`, `mistral`. For [web search](web.md): `brave`,
`tavily` (LiteLLM gateway only; they take no `defaultModel`).

**Scopes:** `credentials:read` to list and view, `credentials:manage` to change.

## How it works

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Customer admin
    participant B as Your backend
    participant P as Praetor LLM
    participant G as Gateway (Portkey or LiteLLM)
    Admin->>B: Settings › AI keys: openai, sk-…
    B->>P: POST /v1/credentials (x-customer-tenant-id)
    P->>P: Validate tenant, record credential (no key)
    P->>G: Store the key (Portkey: integration + provider; LiteLLM: credential + model)
    G-->>P: Masked key
    P-->>B: 201 status active, keyHint "1111"
    B-->>Admin: "OpenAI connected, ending 1111"
```

1. The customer's admin enters the key **in your product's UI**.
2. Your backend forwards it to the platform for that customer.
3. The platform provisions it in the gateway and returns only safe metadata.

From then on, AI requests for that customer use their key automatically.

## Connect a key

```bash
curl -s -X POST https://praetor.example.com/v1/credentials \
  -H "Authorization: Bearer $PRAETOR_API_KEY" \
  -H "x-customer-tenant-id: globex" \
  -H "Content-Type: application/json" \
  -d '{"provider":"openai","apiKey":"sk-…","defaultModel":"openai/gpt-4o-mini"}'
```

```json
{
  "id": "43aebd25-66ba-444e-b1d5-6982785541a5",
  "provider": "openai",
  "mode": "customer_byok",
  "status": "active",
  "keyHint": "0000",
  "defaultModel": "openai/gpt-4o-mini",
  "customerTenantId": "globex",
  "lastErrorCode": null,
  "createdAt": "2026-12-10T16:22:33.478Z",
  "updatedAt": "2026-12-10T16:22:33.481Z",
  "rotatedAt": null
}
```

- **Who owns it:** the customer in `x-customer-tenant-id`. Without the header, the credential
  belongs to the product (a product-level key).
- **One per provider:** each owner has at most one credential per provider. Creating a second
  returns `409 credential_exists`; rotate instead.
- **Key hint:** the last characters the gateway reveals: four with Portkey, two with LiteLLM. Show
  it as-is; don't assume a length.
- **No test call:** the key isn't checked on save. If it's wrong, the first AI request fails with
  `ai_invalid_credential` and the credential becomes `invalid`.

> [!IMPORTANT]
> Send provider keys only over TLS, from your backend. Don't log the request body on your side
> either.

## Manage credentials

| Action  | Request                             | Notes                                          |
| ------- | ----------------------------------- | ---------------------------------------------- |
| List    | `GET /v1/credentials`               | Credentials in the caller's exact scope        |
| View    | `GET /v1/credentials/{id}`          |                                                |
| Rotate  | `POST /v1/credentials/{id}/rotate`  | Body `{"apiKey":"…"}`. Routes don't change     |
| Disable | `POST /v1/credentials/{id}/disable` | Stops use without deleting                     |
| Enable  | `POST /v1/credentials/{id}/enable`  |                                                |
| Delete  | `DELETE /v1/credentials/{id}`       | Removes it from the gateway, then the platform |

## Credential states

| Status         | Usable | What it means and what to do                                |
| -------------- | ------ | ----------------------------------------------------------- |
| `active`       | Yes    | Ready                                                       |
| `provisioning` | No     | Being set up in the gateway                                 |
| `disabled`     | No     | Turned off. Enable it, or rotate it                         |
| `invalid`      | No     | The provider rejected the key. Rotate it with a working key |
| `failed`       | No     | Setup failed (see `lastErrorCode`). `POST` again to retry   |
| `deleting`     | No     | Being removed. `DELETE` again to finish                     |

## Which key does a request use?

For a request from customer `globex` with a model from `openai`:

1. `globex`'s own active `openai` credential;
2. otherwise the **product's** `openai` credential, only if the product's model policy sets
   `credentialFallback: "product"` and `globex` hasn't opted out;
3. otherwise the request fails with `422 ai_credential_unavailable`.

Another customer's key, including a parent's or a child's, is never used. See
[Model policy](model-policy.md).

## Who pays

With BYOK, the provider bills the key owner's account directly. The platform records a payer for
every request (`provider_direct` by default) so your product can sponsor or re-bill usage if it
wants. See [Usage, quotas and billing](usage-quotas-billing.md).

> [!NOTE]
> Check each provider's terms on using keys through a third-party gateway.

## From the web console

Platform users with access to a product can manage the same credentials in its product console:
open the product, switch to the customer with the chip in the top bar, then go to
**Credentials › Add credential**. The audit log records the change as `user:<username>`.

## Learn more

- [Credential lifecycle internals](../credentials.md): failures, reconciliation and audit events
- [Gateway and BYOK operations](../operations/gateway-and-byok.md)
