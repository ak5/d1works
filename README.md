<div align="center">

# D1Works

**Materialized views, time-series queries, row history and sharding for Cloudflare D1**

[![Build and tests on main][checks-badge]][checks] [![Latest GitHub release][release-badge]][release] [![Cloudflare D1][d1-badge]][d1] [![Supported Drizzle version][drizzle-badge]][drizzle] [![MIT license][license-badge]][license]

[Install](#install) · [Examples](#materialized-views) · [Benchmarks](#benchmarks) · [Contribute](CONTRIBUTING.md)

</div>

D1Works is a TypeScript library that generates SQLite queries, tables and triggers for D1. The included Rust Worker routes queries across databases. You can use each feature independently.

| Feature | Example |
| --- | --- |
| [Materialized views](#materialized-views) | Track AI token usage without scanning every call on each dashboard refresh. |
| [Time-series queries](#time-series-queries) | Compare two prompt revisions during the same five minutes of a rollout. |
| [Row history](#row-history-and-bitemporal-queries) | Find the prompt and embedding index a request used before a rollback. |
| [Sharding](#sharding-across-d1-databases) | Run a shipping queue for stores that share a database or have their own. |

> [!IMPORTANT]
> **Alpha.** Materialized views and time-series queries are experimental. Use test data only. The project has not had an independent [security audit](SECURITY.md).

## Install

Install the [GitHub release](https://github.com/ak5/d1works/releases) in your Worker project. The examples use Node.js 22.18 or later and pnpm 10.

```sh
pnpm add https://github.com/ak5/d1works/releases/download/v0.1.0-alpha.1/d1works-0.1.0-alpha.1.tgz
```

For the query and history helpers, install Drizzle with `pnpm add drizzle-orm@0.45.4`. These helpers work directly with your existing D1 binding, `env.DB`.

For sharding, deploy the [included Rust Worker](cli/README.md). It accepts plain SQL and queries from the standard Drizzle driver.

## Materialized views

**Why did token usage double when traffic stayed flat?**

A support tool drafts replies to customer tickets. Its dashboard shows the number of model calls and the input tokens they consumed.

| Hour (UTC) | Calls | Input tokens | Tokens per call |
| --- | ---: | ---: | ---: |
| 09:00 | 120 | 108,000 | 900 |
| 10:00 | 120 | 216,000 | 1,800 |

The number of calls stayed the same. Each call used twice as many tokens on average.

This [local example](integrations/drizzle/timeseries.md#run-the-example) uses 240 simulated calls. A materialized view stores hourly counts and sums for each prompt. The dashboard reads the summaries each time it refreshes.

The first three examples use the same [Drizzle tables](examples/token-usage/queries.ts). [Run the migration](integrations/drizzle/timeseries.md#set-up-your-worker) once to create the history and summary tables.

```ts
import { drizzle } from 'drizzle-orm/d1'
import { materializedView, type HourlyAggregate } from 'd1works/drizzle'
import { calls } from './queries'

const hourlyTokens = materializedView('hourly_tokens', {
  series: calls.promptId,
  timestamp: calls.startedAt,
  value: calls.inputTokens,
  mode: 'immediate',
})

const db = drizzle(env.DB)
const start = Date.parse('2026-12-01T09:00:00Z') / 1000
const hours = await db.all<HourlyAggregate>(
  hourlyTokens.read('draft-reply', start, start + 7200),
)
```

If a provider corrects a token count, update the original call. A trigger adjusts the total for that hour.

The alpha supports hourly counts, sums and averages per series. You can [defer updates](integrations/drizzle/timeseries.md#update-modes) to reduce writes.

## Time-series queries

**Which revision used more tokens during the rollout?**

Between 10:10 and 10:20 UTC, the support tool sent traffic to both revisions. The hourly total combines them. Use `timeBucket` to compare them in five-minute intervals using the original calls.

```ts
import { and, avg, count, eq, gte, lt } from 'drizzle-orm'
import { timeBucket } from 'd1works/drizzle'

const from = Date.parse('2026-12-01T10:10:00Z') / 1000
const bucket = timeBucket(calls.startedAt, 300)
const comparison = await db.select({
  bucket,
  revision: calls.promptRevision,
  requests: count(),
  tokensPerCall: avg(calls.inputTokens).mapWith(Number),
}).from(calls).where(and(
  eq(calls.promptId, 'draft-reply'),
  gte(calls.startedAt, from),
  lt(calls.startedAt, from + 600),
)).groupBy(bucket, calls.promptRevision).orderBy(bucket, calls.promptRevision)
```

| Start (UTC) | Revision | Calls | Tokens per call |
| --- | ---: | ---: | ---: |
| 10:10 | 1 | 8 | 905 |
| 10:10 | 2 | 2 | 2,080 |
| 10:15 | 1 | 2 | 880 |
| 10:15 | 2 | 8 | 2,105 |

Revision 2 went from 20% to 80% of calls. It used more than twice as many tokens per call in both intervals.

## Row history and bitemporal queries

**Which prompt and search index did each call use?**

After a rollback, the live prompt points to the old index again. Each call still has the prompt ID and exact revision that the app used. Join both fields to the [row history](integrations/drizzle/temporal.md) to compare two calls from the rollout.

```ts
import { inArray, ne } from 'drizzle-orm'
import { history } from 'd1works/drizzle'
import { prompts } from './queries'

const revisions = history(prompts)
const inputs = await db.select({
  callId: calls.id,
  instructions: revisions.instructions,
  embeddingId: revisions.embeddingId,
}).from(calls).innerJoin(revisions, and(
  eq(revisions.id, calls.promptId),
  eq(revisions._revision, calls.promptRevision),
  ne(revisions._operation, 'delete'),
)).where(inArray(calls.id, ['call-140', 'call-141'])).orderBy(calls.id)
```

Both calls used the same instructions. The index changed from `help-sections-v3` to `help-pages-v1`. Check whether the new search returned whole articles instead of individual sections. The token counts alone cannot tell you why usage increased.

A [bitemporal query](integrations/drizzle/temporal.md#two-clocks-for-prompts-and-embeddings) can also account for a backdated correction. For example, a store corrects the start date of its holiday returns policy. Use `validAt` for the purchase date and `asOf` for the date of the report.

[Run the example](integrations/drizzle/timeseries.md#run-the-example) · [View the queries](examples/token-usage/queries.ts) · [Save the inputs for a model run](examples/prompts/README.md)

## Sharding across D1 databases

**How can a warehouse pack orders for several stores that reuse order numbers?**

Two small stores share a D1 database. A busy store has a database of its own. All three use the same shipping app and can each have an order `1042`.

After checking the employee’s access, open a client for the selected store. When the employee scans an order, claim it with one statement.

```ts
import { d1works } from 'd1works'

const store = d1works(env.GATEWAY, { tenant: storeId })
const claimed = await store.prepare(`
  UPDATE orders SET status = 'packing', claimed_by = ?
  WHERE order_no = ? AND status = 'paid'
  RETURNING order_no, claimed_by
`).bind(employeeId, orderNo).first()
```

The private gateway selects the store’s database and adds the store ID to the filter. D1 checks the status and updates the order in one statement. If a second employee scans it, the statement returns `null`. Another store’s order `1042` stays available. You can also [claim an order with Drizzle](cli/README.md#query-the-same-table-with-drizzle).

Keep the gateway private. Never accept SQL from users. Changing a store’s route does **not** move its existing orders.

[Try the shipping queue locally](cli/README.md#try-the-shipping-queue) · [Set up sharding](cli/README.md#from-application-migrations-to-a-gateway) · [Read across tenants](compatibility/README.md#explicit-reads-across-tenants)

## Benchmarks

In a [local D1 test](results/extensions.json), the hourly view reduced the number of rows read for a daily report. Maintaining the view increased writes.

| Operation | Source table only | With an immediate hourly view |
| --- | ---: | ---: |
| Rows written for 1,440 readings | 2,880 | 4,320 |
| Rows read for the same 24 hourly results | 2,880 | 49 |

History also adds writes. In the same test, editing one row required three writes with history and one without it.

Sharding adds one Worker call per query or batch. In [three Cloudflare deployments](compatibility/performance.md), the gateway added 1.65 to 13.19 ms to the median time for a single-row Drizzle query. The comparison used the same database and a tenant filter in the app.

[Benchmark method](compatibility/benchmarks.md) · [Free and Paid plans](compatibility/platform.md) · [Worker experiments](compatibility/transport.md)

## Contributing

Read the [contribution guide](CONTRIBUTING.md) to build and test D1Works. [Open an issue](https://github.com/ak5/d1works/issues) for bugs or feature requests. Report security issues [privately](SECURITY.md).

[MIT license](LICENSE) · [Changelog](CHANGELOG.md) · [Compatibility](compatibility/README.md) · [Prior work](compatibility/prior-art.md)

[checks-badge]: https://github.com/ak5/d1works/actions/workflows/check.yml/badge.svg?branch=main
[checks]: https://github.com/ak5/d1works/actions/workflows/check.yml
[release-badge]: https://img.shields.io/github/v/release/ak5/d1works?include_prereleases&logo=github&label=release&color=2563eb
[release]: https://github.com/ak5/d1works/releases
[d1-badge]: https://img.shields.io/badge/Cloudflare-D1-f38020?logo=cloudflare&logoColor=f38020
[d1]: https://developers.cloudflare.com/d1/
[drizzle-badge]: https://img.shields.io/github/package-json/dependency-version/ak5/d1works/peer/drizzle-orm?label=Drizzle&logo=drizzle&logoColor=c5f74f&color=c5f74f
[drizzle]: compatibility/README.md
[license-badge]: https://img.shields.io/github/license/ak5/d1works?color=5960ba
[license]: LICENSE
