// Normalized token usage (ADR 0007). Counts are only present when someone reported them;
// the platform never fabricates numbers. `source` records who reported them.
export type UsageSource = 'provider_reported' | 'gateway_reported' | 'platform_estimate' | 'unavailable';

export interface AIUsage {
  readonly source: UsageSource;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedInputTokens?: number;
  // Thinking tokens, when the provider reports them separately; they are part of outputTokens.
  readonly reasoningTokens?: number;
}

export interface RawUsage {
  readonly inputTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly totalTokens?: unknown;
  readonly cachedInputTokens?: unknown;
  readonly reasoningTokens?: unknown;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

export const UNAVAILABLE_USAGE: AIUsage = Object.freeze({ source: 'unavailable' });

// Validates raw counts (non-negative integers only), derives totalTokens when it was not
// reported, and reports 'unavailable' when nothing usable was reported. The derived total is
// input + output when both are known. For embeddings, which produce no output tokens, it is the
// input count. This derives a count from reported numbers; it is not an estimate.
export function normalizeUsage(
  raw: RawUsage | undefined,
  source: Exclude<UsageSource, 'unavailable'>,
  operation: 'chat' | 'embedding' = 'chat',
): AIUsage {
  if (raw === undefined) return UNAVAILABLE_USAGE;
  const inputTokens = count(raw.inputTokens);
  const outputTokens = count(raw.outputTokens);
  const cachedInputTokens = count(raw.cachedInputTokens);
  const reasoningTokens = count(raw.reasoningTokens);
  const totalTokens =
    count(raw.totalTokens) ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : operation === 'embedding' && outputTokens === undefined
        ? inputTokens
        : undefined);
  if ([inputTokens, outputTokens, totalTokens, cachedInputTokens].every((v) => v === undefined)) {
    return UNAVAILABLE_USAGE;
  }
  return Object.freeze({
    source,
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }),
  });
}
