# Web console

A dark, modern web UI for running the platform and working inside each product (ADR 0019, 0020,
0021). The source is in `console/`, a static single-page app that calls the API on the same
origin.

## Run it

Follow the [local walkthrough](local-walkthrough.md) to initialize PostgreSQL,
create the first administrator and start the API and worker. From a separate
terminal at the repository root run `pnpm console:dev`. Open the URL printed by
Vite, normally http://localhost:5173. Sign in with the temporary password, choose
a new password, enroll an authenticator and save your recovery codes.

In the container image, the API serves the built console at `/` on its own address (ADR 0034). From
source, `pnpm console:build` followed by `pnpm start` does the same.

Vite proxies `/v1` and `/health` to the API. If your API uses a different address,
set `CONSOLE_API_ORIGIN` in the shell running Vite. The [Docs](README.md) page
uses this repository's Markdown files. Rebuild with `pnpm console:build` to include
edits in the static bundle under `console/dist`.

## Who signs in

Only **users**: the owner created with the CLI, and the users created on the Users page. Platform
API keys are for products calling the API. The console never accepts them.

| Role     | Platform pages                                              | Product consoles                                   |
| -------- | ----------------------------------------------------------- | -------------------------------------------------- |
| owner    | everything, including managing users                        | every product, full access                         |
| admin    | everything except managing users                            | every product, full access                         |
| operator | products, customers, keys, grants, operations, monitoring   | every product, read-only                           |
| viewer   | read-only: products, keys, grants, users, monitoring, audit | every product, read-only                           |
| member   | Home, Docs and My security only                             | organization memberships and direct product grants |
| custom   | any subset of the 13 permissions (docs/admin.md)            | from `consoles:*` permissions and grants           |

Per-product grants (Users › Product access) give a user a product with:

- read-only, developer, full or custom scopes;
- optionally, only some of its customers.

## Screens

**Platform**

| Screen              | What it does                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| Home                | Your product consoles (with your access in each), plus platform monitoring with `monitoring:read` |
| Products            | Products and, per product: customers, API keys (shown once), grants, usage, audit; open console   |
| Users               | Accounts, roles, one-time passwords, disable, resets, unlock, sessions, product access            |
| Audit trail         | Every sign-in and user action, including tenant changes                                           |
| Health & operations | Health probes and credential reconciliation                                                       |
| Runbooks            | Incident and operations guides                                                                    |
| Docs                | This documentation (`docs/`), bundled into the console at build time                              |
| My security         | Password, two-step verification and recovery codes, active sessions                               |

**Product console** (`/p/<product>/…`)

| Screen          | API                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview        | usage, quotas, requests, credentials, jobs, audit                                              | Each widget shows a notice when your access lacks the read scope                                                                                                                                                                                                                                                                                                                                                                                |
| AI Playground   | `/v1/capabilities`, `/v1/models`, `POST /v1/playground/invoke` and `/stream`, `POST /v1/web/*` | Same engine as `POST /v1/ai/invoke` and `/stream`; messages with image and PDF attachments, or a pinned prompt; reasoning effort; structured output; personal data flag; PII redaction options; streaming; idempotency key; attempts, finish reason and redaction counts. `web.search`, `web.fetch` and `web.answer` have their own forms and results (`WebPlayground.tsx`); web content is shown as text and only http(s) addresses are linked |
| Prompts         | `/v1/prompts/**`                                                                               | Library, versions, authoring with placeholder checks, activate, retire                                                                                                                                                                                                                                                                                                                                                                          |
| Knowledge       | `/v1/retrieval/**`                                                                             | Ingest text or .txt/.md, document status, search, answers with citations                                                                                                                                                                                                                                                                                                                                                                        |
| Jobs            | `/v1/jobs/**`                                                                                  | Status, attempts, safe result, cancel                                                                                                                                                                                                                                                                                                                                                                                                           |
| Models & policy | `/v1/models`, `/v1/model-policy`, `/v1/capabilities`                                           | Catalog with input types, reasoning and rejected parameters; own and effective policy; policy editor; data protection tab: personal data mode and the PII redaction policy (product level only; customers see them read-only)                                                                                                                                                                                                                   |
| Credentials     | `/v1/credentials/**`                                                                           | Add, rotate, disable, enable, delete provider keys (password fields); attest or revoke zero data retention, behind an explicit statement                                                                                                                                                                                                                                                                                                        |
| Usage           | `/v1/usage/**`                                                                                 | Summary with grouping, request ledger with attempts, personal data flag, redaction counts by type and web usage                                                                                                                                                                                                                                                                                                                                 |
| Quotas          | `/v1/quotas/**`                                                                                | Consumption and limits                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Billing policy  | `/v1/billing-policy`                                                                           | Who pays, with inheritance explained                                                                                                                                                                                                                                                                                                                                                                                                            |
| Audit log       | `/v1/audit-events`                                                                             | The product's own trail; your actions appear as `user:<username>`                                                                                                                                                                                                                                                                                                                                                                               |
| My access       | `GET /v1/context`                                                                              | Where you are working and your scopes in this product                                                                                                                                                                                                                                                                                                                                                                                           |

The sidebar's product switcher lists the consoles you can open. Inside a product, the customer
chip in the top bar switches to a customer (or resource scope); the platform checks it against
your access.

## Security model

- **Sign-in** (docs/admin.md): password plus authenticator, throttling and lockout.
  - The session lives in an HttpOnly, SameSite=Strict cookie the console cannot read.
  - Every request carries the client header; changes also carry the anti-CSRF token.
  - Sensitive actions prompt for a fresh authenticator code, then retry.
- **Product consoles** (ADR 0021) call tenant routes with the session and `x-praetor-product`,
  never an Authorization header.
  - The platform resolves your access, validates customer claims and records your actions as
    `user:<username>`.
  - Without access: 403 `product_access_denied`.
- **No secrets in the browser.**
  - The console never holds an API key.
  - Provider keys are typed once into password fields and cleared after submit.
  - New API keys and one-time passwords are shown once.
- **No HTML injection.** Platform data is rendered as text, and ESLint forbids
  `dangerouslySetInnerHTML` in `console/`.
- **Self-contained assets.** No third-party scripts, fonts or CDNs. The API serves the console with a
  Content Security Policy that allows only its own origin.
- **Storage.** The only thing the console stores is the theme choice, in localStorage.

## Design system

Tokens live in `console/src/styles.css`.

- **Themes:** dark is the default, with near-black surfaces and a lime accent (`--accent`). The
  light theme redefines the same tokens.
- **Components:** `console/src/ui/primitives.tsx`.
- **Charts:** dependency-free SVG in `console/src/ui/charts.tsx`.
- **QR codes:** for authenticator setup, rendered in the page (`ui/QrCode.tsx`).

## Tests

```bash
pnpm vitest run --project console     # also part of pnpm test, test:all and pnpm check
```

The tests cover:

- the console transport (`api/client.test.ts`): product header, CSRF, no Authorization, no
  claimed actor;
- user sign-in, step-up, permission-based navigation and product consoles (`admin.test.tsx`);
- every product console page (`App.test.tsx`), against an in-memory tenant API fake
  (`console/src/test/demo-api.ts`).
