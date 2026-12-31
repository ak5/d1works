# Local Drizzle and sharding benchmarks

Run from the project root after building TypeScript and Rust. Both commands use fresh local databases and synthetic owners and documents.

```sh
nice -n 10 pnpm bench:drizzle
nice -n 10 pnpm bench:sharding
```

Each command replaces its own HTML report and JSON under `results/`. Run one command at a time. Increase the workload explicitly for a longer experiment.

```sh
nice -n 10 env ROWS=1000 ROUNDS=100 pnpm bench:drizzle
nice -n 10 env SHARDS=1,2,5,10,50,100 ROWS=128 CONCURRENCY=4 ROUNDS=1000 pnpm bench:sharding
```

The second example initializes 100 databases. Start with the defaults of 128 documents per tenant, 12 rounds, 1/2/5 active shards and four concurrent clients. The ranges are 32–10,000 documents, 1–10,000 rounds, 1–100 shards, and 2–16 clients for sharding.

## Drizzle

Compare the same columns, values and order across ten paths. Try a point read, 16-row page, 16-row owner join, batch of eight point reads and update with returning. Two warmups per path precede the timed samples. The starting path rotates between rounds. Each write changes the last document so that the read fixtures stay fixed.

| Paths to compare | What changes |
| --- | --- |
| Direct vs gateway | Route the query through the Rust Worker on an equivalent global database |
| On shard vs tenant | Let the gateway choose the shard and add tenant scope to the same physical data |
| Tenant vs registry | Add a primary D1 lookup per execution, including one per batch |
| Raw vs Drizzle on each route | Include query construction and result mapping by the official D1 driver |

All paths execute inside the same caller Worker. Raw controls compile the same Drizzle-generated SQL before starting the inner Worker timer. The outer client timer includes that setup as well as transport and fixture assertions. All clients prepare and bind during timing. The on-shard controls explicitly constrain the document and its owner to the tenant. A second tenant shares IDs on that shard. Every result is checked against the expected values. The run also verifies that writes leave the other tenant's last document unchanged.

## Sharding

Both routes use raw bindings to isolate routing overhead. Each scenario runs a fixed number of operations, the largest of rounds, concurrency and ten times the largest requested shard count. One warmup runs per tenant and query type. The fixture provisions at least two shards for the noisy neighbor comparison. Only the specified shards receive timed traffic in each balanced or skewed scenario.

- Balanced reads rotate through tenants with one tenant per active shard.
- Skewed reads send nine of every ten lookups to the first shard. The remaining requests rotate through the other shards.
- One client repeatedly reads a page up to 256 documents while the other clients read a single document. Compare the point latency when the neighbor shares the shard and when it uses a separate shard. The two roles have separate rows. Their throughput uses the duration of the entire mixed run.

## Interpret the numbers

- Latency includes the local binding, gateway when present, and client decoding. Drizzle ops/s uses reciprocal mean serial latency. Concurrent ops/s uses elapsed wall time including client result checks. Small sample p95 and p99 values often equal the maximum.
- JSON `calls` counts D1 client executions. `fetches` counts actual gateway fetches. The benchmark requires one execution even for a batch, with one gateway fetch on routed paths and zero on direct paths. The live registry adds a separate lookup. The calculator adds the registry control (two rows in these runs) to the measured shard reads on registry paths. These counts exclude internal transport and retries.
- Reads and writes sum D1 metadata over all statements in each operation. Drizzle's positional `raw()` on unbatched selects and returning statements omits this metadata. Compare the matching raw control for counters. Reply bytes measure JSON-encoded application rows. DB bytes show the mean footprint of the database reached per operation.
- Model a single result at a time in the cost calculator. Include all shards separately for account storage and include all workloads for account quotas. Local row counters, SQL timings and the editable CPU estimate need deployed validation. A shared local runtime cannot establish regional latency, production shard throughput or billing.

## Service permissions on Cloudflare

Run `nice -n 10 pnpm bench:roles:remote` with the [packed Gateway](../CONTRIBUTING.md#gateway-checks) and an authorized test account. This uses a separate [invoice fixture](../examples/billing) with one D1 database and four private Workers. The [results and method](service-permissions.md) compare direct D1, fixed TypeScript RPC, a read-only Gateway and service roles with handwritten or automatic account filters.

## Disposable Cloudflare comparison

Run `nice -n 10 pnpm test:smoke` after building both packages. It packs both archives and exercises them locally. Use `nice -n 10 pnpm bench:drizzle:remote` with those same archives only when an authorized Cloudflare account has capacity for disposable resources.

The script generates Wrangler configs using the packaged CLI. It creates four D1 databases (global, registry and two shards), one KV namespace, three private Rust Workers, a private JavaScript control and a temporary authenticated caller. Service bindings connect the caller to the private Workers. All SQL uses synthetic fixtures. The caller never accepts an arbitrary SQL string. Only the authenticated caller uses workers.dev. The script generates a random resource prefix and attempts deletion in reverse order in a finally block. Inspect the printed prefix if interrupted. Never commit credentials or include them in reports.

Each comparison uses 64 documents per tenant and ten timed rounds after two warmups per cell. The runner caps the smoke loop at 650 requests, excluding readiness probes. The script only retries a recognized pre-handler rollout page. A limit on caller requests cannot guarantee a maximum bill. Setup also uses D1 and KV.

To separate transport from client network time, each of ten additional requests performs four rounds of five controls inside the caller. The controls measure a direct D1 read, a JavaScript service returning 404, the packaged Rust service returning 404, a JavaScript service making a fixed D1 read, and a matching tenant query through Rust. Each point read must return the same title and report one row read. The JavaScript control reports its own elapsed wait. Worker timers have limited resolution and do not measure billed CPU.

See the [deployed results](performance.md), [interactive report](../results/drizzle-remote.html) and [individual measurements](../results/drizzle-remote.json). Ten external measurements per cell give the maximum for both nearest-rank p95 and p99. Treat the medians as directional. The 100-shard simulation ran locally. These tests do not establish cold-start distributions, billed CPU, replica behavior, multi-region propagation or sustainable production throughput.
