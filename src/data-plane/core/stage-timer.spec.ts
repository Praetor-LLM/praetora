import { afterEach, describe, expect, it, vi } from 'vitest';
import { StageTimer } from './stage-timer.js';

describe('StageTimer', () => {
  let now = 0;
  afterEach(() => vi.restoreAllMocks());
  const clock = () => vi.spyOn(performance, 'now').mockImplementation(() => now);

  it('sums stages and excludes gateway wait and backoff from the overhead', async () => {
    clock();
    now = 1000;
    const timer = new StageTimer();
    await timer.time('auth', () => {
      now += 2;
      return Promise.resolve();
    });
    timer.timeSync('snapshot', () => (now += 0.5));
    await timer.time('gateway', () => {
      now += 300;
      return Promise.resolve();
    });
    timer.add('backoff', 50);
    now += 50;
    await timer.time('gateway', () => {
      now += 200;
      return Promise.resolve();
    });
    timer.timeSync('usage', () => (now += 0.25));

    expect(timer.elapsedMs()).toBeCloseTo(552.75);
    expect(timer.overheadMs()).toBeCloseTo(2.75);
    expect(timer.serverTiming()).toBe(
      'auth;dur=2, snapshot;dur=0.5, gateway;dur=500, backoff;dur=50, usage;dur=0.25, overhead;dur=2.75',
    );
  });

  it('records time even when the stage throws', async () => {
    clock();
    now = 0;
    const timer = new StageTimer();
    await expect(
      timer.time('quota', () => {
        now += 3;
        return Promise.reject(new Error('quota'));
      }),
    ).rejects.toThrow('quota');
    expect(timer.serverTiming()).toBe('quota;dur=3, overhead;dur=3');
  });

  it('reports metrics once per request', async () => {
    const telemetry = await import('../../observability/telemetry/telemetry.js');
    const stage = vi.spyOn(telemetry.platformMetrics, 'dataPlaneStage');
    const overhead = vi.spyOn(telemetry.platformMetrics, 'dataPlaneOverhead');
    const timer = new StageTimer();
    timer.add('auth', 1);
    timer.report('invoke', 'success');
    timer.report('invoke', 'success');
    expect(stage).toHaveBeenCalledTimes(1);
    expect(stage).toHaveBeenCalledWith('invoke', 'auth', 1);
    expect(overhead).toHaveBeenCalledTimes(1);
  });
});
