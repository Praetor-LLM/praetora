# Web search, page fetching and answers

Find public web pages, read them as clean text, and answer questions from them with quoted sources.

| You want                                    | Use                   | Needs a search key | Who is billed                                                |
| ------------------------------------------- | --------------------- | ------------------ | ------------------------------------------------------------ |
| Pages about a topic                         | `POST /v1/web/search` | Yes                | The search key's owner, by the search vendor                 |
| The content of pages whose address you know | `POST /v1/web/fetch`  | No                 | Nobody: the platform reads the page itself                   |
| An answer to a question, with its sources   | `POST /v1/web/answer` | Yes                | The search key's owner, and the model key's owner for tokens |

**Scope:** `ai:invoke`. The endpoints take the usual tenant headers and errors
([Integrate your product](integrate-your-product.md)).

## Try it in the console

Open a product console, go to **AI Playground** and choose `web.search`, `web.fetch` or `web.answer`. You
can set every option, copy the request body into your own code, and see the results, the reason a page
could not be read, or an answer with its quotes. The Playground uses the customer chosen in the top bar,
so it also shows whether that customer has a search key. Runs count toward usage and quotas.

If only `web.fetch` is listed, the deployment uses Portkey, which has no web search.

## Set up search

`web.search` and `web.answer` need a search key: Brave (`brave`) or Tavily (`tavily`). Add it like a
model key:

```bash
curl -X POST "$BASE_URL/v1/credentials" -H "Authorization: Bearer $API_KEY" \
  -H "X-Customer-Tenant-Id: acme" -H "Content-Type: application/json" \
  -d '{"provider": "brave", "apiKey": "<search key>"}'
```

You can also add it in the console under **Credentials**.

Without the customer header the key belongs to your product. Customers can use it only when your
[model policy](model-policy.md) sets `credentialFallback` to `product`. Add
`"fallbackProviders": ["brave"]` to share the search key without sharing your model keys. Search requires the
LiteLLM gateway; with Portkey the endpoints answer 501 `web_search_not_supported`. `web.fetch` needs no
key and works with either.

## `POST /v1/web/search`

```bash
curl -X POST "$BASE_URL/v1/web/search" -H "Authorization: Bearer $API_KEY" \
  -H "X-Customer-Tenant-Id: acme" -H "Content-Type: application/json" \
  -d '{"query": "standard desk warranty period", "includeDomains": ["example.com"]}'
```

| Field                              | Default  | Notes                                                    |
| ---------------------------------- | -------- | -------------------------------------------------------- |
| `query`                            | required | 1–400 characters                                         |
| `maxResults`                       | 10       | 1–20                                                     |
| `includeDomains`, `excludeDomains` | none     | Up to 20 each. A domain also matches its subdomains      |
| `language`                         | none     | ISO 639-1, such as `en`                                  |
| `region`                           | none     | ISO 3166-1 alpha-2, such as `GB`                         |
| `freshness`                        | none     | `day`, `week`, `month` or `year`                         |
| `provider`                         | none     | `brave` or `tavily`; otherwise the first key you may use |

```json
{
  "provider": "brave",
  "results": [{ "url": "https://www.example.com/desk", "title": "Oak desk", "snippet": "…", "publishedDate": null }],
  "ignoredOptions": []
}
```

`ignoredOptions` lists `language` or `region` when the provider could not apply it. Tavily applies
neither. Domain filters are always enforced, so filtered searches can return fewer results than asked.
Brave accepts 50 words and 400 characters including the listed domains; longer requests get
`ai_validation`.

## `POST /v1/web/fetch`

```bash
curl -X POST "$BASE_URL/v1/web/fetch" -H "Authorization: Bearer $API_KEY" \
  -H "X-Customer-Tenant-Id: acme" -H "Content-Type: application/json" \
  -d '{"urls": ["https://www.example.com/desk"]}'
```

| Field          | Default    | Notes                                                               |
| -------------- | ---------- | ------------------------------------------------------------------- |
| `urls`         | required   | http(s) on ports 80 and 443. At most `WEB_FETCH_MAX_PAGES` (5)      |
| `format`       | `markdown` | or `text`                                                           |
| `includeLinks` | `true`     | Up to 500 links of the whole page, navigation included              |
| `maxTextChars` | 100000     | 1000–500000. Longer text is cut and `truncated` is `true`           |
| `timeoutMs`    | 45000      | For the whole request. Pages of one site are read one after another |

Pages come back in request order:

```json
{
  "pages": [
    {
      "url": "http://example.com/desk",
      "outcome": "ok",
      "finalUrl": "https://www.example.com/desk",
      "httpStatus": 200,
      "contentType": "text/html",
      "fetchedAt": "2026-12-22T10:00:00.000Z",
      "title": "Oak desk",
      "text": "# Oak desk\n\n…",
      "truncated": false,
      "sha256": "…",
      "links": [{ "url": "https://www.example.com/prices", "text": "Prices" }],
      "linksTruncated": false
    }
  ]
}
```

