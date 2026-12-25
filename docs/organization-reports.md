# Organization usage, cost and audit reports

Send the signed-in administrator session, `x-praetor-admin: 1` and the selected
`x-praetor-organization` on every GET, including continuations. An installation
role or a direct product grant alone cannot open these reports. Each request
checks live membership, active status, entitlement and permission. Product ownership
is filtered in PostgreSQL before aggregation, including the organization's
historically suspended products.

| GET under `/v1/admin/reports/`           | Permission        | Result                                                                                      |
| ---------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------- |
| `overview`, `usage`, `cost`, `breakdown` | `monitoring:read` | Identical snapshot of totals, comparison, funding and grouped metrics                       |
| `export`                                 | `monitoring:read` | Version 1 JSON of finished logical requests in chronological order                          |
| `audit`                                  | `audit:read`      | Organization actions and product events, newest first, without raw metadata or IP addresses |

For example, `overview?from=2026-03-01&to=2026-03-31&timeZone=America%2FNew_York&groupBy=payer`
compares March with the preceding 31 calendar days. Dates include both endpoints,
up to 366 days. The server uses local midnights in the selected IANA zone,
defaulting to UTC and month-to-date. Usage uses request start time and audit uses
event time. Filter by `productId`, optionally adding `customerId`. A product filter
excludes organization-only audit rows. Set `groupBy` to `product` (default),
`customer`, `provider`, `model`, `payer` or `credential`. Customer groups retain the
product ID. Credential mode identifies BYOK independently of who funded the usage.

Follow `nextCursor` as `cursor` with the same parameters and explicit dates until
null. `limit` is 1–500 (default 100). Only groups or events paginate. Totals repeat
for the entire period. Treat each page as a fresh read. Re-export a period to
catch late writes, deduplicating by organization and immutable request `eventId`.
A cursor grants no permissions.

Each logical request contributes one charge and one outcome to its final route.
Attempts and tokens include retries. Check `attemptsWithoutUsage` and
`incompleteRequests` before relying on measured units. Costs use millionths of
the recorded currency. Exported `costMicros` is a decimal string to preserve
integer precision. Totals separate currencies, count estimated charges and
preserve unknown pricing as null. The existing writer does not supply a price
for every event. The forecast uses recorded USD spend for the full organization
this month, including today, and is omitted when pricing is incomplete or mixed.
`lastUpdatedAt` reflects the latest completion recorded for the selected period.
The monthly budget is informational.

Version 1 exposes no adjustments (`corrections` is empty). The underlying
[asynchronous ledger](contracts/usage-ledger.md) can lose unflushed events on a
crash. An export cannot detect a wholly absent request. Reconcile against an
independent durable source before closing any billing period. These reports
alone do not support usage-based invoicing.
