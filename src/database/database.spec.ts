import { platformMetrics } from '../observability/telemetry/telemetry.js';
import { EventEmitter } from 'node:events';
import type * as pgTypes from 'pg';
import { describe, expect, it, vi } from 'vitest';

// Real pg-pool with an in-memory client: only the connect latency is controlled, no network.
let connectDelayMs = 5;
const pools: pgTypes.Pool[] = [];

class FakeClient extends EventEmitter {
  _queryable = false;
  _ending = false;
  private connected = false;
  connect(callback: (error?: Error) => void): void {
    setTimeout(() => {
      this.connected = true;
      this._queryable = true;
      callback();
    }, connectDelayMs);
  }
  isConnected(): boolean {
    return this.connected;
  }
  // pg-pool's pool.query() passes a completion callback; honour it like a real client.
  query(...args: unknown[]): Promise<{ rows: unknown[] }> {
    const result = { rows: [{ x: 1 }] };
    const callback = args.find((a): a is (error: Error | null, result: unknown) => void => typeof a === 'function');
    callback?.(null, result);
    return Promise.resolve(result);
  }
  end(callback?: () => void): Promise<void> {
    this._ending = true;
    this.emit('end');
    callback?.();
    return Promise.resolve();
  }
}

vi.mock('pg', async () => {
  const real = await vi.importActual<{ default: typeof pgTypes }>('pg');
  const RealPool = real.default.Pool;
  class TestPool extends RealPool {
    constructor(options: pgTypes.PoolConfig) {
      super({ ...options, Client: FakeClient as never, idleTimeoutMillis: 200 });
      pools.push(this);
    }
  }
  return { default: { ...real.default, Pool: TestPool } };
});

const { connectPostgres } = await import('./database.js');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(telemetry = false) {
  const connection = connectPostgres({
    url: 'postgres://user:pass@127.0.0.1:1/db',
    poolMax: 1,
    telemetry,
    statementTimeoutMs: 1_000,
    applicationName: 'test',
  });
  const pool = pools.at(-1)!;
  // A readiness probe: aborts after `timeoutMs` but cannot cancel a pending pool.connect().
  const probe = (timeoutMs: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), timeoutMs);
    return connection.ping(controller.signal);
  };
  return { connection, pool, probe };
}

// Regression: a probe that timed out while pool.connect() was still pending used to keep the
// client it received later, permanently shrinking the pool (all DB-backed requests then hung).
describe('connectPostgres.ping', () => {
  it('times both pg calling conventions without SQL or parameters', async () => {
    const spy = vi.spyOn(platformMetrics, 'dbTime');
    const { pool, connection, probe } = setup(true);
    try {
      await probe(1000);
      await pool.query('select $1', ['private-query-value']);
      expect(spy.mock.calls.map(([op, , failed]) => [op, failed])).toEqual([
        ['acquire', false],
        ['query', false],
        ['acquire', false],
        ['query', false],
      ]);
      expect(JSON.stringify(spy.mock.calls)).not.toContain('private-query-value');
    } finally {
      spy.mockRestore();
      await connection.close();
    }
  });
  it('returns the client after a normal probe', async () => {
    connectDelayMs = 5;
    const { pool, probe } = setup();
    await probe(100);
    await sleep(20);
    expect(pool.idleCount).toBe(pool.totalCount);
  });

  it('does not keep a client acquired after the probe timed out (saturated pool)', async () => {
    connectDelayMs = 5;
    const { pool, probe } = setup();
    const busy = await pool.connect();
    const pending = probe(100); // queued behind the busy client until it is released
    await sleep(150);
    busy.release(); // the queued probe now receives the client, after its signal aborted
    await pending;
    await sleep(20);
    expect(pool.idleCount).toBe(pool.totalCount);
    await expect(Promise.race([pool.query('select 1'), sleep(1_000).then(() => 'starved')])).resolves.not.toBe(
      'starved',
    );
  });

  it('does not keep a client whose connection setup outlived the probe timeout', async () => {
    connectDelayMs = 300;
    const { pool, probe } = setup();
    await probe(100);
    await sleep(20);
    expect(pool.idleCount).toBe(pool.totalCount);
    connectDelayMs = 5;
    await expect(Promise.race([pool.query('select 1'), sleep(1_000).then(() => 'starved')])).resolves.not.toBe(
      'starved',
    );
  });
});
