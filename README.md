<div align="center">

# D1Works

**Materialized views, time-series queries, row history and sharding for Cloudflare D1**

[![Build and tests on main][checks-badge]][checks] [![Latest GitHub release][release-badge]][release] [![Cloudflare D1][d1-badge]][d1] [![Supported Drizzle version][drizzle-badge]][drizzle] [![MIT license][license-badge]][license]

[Install](#install) · [Examples](#materialized-views) · [Benchmarks](#benchmarks) · [Contribute](CONTRIBUTING.md)

</div>

D1Works is a TypeScript library that generates SQLite queries, tables and triggers for D1. The included Rust Worker routes queries across databases. You can use each feature independently.

| Feature | What you can do |
| --- | --- |
| [Materialized views](#materialized-views) | Store hourly summaries and update them when the data changes. |
| [Time-series queries](#time-series-queries) | Group measurements into fixed intervals, such as five minutes. |
| [Row history](#row-history-and-bitemporal-queries) | Read a previous version of a row or reconstruct a past report. |
| [Sharding](#sharding-across-d1-databases) | Route queries by tenant ID to shared or dedicated D1 databases. |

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

A materialized view stores the result of a query. For example, a device that reports once a minute produces 1,440 readings a day. A daily chart needs only 24 hourly summaries.

Define the view with the columns from your [measurements table](integrations/drizzle/timeseries.md#sample-table).

```ts
import { drizzle } from 'drizzle-orm/d1'
import { materializedView, type HourlyAggregate } from 'd1works/drizzle'
import { samples } from './schema'

const hourly = materializedView('device_hourly', {
  series: samples.device,
  timestamp: samples.observedAt,
  value: samples.reading,
  mode: 'immediate',
})
```

Run the generated SQL once in a migration. D1 creates a summary table, fills it from existing readings and installs three triggers.

```ts
await env.DB.batch(hourly.migration.map(sql => env.DB.prepare(sql)))
```

Each insert, update or delete now adjusts the affected totals. Use this query to read one day of results.

```ts
const db = drizzle(env.DB)
const start = Date.parse('2026-12-01T00:00:00Z') / 1000
const report = await db.all<HourlyAggregate>(hourly.read('device-7', start, start + 86400))
```

The alpha can materialize hourly summaries from a single table. Each series has one key, such as the device ID. The query returns a count, sum and average for each hour with data. See [immediate and deferred updates](integrations/drizzle/timeseries.md#update-modes) to choose when D1 does the work.

## Time-series queries

Use `timeBucket` to group readings at query time. You can choose any fixed interval in seconds. This query finds the highest reading in each five-minute interval. It uses `db`, `samples` and `start` from the previous example. It requires no summary table.

```ts
import { and, eq, gte, lt, max } from 'drizzle-orm'
import { timeBucket } from 'd1works/drizzle'

const bucket = timeBucket(samples.observedAt, 300)
const peaks = await db.select({ bucket, peak: max(samples.reading) })
  .from(samples)
  .where(and(
    eq(samples.device, 'device-7'),
    gte(samples.observedAt, start),
    lt(samples.observedAt, start + 86400),
  ))
  .groupBy(bucket)
  .orderBy(bucket)
```

## Row history and bitemporal queries

Use [`temporalDDL`](integrations/drizzle/temporal.md) to add a history table and triggers to an existing table. D1 saves a copy of each row when you insert, update or delete it. Use `history` to list the changes. Use `asOf` to read the table as it was at a specific time.

```ts
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { asOf } from 'd1works/drizzle'
import { prompts } from './schema'

const db = drizzle(env.DB)
const past = asOf(prompts, new Date('2026-12-01T00:00:00Z'))
const prompt = await db.select().from(past).where(eq(past.id, 'summarize')).get()
```

A [bitemporal query](integrations/drizzle/temporal.md#two-clocks-for-prompts-and-embeddings) uses two dates. For example, on Friday you record a prompt change that took effect on Monday.

- `asOf` selects the version of the table that D1 had recorded by Thursday or Friday.
- `validAt` selects the prompt that applied on Monday according to that version of the table.

The Thursday report shows the original prompt. The Friday report shows the correction. To record what a model actually used, [save the prompt revision and embedding ID](examples/prompts/README.md) with the run.

## Sharding across D1 databases

Sharding splits data across databases. D1Works uses a tenant ID to choose the database for a query. A tenant can be a customer, an organization or a project.

Small customers can share a database. A customer with more data can have its own database. Each database uses the same tables.

| Tenant ID | D1 database | Result for document 42 |
| --- | --- | --- |
| `atlas` | `SHARD_001` | Budget |
| `birch` | `SHARD_001` | Roadmap |
| `cedar` | `SHARD_002` | Forecast |

Check that the signed-in user can access the tenant. Open a client with the verified tenant ID once per request.

```ts
import { d1works } from 'd1works'

const client = d1works(env.GATEWAY, { tenant: tenantId })
const title = await client.prepare('SELECT title FROM documents WHERE id = ?')
  .bind(42)
  .first<string>('title')
```

The private gateway selects the database and adds the tenant filter to the SQL. D1 runs the query. To use [Drizzle](cli/README.md#query-the-same-table-with-drizzle), pass the same client to `drizzle(client)`.

Keep the gateway private. Never accept SQL from users. Changing a tenant’s database in the configuration does **not** move its rows.

[Try two databases locally](cli/README.md#try-the-documents-example) · [Set up sharding](cli/README.md#from-application-migrations-to-a-gateway) · [Read across tenants](compatibility/README.md#explicit-reads-across-tenants)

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
