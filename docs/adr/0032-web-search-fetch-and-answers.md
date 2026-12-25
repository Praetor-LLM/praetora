# 0032: Web search, page fetching and web answers

- **Status:** Accepted
- **Date:** 2026-12-22
- **Relates to:** 0004, 0006, 0007, 0013, 0024, 0029

## Context

Products need current public information: finding pages, reading them, and answering from them with
sources. Models cannot do this reliably alone, and a product that builds its own fetcher has to
solve SSRF, robots.txt and parsing again.

## Decision

Three product-neutral capabilities under `/v1/web/`, with the scope `ai:invoke`: `web.search`,
`web.fetch` and `web.answer` (`src/capabilities/web/`).

**Search goes through the gateway.** A `SearchAdapter` port sits beside `GatewayAdapter`. The LiteLLM
adapter supports Brave and Tavily: each search key is one LiteLLM search tool named `cred-<id>`, so
the key is held by the gateway like a model key and never by the platform. Portkey reports search as
unsupported (`web_search_not_supported`, 501) because no equivalent API was verified. Search keys use
the existing credential lifecycle and the existing `credentialFallback` rule: the customer's own key
first, the product's only where the product allows it. The platform re-applies domain filters to the
results, because vendors treat them as hints.

**A product can share its search key alone.** The policy field `fallbackProviders` limits
`credentialFallback` to the listed providers, so sharing a Brave key does not also move customers' model
costs to the product. `null` keeps the earlier behaviour (every provider). Like the fallback itself it is
narrow-only (ADR 0016): the effective list is the product's intersected with the customer's.

**The platform fetches pages itself**, with `node:http(s)`. Safety is fixed in code, with no setting
that loosens it:

- http and https on ports 80 and 443, without credentials in the URL.
- The host is resolved once, every address must be public unicast, and the connection is pinned to
  those addresses, which defeats DNS rebinding. Every redirect (at most 5) is checked the same way.
- No cookies, credentials, referrer or proxy. The user agent names `PraetorBot`.
- robots.txt is honoured (RFC 9309). A missing file allows; a server error forbids.
- Logins, paywalls and bot checks are reported, never worked around.
- Limits on bytes (also after decompression), time, redirects, nesting and links. PDFs are parsed in a
  worker thread with a memory limit that is terminated at the deadline.

A page that cannot be read is an outcome in a 200 response, not an error.

**Answers use only fetched pages.** The most relevant passages go to `text.generate` inside elements
with a random name per request, described to the model as untrusted data. The model cites passage
numbers and the platform returns the passage as the quote, so a quote is always text from the page.

**Metering.** `InferenceEngine.metered()` runs these operations under the same quotas, concurrency
leases, live dispatch checks and ledger as a model call. The new nullable column
`ai_requests.unit_counts` holds counts only. `web.answer` writes one row per step, sharing the
correlation ID, and so counts as up to three requests toward request quotas.

**Privacy.** Queries, URLs, page text and answers are not logged or stored. There is no cache. When a
product requires PII redaction (ADR 0029), search is refused, because a query sent to a third party
cannot carry placeholders. Fetching stays available: the site receives only its own URL.

New dependencies: `htmlparser2` and its `domhandler` (HTML), `unpdf` (PDF text). All are MIT.

## Alternatives

- **A vendor's fetch or answer API.** Less code, but no control over robots.txt, outcomes or links, and
  every page read would go to a third party.
- **Models' built-in web search.** Differs per provider, and gives no domain filter or page text that
  works across all of them.
- **A headless browser.** Needed for pages built by JavaScript, but it is new infrastructure with a much
  larger attack surface. Such pages return `needs_javascript` for now.

## Consequences

- The API process makes outbound requests to arbitrary public hosts. Where the network allows it, also
  block private ranges at the egress firewall.
- HTML is parsed on the main thread. Work is bounded by the page size limit, but a page near the 5 MB
  default can hold the event loop for about a second.
- An instruction hidden in a page can still influence an answer. Delimiting reduces that risk and does
  not remove it, so products should not act on an answer without a check.
- Outcome detection for logins, paywalls and challenges is heuristic.

## Open questions

- Nothing here has run against a live search vendor or a live LiteLLM search tool. The request shapes
  come from LiteLLM v1.113.2 source, read on 2026-12-22.
- Brave's full country and language lists could not be read. The adapter sends a short list and reports
  other codes in `ignoredOptions`. The limit of 400 characters and 50 words comes from a secondary source.
- Whether a rejected Brave or Tavily key reaches the platform as an authentication error through
  LiteLLM. If not, it appears as `ai_provider_permanent` and the credential is not marked invalid.
- Each vendor's terms on storing results. The platform stores none; products must check their own use.
