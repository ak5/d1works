# D1Works v0.1.0-alpha.1 performance

Two disposable Cloudflare deployments on 31 December 2026 ran the same release archive. All 1,000 timed requests reached the caller through Singapore (SIN). Each deployment used different temporary resources. Both passed tenant isolation, rollback, binary values, session bookmarks, prompt history and inference replay, hourly summaries and KV checks. All temporary resources were removed.

**The gateway cost varied.** Static routing added 13.19 ms and 1.65 ms respectively to the client median for a Drizzle point read on the same shard. A direct service control in the second deployment also showed a measurable cost. Plan for variability and measure your own application before committing to a latency budget.

## Client latency

Median milliseconds, ten observations per path per deployment, after two warmups. Each cell gives **first run / second run**. The manual and routed queries access identical data on the same physical shard. The registry makes one extra lookup per execution, including a batch.

| Drizzle operation | Manual tenant predicate | Static routing | Live registry | Shard reads / writes |
| --- | ---: | ---: | ---: | ---: |
| Point | 70.39 / 64.77 | 83.58 / 66.42 | 88.21 / 81.65 | 1 / 0 |
| 16-row page | 72.31 / 60.64 | 82.94 / 64.99 | 89.55 / 75.26 | 16 / 0 |
| Join with owner | 71.19 / 61.07 | 78.70 / 67.29 | 88.48 / 77.16 | 32 / 0 |
| Eight reads in one batch | 66.64 / 63.59 | 82.28 / 65.86 | 87.14 / 77.94 | 8 / 0 |
| Update and return | 71.78 / 65.72 | 77.53 / 66.69 | 87.20 / 79.56 | 2 / 1 |

The matching raw queries exposed D1 row counters. Both deployments preserved shard reads and writes across all five workloads. The registry lookup control read two additional rows. Each routed operation made one service call. Drizzle's unbatched positional reads omit D1 metadata.

## Investigating the 5 ms threshold

The first deployment exceeded the investigation threshold for both raw (+13.61 ms) and Drizzle (+13.19 ms) point queries. Direct global Drizzle and unscoped gateway medians were 70.93 and 85.14 ms, so tenant SQL rewriting was not required for a slowdown. Mean D1 SQL time for the raw manual and static point reads was 0.11 and 0.16 ms. That difference does not explain the observed client delay.

The repeat deployment used the identical gateway binary. The raw and Drizzle point deltas fell to +2.49 and +1.65 ms. We added 200 interleaved controls across ten requests. Elapsed times below were measured inside the calling Worker, excluding the trip from the external client.

| Control, 40 measurements each | Median ms | p95 ms |
| --- | ---: | ---: |
| Direct D1 point read | 9 | 12 |
| Private JavaScript service, no SQL | 3 | 5 |
| Private Rust service, no SQL | 2 | 4 |
| Private JavaScript service, fixed point read | 15 | 22 |
| Private Rust service, scoped point read | 15 | 21 |

The JavaScript control measured a median 9 ms inside its own D1 call. Both no-SQL checks returned a fixed 404. The controls show service overhead even with a trivial handler. They do not identify the exact cause of the first run's delay or isolate Rust CPU cost. The 6 ms difference between the second run's in-Worker point medians is a separate measurement from the external client comparison.

Keep static routes while the map fits and placement can change via deployment. Batch related operations on one shard. For one database with no tenant routing requirement, try direct D1 with the temporal helpers. None of these samples establish an upper bound, sustainable throughput, billed CPU or production p99.

[Method](benchmarks.md) · [First run](../results/drizzle-remote-first.json) · [Second run and controls](../results/drizzle-remote.json) · [Interactive second-run report](../results/drizzle-remote.html) · [Platform costs](platform.md)
