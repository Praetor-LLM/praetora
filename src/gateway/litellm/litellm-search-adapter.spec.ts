import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startLiteLlmStub, type LiteLlmStub } from '../../../test/support/litellm-stub-server.js';
import { Secret } from '../../config/index.js';
import { type SearchInvocation } from '../search-adapter.js';
import { LiteLlmSearchAdapter } from './litellm-search-adapter.js';

const REF = 'cred-11111111-2222-4333-8444-555555555555';
const KEY = 'sk-litellm-test-fake-0000';
let stub: LiteLlmStub;
let answer: { status: number; body?: unknown };

const search = (over: Partial<SearchInvocation> = {}, signal = new AbortController().signal) =>
  new LiteLlmSearchAdapter({ baseUrl: stub.baseUrl, inferenceApiKey: new Secret(KEY), requestTimeoutMs: 2_000 }).search(
    {
      provider: 'brave',
      credential: { credentialId: 'c1', gatewayReference: REF, mode: 'customer_byok', ...over.credential },
      query: 'desk setup guide',
      maxResults: 10,
      includeDomains: [],
      excludeDomains: [],
      language: undefined,
      region: undefined,
      freshness: undefined,
      metadata: { requestId: 'r1' },
      ...over,
    } as SearchInvocation,
    signal,
  );

beforeAll(async () => {
  stub = await startLiteLlmStub();
});
afterAll(() => stub.close());
beforeEach(() => {
  stub.requests.length = 0;
  answer = { status: 200, body: { object: 'search', results: [] } };
  stub.adminHandler = () => answer;
});

describe('LiteLlmSearchAdapter', () => {
  it('calls the search tool of the credential and normalises results', async () => {
    answer.body = {
      results: [
        { url: 'https://a.example/', title: 'A', snippet: 's', date: '2026-02-03T00:00:00' },
        { url: 'https://b.example/', title: null, snippet: null, date: '3 days ago' },
      ],
    };
    expect(await search()).toEqual({
      ignoredOptions: [],
      hits: [
        { url: 'https://a.example/', title: 'A', snippet: 's', publishedDate: '2026-02-03' },
        { url: 'https://b.example/', title: '', snippet: '', publishedDate: null },
      ],
    });
    const [sent] = stub.requests;
    expect(sent).toMatchObject({
      method: 'POST',
      url: `/v1/search/${REF}`,
      body: { query: 'desk setup guide', max_results: 10, result_filter: 'web' },
    });
    expect(sent!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(sent!.body)).not.toMatch(/api_key|api_base/);
  });

  it('maps every option for Brave and reports the codes it cannot use', async () => {
    const options = { includeDomains: ['a.example'], excludeDomains: ['b.example'], freshness: 'month' } as const;
    expect((await search({ ...options, language: 'en', region: 'GB' })).ignoredOptions).toEqual([]);
    expect(stub.requests[0]!.body).toEqual({
      query: 'desk setup guide NOT site:b.example',
      max_results: 10,
      result_filter: 'web',
      search_domain_filter: ['a.example'],
      country: 'GB',
      search_lang: 'en',
      freshness: 'pm',
    });
    expect((await search({ language: 'zz', region: 'ZZ' })).ignoredOptions).toEqual(['language', 'region']);
  });

  it('refuses a Brave query that is too long with its filters, and drops exclusions that do not fit', async () => {
    await expect(search({ query: 'w '.repeat(51).trim() })).rejects.toMatchObject({ code: 'validation' });
    expect(stub.requests).toEqual([]);
    const query = 'x'.repeat(390);
    await search({ query, excludeDomains: ['excluded.example'] });
    expect(stub.requests[0]!.body).toMatchObject({ query });
  });

  it('maps every option for Tavily', async () => {
    const outcome = await search({
      provider: 'tavily',
      includeDomains: ['a.example'],
      excludeDomains: ['b.example'],
      freshness: 'week',
      language: 'en',
      region: 'GB',
    });
    expect(outcome.ignoredOptions).toEqual(['language', 'region']);
    expect(stub.requests[0]!.body).toEqual({
      query: 'desk setup guide',
      max_results: 10,
      search_domain_filter: ['a.example'],
      exclude_domains: ['b.example'],
      time_range: 'week',
    });
  });

  it.each([
    [429, 'rate_limited'],
    [500, 'provider_transient'],
    [400, 'provider_permanent'],
  ])('maps HTTP %i without repeating the upstream message', async (status, code) => {
    answer = { status, body: { error: { message: 'secret upstream text', code: String(status) } } };
    const err = await search().catch((e: unknown) => e);
    expect(err).toMatchObject({ code });
    expect((err as Error).message).not.toContain('secret');
  });

  it('rejects malformed responses and references', async () => {
    answer.body = { results: 'no' };
    await expect(search()).rejects.toMatchObject({ code: 'provider_permanent' });
    stub.requests.length = 0;
    await expect(
      search({ credential: { gatewayReference: '../x' } as SearchInvocation['credential'] }),
    ).rejects.toMatchObject({ code: 'unknown' });
    expect(stub.requests).toEqual([]);
  });

  it('stops when the caller aborts', async () => {
    await expect(search({}, AbortSignal.abort())).rejects.toThrow();
  });
});
