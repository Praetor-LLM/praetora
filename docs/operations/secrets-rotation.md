# Secrets rotation

No secret is ever written to the repository, logs, tickets or chat. Rotate on the schedule below,
or immediately on suspected exposure.

| Secret                        | Where                                         | Schedule                                     | How                                                                                                                                                                                          |
| ----------------------------- | --------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Portkey inference key         | Render env `PORTKEY_INFERENCE_API_KEY`        | 90 days                                      | Create a new workspace key with the same scope → set the Render secret on API and worker → redeploy → revoke the old key in Portkey                                                          |
| Portkey provisioning key      | `PORTKEY_PROVISIONING_API_KEY`                | 90 days                                      | Same as above; no credential operations should be in progress                                                                                                                                |
| LiteLLM inference key         | `LITELLM_INFERENCE_API_KEY`                   | 90 days                                      | From a Shell on `praetor-litellm`, generate a new key exactly as in docs/litellm-adapter.md → set the Render secret on API and worker → redeploy → delete the old key (`POST /key/delete`)   |
| LiteLLM provisioning key      | `LITELLM_PROVISIONING_API_KEY`                | 90 days                                      | Same, with a new proxy-admin user (`/user/new`); no credential operations should be in progress. Then delete the old user's key                                                              |
| LiteLLM master key            | `praetor-litellm` env `LITELLM_MASTER_KEY`    | 180 days or staff change                     | Set a new value → redeploy `praetor-litellm`. The platform's keys are unaffected                                                                                                             |
| LiteLLM salt key              | `praetor-litellm` env `LITELLM_SALT_KEY`      | **Never**                                    | It decrypts every stored provider key: changing it breaks all BYOK credentials. If it leaks together with the LiteLLM database, treat stored provider keys as exposed: customers rotate them |
| Database runtime password     | `DATABASE_URL` (`praetor_app`)                | 180 days or staff change                     | `ALTER ROLE praetor_app PASSWORD '…'` → update the Render secret on API and worker → redeploy                                                                                                |
| Database owner password       | Render-managed                                | Per Render                                   | Rotate in Render; the Blueprint wires it to `MIGRATION_DATABASE_URL`                                                                                                                         |
| OTLP exporter headers         | `OTEL_EXPORTER_OTLP_HEADERS`                  | Per backend policy                           | Issue a new token → update → redeploy → revoke the old one                                                                                                                                   |
| Platform API keys (products)  | Products' secret stores; hash in our database | Product policy (issue with `--expires-days`) | `key:issue` a new key → product switches → `key:revoke` the old one (immediate)                                                                                                              |
| Customer provider keys (BYOK) | Portkey integrations or LiteLLM credentials   | Customer policy                              | Product calls `POST /v1/credentials/{id}/rotate`; the gateway reference stays stable. In-flight requests get one grace retry (`AI_ROTATION_GRACE_MS`)                                        |

## On suspected exposure

1. Revoke first (Portkey or LiteLLM key, `key:revoke`, or database role password). Availability comes
   second.
2. Issue a replacement and redeploy.
3. Check audit events (`GET /v1/audit-events`) and the usage ledger for use in the exposure
   window.
4. Follow docs/runbooks/suspected-cross-tenant-exposure.md if tenant data could be involved.
