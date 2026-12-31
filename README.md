<div align="center">

# D1Works

**Materialized views, time-series queries, row history and sharding for Cloudflare D1**

[![Build and tests on main][checks-badge]][checks] [![Latest GitHub release][release-badge]][release] [![Cloudflare D1][d1-badge]][d1] [![Supported Drizzle version][drizzle-badge]][drizzle] [![MIT license][license-badge]][license]

[Install](#install) · [Examples](#materialized-views) · [Gateway](#d1works-gateway) · [Benchmarks](#benchmarks) · [Contribute](CONTRIBUTING.md)

</div>

D1Works adds materialized views, time buckets and row history to Cloudflare D1. You can also choose a database for each request. Your Worker calls D1 directly, with plain SQL or the standard Drizzle driver.

Import one feature at a time. The optional [SQL compiler](cli/direct.md) turns declarations and queries into ordinary SQLite SQL before deployment. D1 runs the triggers when the data changes.

Need to control which data another Worker can read or update? [D1Works Gateway](#d1works-gateway) can enforce service permissions on one database. It can also route tenant queries across several shards.

| Feature | Example |
| --- | --- |
| [Materialized views](#materialized-views) | Track AI token usage without scanning every call on each dashboard refresh. |
| [Time-series queries](#time-series-queries) | Compare two prompt revisions during the same five minutes of a rollout. |
| [Row history](#row-history-and-bitemporal-queries) | Find the prompt and embedding index a request used before a rollback. |
| [Sharding](#sharding-across-d1-databases) | Run a shipping queue for stores that share a database or have their own. |

> [!IMPORTANT]
> **Alpha.** Materialized views and time-series queries are experimental. Use test data only. The project has not had an independent [security audit](SECURITY.md).

## Install

Choose the package that fits your app. You can use either one alone or install both.

| Package | Use it when | CLI and configuration |
| --- | --- | --- |
| **D1Works** (`d1works`) | Your Worker uses its own D1 bindings. You need summaries, history, time buckets or shard selection. | `d1works` reads `d1works.config.ts` or `.mjs`. |
| [**D1Works Gateway**](gateway/README.md) (`d1works-gateway`) | Limit reads by table or account. Allow updates to specific columns. Or route tenant queries across databases. | `d1works-gateway` reads `d1works.json`. |

The split packages are available from this checkout. The [published alpha.2 archive](https://github.com/ak5/d1works/tree/v0.1.0-alpha.2#install) has its own instructions. Use Node.js 22.18 or later for the CLIs.

To build D1Works, run these commands at the repository root. You do not need Rust or a Gateway deployment.

```sh
nice -n 10 pnpm install --frozen-lockfile
nice -n 10 pnpm build
nice -n 10 pnpm pack:core
```

In your Worker project, run `pnpm add /path/to/d1works-0.1.0-alpha.3.tgz` with the archive path printed by `pack:core`.

For plain SQL, use the [compiler](cli/direct.md#plain-sql) and `env.DB.prepare()`. For Drizzle, run `pnpm add drizzle-orm@0.45.4` and keep using `drizzle(env.DB)`.

| Import | Exports | Requires Drizzle |
| --- | --- | --- |
| `d1works/materialized` | `materializedView` | Yes |
| `d1works/timeseries` | `timeBucket` | Yes |
| `d1works/temporal` | `temporal`, `temporalTable`, `asOf`, `history`, `validAt`, `temporalDDL` | Yes |
| `d1works/sharding` | `sharding` | No |
| `d1works/snapshots` | [`snapshots` for KV](integrations/drizzle/timeseries.md#publish-a-disposable-snapshot) | No |

The compiler runs at build time. Only your selected helpers run in the application Worker. The [bundle tests](compatibility/core-modules.test.mjs) check that each import includes only the feature you select and its dependencies.

## Materialized views

**Why did token usage double when traffic stayed flat?**

A support tool drafts replies to customer tickets. Its dashboard shows the number of model calls and the input tokens they consumed.

| Hour (UTC) | Calls | Input tokens | Tokens per call |
| --- | ---: | ---: | ---: |
| 09:00 | 120 | 108,000 | 900 |
| 10:00 | 120 | 216,000 | 1,800 |

The number of calls stayed the same. Each call used twice as many tokens on average.

This [local example](integrations/drizzle/timeseries.md#run-the-example) uses 240 simulated calls. D1 stores a count and a sum for each prompt every five minutes. The dashboard combines these summaries to show hourly or daily totals.

The first three examples use the same [Drizzle tables](examples/token-usage/queries.ts). [Run the migration](integrations/drizzle/timeseries.md#set-up-your-worker) once to create the history and summary tables.

```ts
import { drizzle } from 'drizzle-orm/d1'
import { materializedView, type BucketAggregate } from 'd1works/materialized'
import { calls } from './queries'

const tokens = materializedView('tokens_5m', {
  series: calls.promptId,
  timestamp: calls.startedAt,
  value: calls.inputTokens,
  interval: '5 minutes',
  mode: 'immediate',
})

const db = drizzle(env.DB)
const start = Date.parse('2026-12-01T09:00:00Z') / 1000
const hours = await db.all<BucketAggregate>(
  tokens.read('draft-reply', start, start + 7200, { interval: '1 hour' }),
)
const rollout = Date.parse('2026-12-01T10:10:00Z') / 1000
const detail = await db.all<BucketAggregate>(
  tokens.read('draft-reply', rollout, rollout + 600),
)
```

The five-minute report shows where usage increased. The average rose from 1,140 tokens per call at 10:10 to 1,860 at 10:15. Both reports use the same view.

If a provider corrects a token count, update the original call. A trigger adjusts the affected summary. You can [defer updates](integrations/drizzle/timeseries.md#update-modes) to reduce writes.

## Time-series queries

**Which revision used more tokens during the rollout?**

Between 10:10 and 10:20 UTC, the support tool sent traffic to both revisions. The view groups calls by prompt ID, so it combines the revisions. Use `timeBucket` on the original calls to compare them.

```ts
import { and, avg, count, eq, gte, lt } from 'drizzle-orm'
import { timeBucket } from 'd1works/timeseries'

const from = Date.parse('2026-12-01T10:10:00Z') / 1000
const bucket = timeBucket(calls.startedAt, '5 minutes')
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
import { history } from 'd1works/temporal'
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

Apply the [orders migration](examples/shipping/migrations/0001_orders.sql) to both databases. After checking the employee’s access, select the store’s database. Use the store ID and order number together to claim an order.

```ts
import { sharding } from 'd1works/sharding'

const shard = sharding(
  { shared: env.SHARED, cedar: env.CEDAR },
  { tenants: { atlas: 'shared', birch: 'shared', cedar: 'cedar' } },
)
const store = shard({ tenant: storeId })
const claimed = await store.prepare(`
  UPDATE orders SET status = 'packing', claimed_by = ?
  WHERE tenant_id = ? AND order_no = ? AND status = 'paid'
  RETURNING order_no, claimed_by
`).bind(employeeId, storeId, orderNo).first()
```

`shard` returns the original D1 binding. You can also pass it to `drizzle(store)`. If a second employee scans the same order, the update returns `null`. Another store’s order `1042` stays available.

**Your app controls access.** The selector chooses a database. Include `tenant_id` in every query on shared tables. An unknown tenant raises an error.

For data you can distribute by key, use `shard({ key: productId })`. Rendezvous hashing gives the same answer for the same key and binding names. Adding, removing or renaming bindings can change the answer. Plan the data move before changing the configuration. D1Works leaves existing rows in place.

## D1Works Gateway

**Can a cost dashboard show token usage without access to the prompts?**

Yes. Give the dashboard a service binding to a [read-only Gateway](gateway/README.md#read-only-reports-on-one-database). Give only the Gateway a D1 binding. In its configuration, allow reads from `daily_usage`. The dashboard can now query the summary on a single database.

```ts
import { d1works } from 'd1works-gateway'

const reports = d1works(env.REPORTS)
const totals = await reports.prepare(
  'SELECT model, calls, input_tokens FROM daily_usage WHERE day = ? ORDER BY model',
).bind('2026-12-01').all()
```

The Gateway rejects writes and reads from the underlying `model_calls` table. [Run the reporting example](gateway/README.md#read-only-reports-on-one-database) with plain SQL or use the same binding with Drizzle.

**Can support see just one customer’s invoices while billing works across accounts?**

Give each Worker a [service role](gateway/README.md#service-roles) on one private Gateway. Define the allowed tables and columns in `d1works.json`.

```json
{
  "roles": {
    "billing": {
      "read": ["invoices", "payments"],
      "update": { "invoices": ["status", "paid_at"] }
    },
    "support": { "read": ["invoices", "subscriptions"], "scopeColumn": "account_id" }
  }
}
```

The service binding selects the role. The [support app](examples/billing/support.ts) must check the agent’s access to the account first. Pass the authorized account ID once per request.

```ts
const support = d1works(env.DB, { scopeId: account.id })
const balance = await support.prepare(
  "SELECT sum(amount_cents) AS cents FROM invoices WHERE status = 'open'",
).first()
```

The Gateway adds the account filter before D1 calculates the sum. The same filter applies to queries through `drizzle(support)`. [Billing](examples/billing/billing.ts) can match payments across accounts and mark invoices paid. Neither role can change the amount.

[Run the two-account example](gateway/README.md#limit-reads-to-one-account) or [compare the cost of automatic and handwritten filters](compatibility/service-permissions.md).

**Can the shipping app omit the tenant filter?**

Use a separate [tenant Gateway](gateway/README.md#try-the-shipping-queue). Authorize the store in your app first. The Gateway selects the shard and adds the tenant filter to supported SQL.

```ts
import { d1works } from 'd1works-gateway'
import { drizzle } from 'drizzle-orm/d1'

const db = drizzle(d1works(env.GATEWAY, { tenant: storeId }))
```

The [Gateway roadmap](gateway/README.md#roadmap) includes identity checks, usage budgets and query caching.

## Benchmarks

We inserted one event per minute for one day on [hosted D1](results/rollups-remote.json). Each report covers the full day. All views updated immediately.

| Operation | Source only | One five-minute view | Five-minute, hourly and daily views |
| --- | ---: | ---: | ---: |
| Rows written for 1,440 events | 2,880 | 4,320 | 7,200 |
| Rows read for 288 five-minute results | 2,880 | 288 | 288 |
| Rows read for 24 hourly results | 2,880 | 576 | 24 |
| Rows read for one daily result | 2,880 | 576 | 1 |

One view cut reads for the hourly chart by 80% and added 50% more writes. At one event every ten minutes, the same view saved **no reads** for that chart. [Compare storage, query time and event rates](integrations/drizzle/timeseries.md#what-does-it-cost).

History also adds writes. In a [local D1 test](results/extensions.json), editing one row required three writes with history and one without it.

Direct shard selection runs inside your Worker. The optional Gateway adds one service call per query or batch. In our [hosted invoice test](compatibility/service-permissions.md), a lookup took 5 ms directly and 9 ms through the Gateway at the median. Handwritten and automatic account filters read the same number of rows. See also the [tenant routing measurements](compatibility/performance.md).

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
