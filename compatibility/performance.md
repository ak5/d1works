# D1Works v0.1.0-alpha.1 performance

Three disposable Cloudflare deployments ran on 31 December 2026. The first two used the same candidate archive. The third used the final package after normalizing source paths in the Wasm build. All 1,500 timed requests reached the caller through Singapore (SIN). Each deployment used different temporary resources. All three passed tenant isolation, rollback, binary values, session bookmarks, prompt history and inference replay, hourly summaries and KV checks. All temporary resources were removed.

**The gateway cost varied.** Compared with manually scoping the same physical shard, static routing added 13.19 ms, 1.65 ms and 9.48 ms to the median Drizzle point read across the three deployments. The JavaScript controls also showed service overhead. Plan for variability and measure your own application before committing to a latency budget.

## Client latency

Median milliseconds, ten observations per path per deployment, after two warmups. Latency cells give **first / second / final package**. The manual and routed queries access identical data on the same physical shard. The registry makes one extra lookup per execution, including a batch.

| Drizzle operation | Manual tenant predicate | Static routing | Live registry | Shard reads / writes |
| --- | ---: | ---: | ---: | ---: |
| Point | 70.39 / 64.77 / 68.89 | 83.58 / 66.42 / 78.37 | 88.21 / 81.65 / 88.29 | 1 / 0 |
| 16-row page | 72.31 / 60.64 / 68.06 | 82.94 / 64.99 / 78.32 | 89.55 / 75.26 / 85.07 | 16 / 0 |
| Join with owner | 71.19 / 61.07 / 75.20 | 78.70 / 67.29 / 82.54 | 88.48 / 77.16 / 84.35 | 32 / 0 |
| Eight reads in one batch | 66.64 / 63.59 / 73.60 | 82.28 / 65.86 / 79.43 | 87.14 / 77.94 / 95.37 | 8 / 0 |
| Update and return | 71.78 / 65.72 / 74.38 | 77.53 / 66.69 / 78.79 | 87.20 / 79.56 / 92.02 | 2 / 1 |

The matching raw queries exposed D1 row counters. All three deployments preserved shard reads and writes across all five workloads. The registry lookup control read two additional rows. Each routed operation made one service call. Drizzle's unbatched positional reads omit D1 metadata.

## Investigating the 5 ms threshold

The first deployment exceeded the investigation threshold for both raw (+13.61 ms) and Drizzle (+13.19 ms) point queries. Direct global Drizzle and unscoped gateway medians were 70.93 and 85.14 ms, so tenant SQL rewriting was not required for a slowdown. Mean D1 SQL time for the raw manual and static point reads was 0.11 and 0.16 ms. That difference does not explain the observed client delay.

The second deployment used the identical gateway binary. The raw and Drizzle point differences fell to +2.49 and +1.65 ms. In the second and final deployments we added 200 interleaved controls per run across ten requests. Each latency cell below gives **second / final package**, measured inside the calling Worker, excluding the trip from the external client.

| Control, 40 measurements per run | Median ms | p95 ms |
| --- | ---: | ---: |
| Direct D1 point read | 9 / 11 | 12 / 20 |
| Private JavaScript service, no SQL | 3 / 5 | 5 / 13 |
| Private Rust service, no SQL | 2 / 4 | 4 / 13 |
| Private JavaScript service, fixed point read | 15 / 21 | 22 / 28 |
| Private Rust service, scoped point read | 15 / 19 | 21 / 26 |

The JavaScript control measured medians of 9 and 11 ms inside its own D1 call. Both no-SQL checks returned a fixed 404. The controls show service overhead even with a trivial handler. They do not identify the exact cause of the first run's delay or isolate Rust CPU cost.

On the final archive, the client point-read differences were +6.00 ms for raw SQL and +9.48 ms for Drizzle. Mean D1 SQL time for the raw manual and static reads was 0.17 and 0.20 ms. Both measured service paths added multiple milliseconds even though SQL execution times were similar. The release package SHA-256 is `ad5b6493e44ad76bcc171993606805acab08d6daebc2adeea50884840c83adb1`.

Keep static routes while the map fits and placement can change via deployment. Batch related operations on one shard. For one database with no tenant routing requirement, try direct D1 with the temporal helpers. None of these samples establish an upper bound, sustainable throughput, billed CPU or production p99.

[Method](benchmarks.md) · [First run](../results/drizzle-remote-first.json) · [Second run and controls](../results/drizzle-remote-second.json) · [Final package](../results/drizzle-remote.json) · [Interactive final report](../results/drizzle-remote.html) · [Platform costs](platform.md)