HTML, PDF, plain text, Markdown, CSV, XML and JSON are supported. `sha256` covers the page as served, so
it changes when anything on the page does, including a timestamp.

A page that cannot be read is still a 200 response. Its `outcome` says why, and `text` is `null`:

| Outcome               | Meaning                                                                                |
| --------------------- | -------------------------------------------------------------------------------------- |
| `ok`                  | Read                                                                                   |
| `blocked_url`         | The URL or a redirect target is not http(s) on port 80/443, or not at a public address |
| `robots_disallowed`   | The site's robots.txt forbids it                                                       |
| `robots_unavailable`  | robots.txt answered with a server error, which counts as forbidden                     |
| `login_required`      | A login or paywall                                                                     |
| `challenge_page`      | A CAPTCHA or bot check                                                                 |
| `access_denied`       | 403 without a recognised reason                                                        |
| `not_found`           | 404 or 410                                                                             |
| `rate_limited`        | 429. Try again later                                                                   |
| `http_error`          | Another error status; see `httpStatus`                                                 |
| `unreachable`         | DNS, connection or TLS failure                                                         |
| `timeout`             | Slower than `WEB_FETCH_PAGE_TIMEOUT_MS` or the request's `timeoutMs`                   |
| `too_large`           | Larger than `WEB_FETCH_MAX_PAGE_BYTES`                                                 |
| `too_many_redirects`  | More than 5 redirects                                                                  |
| `unsupported_type`    | Not a type listed above                                                                |
| `unreadable_document` | A damaged, encrypted or image-only PDF                                                 |
| `needs_javascript`    | The page is empty until its scripts run                                                |

New outcomes may be added; treat an unknown one as "not read".

The fetcher identifies itself as `PraetorBot` and follows robots.txt rules for that name. Set
`WEB_FETCH_CONTACT_URL` to a page about your crawler so site owners can reach you.

## `POST /v1/web/answer`

```bash
curl -X POST "$BASE_URL/v1/web/answer" -H "Authorization: Bearer $API_KEY" \
  -H "X-Customer-Tenant-Id: acme" -H "Content-Type: application/json" \
  -d '{"question": "How long is the standard desk warranty?", "includeDomains": ["example.com"]}'
```

Takes `question` (up to 2,000 characters), optional `searchQuery` (required when the question is longer
than 400), `maxSources` (1–5, default 4), `model`, and the search filters above.

```json
{
  "answer": "The standard warranty lasts 24 months [2].",
  "model": "openai/gpt-4o-mini",
  "citations": [
    {
      "ref": 2,
      "url": "https://www.example.com/desk",
      "title": "Oak desk",
      "quote": "The standard warranty lasts 24 months…"
    }
  ],
  "sources": [{ "url": "https://www.example.com/desk", "title": "Oak desk", "outcome": "ok" }]
}
```

`quote` is copied from the page by the platform, not written by the model. `answer` is `null`, and no
model is called, when no page could be read. An answer with no citations is not backed by a source: show
it as such or drop it. Pages are untrusted, so check an answer before acting on it.

## Limits, usage and privacy

- Each search and each fetch counts as one request toward [quotas](usage-quotas-billing.md). An
  answer counts as up to three: search, fetch and generation.
- Usage requests carry `units`, for example `{"searches": 1, "results": 8}` or
  `{"pages": 3, "pages_ok": 2}`. The search vendor bills the key's owner; the platform records no cost.
- Queries, URLs, page text and answers are not logged, stored or cached.
- Products that require [PII redaction](../redaction.md) get `ai_redaction_unsupported` from search and
  answers.

## When something goes wrong

| Error                       | Cause and fix                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `ai_credential_unavailable` | No search key for this customer. Add one, or share yours with `credentialFallback`               |
| `web_search_not_supported`  | The deployment uses Portkey. Search needs the LiteLLM gateway                                    |
| `ai_redaction_unsupported`  | The product requires PII redaction, so nothing may be sent to a search vendor                    |
| `ai_validation`             | The search vendor's limit on words or characters was exceeded. Shorten the query or domain lists |
| `ai_quota_exceeded`         | A request quota is used up. An answer needs up to three requests                                 |

All codes: [Errors](../reference/errors.md).

## Learn more

- [Web capability internals](../web.md) and [ADR 0032](../adr/0032-web-search-fetch-and-answers.md)
- [Bring your own key](byok-credentials.md) and [Model policy](model-policy.md)
- [Web settings](../operations/configuration.md) for operators
