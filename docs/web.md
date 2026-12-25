# Web capabilities

How `web.search`, `web.fetch` and `web.answer` work inside the platform
([ADR 0032](adr/0032-web-search-fetch-and-answers.md)). For requests, options and outcomes see the
[user guide](guides/web.md). Code: `src/capabilities/web/`.

## Flow

```text
POST /v1/web/search ─▶ pick credential ─▶ metered(web.search) ─▶ SearchAdapter ─▶ filter results
POST /v1/web/fetch  ─▶ metered(web.fetch) ─▶ PageFetcher ─▶ one outcome per page
POST /v1/web/answer ─▶ search ─▶ fetch ─▶ select passages ─▶ AiService.invoke(text.generate) ─▶ citations
```

The routes run in the control plane, so product API keys and console users with `ai:invoke` both reach
them. The console Playground calls the same routes as products do; there is no playground copy.

## Code map

| File                                            | Responsibility                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `web.controller.ts`                             | Request schemas and limits. `FetchBodyPipe` applies `WEB_FETCH_MAX_PAGES`                        |
| `web.service.ts`                                | The three operations, credential choice, result filtering and the answer prompt                  |
| `page-fetcher.ts`                               | Batching by host, redirects, robots.txt, content types and outcomes                              |
| `page-transport.ts`                             | One GET: name resolution, pinned connection, size limit, decompression                           |
| `address-policy.ts`                             | Which URLs and IP addresses may be fetched                                                       |
| `robots.ts`                                     | robots.txt parsing and matching (RFC 9309)                                                       |
| `html-text.ts`, `pdf-text.ts`                   | Text, title and links. PDFs are parsed in a worker thread                                        |
| `passages.ts`                                   | Splits pages into quotable passages and ranks them by the question's words                       |
| `domains.ts`, `well-formed.ts`                  | Domain filters; removing broken Unicode                                                          |
| `src/gateway/search-adapter.ts`                 | The provider-neutral `SearchAdapter` port and its unsupported implementation                     |
| `src/gateway/litellm/litellm-search-adapter.ts` | Brave and Tavily through LiteLLM search tools ([LiteLLM adapter](litellm-adapter.md#web-search)) |
| `console/src/pages/WebPlayground.tsx`           | The Playground's forms and results for the three capabilities                                    |

## Choosing the search credential

`searchCredential()` reads the caller's compiled snapshot, which already applied `credentialFallback` and
`fallbackProviders` ([Model policy](model-policy.md)). It prefers the customer's own key, then the
product's, then the order of `SEARCH_PROVIDERS`. A `provider` in the request narrows the choice and never
widens it.

## Fetching safely

- `fetchOnce()` resolves the name once, requires every address to be public, and connects only to those
  addresses. `follow()` repeats every check for each redirect.
- Production always binds `PUBLIC_NETWORK`. No setting loosens it. Tests replace the `PAGE_NETWORK` token
  to reach a local server (`test/support/web-stub-server.ts`).
- Pages of one host are read one after another, and up to five hosts in parallel. robots.txt is
  kept for one request only, so nothing is shared between customers.
- `TransportError` carries a kind, never the URL or what the server sent.
- Limits set in code: 5 redirects, 500 links, 2,000 levels of HTML nesting, 300 PDF pages, and 2 PDF
  workers at a time. Limits set by configuration: `WEB_FETCH_*` ([Configuration](operations/configuration.md)).

## Answers

Pages are split on paragraphs into passages of up to 1,200 characters. The 24 most relevant go to
`text.generate`, each inside an element whose name is random per request. The model cites passage
numbers and the platform returns the passage as the quote. Passages the model did not cite are left out.

A page reached through a redirect is dropped when its final address falls outside the domain filters.

## Metering

`AiService.metered()` runs an operation under the same quotas, concurrency lease, live key checks and
ledger as a model call ([Resilient inference](resilient-inference.md), [Usage ledger](usage-ledger.md)).
`run.count()` adds to `ai_requests.unit_counts`: `searches` and `results`, or `pages` and `pages_ok`.
Counts only, never a query or URL. `web.answer` writes up to three rows sharing a correlation ID.

The `web.pages` metric counts pages by outcome ([Observability](observability.md)).

## Changing it

- **A new outcome:** add it to `PageOutcome` and to the table in the [user guide](guides/web.md).
  Clients must already treat unknown outcomes as "not read", and the console shows any code as is.
- **A new search provider:** add it to `SEARCH_PROVIDERS` and the LiteLLM search adapter, to
  `BYOK_PROVIDERS` and `SEARCH_PROVIDERS` in `console/src/api/types.ts`, and to the guides. Verify its
  parameters against the vendor's documentation first.
- **Tests:** `src/capabilities/web/*.spec.ts` for parsing and address rules, `test/web.e2e-spec.ts` for
  the endpoints, tenancy and SSRF, `console/src/web-playground.test.tsx` for the Playground.
