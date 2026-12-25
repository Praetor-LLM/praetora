import { drizzle } from 'drizzle-orm/node-postgres';
import { type PgDatabase, type PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { observePool } from './pool-metrics.js';

// Driver-agnostic Drizzle handle (node-postgres in production, PGlite in tests). Repositories
// use the core query builder only, so no relational schema is attached.
export type Database = PgDatabase<PgQueryResultHKT>;

// Receives a NOTIFY payload, or null when notifications may have been missed (the listening
// connection was lost and re-established): the listener must then resynchronize everything.
export type NotificationHandler = (payload: string | null) => void;

// A database plus its lifecycle hooks. Provided under DATABASE_CONNECTION; tests replace it.
export interface DatabaseConnection {
  readonly db: Database;
  ping(signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
  // Postgres LISTEN/NOTIFY (ADR 0023). `notify` also delivers to this process's own listeners
  // before it returns, so a change made here is visible to in-process caches without waiting for
  // the round trip. Handlers must be idempotent: a notification can arrive more than once.
  listen(channel: string, handler: NotificationHandler): Promise<() => void>;
  notify(channel: string, payload: string): Promise<void>;
}

const CHANNEL_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

// In-process fan-out shared by the Postgres and PGlite connections.
export class LocalNotifications {
  private readonly handlers = new Map<string, Set<NotificationHandler>>();

  add(channel: string, handler: NotificationHandler): { first: boolean; remove: () => boolean } {
    if (!CHANNEL_PATTERN.test(channel)) throw new Error('Invalid notification channel');
    let set = this.handlers.get(channel);
    const first = set === undefined;
    if (set === undefined) this.handlers.set(channel, (set = new Set()));
    set.add(handler);
    return {
      first,
      remove: () => {
        set.delete(handler);
        if (set.size > 0) return false;
        this.handlers.delete(channel);
        return true;
      },
    };
  }

  channels(): string[] {
    return [...this.handlers.keys()];
  }

  deliver(channel: string, payload: string | null): void {
    for (const handler of this.handlers.get(channel) ?? []) {
      try {
        handler(payload);
      } catch {
        // A failing handler must not stop delivery to the others.
      }
    }
  }

  deliverAll(payload: null): void {
    for (const channel of this.channels()) this.deliver(channel, payload);
  }
}

export const DATABASE_CONNECTION = Symbol('DATABASE_CONNECTION');
export const DATABASE = Symbol('DATABASE');

export interface PostgresOptions {
  readonly url: string;
  readonly poolMax: number;
  readonly telemetry?: boolean;
  readonly statementTimeoutMs: number;
  readonly applicationName: string;
}

export function connectPostgres(options: PostgresOptions): DatabaseConnection {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.poolMax,
    statement_timeout: options.statementTimeoutMs,
    application_name: options.applicationName,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
  });
  // Pool-level errors (e.g. a dropped idle connection) must not crash the process; queries that
  // fail still reject and are handled by callers.
  pool.on('error', () => undefined);
  const stop = options.telemetry ? observePool(pool, options.poolMax) : undefined;
  const local = new LocalNotifications();
  const listener = new PostgresListener(options, local);
  return {
    db: drizzle({ client: pool }),
    async ping(signal) {
      // The abort cannot cancel a pending pool.connect(): that can still resolve after the probe
      // timed out. Whoever finishes with the client releases it exactly once, and a client that
      // arrives after the abort is destroyed rather than returned to the pool in an unknown state.
      const client = await pool.connect();
      let released = false;
      const release = (destroy: boolean) => {
        if (released) return;
        released = true;
        client.release(destroy);
      };
      if (signal.aborted) return release(true);
      const onAbort = () => release(true);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        await client.query('select 1');
      } finally {
        signal.removeEventListener('abort', onAbort);
        release(false);
      }
    },
    listen: (channel, handler) => listener.listen(channel, handler),
    async notify(channel, payload) {
      if (!CHANNEL_PATTERN.test(channel)) throw new Error('Invalid notification channel');
      local.deliver(channel, payload);
      await pool.query('select pg_notify($1, $2)', [channel, payload]);
    },
    async close() {
      stop?.();
      await listener.close();
      await pool.end();
    },
  };
}

// One dedicated connection for LISTEN, opened on first use. On loss it reconnects with backoff,
// re-subscribes, and tells every handler to resynchronize (payload null).
class PostgresListener {
  private client: pg.Client | undefined;
  private connecting: Promise<void> | undefined;
  private closed = false;
  private retryMs = 250;

  constructor(
    private readonly options: PostgresOptions,
    private readonly local: LocalNotifications,
  ) {}

  async listen(channel: string, handler: NotificationHandler): Promise<() => void> {
    const entry = this.local.add(channel, handler);
    if (entry.first) {
      await this.ensureConnected();
      await this.client?.query(`LISTEN ${channel}`).catch(() => undefined);
    }
    return () => {
      if (entry.remove()) void this.client?.query(`UNLISTEN ${channel}`).catch(() => undefined);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    await client?.end().catch(() => undefined);
  }

  private ensureConnected(): Promise<void> {
    if (this.client !== undefined || this.closed) return Promise.resolve();
    this.connecting ??= this.connect().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  private async connect(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.options.url,
      application_name: `${this.options.applicationName}-listen`,
      connectionTimeoutMillis: 5000,
    });
    client.on('notification', (msg) => this.local.deliver(msg.channel, msg.payload ?? ''));
    client.on('error', () => this.lost(client));
    client.on('end', () => this.lost(client));
    try {
      await client.connect();
      for (const channel of this.local.channels()) await client.query(`LISTEN ${channel}`);
      this.client = client;
      this.retryMs = 250;
    } catch {
      await client.end().catch(() => undefined);
      this.scheduleReconnect();
    }
  }

  private lost(client: pg.Client): void {
    if (this.client !== client) return;
    this.client = undefined;
    // Anything sent while disconnected is gone: every listener resynchronizes.
    this.local.deliverAll(null);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 10_000);
    setTimeout(() => {
      void this.ensureConnected().then(() => {
        if (this.client !== undefined) this.local.deliverAll(null);
      });
    }, delay).unref();
  }
}
