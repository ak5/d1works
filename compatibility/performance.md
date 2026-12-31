# D1Works v0.1.0-alpha.2 performance

**For a single indexed lookup, the optional gateway added 8.32 ms to the median Drizzle request.** Both paths read one row. Direct shard selection runs in the application Worker, so it avoids the extra service call.

We tested the GitHub archive on Cloudflare on 31 December 2026. The direct D1 test applied generated migrations, ran Drizzle and compiled SQL through a remote binding, and checked the result with a separate Wrangler command. It covered history, recorded and effective time, five-minute intervals, immediate and deferred hourly summaries, corrections across hours, deletes and rollback.

## Gateway comparison

All 500 timed requests reached the caller in Singapore (SIN). Each cell shows the median client time in milliseconds for ten observations after two warmups. The app selected a shard directly and applied a tenant filter for the baseline. The static gateway chose the same shard and added the filter. The registry gateway also looked up the tenant’s placement in D1.

| Drizzle operation | Direct shard | Static gateway | Registry gateway | Shard rows read / written |
| --- | ---: | ---: | ---: | ---: |
| Point read | 58.10 | 66.42 | 70.48 | 1 / 0 |
| 16-row page | 57.42 | 57.85 | 68.92 | 16 / 0 |
| 16-row join | 56.58 | 60.57 | 66.44 | 32 / 0 |
| Batch of eight reads | 54.46 | 59.61 | 73.83 | 8 / 0 |
| Update with returning | 56.65 | 61.08 | 70.04 | 2 / 1 |

Drizzle omits D1 metadata for some reads. The equivalent raw SQL queries supplied the row counts. Each route used the same shard row counts for each operation. The registry lookup read two additional rows per execution, including one lookup per batch.

## Why the point read exceeded 5 ms

The client measured an extra 8.32 ms for Drizzle and 0.63 ms for the matching raw query. Inside the calling Worker, both comparisons went from a median of 8 ms to 12 ms. The raw queries spent a mean of 0.14 ms and 0.18 ms in D1 SQL execution. That small SQL difference cannot explain the full client delay.

We also ran 200 interleaved controls inside the caller. This excludes the client’s connection to Cloudflare. Each path had 40 observations.

| Operation inside the caller | Median ms | p95 ms |
| --- | ---: | ---: |
| Direct D1 read | 7 | 11 |
| JavaScript service, fixed response | 2 | 3 |
| Rust service, fixed response | 1 | 2 |
| JavaScript service, fixed D1 read | 10 | 14 |
| Rust gateway, tenant D1 read | 10 | 13 |

Both services added a median of 3 ms compared with a direct read in the same round. The Rust gateway took longer than direct D1 in 36 of 40 rounds. The JavaScript control took longer in 37. These results show the cost of a service call. They cannot isolate the cost of Rust or SQL rewriting, or predict a particular application’s latency. The [previous three deployments](https://github.com/ak5/d1works/blob/v0.1.0-alpha.1/compatibility/performance.md) also showed variation.

## Verification

The gateway tests passed for tenant isolation, rollback, session bookmarks, binary values, prompt replay, hourly summaries and KV snapshots. The run used 616 caller requests including warmups, setup and controls. All temporary databases, Workers and the KV namespace were removed.

The [hourly ingestion benchmark](../results/extensions.json) uses local D1. Treat its row counts separately from the hosted latency results above. These tests do not establish sustained throughput, billed CPU or production tail latency.

Archive SHA-256 for `d1works-0.1.0-alpha.2.tgz`

```text
781f7f651e1b6c2ebdcf1eda26c4d4774cd24e91e7b08f1671c5ad9c2f11969d
```

[Method](benchmarks.md) · [Hosted measurements](../results/drizzle-remote.json) · [Interactive report](../results/drizzle-remote.html) · [Platform costs](platform.md)
