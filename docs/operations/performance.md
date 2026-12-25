# Measuring inference and retrieval performance

For a short summary and the direct provider comparison, see [Performance and load tests](../guides/performance.md).

Use this lab on a disposable development host. It runs the built API and worker against
a new pgvector PostgreSQL 16 container. Two organizations each get a product, a
customer and a scoped key. The runner binds to loopback, ignores project environment
files, creates temporary credentials and removes its containers on normal exit.
Use a trusted host because local processes may be able to access the temporary
services. No provider account or existing installation is required.

## Reproduce a run

Use Node 24, the repository version of pnpm, Python 3.11+, Docker Engine and
[k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) (tested with 1.2.3).
Allow space for the images, database and WAL. Use a new output path per run.
Run these commands separately from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
python3 scripts/performance/run.py fake idle baseline normal heavy stream search --output /tmp/fake.jsonl
python3 scripts/performance/run.py fake stress spike --output /tmp/pressure.jsonl
python3 scripts/performance/run.py fake normal --rate 50 --rate 250 --rate 500 --rate 850 --rate 1100 --seconds 20 --output /tmp/rates.jsonl
python3 scripts/performance/run.py fake spike --vus 1000 --output /tmp/spike.jsonl
python3 scripts/performance/run.py fake stream --vus 500 --seconds 15 --output /tmp/streams.jsonl
python3 scripts/performance/run.py fake soak --output /tmp/soak.jsonl
python3 scripts/performance/run.py litellm idle baseline normal stream --seconds 20 --output /tmp/proxy.jsonl
python3 scripts/performance/run.py litellm baseline stream --vus 20 --rate 10 --rate 30 --rate 50 --seconds 20 --output /tmp/proxy-rates.jsonl
```

The fake gateway runs in process. The LiteLLM path uses the pinned proxy image,
repository configuration, key bootstrap, a separate database and the real adapter.
The proxy runs on an internal Docker network behind a TCP forwarder. Its OpenAI
endpoint is a simulator on the proxy container's loopback interface. It checks
the synthetic credential, waits 25 ms and returns a tenant-specific marker.
Streaming adds two text chunks and a finish chunk spaced 20 ms apart, then usage.
Before load starts, a synthetic 503 must surface as HTTP 502 with
`ai_provider_transient`. No external model traffic is needed.

| Profile  | Virtual users | Seconds | Operation                                                      |
| -------- | ------------: | ------: | -------------------------------------------------------------- |
| idle     |             2 |      10 | invoke                                                         |
| baseline |            10 |      30 | invoke                                                         |
| normal   |            50 |      30 | invoke                                                         |
| heavy    |           100 |      30 | invoke                                                         |
| stress   |           250 |      15 | invoke                                                         |
| spike    |           500 |       5 | invoke                                                         |
| stream   |            50 |      30 | streaming generation                                           |
| search   |             6 |      20 | retrieval over one document per customer, fake embeddings only |
| soak     |            10 |    3600 | invoke at 20 arrivals/s                                        |

By default each virtual user starts another operation when the previous one
finishes. Use `--pause` for think time in seconds, or repeat `--rate` to schedule
fixed arrivals per second with the profile's virtual user count as the ceiling.
Either overrides the soak pacing. Adjust `--seconds` and `--vus` for the host.
Start small and monitor disk space before increasing duration or concurrency.

## Read the JSON Lines output

The first line reports ten serial, unloaded time-to-first-delta probes. Each
subsequent line describes one profile and rate. Check the following together.

- Compare `successes` with `ledger` in alpha, beta order. These are per-product
  counts after a short drain. They cannot prove exactly-once writes by request ID.
- Check `invalid`, HTTP status counters, `boundary_errors` and `dropped_iterations`.
  Each virtual user also requests another customer's context on its first and
  every hundredth subsequent iteration. Only 403 passes. A dropped iteration
  means k6 could not start the scheduled work. The runner finishes the sweep
  and exits nonzero on these failures, missing tenant successes or ledger drift.
- Compare `alpha_ms` and `beta_ms` for imbalance. `operation_ms` covers successful
  HTTP transfers through completion, including the full stream. `first_byte_ms`
  measures HTTP waiting time. A first byte can precede the first text delta.
- `ms_*` trends come from Server-Timing. For streams they cover the period up
  to sending headers. Overhead excludes gateway wait, retry backoff and redaction.
  Dispatch includes the live database admission check and any pool wait.
- API CPU in cores, peak RSS in MiB, heap endpoints and the largest one-second
  event-loop p99 come from API process samples. Active application database
  sessions are sampled every three seconds. Short spikes can be missed.

## Reference measurements

These are short, single-host observations. The generator, API, worker, PostgreSQL
and optional proxy shared two vCPUs and 8 GiB RAM with Node 24.22.3. The proxy
runs used LiteLLM v1.113.2 with its application files on memory-backed mounts, so
results with the standard image can differ.

### Fake gateway

Initial closed-loop results with no think time follow. Latencies are in milliseconds.
Each virtual user (VU) waits for its response, so a slower service reduces offered load.

| Operation | VUs | Valid | Invalid | Client p50 | Client p95 | Overhead p99 |
| --------- | --: | ----: | ------: | ---------: | ---------: | -----------: |
| invoke    |   2 |  5616 |       0 |        2.1 |        8.4 |         14.7 |
| invoke    |  10 | 29084 |       0 |        7.1 |       23.7 |         28.9 |
| invoke    |  50 | 27335 |       0 |       48.0 |       97.5 |        138.5 |
| invoke    | 100 | 27908 |       0 |       97.8 |      176.0 |        205.8 |
| invoke    | 250 | 15440 |     252 |      221.6 |      349.7 |        488.8 |
| invoke    | 500 |  4528 |       0 |      448.0 |      691.5 |        736.0 |
| stream    |  50 | 23172 |       0 |       56.6 |      108.9 |        126.7 |
| search    |   6 |  4424 |       0 |       23.4 |       46.9 |            — |

The initial 250-VU run had 252 invalid responses without a status breakdown.
A fresh 250-VU run produced 11,684 successes and no invalid responses. The cause
of the original failures remains unresolved. The runner now captures status counts.
On that repeat, median dispatch was 251 ms and median overhead was 256 ms.
At 10 VUs the corresponding values were 5.23 and 5.40 ms. Profile connection
pool waits and the PostgreSQL `admit_dispatch` function independently before
changing pool sizes. Keep the live organization, key and funding checks in place.

The fixed-rate sweep used 50 VUs for 20 seconds per step.

| Offered/s | Completed successfully | Dropped starts | Client p95 ms | Overhead p99 ms |
| --------: | ---------------------: | -------------: | ------------: | --------------: |
|        50 |                  1,001 |              0 |          16.7 |            31.2 |
|       250 |                  5,001 |              0 |          20.9 |            28.2 |
|       500 |                 10,001 |              0 |          31.4 |            30.0 |
|       850 |                 16,044 |            957 |          74.3 |            83.8 |
|     1,100 |                 16,144 |          5,857 |          98.1 |           164.0 |

At 500/s the API averaged 0.57 CPU cores and peaked at 299 MiB RSS.
Customer p95s were 32.4 and 30.2 ms. At 1,100/s the API used 0.82 cores
and peaked at 345 MiB. The shared machine and the VU cap both constrain throughput.

With the updated API, a five-second spike at 1,000 VUs completed 1,819 invokes
at 3.92 s p95 including the drain period. A separate 15-second test at 500
streaming VUs completed 11,168 streams at 798 ms p95. Each VU also issued a
denial probe on its first iteration. These short synthetic streams do not
measure the cost of keeping 500 long generations open.

### LiteLLM with simulated provider

These closed-loop steps each lasted 20 seconds. All returned the expected
customer marker. The median of ten unloaded first-delta probes was 65 ms.

| Operation | VUs | Valid/s | Client p50 ms | Client p95 ms | Gateway p50 ms | Overhead p99 ms |
| --------- | --: | ------: | ------------: | ------------: | -------------: | --------------: |
| Invoke    |   2 |    21.6 |            86 |           127 |             79 |            21.6 |
| Invoke    |  10 |    30.7 |           310 |           469 |            302 |            31.5 |
| Invoke    |  50 |    25.1 |         1,893 |         3,062 |          1,883 |            25.4 |
| Stream    |  50 |    27.0 |         1,807 |         2,407 |          1,123 |            56.7 |

Increasing invoke concurrency from 10 to 50 reduced throughput. Most of the
median invoke duration was spent waiting for the gateway path, which also includes
the forwarder and simulator. At 50 VUs customer p95s were 3.33 and 2.75 seconds.
Repeat with separate proxy and simulator resources before attributing that gap
to a particular component or drawing fairness conclusions.

The fixed-rate sweep capped each 20-second step at 20 VUs. No started operation
failed validation. The load generator ran out of free VUs at both higher rates.

| Operation | Offered/s | Valid | Dropped starts | Client p95 ms |
| --------- | --------: | ----: | -------------: | ------------: |
| Invoke    |        10 |   200 |              0 |           121 |
| Invoke    |        30 |   591 |             10 |           708 |
| Invoke    |        50 |   548 |            452 |           969 |
| Stream    |        10 |   200 |              0 |           216 |
| Stream    |        30 |   344 |            257 |         1,438 |
| Stream    |        50 |   328 |            673 |         1,550 |

### Memory and sizing

In a direct adapter check with Node `--expose-gc`, 20,000 distinct 1 KiB
synthetic messages left 20,000 references and a 26.58 MiB heap increase with
call recording enabled. With recording disabled, zero references remained
in the call log and heap grew by about 0.006 MiB after garbage collection.
The application now enables recording only in tests for both fake adapters.

The one-hour fake soak at 20 arrivals/s completed 72,000 successful invokes
without drops. The two product ledgers matched 35,999 and 36,001 successes.
All 723 cross-customer probes returned 403. Client p50, p95 and p99 were
4.27, 14.22 and 53.64 ms. Platform overhead p50 was 2.82 ms and p99 was
24.04 ms. API RSS peaked at 255 MiB and stayed below 230 MiB in the last
minute. Minimum sampled heap was 46.8 MiB in the first minute and 49.4 MiB
in the last. The runner records these windows in `api.minuteSamples`.

For a staging repeat, put k6, PostgreSQL and the proxy on separate hosts.
Start with two API vCPUs and 1 GiB for the API process, measure the worker
separately and recheck at 250 fake operations/s and 10 proxy operations/s.
Increase in small steps with enough VUs to cover response time at the target
arrival rate. Use representative document sets, output lengths and uneven
tenant traffic before deciding on capacity. Treat these as initial test settings.

The 10 ms p99 overhead target was missed even at the lighter fixed rates.
The short runs cannot establish the representative week required by
[ADR 0023](../adr/0023-data-plane-snapshot-contract-go-deferred.md) or the
[service objectives](slos-and-alerts.md). The current evidence supports
profiling database admission and the proxy before a language change.
