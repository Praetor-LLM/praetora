# Provider or gateway outage

**Signals:** `ai.attempts{outcome="provider_transient"|"timeout"|"rate_limited"}` rising for one
provider or for all; fallbacks increasing; products report `ai_provider_transient`,
`ai_timeout` or `ai_rate_limited`.

## Confirm

1. Break `ai.attempts` down by `provider` and `model`. One provider means a provider outage; all
   providers means the gateway (Portkey or LiteLLM) or the network.
2. Check the provider's status page, and the gateway:
   - **Portkey:** its status page;
   - **LiteLLM:** the `praetor-litellm` service in Render (deploy status, restarts, CPU and memory,
     logs) and its database `praetor-litellm-db`. `GET /health/liveliness` on port 4000 answers
     while the proxy is up.
3. Pick a failing request ID from logs or `GET /v1/usage/requests`. Look up its attempts (ledger)
   and the gateway's log: in Portkey, filter by trace ID = request ID; with LiteLLM, the request
   ID is sent as `x-litellm-trace-id`, but message logging is off, so use the service logs around
   the attempt's timestamp.

## Mitigate

- Retries and policy fallbacks already run (docs/resilient-inference.md). If one provider is
  down for a long time, products (or the operator, with the product's key) can add a fallback
  for an unaffected provider in their model policy (`fallbackModels`), or temporarily switch
  `defaultModels`. Customers need a credential for that provider.
- Do **not** raise `AI_MAX_ATTEMPTS` during an outage: it multiplies load and spend.
- If the gateway itself is down there is no bypass by design: products never call providers
  directly. For LiteLLM, restart or redeploy `praetor-litellm` (it is stateless; credentials and
  models are in its database). Communicate the status to products.
- Rate limiting: provider limits are per customer key (BYOK). Ask affected customers to raise
  their provider limits; platform quotas can throttle noisy tenants (`PUT /v1/quotas`).

## Follow up

Record the incident window. Ledger rows keep per-attempt outcomes for the post-mortem.
