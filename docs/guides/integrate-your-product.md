# Integrate your product

This guide shows how a product's backend should call Praetor LLM: where the key lives, which headers
to send, how to handle errors, and how to retry safely.

## The integration pattern

```mermaid
sequenceDiagram
    participant U as Your user's browser
    participant B as Your backend
    participant P as Praetor LLM
    U->>B: Request (your own session/auth)
    B->>B: Authenticate the user, map them to a customer
    B->>P: Call /v1 with API key + x-customer-tenant-id
    P-->>B: Result or error envelope
    B-->>U: Your response
```

- Your **backend** holds the API key and calls the platform. Your frontend never does.
- Your backend authenticates **its own users** and decides which customer (and resource) they
  act for. The platform validates that claim against the key.

## 1. Get an API key

A platform user issues a key for your product in the console (**Products › your product › API
keys › Issue key**). Ask for:

- only the [scopes](../reference/scopes-and-permissions.md) you need, such as `ai:invoke` and
  `credentials:manage`;
- an expiry, and a rotation plan;
- one key per service or environment, so you can revoke one without affecting the others.

Store it in your secret manager and load it as an environment variable, for example
`PRAETOR_API_KEY`.

### Create your customers

When a new organization signs up in your product, create its customer tenant from your backend
with a product-level key that has `customers:manage`:

```bash
curl -X POST "$PRAETOR_URL/v1/customers" \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "Content-Type: application/json" \
  -d '{"id": "globex"}'
```

`201` means it was created; `409 customer_exists` means it already exists, so the call is safe
to repeat. Use a stable ID from your own system. See [API reference](../reference/api.md#customers).

## 2. Send the right headers

| Header                             | Required   | Purpose                                                                |
| ---------------------------------- | ---------- | ---------------------------------------------------------------------- |
| `Authorization`                    | Yes        | `Bearer prt_…`                                                         |
| `Content-Type`                     | For bodies | `application/json`                                                     |
| `x-customer-tenant-id`             | No*        | The customer you act for. *Required if the key is limited to customers |
| `x-resource-type`, `x-resource-id` | No         | A resource scope, always sent together                                 |
| `x-actor-id`                       | No         | Your user's ID, recorded for attribution only                          |
| `x-request-id`                     | No         | Your correlation ID (≤128 chars of `A-Za-z0-9._:-`); echoed back       |

Every response includes `x-request-id`. Log it: it is the fastest way to find a request in the
platform's logs, ledger and audit trail.

## 3. Make a call

A minimal TypeScript client using the built-in `fetch`:

```ts
const BASE_URL = process.env.PRAETOR_URL ?? 'http://localhost:3000';
const API_KEY = process.env.PRAETOR_API_KEY!;

export class PraetorError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export async function praetor<T>(
  method: string,
  path: string,
  opts: { customerId?: string; actorId?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    signal: opts.signal,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      ...(opts.customerId && { 'x-customer-tenant-id': opts.customerId }),
      ...(opts.actorId && { 'x-actor-id': opts.actorId }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  if (res.status === 204) return undefined as T;
  const json = await res.json();
  if (!res.ok) {
    const e = json.error;
    throw new PraetorError(res.status, e.code, e.message, e.retryable ?? false, e.retryAfterMs);
  }
  return json as T;
}
```

Usage:

```ts
const result = await praetor<{ output: { type: 'text'; text: string } }>('POST', '/v1/ai/invoke', {
  customerId: account.customerId,
  actorId: user.id,
  body: {
    capability: 'text.generate',
    prompt: { name: 'summarize', version: 2, variables: { text: essay } },
    idempotencyKey: `summary-${essayId}-${revision}`,
  },
});
```

## 4. Handle errors

Every error uses one envelope:

```json
{
  "error": {
    "code": "ai_rate_limited",
    "message": "The provider is rate limiting requests; retry later",
    "retryable": true,
    "retryAfterMs": 2000,
    "correlationId": "…"
  }
}
```

Branch on `error.code`, not on `message`. The codes you'll most often handle:

| Code                                  | Status   | What to do                                                                   |
| ------------------------------------- | -------- | ---------------------------------------------------------------------------- |
| `ai_credential_unavailable`           | 422      | The customer has no usable provider key. Ask them to connect one             |
| `ai_invalid_credential`               | 422      | The provider rejected the customer's key. Ask them to update it              |
| `ai_policy_denied`                    | 403      | The model isn't allowed for this customer. Fix the request or the policy     |
| `ai_quota_exceeded`                   | 429      | A quota is used up, or too many requests run at once. Wait for `Retry-After` |
| `service_unavailable`                 | 503      | Policy is being updated or the platform is busy. Retry after `Retry-After`   |
| `ai_rate_limited`                     | 429      | The provider is throttling. Retry after `retryAfterMs`                       |
| `ai_timeout`, `ai_provider_transient` | 504, 502 | Temporary. Retry with backoff                                                |
| `ai_duplicate_request`                | 409      | This idempotency key was already used; don't run it again                    |
| `ai_output_invalid`                   | 502      | The model's output didn't match your JSON schema                             |

The full list is in the [error reference](../reference/errors.md).

## 5. Retry safely

The platform already retries each request against the provider (with bounded backoff and policy
fallbacks) before it answers you. Retry on your side only when:

- `retryable` is `true`, after `retryAfterMs` (or the `Retry-After` header) if present;
- the network failed before you got a response.

Always send an `idempotencyKey` when you might retry. A repeat with the same key never runs (or
bills) twice: it returns `409 ai_duplicate_request` with the original `requestId`, which you can
look up with `GET /v1/usage/requests/{id}`.

> [!NOTE]
> The platform doesn't store model output, so a duplicate can't replay it. Keep the output from
> the first successful response.

## 6. Set timeouts and cancel

- Pass `timeoutMs` in the request body to bound the whole request, retries included
  (up to the capability's maximum, 300 s for `text.generate`).
- If your user goes away, abort the HTTP call. The platform cancels the provider call and records
  the request as `ai_cancelled`.
- To show text as it is generated, call `POST /v1/ai/stream` instead
  ([Stream text](ai-invocation.md#stream-text)).

## 7. Verify your integration

```bash
curl -s https://praetor.example.com/v1/context \
  -H "Authorization: Bearer $PRAETOR_API_KEY" -H "x-customer-tenant-id: <customer>"
```

It returns the product, customer, resource scope and scopes the platform resolved. If something
looks wrong here, every other call will be wrong too.

## Checklist

- [ ] The API key is only in your backend's secret store.
- [ ] The key has only the scopes you need, and an expiry.
- [ ] You map each user to a customer in your backend and send `x-customer-tenant-id`.
- [ ] You log `x-request-id` for every call.
- [ ] You branch on `error.code` and handle the credential errors with a clear message to the
      customer.
- [ ] You send an `idempotencyKey` for anything you retry.

## Next steps

- [Bring your own key](byok-credentials.md): let customers connect their provider keys.
- [AI invocation](ai-invocation.md): every request option.
