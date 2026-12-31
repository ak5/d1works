# What does a permission check cost on D1?

**A single invoice lookup took 8 ms directly and 13 ms through the Gateway with roles at the median.** Eight lookups in one batch also took 13 ms through that Gateway. D1 read the same number of rows on every path.

The [billing example](../gateway/README.md#service-roles) has two invoices. Support needs to check one invoice at a time or look up several at once. We compared four ways to make those reads on hosted Cloudflare D1.

| Path | What the calling Worker receives | Who decides what it can read |
| --- | --- | --- |
| Direct D1 | A full D1 binding | Application code |
| [TypeScript RPC](role-rpc.ts) | One fixed method for invoice lookups | The RPC implementation |
| [Read-only Gateway](../gateway/README.md#read-only-reports-on-one-database) | A private service binding | One table list for all callers |
| [Gateway with roles](../gateway/README.md#service-roles) | A private binding with the `support` role | A separate table list for each role |

Use direct D1 if the calling Worker can have full access. A fixed RPC method is a good fit when the caller needs just one operation. Use the Gateway if callers need to write their own queries with prepared statements or Drizzle and you want one place to enforce permissions.

## Hosted results

We tested the alpha.3 development archive on 31 December 2026 UTC. The caller and D1 reported Singapore (`SIN`) for every measured read. The table shows the [final deployment](../results/roles-remote.json). Times are in milliseconds.

| Path | One lookup median | One lookup p95 | Batch of eight median | Batch of eight p95 | Service calls per lookup or batch |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct D1 | 8 | 12 | 8 | 12 | 0 |
| TypeScript RPC | 12 | 16 | 13 | 21 | 1 |
| Read-only Gateway | 13 | 21 | 14 | 19 | 1 |
| Gateway with roles | 13 | 19 | 13 | 18 | 1 |

Every point read cost **one row read and zero writes**. Every batch cost **eight rows read and zero writes**. The permission check required no additional D1 query. The Gateway archive was 256,596 bytes. The uncompressed Wasm module was 654,213 bytes. The [plain client](README.md#package-sizes) stayed at 1,319 bytes after minification and gzip.

## Where the time goes

On the final deployment, a call without D1 took a median of 2 ms on each service. Mean SQL time on D1 was 0.106 ms for a direct lookup and 0.110 ms through the role Gateway. The role path took longer than direct D1 in 46 of 48 rounds. The difference between their medians was 5 ms. Comparing the two times within each round gave a median difference of 4 ms.

In an [earlier deployment](../results/roles-remote-first.json), point reads took 10 ms on direct D1, 19 ms through RPC, 13 ms through the read-only Gateway and 17 ms through the role Gateway at the median. The role path was slower than direct D1 in 46 of 48 rounds. Mean D1 SQL time changed from 0.113 ms to 0.120 ms. The extra 7 ms exceeded our 5 ms investigation threshold.

Calling the role Gateway without D1 took 4 ms at the median in that deployment. The matching batch of eight reads cost 7 ms more than direct D1 at the median, the same difference as one lookup. The extra service call accounts for some of the elapsed time. The rest includes preparing the query, transporting values and results, checking permissions and waiting for D1. The comparison cannot separate all these costs.

The final build also checks role names and rejects conflicting permission settings in the Worker. The deployments used separate databases. Compare the paths within each run. The difference between runs does not show how much those checks cost.

### CPU samples

After timing the reads, the runner calls one path at a time. It captures up to 16 [Wrangler live events](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/) for the Worker that talks to D1. For the direct path that is the caller. For the other paths it is the private service. These samples exclude the upstream caller on those three paths. They cannot establish the total CPU charge for a request.

| Worker that calls D1 | One lookup mean CPU (ms) | Samples | Batch mean CPU (ms) | Samples |
| --- | ---: | ---: | ---: | ---: |
| Direct caller | 0.08 | 13 | 0.00 | 11 |
| TypeScript RPC | 0.07 | 14 | 0.09 | 11 |
| Read-only Gateway | 0.82 | 11 | 0.82 | 11 |
| Gateway with roles | 0.55 | 11 | 0.91 | 11 |

The [CPU counter](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/account/workers_trace_events/#cputimems) reports whole milliseconds. A zero reading can include work below that precision. A single 37 ms sample raised the mean for read-only point queries in the earlier deployment. We kept that sample. Do not assume every invocation will fit the Free plan.

## What the test measures

All paths use the same indexed query. The [caller](role-worker.ts) prepares and binds it for direct D1 and both Gateway paths. The RPC service prepares the query itself. A point read requests invoice 1042. A batch alternates between invoices 1042 and 1043 for eight statements. The [runner](roles-bench.mjs) checks every result, row count and service call count.

Each deployment uses a new D1 database and four private Workers. We rotate the starting path each round, discard four warmup rounds and keep 48 observations per path and workload. The caller times each operation through result decoding. This excludes the connection to the machine running Wrangler. We use the nearest rank for the median and 95th percentile (p95). These small samples describe serial reads of two rows. They cannot predict sustained throughput or the cost of large results.

We also time three calls without D1. The RPC service returns `true`. Both Gateway deployments return HTTP 404 on an unused path before parsing any SQL. These controls include service transport and response handling. Subtracting their medians from query latency cannot isolate the cost of parsing SQL.

## How to budget for the extra Worker

The [D1 invocation limit](https://developers.cloudflare.com/d1/platform/limits/) counts a batch as one query. [D1 row charges](https://developers.cloudflare.com/d1/platform/pricing/) include each statement. For this workload, a batch saves seven calls compared with eight separate reads. Both approaches read eight rows.

- **Free.** At 100,000 incoming requests per day with one batch each, the fixture would read 800,000 of the 5 million daily D1 rows. That uses the full daily Worker request allowance. Test your own CPU usage against the [10 ms limit per invocation](https://developers.cloudflare.com/workers/platform/limits/#cpu-time).
- **Paid.** At 10 million such requests a month, 80 million reads fit within the 25 billion included D1 reads. The 30 million included CPU milliseconds allow an average of 3 ms across both Workers per incoming request if nothing else uses that allowance. On [Workers Standard](https://developers.cloudflare.com/workers/platform/pricing/#service-bindings), the service call adds CPU usage without another incoming request fee.

The examples assume no other account usage. Allow for authentication, other queries, writes and storage. See [platform budgets](platform.md) for cost examples with writes.

## Repeat the measurement

Build and pack the [Gateway archive](../CONTRIBUTING.md#gateway-checks). Sign in to Wrangler and select a test account with `CLOUDFLARE_ACCOUNT_ID` if necessary. This command creates resources and can incur charges.

```sh
nice -n 10 pnpm bench:roles:remote
```

The [package test](package.mjs) installs the archive in a clean project, generates two private Gateway deployments and applies the [sample migration](../examples/billing/migrations/0001_invoices.sql). It also deploys the caller and the TypeScript service. The caller has all four bindings only for the comparison. In an application, give each Worker only its authorized binding.

The runner replaces [results/roles-remote.json](../results/roles-remote.json). It then exercises the billing update and checks the stored rows through Wrangler. Cleanup removes the four Workers and the database. If interrupted, check the printed database name and Workers with suffixes `-gateway`, `-reader`, `-rpc` and `-caller`.
