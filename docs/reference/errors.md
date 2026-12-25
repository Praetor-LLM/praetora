# Errors

Every error from the API uses one JSON envelope and a stable, machine-readable `code`. Branch on
`code` (and the HTTP status), never on `message`.

## Envelope

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Request validation failed",
    "correlationId": "4a4bd4e9-6800-4bba-b9e2-ad9124494b0c",
    "details": [{ "path": "provider", "message": "Invalid option" }],
    "retryable": false,
    "retryAfterMs": 2000
  }
}
```

| Field           | Always | Description                                                                                                                                                                                                                   |
| --------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`          | Yes    | Stable error code (tables below)                                                                                                                                                                                              |
| `message`       | Yes    | Safe, human-readable text. It never contains submitted values or secrets                                                                                                                                                      |
| `correlationId` | Yes    | Same as the `x-request-id` response header. Quote it when reporting a problem                                                                                                                                                 |
| `details`       | No     | Per-field problems for validation errors: `path` and `message`                                                                                                                                                                |
| `retryable`     | No     | Present on AI and gateway errors: whether retrying can succeed                                                                                                                                                                |
| `retryAfterMs`  | No     | How long to wait before retrying. Also sent as the `Retry-After` header                                                                                                                                                       |
| `detail`        | No     | Safe specifics: `reason` (`client_timeout` when your own `timeoutMs` ran out, `provider_timeout` when the gateway or provider timed out) and `providerStatus` (the HTTP status the provider answered with; never its message) |

Unexpected failures return `500 internal_error` with a generic message; details go only to the
server logs.

## Retry guidance

- Retry when `retryable` is `true`, after `retryAfterMs` when present, with backoff.
- Retry `503` responses and network failures with backoff.
- Don't retry other `4xx` errors: fix the request, the policy or the credential first.
- Send an `idempotencyKey` on AI requests you might retry.

## Authentication and tenancy

| Code                    | Status | Meaning                                                                                 |
| ----------------------- | ------ | --------------------------------------------------------------------------------------- |
| `unauthenticated`       | 401    | The API key is missing, malformed, unknown, for another environment, revoked or expired |
| `validation_failed`     | 400    | A tenant header is malformed (the message names the header, never the value)            |
| `tenant_context_denied` | 403    | The product is inactive, or the customer or resource isn't allowed for this credential  |
| `insufficient_scope`    | 403    | The key (or console user) lacks the scope the route needs                               |
| `not_found`             | 404    | The record doesn't exist, or belongs to another tenant (deliberately indistinguishable) |

Authentication and tenancy messages are generic on purpose, so callers can't tell which check
failed or whether another tenant's data exists.

## Customers

| Code                     | Status | Meaning                                                                       |
| ------------------------ | ------ | ----------------------------------------------------------------------------- |
| `product_level_required` | 403    | `POST /v1/customers` was called with a customer or resource scope             |
| `customer_exists`        | 409    | A customer with this ID already exists in your product                        |
| `validation_failed`      | 400    | The ID is malformed, or the parent isn't an existing customer of your product |

## AI requests

Returned by `POST /v1/ai/invoke`, `POST /v1/ai/stream` (as JSON before the stream starts, or as
an `error` event after) and the retrieval endpoints that call models.

| Code                        | Status | Retryable | Meaning and what to do                                                                                          |
| --------------------------- | ------ | --------- | --------------------------------------------------------------------------------------------------------------- |
| `ai_validation`             | 400    | No        | Invalid request or input, unknown capability, unsupported model, bad prompt variables                           |
| `ai_policy_denied`          | 403    | No        | Missing scope, or the model isn't allowed by policy. A requested model is never swapped                         |
| `ai_invalid_credential`     | 422    | No        | The provider rejected the key. Ask the customer to update it                                                    |
| `ai_credential_unavailable` | 422    | No        | No active key for the model's provider. Ask the customer to connect one                                         |
| `ai_quota_exceeded`         | 429    | Yes       | A quota is used up (`Retry-After`: window reset) or too many requests run at once (1 s)                         |
| `ai_rate_limited`           | 429    | Yes       | The provider is throttling                                                                                      |
| `ai_duplicate_request`      | 409    | No        | The idempotency key was already used. The message has the original `requestId`                                  |
| `ai_timeout`                | 504    | Yes       | The deadline passed                                                                                             |
| `ai_provider_transient`     | 502    | Yes       | Temporary provider or network failure                                                                           |
| `ai_provider_permanent`     | 502    | No        | The provider rejected the request                                                                               |
| `ai_output_invalid`         | 502    | No        | The output didn't match the JSON schema; it is not returned                                                     |
| `ai_output_truncated`       | 502    | No        | Structured output was cut off by the output token cap. Raise `maxOutputTokens`; thinking tokens count toward it |
| `ai_redaction_unsupported`  | 422    | No        | The request cannot be redacted, or it is a web search or answer for a product that requires redaction           |
| `ai_redaction_failed`       | 503    | Yes       | PII redaction could not run, so nothing was sent to a provider                                                  |
| `ai_cancelled`              | 408    | No        | The caller disconnected or cancelled                                                                            |
| `ai_unknown`                | 500    | No        | Unclassified failure                                                                                            |

