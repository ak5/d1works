# Investigate a spike in AI token usage

The [support dashboard](../../README.md#materialized-views) shows twice as many input tokens for the same number of model calls. Use one call log for two queries.

- Use `materializedView` to store five-minute summaries. Use the same view for hourly and daily reports.
- Use `timeBucket` to compare prompt revisions in the five minutes after each deployment step.

Both helpers are experimental. They use the D1 binding directly.

## Run the example

From the D1Works repository root, use Node.js 22.18 or later and pnpm 10. Run the commands in order. You do not need Rust, a Cloudflare account or a model API key.

```sh
nice -n 10 pnpm install --frozen-lockfile
nice -n 10 pnpm build:ts
nice -n 10 node --test --test-concurrency=1 compatibility/token-usage.test.mjs
```

The [test](../../compatibility/token-usage.test.mjs) creates a temporary D1 database and simulates 240 calls. It prints hourly totals, five-minute comparisons and the embedding indexes for two calls.

At 10:10 UTC, revision 2 receives 20% of requests. At 10:15, it receives 80%. Compare **tokens per call** because the two revisions receive different amounts of traffic.

The test then restores the earlier index. A lookup by call ID still shows which index the app used for each request. No model runs during this test.

## Set up your Worker

1. [Build D1Works from this checkout](../../CONTRIBUTING.md#direct-d1-checks) and [install Drizzle](../../README.md#install).
2. Copy [queries.ts](../../examples/token-usage/queries.ts) into your Worker project.
3. Apply [schema.sql](../../examples/token-usage/schema.sql) to an empty test database.
4. Run `install` once in a migration before publishing your first prompt.

```ts
import { install } from './queries'

await install(env.DB)
```

The migration creates a history table for prompts and a five-minute summary table for calls. It also creates triggers to keep both tables up to date. If you manage schema changes with Wrangler or Drizzle Kit, you can [generate a migration](../../cli/direct.md#drizzle) in place of calling `install`.

### Record a model call

Store the ID and revision of the prompt you send to the model. Keep these values with the request until the provider returns the token count. If you read the current revision after the response arrives, a deployment can change the result.

```ts
import { drizzle } from 'drizzle-orm/d1'
import { calls } from './queries'

const db = drizzle(env.DB)
await db.insert(calls).values({
  id: providerCallId,
  promptId: selectedPrompt.id,
  promptRevision: selectedPrompt._revision,
  startedAt: Math.floor(startedAt.getTime() / 1000),
  inputTokens: usage.inputTokens,
}).onConflictDoNothing()
```

Use one ID per model call. A repeated delivery of the same usage record then leaves the total unchanged. For a correction, update the existing call by ID. Avoid `INSERT OR REPLACE` because SQLite can skip delete triggers.

### Read the reports

```ts
import { tokens, compareRevisions, promptForCall } from './queries'

const from = Date.parse('2026-12-01T09:00:00Z') / 1000
const rollout = Date.parse('2026-12-01T10:10:00Z') / 1000

const chart = await db.all(tokens.read('draft-reply', from, from + 7200, { interval: '1 hour' }))
const detail = await db.all(tokens.read('draft-reply', rollout, rollout + 600))
const days = await db.all(tokens.read('draft-reply', from, from + 7200, { interval: '1 day' }))
const comparison = await compareRevisions(env.DB, 'draft-reply', rollout, rollout + 600)
const original = await promptForCall(env.DB, 'call-141')
```

These times and IDs match the simulated data. For your own app, use the timestamp and ID from its request log.

The queries use Unix seconds. The start is inclusive and the end is exclusive. A five-minute interval starting at 10:10 includes 10:14:59. The next interval includes 10:15:00.

### Choose a report interval

Store the shortest interval you need. The default is one hour. Use a positive integer number of seconds or a fixed duration such as `'5 minutes'`. To change the stored interval, choose a new view name and [generate a migration](../../cli/direct.md#generate-and-apply). This builds the new summaries from the original calls.

Without a report interval, `read` returns one row per nonempty stored bucket. For a larger interval, request a whole multiple of the stored interval. For example, five-minute buckets can give you a 15-minute report. A seven-minute report needs the original calls.

Each query returns `bucket`, `count`, `sum` and `avg` in time order. The average equals the total divided by the number of calls. A bucket with ten calls carries ten times the weight of a bucket with one call.

Bucket timestamps use fixed boundaries from the Unix epoch. In the example, the daily row starts at midnight UTC. Its count includes only the 240 calls from 09:00 to 11:00. If a range cuts through a stored bucket, D1Works reads the original calls for that part.

## Update modes

The [example](../../examples/token-usage/queries.ts) uses `mode: 'immediate'`. Choose a mode before you generate the migration.

- **Immediate** updates the count and sum inside each write. If a correction moves a call to another bucket, D1 updates both buckets.
- **Deferred** marks changed buckets for a later refresh. Until then, reads calculate those buckets from the original calls. Find pending buckets with `SELECT series, bucket FROM tokens_5m WHERE dirty = 1`.

For deferred updates, call `await tokens.refreshPending(env.DB, 12)` from your [scheduled handler](../../cli/direct.md#drizzle). To refresh one bucket, use its start time.

```ts
import { tokens } from './queries'

const start = Date.parse('2026-12-01T10:15:00Z') / 1000
await tokens.refresh(env.DB, 'draft-reply', start)
```

Each refresh replaces one stored bucket in an atomic D1 batch. Repeating it is safe. If you delete the last call in a bucket, a refresh removes the empty summary.

Keep the source rows for the entire reporting period. Deleting a call also removes its contribution to the total.

For another data set, use one non-null text key with binary comparison. Store timestamps and measurements as non-null integers. Index the key and timestamp together. Keep totals within JavaScript’s safe integer range. If you replace the source table, reinstall the triggers.

The [SQLite tests](../../compatibility/core-intervals.test.mjs) and [D1 tests](../../compatibility/core-compiler.test.mjs) cover corrections, deletes, changes of series, pending refreshes and partial reads.

## What does it cost?

### One view or several

The [hosted D1 benchmark](../../results/rollups-remote.json) compares three ways to read 24 hourly totals for one series. Each source table has an index on the series and timestamp. The three-view setup stores separate five-minute, hourly and daily summaries. All views use immediate updates.

| Events per day | Stored views | Rows written | Rows read for 24 hours | Median SQL time | Database growth |
| ---: | --- | ---: | ---: | ---: | ---: |
| 144 | None | 288 | 288 | 0.28 ms | 8 KiB |
| 144 | Five-minute | 432 | 288 | 0.30 ms | 16 KiB |
| 144 | Three | 720 | 24 | 0.16 ms | 24 KiB |
| 1,440 | None | 2,880 | 2,880 | 1.07 ms | 48 KiB |
| 1,440 | Five-minute | 4,320 | 576 | 0.37 ms | 64 KiB |
| 1,440 | Three | 7,200 | 24 | 0.15 ms | 72 KiB |
| 4,320 | None | 8,640 | 8,640 | 2.62 ms | 128 KiB |
| 4,320 | Five-minute | 12,960 | 576 | 0.35 ms | 144 KiB |
| 4,320 | Three | 21,600 | 24 | 0.15 ms | 152 KiB |

For sparse data, start with the original rows. With one event every ten minutes, one five-minute view added writes and saved no reads for hourly reports. At three events per minute, the same view reduced reads by a factor of 15. If you only need hourly reports, store hourly summaries.

The [benchmark](../../compatibility/rollup-bench.mjs) checks every timed result against raw SQL. It runs one warmup and seven timed reads per report. SQL time comes from D1. The JSON also includes elapsed time through Wrangler’s remote binding. That time includes network and proxy overhead. Database growth includes the source, index, triggers and summary tables. It depends on page allocation.

[Local SQLite via Wrangler](../../results/rollups-local.json) returned the same row counts. [Run both benchmarks](../../CONTRIBUTING.md#direct-d1-checks) with your own event rates before choosing an interval.

### Immediate or deferred

This separate [local benchmark](../../results/extensions.json) stores **hourly** summaries for 1,440 indexed minute samples.

| Mode | Rows written during ingestion | Rows read for the first daily report |
| --- | ---: | ---: |
| Source table only | 2,880 | 2,880 |
| Immediate | 4,320 | 24 |
| Deferred, before refresh | 2,928 | 1,535 |

The deferred view indexes pending hours. This added one index write for each of the 24 hours. Refreshing those hours individually required 2,927 reads and 48 writes. The next deferred report read 49 rows. Measure how often your app writes, corrects and reads the same data before choosing a mode.

## Pooled shards

The optional gateway supports hourly storage and hourly reports for pooled shards. Set `tenant: true` and omit `interval`. Apply the generated SQL on each shard. Index the source on `(tenant_id, prompt_id, started_at)`. Save the generated table and triggers unchanged in the migration. Run `d1works-gateway generate` to discover the call columns and the read-only summary table.

Queries through the tenant binding use the same `read` method. For deferred updates, use the direct D1 binding and an explicit tenant ID. Verify the tenant’s shard before you call `await view.refresh(shard, 'draft-reply', hour, tenantId)`.

## Publish a disposable snapshot

If many readers request the same report, you can cache a snapshot in KV. Use a new generation when the time range, prompt or source data changes.

```ts
import { snapshots } from 'd1works/snapshots'

const cache = snapshots<typeof chart>(env.KV, { tenant: tenantId, view: 'hourly' })
const generation = await cache.publish(chart, 3600)
const cached = await cache.read(generation, 30_000)
const report = cached ?? await db.all(tokens.read('draft-reply', from, from + 7200, { interval: '1 hour' }))
```

Keep a generation alongside the authorized source revision and query parameters. A generation identifies exactly one result. The second argument to `publish` is a KV TTL in seconds, at least 60. The second argument to `read` is the maximum logical age in milliseconds since publication. Publish JSON-safe values. An absent, unpropagated or expired generation returns null. A KV service error propagates to the caller.

A KV hit bypasses D1, sessions and the live registry. Check authorization before reading and stop using old generations after placement changes or revocation. Use D1 for exact read-after-write results. A cold miss can cost more than computing a small indexed report.
