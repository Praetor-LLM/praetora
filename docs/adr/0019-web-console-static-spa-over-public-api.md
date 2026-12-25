# 0019 — Web console as a static SPA over the public API

- **Status:** Proposed. The operator area (decision 6) is replaced by ADR 0020. API-key sign-in and the
  demo (decisions 3 and 7) are replaced by ADR 0021: only console users sign in, and product consoles
  use their session. Hosting is decided in ADR 0034.
- **Date:** 2026-11-03

## Context

The platform had no user interface. Product teams, customer admins, developers, finance and
operators used `curl` and the operator CLI. A console should
cover every feature, role and workflow.

Constraints when this proposal was written, before ADRs 0020 and 0021:

- **Tenancy (ADR 0003, 0016).** The product tenant comes only from the platform API key. Customer,
  resource and actor headers are claims that the API validates. The platform has **no user
  identities or roles**: a key carries scopes.
- **Secrets.** Provider keys, Portkey keys and secret references never reach browsers. Platform API
  keys are server-to-server credentials today.
- **Operator actions** (products, customers, grants, API keys, reconciliation) were initially available only
  through the CLI (`src/cli/admin.ts`). The [admin API](../admin.md) now supports these operations.
- **Scope discipline.** No new runtime infrastructure without an ADR.

## Decision

1. **A static single-page app in `console/`.** It uses React 19, React Router (hash routing), Vite
   and TypeScript strict, in the same repository and lockfile. It is built and tested by
   `pnpm check`. The API does not change: the console calls the existing `/v1` routes.
   - The libraries are **dev dependencies**: they are bundled into static assets and never loaded by
     the API process. That keeps the production image unchanged.
   - Charts and icons are hand-written SVG. No fonts, scripts or styles come from CDNs.
2. **Same-origin calls, no CORS.** The console calls relative `/v1/*` and `/health/*` paths.
   - Locally, the Vite dev server proxies them to the API.
   - In deployment, the console must be served on the API's origin or behind a proxy that routes
     those paths to the API. The API's own image serves it (ADR 0034).
3. **Sign-in with a platform API key held only in memory.** The key lives in a private field of the
   HTTP client.
   - It is never written to localStorage, sessionStorage, cookies, URLs or logs, and is left out of
     `toJSON()`.
   - Requests use `credentials: 'omit'` and `cache: 'no-store'`.
   - Reload, tab close or "Lock" forgets it. A 401 ends the session.
   - Operators should issue **short-lived, narrowly scoped keys for console users** (`--expires-days`).
4. **Tenant context switcher.** Customer, resource and actor values are sent as the documented
   headers and verified with `GET /v1/context` before the switch takes effect. The console never
   treats them as proof.
5. **Roles are presentation only.**
   - The console names common scope bundles (product admin, customer admin, developer,
     finance & audit, read-only) and hides or disables navigation and actions without the scope.
   - The API remains the authority, and every page handles 403 and the error envelope.
6. **Operator area without an admin API.** Forms validate input with the CLI's rules and produce the
   exact `pnpm admin …` command to run. Platform health uses the public probes. No operator secret is
   entered in the browser. Live operator management needs an admin API and operator
   authentication (ADR 0020).
7. **Demo mode.** An in-browser fake of the `/v1` contract with generated sample data, so the console
   can be evaluated without a backend.
   - It applies the same gates: claims validated against the persona's allowances, scopes per route,
     and exact owner-scope filtering.
   - It never makes network calls and is clearly labelled.
8. **Rendering rules.** Platform data (prompts, output, chunks, audit metadata) is rendered as text.
   ESLint forbids `dangerouslySetInnerHTML` in `console/`. The build emits no inline scripts, so a
   strict CSP (`default-src 'self'`) is possible.

## Alternatives considered

- **Server-rendered UI inside the NestJS app.** This couples the UI to the API process and its
  release. It also needs session handling the platform does not have yet.
- **Backend-for-frontend with OIDC sessions now.** This is the right end state, but it needs
  user identities, a new credential class and an ADR of its own. That is too much to bundle with the
  first UI.
- **A separate repository or a pnpm workspace package.** A second lockfile or workspace adds CI and
  Docker complexity for one small static app. It can be split out later without code changes.
- **A component or chart library (MUI, Tailwind, Recharts).** These are heavier and harder to match
  to the intended design. The needed primitives are small.
- **Storing the key in sessionStorage for convenience.** Any XSS could read it, and it outlives the
  intent of "lock". Memory only.

## Consequences

- Every documented `/v1` feature has a screen. The operator role gets guided, validated CLI commands
  instead of raw command strings.
- **Residual risk:** a platform API key is pasted into a browser.
  - Mitigations: memory-only storage, no third-party code, no HTML injection, short-lived and scoped
    keys, and a strict CSP once deployed.
  - ADR 0021 removes this risk.
- `pnpm audit --prod` does not cover the console libraries because they are dev dependencies.
  Shipped assets include them, so CI should also audit them and `THIRD_PARTY_NOTICES.md` should list
  them.
- The console mirrors API contract types in `console/src/api/types.ts`. A contract change must update
  them. Tests cover the client and the demo contract, not drift against the server. A generated
  OpenAPI client is a possible follow-up.

## Revisit when

- An admin API or console identities exist: replace key sign-in and command builders.
- The console needs server-side rendering, SEO or many more screens: reconsider framework and
  packaging.
- A security review requires that platform API keys never enter browsers.