The platform has already retried and applied fallbacks before returning a retryable error.

The AI routes can also return `503 service_unavailable` with `retryable: true` and
`Retry-After: 1`: policy data is being updated, or the platform is briefly overloaded. Nothing was
sent to a provider; retry the same request.

## Credentials

| Code                             | Status | Meaning                                                                      |
| -------------------------------- | ------ | ---------------------------------------------------------------------------- |
| `credential_exists`              | 409    | The owner already has a credential for this provider; rotate it instead      |
| `credential_state_conflict`      | 409    | Another change to the credential happened at the same time; reload and retry |
| `credential_scope_not_supported` | 400    | Credentials belong to a product or customer, not a resource scope            |
| `gateway_unavailable`            | 503    | The gateway is down or throttling (`retryable: true`)                        |
| `credential_provisioning_failed` | 502    | The gateway rejected setup unexpectedly; contact the platform team           |

The `lastErrorCode` field on a credential uses its own safe codes, such as
`provider_rejected_key`. See [Credentials](../credentials.md#states).

## Prompts and model policy

| Code                               | Status | Meaning                                                        |
| ---------------------------------- | ------ | -------------------------------------------------------------- |
| `invalid_prompt`                   | 400    | The prompt version is invalid; see `details`                   |
| `prompt_state_conflict`            | 409    | The version's status doesn't allow this change                 |
| `prompt_scope_not_supported`       | 400    | Prompts belong to a product or customer, not a resource scope  |
| `invalid_model_policy`             | 400    | The policy is invalid or widens the parent's; see `details`    |
| `model_policy_scope_not_supported` | 400    | Policies belong to a product or customer, not a resource scope |

## Web

`/v1/web/*` return the AI request codes above, and:

| Code                                | Status | Meaning                                                                      |
| ----------------------------------- | ------ | ---------------------------------------------------------------------------- |
| `web_search_not_supported`          | 501    | The deployment's gateway has no web search                                   |
| `credential_provider_not_supported` | 422    | From `POST /v1/credentials`: the gateway cannot hold a key for this provider |

A page that cannot be read is not an error; see the [page outcomes](../guides/web.md#post-v1webfetch).

## Retrieval and jobs

| Code                     | Status | Meaning                                                            |
| ------------------------ | ------ | ------------------------------------------------------------------ |
| `payload_too_large`      | 413    | The body, document or job input is over its limit                  |
| `unsupported_media_type` | 415    | Only `text/plain` and `text/markdown` files are accepted           |
| `empty_document`         | 400    | The document has no text                                           |
| `version_conflict`       | 409    | This document version was already submitted with different content |
| `job_backlog_exceeded`   | 429    | The product has too many queued jobs; retry after `Retry-After`    |

A failed job reports a safe `errorCode` instead, such as `handler_error`, `lease_expired`,
`enqueue_rejected` or `context_rejected:<reason>`.

## Console and admin API

| Code                    | Status | Meaning                                                            |
| ----------------------- | ------ | ------------------------------------------------------------------ |
| `admin_unauthenticated` | 401    | No valid console session                                           |
| `invalid_credentials`   | 401    | Sign-in failed (it never says whether the username exists)         |
| `invalid_code`          | 401    | The authenticator or recovery code is wrong or already used        |
| `too_many_attempts`     | 429    | Sign-in is throttled or the account is locked                      |
| `sign_in_incomplete`    | 403    | Finish the password change or authenticator setup first            |
| `csrf_failed`           | 403    | The client header or anti-CSRF token is missing or wrong           |
| `step_up_required`      | 403    | Confirm with a fresh authenticator code, then retry                |
| `admin_forbidden`       | 403    | The user lacks the permission, or the change would escalate access |
| `product_access_denied` | 403    | The user has no access to this product console                     |

## Generic codes

Any other error uses the generic code for its status: `bad_request` (400), `forbidden` (403),
`method_not_allowed` (405), `conflict` (409), `unprocessable_entity` (422), `rate_limited` (429),
`service_unavailable` (503) or `internal_error` (500).
