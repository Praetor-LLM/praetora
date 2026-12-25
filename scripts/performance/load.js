/* global __ENV, __VU, __ITER */
// Run via run.py. Only loopback HTTP is used and redirects are disabled.
import http from 'k6/http';
import { sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const scenario = JSON.parse(__ENV.PROFILE);
const port = Number(__ENV.LOCAL_PORT);
const operation = __ENV.OPERATION;
const prefix = 'http://127.0.0.1:' + port + '/v1/';
const url = prefix + (operation === 'search' ? 'retrieval/query' : 'ai/' + operation);
const body = JSON.stringify(
  operation === 'search'
    ? { query: 'returns', topK: 3 }
    : {
        capability: 'text.generate',
        input: { messages: [{ role: 'user', content: 'synthetic' }] },
      },
);
const stages = {};
for (const name of ['auth', 'snapshot', 'quota', 'dispatch', 'usage', 'gateway', 'overhead']) {
  stages[name] = new Trend('ms_' + name, true);
}
const tenants = ['alpha', 'beta'].map((name) => ({
  ok: new Counter(name + '_ok'),
  failed: new Counter(name + '_failed'),
  latency: new Trend(name + '_ms', true),
}));
const latency = new Trend('operation_ms', true);
const firstByte = new Trend('first_byte_ms', true);
const invalid = new Counter('invalid');
const errors = {};
for (const code of [0, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504, 'other'])
  errors[code] = new Counter('failed_' + code);
const checks = new Counter('boundary_checks');
const leaks = new Counter('boundary_errors');
export const options = {
  scenarios: { load: { ...scenario, gracefulStop: '20s' } },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  maxRedirects: 0,
  thresholds: { invalid: ['count==0'], boundary_errors: ['count==0'] },
};
export default function () {
  const i = scenario.executor === 'constant-vus' ? __VU % 2 : (__VU + __ITER) % 2;
  const tenant = tenants[i];
  const headers = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + (i ? __ENV.BETA : __ENV.ALPHA),
    'x-customer-tenant-id': i ? 'beta' : 'alpha',
  };
  const r = http.post(url, body, { headers, timeout: '15s' });
  const ms = r.timings.duration;
  const timing = r.headers['Server-Timing'] || '';
  const matched = {};
  for (const part of timing.split(',')) {
    const [name, duration] = part.trim().split(';dur=');
    if (stages[name] && Number.isFinite(Number(duration))) matched[name] = Number(duration);
  }
  let valid = false;
  if (r.status === 200) {
    try {
      if (operation === 'stream')
        valid = r.body.includes('event: delta') && r.body.includes('event: done') && !r.body.includes('event: error');
      else if (operation === 'search')
        valid =
          r.body.includes('"documentId":"returns-' + i + '"') &&
          !r.body.includes('"documentId":"returns-' + (1 - i) + '"');
      else valid = !!r.json('output.text');
      if (__ENV.GATEWAY === 'litellm') {
        const expected = i ? 'beta' : 'alpha';
        if (operation === 'invoke') valid = valid && r.json('output.text') === 'simulation-' + expected;
        else {
          const deltas = r.body
            .split('\n\n')
            .filter((frame) => frame.startsWith('event: delta'))
            .map((frame) => JSON.parse(frame.split('data: ')[1]).text);
          valid = valid && deltas.join('') === 'simulation-' + expected;
        }
      }
      if (operation !== 'search') valid = valid && matched.overhead !== undefined;
    } catch {
      valid = false;
    }
  }
  if (valid) {
    latency.add(ms);
    firstByte.add(r.timings.waiting);
    tenant.latency.add(ms);
    for (const name in matched) stages[name].add(matched[name]);
  }
  tenant.ok.add(valid ? 1 : 0);
  tenant.failed.add(valid ? 0 : 1);
  invalid.add(valid ? 0 : 1);
  if (!valid) (errors[r.status] || errors.other).add(1);
  if (__ITER % 100 === 0) {
    headers['x-customer-tenant-id'] = i ? 'alpha' : 'beta';
    const denied = http.get(prefix + 'context', {
      headers,
      responseCallback: http.expectedStatuses(403),
      timeout: '5s',
    });
    checks.add(1);
    leaks.add(denied.status === 403 ? 0 : 1);
  }
  if (Number(__ENV.PAUSE)) sleep(Number(__ENV.PAUSE));
}
export function handleSummary(data) {
  const summary = {};
  for (const [k, v] of Object.entries(data.metrics)) {
    if (
      k.startsWith('failed_') ||
      k.startsWith('ms_') ||
      /^(alpha|beta)_/.test(k) ||
      [
        'operation_ms',
        'first_byte_ms',
        'invalid',
        'iterations',
        'dropped_iterations',
        'boundary_errors',
        'boundary_checks',
        'vus_max',
      ].includes(k)
    )
      summary[k] = v.values;
  }
  return { stdout: JSON.stringify(summary) };
}
