import type pg from 'pg';
import { platformMetrics } from '../observability/telemetry/telemetry.js';

// pg uses both callback (pool.query) and promise (Drizzle transactions) forms.
// Keep the original receiver, return value and error. Never inspect SQL or parameters.
function timed<T extends pg.Pool['connect'] | pg.PoolClient['query']>(fn: T, operation: 'acquire' | 'query'): T {
  return new Proxy(fn, {
    apply(target, receiver: unknown, args: unknown[]): unknown {
      const start = performance.now();
      let reported = false;
      const complete = (failed: boolean) => {
        if (!reported) platformMetrics.dbTime(operation, performance.now() - start, failed);
        reported = true;
      };
      const callback = args.at(-1);
      if (typeof callback === 'function') {
        args[args.length - 1] = function (this: unknown, ...values: unknown[]): unknown {
          complete(values[0] != null);
          return Reflect.apply(callback, this, values) as unknown;
        };
      }
      try {
        const result: unknown = Reflect.apply(target, receiver, args);
        if (typeof callback !== 'function' && result instanceof Promise) {
          return result.then(
            (value: unknown) => {
              complete(false);
              return value;
            },
            (error: unknown) => {
              complete(true);
              throw error;
            },
          );
        }
        return result;
      } catch (error) {
        complete(true);
        throw error;
      }
    },
  });
}

// Instrument this application pool only. Dedicated LISTEN clients are separate.
export function observePool(pool: pg.Pool, max: number): () => void {
  pool.connect = timed(pool.connect.bind(pool), 'acquire');
  pool.on('connect', (client) => {
    client.query = timed(client.query.bind(client), 'query');
  });
  return platformMetrics.observePool(() => ({
    active: pool.totalCount - pool.idleCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    max,
  }));
}
