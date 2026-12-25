# 0034 — Serve the web console from the API image

- **Status:** Accepted (answers the hosting question in 0019; refines 0002, 0012)
- **Date:** 2026-12-25

## Context

The console is a static single-page app that must share the API's origin: it uses relative `/v1`
paths, and its session cookie is `SameSite=Strict` and host-only (ADR 0019, 0020). ADR 0019 left
hosting open, so every operator had to build it and set up a proxy before they could sign in.

## Decision

1. **The main image contains the built console, and the API process (`dist/main.js`) serves it** at
   `/`. The worker and the separate data plane do not. When `console/dist` does not exist, the API
   runs without it.
2. **Exact paths only.** Files are read into memory at startup and served by exact path, so a request
   never reaches the filesystem. The console uses hash routing, so there is no catch-all page:
   `/v1/*`, `/health/*` and the 404 error envelope are unchanged.
3. **Strict headers.** Console responses carry a Content Security Policy that allows only the same
   origin, with no inline scripts or styles, plus the headers every response has. Files with a
   content hash in their name are cached for a year; everything else is revalidated.
4. **Licence notices ship with it**: `/LICENSE.txt` and `/THIRD_PARTY_NOTICES.md`.
5. **No sign-in requirement for the files.** They hold no data or secrets; every API call is
   authenticated as before.

## Alternatives considered

- `@fastify/static` — a new runtime dependency that maps URLs to a directory, for a small fixed
  set of files.
- A separate web server image — another service to run, and a proxy to configure, for one origin.
- A CDN or another origin — needs CORS and weaker cookies.

## Consequences

- One image and one address give a working console.
- The console and API versions always match.
- The image grows by about 2 MB, and the API holds the files in memory.
- Responses are not compressed. A proxy in front can do that.
- Embedding hosts (ADR 0033) are unaffected: only `dist/main.js` serves the console.

## Revisit when

- The console needs server-side rendering or a release cycle of its own.
- Operators need an API process that does not serve the console.
