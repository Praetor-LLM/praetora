// In-memory sliding-window limiter for sign-in steps (ADR 0020). It runs per API instance, so
// with N instances an IP gets up to N times the limit; the per-account lockout is stored in the
// database and holds across instances. Entries expire with their window, so memory stays bounded
// by the number of distinct keys seen within one window (capped below).

const MAX_KEYS = 50_000;

export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  // Records an attempt. Returns 0 when allowed, otherwise milliseconds until the next attempt
  // would be allowed (the attempt is not recorded).
  attempt(key: string): number {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return this.windowMs - (now - recent[0]!);
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > MAX_KEYS) this.prune(now);
    return 0;
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  private prune(now: number): void {
    for (const [key, times] of this.hits) {
      if (times.every((t) => now - t >= this.windowMs)) this.hits.delete(key);
    }
    // Still too many distinct keys inside one window: drop the oldest entries.
    for (const key of this.hits.keys()) {
      if (this.hits.size <= MAX_KEYS) break;
      this.hits.delete(key);
    }
  }
}
