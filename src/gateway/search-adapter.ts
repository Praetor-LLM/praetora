import { type AICredentialRef } from '../ai/contracts/index.js';
import { type SearchProvider } from './credential-provisioner.js';

export const SEARCH_FRESHNESS = ['day', 'week', 'month', 'year'] as const;
export type SearchFreshness = (typeof SEARCH_FRESHNESS)[number];

// Options a vendor may be unable to honour. The adapter reports them instead of failing or
// silently dropping them.
export type SearchOption = 'language' | 'region';

export interface SearchInvocation {
  readonly provider: SearchProvider;
  // The customer's (or the product's) credential; its gatewayReference is opaque to callers.
  readonly credential: AICredentialRef;
  readonly query: string;
  readonly maxResults: number;
  readonly includeDomains: readonly string[];
  readonly excludeDomains: readonly string[];
  readonly language: string | undefined; // ISO 639-1, lower case
  readonly region: string | undefined; // ISO 3166-1 alpha-2, upper case
  readonly freshness: SearchFreshness | undefined;
  readonly metadata: { readonly requestId: string };
}

export interface SearchHit {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  // YYYY-MM-DD, or null when the vendor does not say.
  readonly publishedDate: string | null;
}

export interface SearchOutcome {
  readonly hits: readonly SearchHit[];
  readonly ignoredOptions: readonly SearchOption[];
}

// Port for web search (ADR 0032). Vendor parameters and responses stay inside the gateway adapter
// folder. Implementations fail with AiError only, and make exactly one vendor call per search().
export interface SearchAdapter {
  // False when the active gateway has no search support; callers then refuse the request.
  readonly supported: boolean;
  search(invocation: SearchInvocation, signal: AbortSignal): Promise<SearchOutcome>;
}

export const SEARCH_ADAPTER = Symbol('SEARCH_ADAPTER');

// Bound when the active gateway cannot search (Portkey: not verified, ADR 0032).
export class UnsupportedSearchAdapter implements SearchAdapter {
  readonly supported = false;

  search(): Promise<SearchOutcome> {
    return Promise.reject(new Error('Web search is not supported by the active gateway'));
  }
}
