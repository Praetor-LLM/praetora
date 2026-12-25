# 0031 — Live organization governance

Accepted for implementation. Refines ADRs 0023 and 0030.

## Decision

Use PostgreSQL as the durable source of organization policy. An installation operator can update policy
through the installation API. A remote provider never runs inside the inference engine.
Setting `entitled` to false blocks selected administration, console delegation, machine access
and worker rehydration. Product reports retain their verified scope. Installation reports
remain installation-only. Holds apply to the next authorization or dispatch.

Compile owner and revision into both v2 documents. Narrow models and fallbacks against the
organization allowlist. Check the owner, revision, entitlement, funding, product holds and
key validity synchronously before each new provider attempt. Deny during outages. Already
dispatched calls and streams may complete with ordinary usage metering. A new retry needs
fresh admission. The asynchronous usage writer retains its existing crash window.

Only installation console managers can write payer policy. New organizations have
platform funding disabled. Explicit enablement permits the operator to assign platform costs.
The built-in `default` organization enables platform funding.

## Trade-offs

A database round trip per attempt pays for immediate revocation despite lost notifications.
Measure latency before production rollout. A daily limit counts logical admissions across
products in UTC using an atomic conditional increment. Retries of the same execution do not
consume another slot. Enabling a cap starts counting at enablement. A crash after admission
consumes the slot. This is a request limit.
