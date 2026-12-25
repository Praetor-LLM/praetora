# Invalid or revoked credentials

**Signals:** products report `ai_invalid_credential` (422) or `ai_credential_unavailable`;
`credential.marked_invalid` audit events; `credentials.failures` metric; credentials stuck in
`provisioning`, `deleting` or `failed`.

## Customer key rejected by the provider (most common)

- Expected behaviour: no validation at creation. The first rejected call marks
  the credential `invalid` and returns 422 "update the provider key".
- **Action:** the product asks the customer for a new key and calls
  `POST /v1/credentials/{id}/rotate`, which returns the credential to `active`. Nothing for
  operators to do.
- If it happens right after a rotation, the platform already retried once within
  `AI_ROTATION_GRACE_MS`. Persistent failures mean the new key is bad.

## Platform gateway key problems

- **Signals:** many tenants fail at once with `ai_unknown` (a 401/403 raised by the gateway
  itself is ours, not theirs), or credential operations fail with `credential_provisioning_failed` (502).
- **Check (Portkey):**
  - has the inference or provisioning key expired or been revoked in Portkey?
  - were the key's scopes changed?
  - is `PORTKEY_WORKSPACE_ID` correct?
- **Check (LiteLLM):**
  - do `LITELLM_INFERENCE_API_KEY` and `LITELLM_PROVISIONING_API_KEY` still exist in the proxy
    (not deleted, not expired)?
  - is the provisioning key's user still `proxy_admin`, and is the inference key still allowed
    `llm_api_routes`?
  - does `LITELLM_BASE_URL` point at `praetor-litellm`?
  - if _every_ BYOK call starts failing right after a LiteLLM redeploy, was
    `LITELLM_SALT_KEY` changed? Restore the old value: stored keys cannot be decrypted without it.
- **Fix:** rotate the platform key (docs/operations/secrets-rotation.md).

## Stuck provisioning or deletion

```bash
node dist/cli/admin.js credentials:reconcile
```

This does three things, and is safe to repeat:

- marks interrupted `provisioning` rows `failed`;
- removes gateway resources for `deleting` rows, and for `failed` rows older than 24 hours;
- prints counts.

Products can retry a failed create by POSTing again (same ID, idempotent).

## Follow up

If one customer's key is invalid repeatedly, contact the product. Never ask for or handle the
key yourself.
