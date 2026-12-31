# Capacity planning for pooled D1

Start with a small pool of bound D1 databases. Place tenants that need independent write capacity on separate shards. Every query on a single database shares its serialized execution path. Splitting the data helps only when traffic also spreads across shards. A burst against one tenant can still queue behind its own writes. [D1 throughput and limits](https://developers.cloudflare.com/d1/platform/limits/)

## Choose a routing strategy

The [gateway](../gateway/rust/src/routing.rs) reads one `D1WORKS_ROUTES` variable. Both modes include table metadata and require every target shard to be bound to the deployed Worker.

| Mode | Cost per tenant request or batch | Operational constraint |
| --- | --- | --- |
| Static `tenants` map | Parse config, no registry SQL | Deploy changes to tenant placement. Measure the entire serialized variable against the [5 KB limit](https://developers.cloudflare.com/workers/platform/limits/). |
| Live `registryVersion` | One primary D1 lookup in `DB`, then one shard call | Requires an active tenant, ready shard and matching version. The registry is a shared dependency on every routed request. |

With the [fixture's seven tables](fixture.mjs), two read-only declarations, 36-byte ASCII tenant IDs and nine-byte binding names, compact static JSON takes 4,451 bytes for 80 tenants and 5,471 bytes for 100. Recalculate after schema changes. Registry mode removes the tenant list from the variable. Table metadata still has to fit.

The live lookup joins two tables and uses `first()`. The benchmark records one expected lookup separately. Shard counters omit the registry's scanned rows. Capture the registry database's own [row metrics](https://developers.cloudflare.com/d1/platform/pricing/) before setting a production budget. A live placement change and an in-flight shard write use separate databases. Pause routing and drain existing writes before moving a tenant.

[D1 limits](https://developers.cloudflare.com/d1/platform/limits/) allow 10 databases per Free account. Reserving one global database leaves up to nine shards on an otherwise empty account. Paid allows one million databases per account, with the first 100,000 included and $0.10/month for each additional database. A single Worker has 1 MB of binding metadata, roughly 5,000 D1 bindings before allowing for other values. A registry cannot create new bindings at runtime.

## Measure work per operation

The [local Drizzle run](benchmarks.md) used 1,000 documents per tenant and 100 timed samples per path. Mean raw D1 counters matched between explicit on-shard queries and the static tenant gateway. These observations describe the fixture's SQL work. They establish no deployed latency or throughput.

| Operation | Shard reads | Shard writes | Free operations/day from D1 rows alone |
| --- | ---: | ---: | ---: |
| Point | 1 | 0 | 5,000,000 |
| Page of 16 | 16 | 0 | 312,500 |
| Join 16 documents to their owner | 32 | 0 | 156,250 |
| Eight point reads in one batch | 8 | 0 | 625,000 |
| Title update | 2 | 1 | 100,000 |

The tenant gateway used one service fetch per operation, including the eight-statement batch. A [D1 batch](https://developers.cloudflare.com/d1/platform/limits/) consumes one query against the invocation limit. Each statement still contributes its own row charges and must fit 100 parameters and 100 KB of SQL after rewriting. Drizzle calls that return positional results lack counters. Use the matching raw control for planning.

## Budget requests, rows and CPU together

Allowances are account-wide. Free D1 daily limits reset at 00:00 UTC. Exceeding them can interrupt unrelated databases on the same account. Paid includes a $5 monthly Workers minimum. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) give these rates.

| Resource | Free | Paid included per month | Paid overage |
| --- | ---: | ---: | ---: |
| Worker requests | 100,000/day | 10M | $0.30/M |
| Worker CPU | 10 ms/invocation | 30M ms | $0.02/M ms |
| D1 rows read | 5M/day | 25B | $0.001/M |
| D1 rows written | 100,000/day | 50M | $1/M |
| D1 storage | 5 GB total, 500 MB/database | 5 GB, 10 GB/database | $0.75/GB-month |

[Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) add a subrequest and count toward the 32 Worker invocations per request. A private call to the gateway adds no second inbound request charge. Budget CPU for both Workers. SQL parsing, tenant rewriting, Wasm and JSON processing consume CPU. Waiting on D1 does not. The [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) include 128 MB per isolate shared by concurrent requests and a Paid HTTP CPU default of 30 seconds, configurable to 300 seconds. Local wall time cannot substitute for CPU telemetry.

- **Free day.** At 80,000 inbound requests each performing one join and one title update, the measured shard counters imply 2.72M reads and 80,000 writes. Live routing adds 160,000 registry lookups. At the two rows scanned per lookup in the synthetic control, total reads reach 3.04M. The [versioned edit](../results/extensions.json) added two writes including its history index, bringing the example to 240,000 daily writes, over Free. An affected secondary index can add another write.
- **Paid month.** At 1M inbound requests/day for 30 days with that same workload, static routing consumes 1.02B reads and 30M writes. Assuming 2 ms total CPU per inbound request and included storage, the estimate is $5 + $6 request overage + $0.60 CPU = **$11.60/month**. Two extra writes per update bring the estimate to **$51.60** at 90M total writes, before further indexes or storage. Beyond both row allowances, one extra write costs as much as 1,000 reads. Include retention deletes and maintenance.

## Other Cloudflare primitives

- [Read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/) requires D1 sessions. Ordinary calls, including the current registry lookup, use the primary. Carry the bookmark within the same tenant and database for sequential reads, and use `first-primary` when the first read needs the latest committed state. Replicas leave write capacity unchanged. [Replica queries incur normal row charges](https://developers.cloudflare.com/d1/platform/pricing/).
- [Workers KV](https://developers.cloudflare.com/kv/platform/pricing/) includes 100K reads and 1K writes/day on Free and 10M reads and 1M writes/month on Paid, then $0.50/M reads and $5/M writes. Consider it for disposable snapshots. [Propagation can take 60 seconds or more](https://developers.cloudflare.com/kv/concepts/how-kv-works/), so a stale placement or tenant pause could send a write to the wrong database.
- [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) offer synchronous transactions within an object. [Storage limits](https://developers.cloudflare.com/durable-objects/platform/limits/) are 1 GB per object on Free and 10 GB on Paid. [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) uses the same SQL row rates and allowances as D1, with 5 GB included and $0.20/GB-month overage. Also budget object requests and active duration. Free includes 100K requests and 13K GB-s/day. Paid includes 1M requests and 400K GB-s/month, then $0.15/M requests and $12.50/M GB-s. Model the 128 MB allocation over active wall time, accounting for overlapping requests and hibernation.
