# What does an account filter cost on D1?

An invoice lookup took **5 ms directly and 9 ms through the Gateway** at the median. With the Gateway, both a handwritten account filter and an automatic filter took 9 ms. Both read one row.

The [support role](../gateway/README.md#limit-reads-to-one-account) lets an application select an authorized account once per request. We measured two costs separately.

- To measure the extra service call and permission checks, compare direct D1 with the Gateway role that uses a handwritten filter.
- To measure the automatic filter, compare the two roles on the same Gateway. Both roles have the same table list. Only one has `scopeColumn`.

## Hosted results

We tested the alpha.3 development archive on 31 December 2026 UTC. The caller and D1 reported Singapore (`SIN`) for all [750 measurements](../results/scopes-remote.json). Each cell gives the **median / p95 in milliseconds**.

| Path | One invoice | Eight invoices in one batch | Sum of 64 invoices | Service calls per operation |
| --- | ---: | ---: | ---: | ---: |
| Direct D1 | 5 / 7 | 6 / 8 | 5 / 7 | 0 |
| [TypeScript RPC](role-rpc.ts) | 9 / 12 | 9 / 11 | 9 / 11 | 1 |
| [Read-only Gateway](../gateway/README.md#read-only-reports-on-one-database) | 9 / 12 | 10 / 15 | 9 / 12 | 1 |
| Gateway role, handwritten filter | 9 / 11 | 10 / 14 | 9 / 12 | 1 |
| Gateway role, automatic filter | 9 / 11 | 10 / 13 | 9 / 13 | 1 |

D1 reported **1, 8 and 65 rows read** respectively on every path. The sum covered 64 matching invoices. No operation wrote rows. The automatic filter used one bound parameter per statement and required no additional D1 queries.

For all three workloads the median difference between the two roles was 0 ms, including when we compared each pair within the same round. The automatic path took longer than direct D1 in every round. Its median difference from direct D1 was 4 ms. Calls to the private services without D1 took 1–2 ms at the median. The rest includes SQL checks, transport, D1 access and result handling.

These measurements cover serial reads with small results. They do not predict throughput or latency in other regions. Two tests with only two invoices and no account filter showed how much the difference can vary. The role Gateway added [7 ms in one deployment](../results/roles-remote-first.json) and [5 ms in another](../results/roles-remote.json) at the median for one lookup.

## Where the database does the work

The [caller](role-worker.ts) reads eight distinct invoice numbers in one batch. To count open invoices and sum their value, the app can supply the account ID in the query.

```sql
SELECT count(*) AS n, sum(amount_cents) AS cents
FROM invoices WHERE status = ? AND account_id = ?
```

With the automatic filter the app supplies only the status in the SQL. The Gateway adds a [filtered common table expression](../gateway/README.md#limit-reads-to-one-account) for `invoices`. The local SQLite query plan used the integer primary key for lookups and `invoices_by_account(account_id, status)` for totals in both cases.

| Mean D1 SQL time (ms) | One invoice | Batch of eight | Sum |
| --- | ---: | ---: | ---: |
| Direct | 0.094 | 0.217 | 0.138 |
| Role, handwritten | 0.095 | 0.242 | 0.167 |
| Role, automatic | 0.133 | 0.285 | 0.172 |

## Worker CPU

The [runner](roles-bench.mjs) collects [live Worker events](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/) in a separate pass after the latency test. Each cell gives the **mean CPU time in milliseconds** and the sample count in parentheses.

| Worker that calls D1 | One invoice | Batch of eight | Sum |
| --- | ---: | ---: | ---: |
| Direct caller | 0.27 (11) | 0.00 (12) | 0.00 (11) |
| TypeScript RPC | 0.00 (11) | 0.00 (12) | 0.00 (11) |
| Read-only Gateway | 1.21 (14) | 0.18 (11) | 0.18 (11) |
| Role, handwritten | 0.43 (14) | 0.36 (11) | 0.09 (11) |
| Role, automatic | 0.08 (13) | 1.18 (11) | 0.09 (11) |

The automatic filter had a higher sample mean for a batch. The largest scoped batch sample was 5 ms. The [CPU counter](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/account/workers_trace_events/#cputimems) reports whole milliseconds. Small samples and rounding limit the comparison. A zero can include work below the counter’s resolution. Service samples exclude the calling Worker’s CPU.

## How to budget for the extra Worker

A [D1 batch](https://developers.cloudflare.com/d1/platform/limits/) counts as one query against the invocation limit. [D1 charges for rows](https://developers.cloudflare.com/d1/platform/pricing/) across all the statements. A batch of eight lookups saves seven service calls and still reads eight rows.

- **Free.** At 100,000 incoming requests per day, one batch each would read 800,000 of the 5 million daily D1 rows. One sum each would read 6.5 million rows. Check your own CPU usage against the [10 ms limit per invocation](https://developers.cloudflare.com/workers/platform/limits/#cpu-time).
- **Paid.** At 10 million requests a month, one sum each would use 650 million of the 25 billion included D1 reads. [Workers Standard](https://developers.cloudflare.com/workers/platform/pricing/#service-bindings) counts CPU across both Workers. The service call adds no incoming request fee. The included 30 million CPU milliseconds allow an average of 3 ms per incoming request across both Workers at that volume.

These examples assume no other account usage. Allow for authentication, other queries, writes and storage. See [platform budgets](platform.md) for cost examples with writes.

## Repeat the measurement

Build and pack the [Gateway archive](../CONTRIBUTING.md#gateway-checks). Sign in to Wrangler and select a test account with `CLOUDFLARE_ACCOUNT_ID` if necessary. This command creates resources and can incur charges.

```sh
nice -n 10 pnpm bench:roles:remote
```

The [package test](package.mjs) applies the [billing migration](../examples/billing/migrations/0001_invoices.sql) to a new D1 database. It adds 4,096 invoices across 64 accounts to the two example invoices. The test selects one of the 64 accounts. The caller has all five bindings for the comparison. Give each application only its authorized binding.

Each round rotates the starting path. The runner drops five warmup rounds and keeps 50 observations per path and workload. The calling Worker times each operation through result decoding. This excludes the connection to the machine running Wrangler. We use nearest rank for the median and 95th percentile. The runner checks every result, service call count and row count.

The runner replaces [results/scopes-remote.json](../results/scopes-remote.json). It then exercises the billing update and checks the stored example rows through Wrangler. Cleanup removes the four Workers and the database. If interrupted, check the printed database name and Workers with suffixes `-gateway`, `-reader`, `-rpc` and `-caller`.
