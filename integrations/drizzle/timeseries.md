# Hourly reports with Drizzle

Use `timeBucket(samples.timestamp, 300)` in a Drizzle select and group by that expression for five-minute buckets. Inputs and results are UTC epoch seconds, with the result rounded down to the start of the bucket. Fixed intervals work across zero. Calendar months and local time zones require different rules.

For repeated hourly reports, declare a single exact projection over a global D1 table.

```ts
import { drizzle } from 'drizzle-orm/d1'
import { materializedView, type HourlyAggregate } from 'd1works/drizzle'

const hourly = materializedView('device_hourly', {
  series: samples.device,
  timestamp: samples.observedAt,
  value: samples.reading,
  mode: 'deferred',
})

// Migration only, after creating samples and its (device, observed_at) index.
await binding.batch(hourly.migration.map(s => binding.prepare(s)))

const db = drizzle(binding)
const rows = await db.all<HourlyAggregate>(hourly.read('device-7', 60, 7200))
await hourly.refresh(binding, 'device-7', 0)
```

Use either a direct D1 binding or the global gateway. The migration backfills existing rows and installs three triggers. Reinstall triggers if a migration replaces the source table. Keep series keys as non-null text with binary comparison and both measurement and timestamp as non-null integers. Use explicit physical column names. Limit totals to safe integer precision. Each sample has one series dimension.

Reads cover `[from, to)` and return `bucket`, `count`, `sum` and `avg` ordered by bucket start. Empty buckets disappear. Partial buckets use the raw observations in range.

- **Immediate** updates counts and sums inside the write. A correction removes the old contribution before adding the new one, even when the series or hour changes.
- **Deferred** marks affected hours dirty. Reads recompute those hours directly from the indexed source until you call `refresh`. Find pending work with `SELECT series, bucket FROM device_hourly WHERE dirty=1`. Each refresh replaces one hour in an atomic D1 batch. Repeating it is safe. A refresh of a now-empty bucket removes its placeholder.

Use a stable observation primary key and `ON CONFLICT DO NOTHING` for replayed inserts. Use ordinary updates or upserts for corrections. Avoid `INSERT OR REPLACE` because SQLite can skip delete triggers. Keep raw observations for the entire reporting horizon. Deletes retract contributions, including deletes performed for retention.

The compatibility test compares both modes to full recomputation through both bindings. Run `nice -n 10 node --test --test-concurrency=1 compatibility/timeseries.test.mjs` after building the project.

## Pooled shards

Use `tenant: true` in the view configuration, apply the DDL on each physical shard and index the source on `(tenant_id, device, observed_at)`. Save the generated table and triggers unchanged in the migration. Run `d1works generate` to discover the sample columns and the read-only summary table. Queries through the tenant binding use the same `read` method. Deferred refreshes require the physical admin binding and an explicit tenant ID, for example `await hourly.refresh(shard, 'device-7', 0, 'workspace-8')`. The admin must check that placement before refreshing.

[Local row counts](../../results/extensions.json) for a day of 1,440 indexed minute samples show 2,880 writes for raw ingestion, 4,320 for immediate maintenance and 2,904 for deferred maintenance before refresh. A full raw report scanned 2,880 rows. Clean reports read 49. The first deferred report read 1,535 before refreshing all 24 buckets at a cost of 2,927 reads and 48 writes. Recalculate with production data density and correction frequency.

## Publish a disposable snapshot

Use a fresh immutable generation when a report may be stale, especially when many readers request the same result.

```ts
import { snapshots } from 'd1works'

const cache = snapshots<HourlyAggregate[]>(env.KV, { tenant: workspace, view: 'hourly' })
const generation = await cache.publish(rows, 3600)
const cached = await cache.read(generation, 30_000)
const report = cached ?? await db.all<HourlyAggregate>(hourly.read('device-7', 60, 7200))
```

Keep a generation alongside the authorized source revision and query parameters. A generation identifies exactly one result. The second argument to `publish` is a KV TTL in seconds, at least 60. The second argument to `read` is the maximum logical age in milliseconds since publication. Publish JSON-safe values. An absent, unpropagated or expired generation returns null. A KV service error propagates to the caller.

A KV hit bypasses D1, sessions and the live registry. Check authorization before reading and stop using old generations after placement changes or revocation. Use D1 for exact read-after-write results. A cold miss can cost more than computing a small indexed report.
