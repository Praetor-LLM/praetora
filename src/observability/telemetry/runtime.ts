import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Meter } from '@opentelemetry/api';

// Enabled only with an exporter. The loop histogram covers one collection interval.
export function observeRuntime(meter: Meter): () => void {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  meter.createObservableGauge('process.event_loop.p99', { unit: 'ms' }).addCallback((result) => {
    if (delay.count > 0) result.observe(delay.percentile(99) / 1e6);
    delay.reset();
  });
  meter.createObservableGauge('process.memory', { unit: 'By' }).addCallback((result) => {
    const { rss, heapUsed } = process.memoryUsage();
    result.observe(rss, { kind: 'rss' });
    result.observe(heapUsed, { kind: 'heap_used' });
  });
  meter.createObservableCounter('process.cpu.time', { unit: 's' }).addCallback((result) => {
    const { user, system } = process.cpuUsage();
    result.observe(user / 1e6, { mode: 'user' });
    result.observe(system / 1e6, { mode: 'system' });
  });
  return () => delay.disable();
}
