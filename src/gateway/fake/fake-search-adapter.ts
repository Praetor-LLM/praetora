import { AiError, type AiErrorCode, safeAiMessage } from '../../ai/contracts/index.js';
import { type SearchAdapter, type SearchHit, type SearchInvocation, type SearchOutcome } from '../search-adapter.js';

// Deterministic SearchAdapter for tests and local development; no network. Tests script `hits`
// and failures; by default it returns example.com results derived from the request.
export class FakeSearchAdapter implements SearchAdapter {
  readonly supported = true;
  readonly calls: SearchInvocation[] = [];
  constructor(private readonly recordCalls = true) {}
  hits: readonly SearchHit[] | undefined;
  private readonly failures: { code: AiErrorCode; retryAfterMs: number | undefined }[] = [];

  failNext(code: AiErrorCode, options: { times?: number; retryAfterMs?: number } = {}): void {
    for (let i = 0; i < (options.times ?? 1); i++) this.failures.push({ code, retryAfterMs: options.retryAfterMs });
  }

  reset(): void {
    this.calls.length = 0;
    this.failures.length = 0;
    this.hits = undefined;
  }

  search(invocation: SearchInvocation, signal: AbortSignal): Promise<SearchOutcome> {
    if (this.recordCalls) this.calls.push(invocation);
    if (signal.aborted) return Promise.reject(signal.reason as Error);
    const failure = this.failures.shift();
    if (failure !== undefined) {
      const { code, retryAfterMs } = failure;
      return Promise.reject(
        new AiError(code, safeAiMessage(code), { ...(retryAfterMs !== undefined && { retryAfterMs }) }),
      );
    }
    const host = invocation.includeDomains[0] ?? 'example.com';
    const hits =
      this.hits ??
      Array.from({ length: Math.min(invocation.maxResults, 3) }, (_, i) => ({
        url: `https://${host}/result-${i + 1}`,
        title: `Result ${i + 1}`,
        snippet: `Fake search result ${i + 1}`,
        publishedDate: null,
      }));
    return Promise.resolve({ hits, ignoredOptions: [] });
  }
}
