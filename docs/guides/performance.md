# Performance and load test results

In our reference tests, routing through Praetor and LiteLLM added **37 ms**
to a typical request and **35 ms** to the first streamed text. The API, worker,
database, proxy and load generator shared two vCPUs and 8 GiB of RAM. These
measurements use a simulated provider with a 25 ms delay. Real networks and
model generation times will vary.

## How much time does Praetor add?

Each row compares 200 pairs of requests in randomized order after warm-up.
The median (p50) represents a typical call. The p95 column shows the extra
time that 95% of pairs stayed within.

| Measurement         | Direct p50 | Through Praetor and LiteLLM p50 | Added p50 | Added p95 |
| ------------------- | ---------: | ------------------------------: | --------: | --------: |
| Standard response   |    26.9 ms |                         64.2 ms |   37.3 ms |   66.9 ms |
| First streamed text |    26.9 ms |                         61.9 ms |   34.9 ms |   70.4 ms |
| Complete stream     |    87.7 ms |                        126.1 ms |   37.5 ms |   70.8 ms |

Praetor's internal overhead was **2.85 ms median** for standard calls.
The full comparison also includes gateway processing and transport. At 10
requests/s, separate direct and proxied runs measured 26.8 and 61.8 ms median.

## What happened under load?

| Test                              | Observed result                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------- |
| Fake gateway, 500 requests/s      | No dropped starts, 31 ms p95. At 850/s the generator missed 957 starts.                        |
| LiteLLM, 10 requests/s            | No dropped starts, 121 ms p95. At 30/s it missed 10 starts and at 50/s it missed 452.          |
| 1,000 virtual users for 5 seconds | 1,819 successful fake invokes, 3.92 s p95                                                      |
| 500 streaming virtual users       | 11,168 short fake streams, 798 ms p95                                                          |
| One hour at 20 requests/s         | All 72,000 fake invokes succeeded. Internal p99 overhead reached 24 ms against a 10 ms target. |

A dropped start means the load generator had no free virtual user to send a
scheduled request. In a separate 250-user stress test, 252 responses failed
validation. The repeat passed and the original cause remains unknown.

Across 31 load measurements, ledger counts matched 340,106 successful operations.
All 5,927 cross-customer probes returned HTTP 403. Repeat the tests on your
hardware before choosing capacity.

[Run the benchmarks and see detailed results](../operations/performance.md) · [Connect monitoring](../operations/monitoring.md)
