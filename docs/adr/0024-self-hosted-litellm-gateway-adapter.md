# 0024 — Self-hosted LiteLLM proxy as a second gateway adapter

- **Status:** Proposed
- **Date:** 2026-12-11 (LiteLLM facts verified on this date against the source of release
  v1.113.2, commit `ef776b97d4c4ceca1b03216800cffe9f94bb18a3`)

## Context

Portkey (ADR 0005) is a managed service, and some deployments cannot use one or cannot reach it. The
platform needs a self-hosted gateway behind the same `GatewayAdapter` and `CredentialProvisioner` ports (ADR 0004)
without changing any public contract.

LiteLLM is an MIT-licensed, OpenAI-compatible proxy (files under `litellm/enterprise/` carry a
separate licence; none of the features below need it). Verified in its source:

- Chat completions, streaming with `stream_options.include_usage`, `response_format` JSON schema
  (translated for Anthropic, Gemini and Mistral) and embeddings, in the OpenAI format the Portkey
  adapter already speaks.
- `POST /credentials`, `PATCH /credentials/{name}`, `DELETE /credentials/{name}`: named provider
  credentials stored encrypted (`LITELLM_SALT_KEY`) in LiteLLM's own Postgres. Reads return a
  masked value (first two and last two characters). Marked "[BETA]" in the source.
- `POST /model/new`, `GET /model/info?litellm_model_id=`, `POST /model/delete`: database-stored
  deployments with a caller-chosen `model_info.id`. A deployment can reference a credential by
  `litellm_credential_name`, which is resolved on every call.
- Wildcard deployments: `model_name: "cred-<id>/*"` with `model: "openai/*"` routes
  `cred-<id>/gpt-4o-mini` to `openai/gpt-4o-mini`.
- Errors are OpenAI-shaped. The proxy's own authentication failures carry
  `error.type: "auth_error"`; provider errors keep their status and type.
- Router retries default to 2 and provider clients retry twice more unless set to 0.

Unlike Portkey, LiteLLM is not used as a managed service: it is infrastructure we run.

## Decision

1. **Add `src/gateway/litellm/`**, a `GatewayAdapter` and `CredentialProvisioner` selected with
   `AI_GATEWAY=litellm`. Portkey stays available and unchanged; nothing outside
   `src/gateway/` may import either adapter (lint boundary).
2. **Run the official LiteLLM image unmodified**, pinned by version and digest, with
   `docker/litellm/config.yaml` mounted. This project publishes no LiteLLM image. LiteLLM uses its
   own database and database user, which may be on the same PostgreSQL instance as the platform's
   database; neither user has access to the tables of the other. **Single instance**, so no
   Redis: database-stored models reach other instances only by a 30-second poll, which a single
   instance does not need.
3. **BYOK per credential:** a LiteLLM credential named `cred-<credentialId>` holds the key, and a
   database-stored wildcard deployment with id and model group `cred-<credentialId>` references
   it. The credential ID is the platform's opaque UUID, never a tenant name. Inference addresses
   `cred-<credentialId>/<model>`; the stored `gatewayReference` is `cred-<credentialId>`.
   Rotation patches the credential. Deprovisioning deletes the deployment, then the credential.
   Every step is idempotent, as in ADR 0005.
4. **Key hint:** whatever LiteLLM reports, which is the last two characters of its masked value.
5. **No gateway-side retries, fallbacks, caching, budgets or guardrails.** `num_retries: 0` in the
   router settings and `max_retries: 0` on every deployment the platform creates. Retries and
   fallbacks stay in the platform.
6. **No content at rest in LiteLLM:** prompts are not stored in spend logs, message logging is
   off and no logging callbacks are configured.
7. **Two LiteLLM keys for this platform:** an inference virtual key limited to the LLM API routes,
   and a provisioning key with proxy-admin rights (LiteLLM's model and credential management
   requires them). The master key is used only for setup.
8. **The LiteLLM service holds no provider keys of its own** (no `OPENAI_API_KEY` and similar in
   its environment): a request whose credential cannot be resolved must fail, not fall back to a
   shared key.

## Alternatives considered

- Wait for Portkey — leaves the platform without a working gateway.
- Send the customer key with each request (LiteLLM client-side credentials) — the key would have
  to live in our database, which ADR 0005 forbids.
- Key directly on the deployment (`litellm_params.api_key`) instead of a named credential — the
  model API never returns any part of the key, so there would be no hint, and rotation would
  replace the deployment.
- Publish our own LiteLLM image with the configuration inside — we would have to rebuild and
  redistribute third-party software for every update, to save one mounted file.
- Several LiteLLM instances with Redis — more infrastructure; not needed at current load.

## Consequences

- New infrastructure to patch, monitor and back up: one service and one database.
- Sharing a PostgreSQL instance is cheaper, but the two databases then share its capacity, outages
  and administrator.
- `docker/litellm/Dockerfile` adds only the configuration file to the official image. It remains for
  hosts that cannot mount a file, such as the example Render Blueprint. CI checks that every
  copy of the version and digest matches.
- The provisioning key is a proxy-admin key, broader than Portkey's scoped workspace key. It is
  held only by the platform and never leaves the server.
- Key hints are two characters with LiteLLM.
- Credential management is a beta API in LiteLLM: pin the version and re-verify on upgrade.
- Customer keys provisioned in Portkey cannot be moved (we never held them). Switching gateways
  needs keys to be entered again; at the time of this decision there are none.
- CI runs the BYOK lifecycle through a real LiteLLM proxy with a stub provider
  (`scripts/smoke/run.mjs`). Rotation under load and the exact `Retry-After` header name are not
  verified.

## Revisit when

- Load needs more than one LiteLLM instance (add Redis for instant model sync).
- LiteLLM changes or removes the credential or model management endpoints.
- Portkey becomes reachable and one gateway should be retired.
