import { z } from 'zod';
import { AiError, safeAiMessage } from '../../ai/contracts/index.js';
import { type Secret } from '../../config/index.js';
import { type SearchProvider } from '../credential-provisioner.js';
import {
  type SearchAdapter,
  type SearchFreshness,
  type SearchInvocation,
  type SearchOption,
  type SearchOutcome,
} from '../search-adapter.js';
import { REFERENCE_PATTERN, statusError, transportError } from './litellm-gateway-adapter.js';
import { LITELLM_HEADERS, LiteLlmHttp } from './litellm-http.js';

export interface LiteLlmSearchOptions {
  readonly baseUrl: string;
  readonly inferenceApiKey: Secret;
  readonly requestTimeoutMs: number;
}

// Longest query Brave accepts, filters included.
const BRAVE_MAX_QUERY_CHARS = 400;
const BRAVE_MAX_QUERY_WORDS = 50;
const BRAVE_FRESHNESS: Readonly<Record<SearchFreshness, string>> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };

// Brave rejects codes outside its own lists, so only codes we expect it to take are sent; the rest
// are reported as ignored. The lists are deliberately short and not checked against Brave's
// published tables (ADR 0032, open questions).
const BRAVE_COUNTRIES: ReadonlySet<string> = new Set(
  'AR AU AT BE BR CA CL DK FI FR DE HK IN ID IT JP KR MY MX NL NZ NO CN PL PT PH RU SA ZA ES SE CH TW TR GB US'.split(
    ' ',
  ),
);
const BRAVE_LANGUAGES: ReadonlySet<string> = new Set(
  'ar bg bn ca cs da de el en es et eu fi fr gl gu he hi hr hu is it kn ko lt lv ml mr ms nb nl pa pl ro ru sk sl sr sv ta te th tr uk vi'.split(
    ' ',
  ),
);

const responseSchema = z.object({
  results: z.array(
    z.object({
      url: z.string(),
      title: z.string().nullish(),
      snippet: z.string().nullish(),
      date: z.string().nullish(),
    }),
  ),
});

// Web search through a self-hosted LiteLLM proxy (ADR 0032): POST /v1/search/{tool}, where the
// tool is the one LiteLlmCredentialProvisioner created for the credential. Request and response
// shapes verified 2026-12-22 against LiteLLM v1.113.2 source (proxy/search_endpoints/endpoints.py,
// llms/{brave,tavily}/search/transformation.py). The platform re-applies domain filters itself.
export class LiteLlmSearchAdapter implements SearchAdapter {
  readonly supported = true;
  private readonly http: LiteLlmHttp;

  constructor(private readonly options: LiteLlmSearchOptions) {
    this.http = new LiteLlmHttp(options.baseUrl, options.requestTimeoutMs);
  }

  async search(invocation: SearchInvocation, signal: AbortSignal): Promise<SearchOutcome> {
    signal.throwIfAborted();
    const reference = invocation.credential.gatewayReference;
    if (!REFERENCE_PATTERN.test(reference)) {
      throw new AiError('unknown', safeAiMessage('unknown'), { cause: new Error('Invalid LiteLLM search reference') });
    }
    const { body, ignoredOptions } = BODY[invocation.provider](invocation);
    let response;
    try {
      response = await this.http.send(
        {
          method: 'POST',
          path: `/v1/search/${reference}`,
          apiKey: this.options.inferenceApiKey,
          body,
          headers: { [LITELLM_HEADERS.traceId]: invocation.metadata.requestId },
        },
        signal,
      );
    } catch (err: unknown) {
      throw transportError(err, signal);
    }
    if (response.status < 200 || response.status > 299) {
      throw statusError(response.status, response.headers, response.body);
    }
    const parsed = responseSchema.safeParse(response.body);
    if (!parsed.success) {
      throw new AiError('provider_permanent', safeAiMessage('provider_permanent'), {
        cause: new Error('LiteLLM returned a malformed search response'),
      });
    }
    return {
      hits: parsed.data.results.map((r) => ({
        url: r.url,
        title: r.title ?? '',
        snippet: r.snippet ?? '',
        publishedDate: r.date != null && /^\d{4}-\d{2}-\d{2}/.test(r.date) ? r.date.slice(0, 10) : null,
      })),
      ignoredOptions,
    };
  }
}

type Body = { body: Record<string, unknown>; ignoredOptions: SearchOption[] };
const BODY: Readonly<Record<SearchProvider, (i: SearchInvocation) => Body>> = { brave: braveBody, tavily: tavilyBody };

// Brave has no domain parameters: LiteLLM turns search_domain_filter into `(q) AND (site:a OR
// site:b)`, and exclusions are `NOT site:` operators in the query.
function braveBody(i: SearchInvocation): Body {
  const ignoredOptions: SearchOption[] = [];
  if (i.language !== undefined && !BRAVE_LANGUAGES.has(i.language)) ignoredOptions.push('language');
  if (i.region !== undefined && !BRAVE_COUNTRIES.has(i.region)) ignoredOptions.push('region');
  const filters =
    i.includeDomains.length === 0 ? '' : `() AND (${i.includeDomains.map((d) => `site:${d}`).join(' OR ')})`;
  const fits = (q: string) => {
    const full = `${q} ${filters}`.trim();
    return full.length <= BRAVE_MAX_QUERY_CHARS && full.split(/\s+/).length <= BRAVE_MAX_QUERY_WORDS;
  };
  if (!fits(i.query)) {
    throw new AiError(
      'validation',
      `The query and included domains are too long for this search provider (${BRAVE_MAX_QUERY_CHARS} characters, ${BRAVE_MAX_QUERY_WORDS} words); shorten the query or list fewer domains`,
    );
  }
  // Exclusions that do not fit are left out: the platform drops those results afterwards anyway.
  let query = i.query;
  for (const domain of i.excludeDomains) {
    const next = `${query} NOT site:${domain}`;
    if (!fits(next)) break;
    query = next;
  }
  return {
    body: {
      query,
      max_results: i.maxResults,
      result_filter: 'web',
      ...(i.includeDomains.length > 0 && { search_domain_filter: i.includeDomains }),
      ...(i.region !== undefined && BRAVE_COUNTRIES.has(i.region) && { country: i.region }),
      ...(i.language !== undefined && BRAVE_LANGUAGES.has(i.language) && { search_lang: i.language }),
      ...(i.freshness !== undefined && { freshness: BRAVE_FRESHNESS[i.freshness] }),
    },
    ignoredOptions,
  };
}

// Tavily has no language parameter, and expects country names from its own list rather than codes,
// so both are reported as ignored.
function tavilyBody(i: SearchInvocation): Body {
  return {
    body: {
      query: i.query,
      max_results: i.maxResults,
      ...(i.includeDomains.length > 0 && { search_domain_filter: i.includeDomains }),
      ...(i.excludeDomains.length > 0 && { exclude_domains: i.excludeDomains }),
      ...(i.freshness !== undefined && { time_range: i.freshness }),
    },
    ignoredOptions: [
      ...(i.language !== undefined ? (['language'] as const) : []),
      ...(i.region !== undefined ? (['region'] as const) : []),
    ],
  };
}
