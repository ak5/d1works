# Investigate a spike in AI token usage

The [support dashboard](../../README.md#materialized-views) shows twice as many input tokens for the same number of model calls. Use one call log for two queries.

- Use `materializedView` to keep hourly totals for the dashboard.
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

1. [Install D1Works and Drizzle](../../README.md#install).
2. Copy [queries.ts](../../examples/token-usage/queries.ts) into your Worker project.
3. Apply [schema.sql](../../examples/token-usage/schema.sql) to an empty test database.
4. Run `install` once in a migration before publishing your first prompt.

```ts
import { install } from './queries'

await install(env.DB)
```

The migration creates a history table for prompts and an hourly summary table for calls. It also creates triggers to keep both tables up to date. If you manage schema changes with Wrangler or Drizzle Kit, you can [generate a migration](../../cli/direct.md#drizzle) in place of calling `install`.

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
import { usageByHour, compareRevisions, promptForCall } from './queries'

const from = Date.parse('2026-12-01T09:00:00Z') / 1000
const rollout = Date.parse('2026-12-01T10:10:00Z') / 1000

const chart = await usageByHour(env.DB, 'draft-reply', from, from + 7200)
const comparison = await compareRevisions(env.DB, 'draft-reply', rollout, rollout + 600)
const original = await promptForCall(env.DB, 'call-141')
```

These times and IDs match the simulated data. For your own app, use the timestamp and ID from its request log.

The queries use Unix seconds. The start is inclusive and the end is exclusive. A five-minute interval starting at 10:10 includes 10:14:59. The next interval includes 10:15:00.

## Update modes

The [example](../../examples/token-usage/queries.ts) uses `mode: 'immediate'`. Choose a mode before you generate the migration.

- **Immediate** updates the count and sum inside each write. If a correction moves a call to another hour, D1 updates both hours.
- **Deferred** marks changed hours for a later refresh. Until then, reads calculate those hours from the original calls. Find pending hours with `SELECT series, bucket FROM hourly_tokens WHERE dirty = 1`.

For deferred updates, call `await hourlyTokens.refreshPending(env.DB, 12)` from your [scheduled handler](../../cli/direct.md#drizzle). To refresh one specific prompt and hour, use an exact hour boundary.

```ts
import { hourlyTokens } from './queries'

const hour = Date.parse('2026-12-01T10:00:00Z') / 1000
await hourlyTokens.refresh(env.DB, 'draft-reply', hour)
```

Each refresh replaces one hour in an atomic D1 batch. Repeating it is safe. If you delete the last call in an hour, a refresh removes the empty summary.

Reads return `bucket`, `count`, `sum` and `avg` in time order. Empty hours have no result. The query uses original calls for partial hours. Keep the source rows for the entire reporting period. Deleting a call also removes its contribution to the total.

For another data set, use one non-null text key with binary comparison. Store timestamps and measurements as non-null integers. Index the key and timestamp together. Keep totals within JavaScript’s safe integer range. If you replace the source table, reinstall the triggers.

The [time-series tests](../../compatibility/timeseries.test.mjs) compare both modes with a full calculation after corrections, deletes and partial-hour reads.

## What does it cost?

The [local benchmark](../../results/extensions.json) uses 1,440 indexed minute samples. These measurements come from a separate workload.

| Mode | Rows written during ingestion | Rows read for the first daily report |
| --- | ---: | ---: |
| Source table only | 2,880 | 2,880 |
| Immediate | 4,320 | 49 |
| Deferred, before refresh | 2,928 | 1,535 |

The deferred view indexes pending hours. This added one index write for each of the 24 hours. Refreshing those hours individually required 2,927 reads and 48 writes. The next deferred report read 49 rows. Measure how often your app writes, corrects and reads the same data before choosing a mode.

## Pooled shards

Set `tenant: true` in the view configuration. Apply the generated SQL on each shard. Index the source on `(tenant_id, prompt_id, started_at)`. Save the generated table and triggers unchanged in the migration. Run `d1works generate` to discover the call columns and the read-only summary table.

Queries through the tenant binding use the same `read` method. For deferred updates, use the direct D1 binding and an explicit tenant ID. Verify the tenant’s shard before you call `await hourlyTokens.refresh(shard, 'draft-reply', hour, tenantId)`.

## Publish a disposable snapshot

If many readers request the same report, you can cache a snapshot in KV. Use a new generation when the time range, prompt or source data changes.

```ts
import { snapshots } from 'd1works/snapshots'

const cache = snapshots<typeof chart>(env.KV, { tenant: tenantId, view: 'hourly' })
const generation = await cache.publish(chart, 3600)
const cached = await cache.read(generation, 30_000)
const report = cached ?? await usageByHour(env.DB, 'draft-reply', from, from + 7200)
```

Keep a generation alongside the authorized source revision and query parameters. A generation identifies exactly one result. The second argument to `publish` is a KV TTL in seconds, at least 60. The second argument to `read` is the maximum logical age in milliseconds since publication. Publish JSON-safe values. An absent, unpropagated or expired generation returns null. A KV service error propagates to the caller.

A KV hit bypasses D1, sessions and the live registry. Check authorization before reading and stop using old generations after placement changes or revocation. Use D1 for exact read-after-write results. A cold miss can cost more than computing a small indexed report.
