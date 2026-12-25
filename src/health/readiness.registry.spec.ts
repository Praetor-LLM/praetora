import { Logger } from '@nestjs/common';
import { beforeAll, describe, it, expect } from 'vitest';
import { loadConfig } from '../config/index.js';
import { ReadinessRegistry } from './readiness.registry.js';

describe('ReadinessRegistry', () => {
  beforeAll(() => Logger.overrideLogger(false));

  const registry = () => new ReadinessRegistry(loadConfig({ NODE_ENV: 'test', READINESS_CHECK_TIMEOUT_MS: '100' }));

  it('is ready when no checks are registered', async () => {
    await expect(registry().evaluate()).resolves.toEqual({ status: 'ok', checks: {} });
  });

  it('reports each check and fails overall when any check fails or times out', async () => {
    const r = registry();
    r.register({ name: 'fast', check: () => Promise.resolve() });
    r.register({ name: 'broken', check: () => Promise.reject(new Error('db host internal-1 refused')) });
    r.register({ name: 'slow', check: () => new Promise((resolve) => setTimeout(resolve, 1000)) });
    const report = await r.evaluate();
    expect(report).toEqual({ status: 'error', checks: { fast: 'ok', broken: 'failed', slow: 'timeout' } });
    expect(JSON.stringify(report)).not.toContain('internal-1');
  });

  it('aborts the signal of a timed-out check', async () => {
    const r = registry();
    let aborted = false;
    r.register({
      name: 'slow',
      check: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve();
          });
        }),
    });
    await r.evaluate();
    expect(aborted).toBe(true);
  });

  it('rejects duplicate check names', () => {
    const r = registry();
    r.register({ name: 'db', check: () => Promise.resolve() });
    expect(() => r.register({ name: 'db', check: () => Promise.resolve() })).toThrow(/already registered/);
  });
});
