import { platformMetrics } from '../../observability/telemetry/telemetry.js';

// Per-stage timing of one data-plane request (ADR 0023). "Overhead" is everything the platform
// adds: wall time minus time spent waiting on the gateway and in deliberate retry backoff. Its
// p99 is the trigger metric for moving the live path to Go (ADR 0023).
// `redaction` is the wait on the PII detector (ADR 0029): like `gateway`, not platform overhead.
export const STAGES = ['auth', 'snapshot', 'quota', 'dispatch', 'redaction', 'gateway', 'backoff', 'usage'] as const;
export type Stage = (typeof STAGES)[number];

export class StageTimer {
  private readonly startedAt = performance.now();
  private readonly totals = new Map<Stage, number>();
  private reported = false;

  async time<T>(stage: Stage, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      this.add(stage, performance.now() - t0);
    }
  }

  timeSync<T>(stage: Stage, fn: () => T): T {
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      this.add(stage, performance.now() - t0);
    }
  }

  add(stage: Stage, ms: number): void {
    this.totals.set(stage, (this.totals.get(stage) ?? 0) + ms);
  }

  elapsedMs(): number {
    return performance.now() - this.startedAt;
  }

  overheadMs(): number {
    const waiting =
      (this.totals.get('gateway') ?? 0) + (this.totals.get('backoff') ?? 0) + (this.totals.get('redaction') ?? 0);
    return Math.max(0, this.elapsedMs() - waiting);
  }

  // W3C Server-Timing value: stage durations and the overhead, in milliseconds. Durations only,
  // nothing about the request's content or tenant.
  serverTiming(): string {
    const parts = STAGES.filter((s) => this.totals.has(s)).map((s) => `${s};dur=${round(this.totals.get(s)!)}`);
    parts.push(`overhead;dur=${round(this.overheadMs())}`);
    return parts.join(', ');
  }

  // Records the stage histograms and the overhead once per request.
  report(route: 'invoke' | 'stream', outcome: string): void {
    if (this.reported) return;
    this.reported = true;
    for (const [stage, ms] of this.totals) platformMetrics.dataPlaneStage(route, stage, ms);
    platformMetrics.dataPlaneOverhead(route, outcome, this.overheadMs());
  }
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}
