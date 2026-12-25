// Loaded in the benchmark API process only. Output contains no request data.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { appendFileSync } from 'node:fs';
const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();
setInterval(() => {
  const { rss, heapUsed } = process.memoryUsage();
  appendFileSync(
    process.env.SAMPLES,
    JSON.stringify({
      time: Date.now(),
      rss,
      heapUsed,
      cpu: process.cpuUsage(),
      loopP99: histogram.percentile(99) / 1e6,
    }) + '\n',
  );
  histogram.reset();
}, 1000).unref();
