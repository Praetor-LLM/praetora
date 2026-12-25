import { describe, expect, it } from 'vitest';
import { SlidingWindowLimiter } from './login-throttle.js';

describe('SlidingWindowLimiter', () => {
  it('allows the limit per window per key, then reports the wait', () => {
    let now = 0;
    const limiter = new SlidingWindowLimiter(3, 60_000, () => now);
    expect([limiter.attempt('a'), limiter.attempt('a'), limiter.attempt('a')]).toEqual([0, 0, 0]);
    expect(limiter.attempt('a')).toBe(60_000);
    expect(limiter.attempt('b')).toBe(0);
    now = 30_000;
    expect(limiter.attempt('a')).toBe(30_000);
    now = 60_001;
    expect(limiter.attempt('a')).toBe(0);
  });

  it('forgets a key on reset', () => {
    const limiter = new SlidingWindowLimiter(1, 60_000, () => 0);
    limiter.attempt('a');
    expect(limiter.attempt('a')).toBeGreaterThan(0);
    limiter.reset('a');
    expect(limiter.attempt('a')).toBe(0);
  });
});
