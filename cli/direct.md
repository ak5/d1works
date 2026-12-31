# Generate D1 migrations and queries

D1Works reads your app’s SQL migrations and replays them in a temporary SQLite database. It can then generate the history tables, indexes, triggers and backfill statements for D1. It can also translate queries such as `FOR SYSTEM_TIME AS OF` to SQLite.

Your Worker sends the resulting SQL to `env.DB`. You can use the standard Drizzle driver or D1 prepared statements. No gateway or Rust build is required.

On a shared database, a summary combines all rows with the same series key. Use a distinct key for each tenant’s series and authorize reads in your app. [Choosing a shard](../README.md#sharding-across-d1-databases) does not filter rows.

For configurable intervals, [build from this checkout](../CONTRIBUTING.md#direct-d1-checks). The examples use [the model call schema](../examples/token-usage/schema.sql) as `migrations/0001_calls.sql`. Use one of the following setups.

## Drizzle

This example assumes your `schema.ts` exports ordinary Drizzle tables named `prompts` and `calls`. Map `promptId`, `startedAt` and `inputTokens` to `prompt_id`, `started_at` and `input_tokens`. Pass the existing prompt table to `temporal`. Keep using the original table for inserts, updates and current reads.

```ts
// features.ts
import { temporal } from 'd1works/temporal'
import { materializedView } from 'd1works/materialized'
import { prompts, calls } from './schema.ts'

export const revisions = temporal(prompts)
export const tokens = materializedView('tokens_5m', {
  series: calls.promptId,
  timestamp: calls.startedAt,
  value: calls.inputTokens,
  interval: '5 minutes',
  mode: 'deferred',
})
```

```ts
// d1works.config.ts
import type { D1WorksConfig } from 'd1works'
import { revisions, tokens } from './features.ts'

export default {
  migrations: './migrations',
  extensions: [revisions, tokens],
} satisfies D1WorksConfig
```

Node loads the config at build time. Use explicit file extensions and TypeScript that Node can strip. Keep Worker bindings and request handling out of the config.

After you [apply the migration](#generate-and-apply), use `asOf(revisions, reportDate)` in a Drizzle `from` clause. Use Unix seconds for the report range. D1Works includes the start and excludes the end.

```ts
const detail = await db.all(tokens.read(promptId, from, to))
const hours = await db.all(tokens.read(promptId, from, to, { interval: '1 hour' }))
const days = await db.all(tokens.read(promptId, from, to, { interval: '1 day' }))
```

The stored interval defaults to one hour. Each report interval must be a whole multiple of the stored interval.

For deferred views, you can call `refreshPending` from your app’s scheduled handler. Configure the [Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) in your Worker project.

```ts
export default {
  async scheduled(_event: ScheduledController, env: Env) {
    await tokens.refreshPending(env.DB, 12)
  },
}
```

One call selects up to 12 pending buckets across all series, oldest first. A single D1 batch rebuilds the selected buckets. The function returns the number selected. If the handler falls behind, `read` computes pending buckets from the source rows. Both modes use triggers. [Compare their cost](../integrations/drizzle/timeseries.md#what-does-it-cost).

## Plain SQL

This setup uses only the CLI and the D1 binding. Create `d1works.config.mjs` in your app directory.

```js
export default {
  migrations: './migrations',
  sql: './extensions.sql',
  queries: { dir: './queries', out: './generated.mjs' },
}
```

Keep the declarations outside the migration directory. D1Works translates them before Wrangler sees the migration.

```sql
-- extensions.sql
ALTER TABLE prompts ADD SYSTEM VERSIONING;

CREATE MATERIALIZED VIEW tokens_5m AS
SELECT prompt_id, time_bucket('5 minutes', started_at) AS bucket,
       count(*) AS calls, sum(input_tokens) AS tokens, avg(input_tokens) AS average
FROM model_calls
GROUP BY prompt_id, bucket;
```

You can query `tokens_5m` directly. Its triggers maintain the summary in the same write as the source row. The SQL declaration supports one source table, one non-null text series, one fixed interval and one non-null integer measurement. Use `sum` or `avg` on that measurement. You can also select `count(*)`. Name the bucket and each aggregate. For deferred updates, use the Drizzle setup.

Put one `SELECT` in each query file. The filename becomes the exported query name. Use positional `?` or `?NNN` parameters.

```sql
-- queries/promptAt.sql
SELECT instructions, embedding_id
FROM prompts FOR SYSTEM_TIME AS OF ?
WHERE id = ?;
```

```sql
-- queries/usage.sql
SELECT time_bucket('1 hour', bucket) AS hour,
       sum(calls) AS requests, sum(tokens) AS total,
       sum(tokens) * 1.0 / sum(calls) AS tokens_per_call
FROM tokens_5m
WHERE prompt_id = ? AND bucket >= ? AND bucket < ?
GROUP BY 1 ORDER BY 1;
```

This query combines whole five-minute buckets. Use a report interval that is a multiple of five minutes. Align both range limits to five-minute boundaries. For partial buckets, query the source rows or use the Drizzle `read` helper. Divide the total by the number of calls to give each call the same weight.

After you [apply the migration](#generate-and-apply), import the generated strings in your Worker.

```js
import { queries } from './generated.mjs'

const prompt = await env.DB.prepare(queries.promptAt).bind(reportDate.getTime(), promptId).first()
const usage = await env.DB.prepare(queries.usage).bind(promptId, from, to).all()
```

`FOR SYSTEM_TIME` takes Unix **milliseconds**. It selects the last recorded change at or before the cutoff. If that change was a deletion, the query omits the row. For the exact version sent with a request, [store its revision](../integrations/drizzle/temporal.md#inspect-a-model-call-after-a-rollback).

For a policy with integer `valid_from` and `valid_to` columns, you can combine two clocks. The first parameter specifies when you made the report. The second specifies the purchase time in the units of your validity columns.

```sql
SELECT * FROM policies FOR SYSTEM_TIME AS OF ? FOR VALID_TIME AS OF ?;
```

Declare history on `policies` first. The validity interval includes its start and excludes its end. A null end means the policy stays in effect. For a table alias, put `AS p` after the time clauses.

`time_bucket` takes Unix **seconds**. It accepts positive whole seconds, minutes, hours or days, such as `'5 minutes'`. It rounds down to a fixed interval relative to the Unix epoch. It does not fill gaps.

## Generate and apply

To change the stored interval, use a new view name. The compiler rejects an interval change under the same name. The new migration builds summaries from the original rows. D1 continues to update both views until you remove the old triggers and tables in a separate migration. Switch all readers first.

1. Apply your usual schema changes to the app’s migration files. Use either numbered SQL files or numbered directories with a `migration.sql` file.
2. Run `pnpm exec d1works generate`. Review the new migration and any generated query file. If you already used `temporalDDL` or `view.migration` for the same tables, include that SQL in the existing migration history. Do not run a second installation.
3. Run `pnpm exec d1works check` in CI. It replays files without connecting to a live database. It fails on missing generated objects, changed trigger definitions and stale queries.
4. Apply the migration with your usual deployment tools. For local D1, run `pnpm exec wrangler d1 migrations apply DB --local`. Apply the same migrations to every database that uses this schema.

For a Drizzle Kit journal, create a custom migration first. Use the **actual filename** from Drizzle Kit in the second command. The path is relative to the migrations directory.

```sh
nice -n 10 pnpm exec drizzle-kit generate --custom --name d1works
pnpm exec d1works generate --into 0001_d1works.sql
pnpm exec d1works check
```

D1Works fills only the last empty migration or the standard Drizzle Kit placeholder. A second `generate` with unchanged inputs creates no migration. If a table rebuild removes a trigger, restore it in a corrective migration before resuming writes. Replaying a backfill cannot recover missed changes.

Use one immutable, non-null primary key for history. Use binary text comparison. The history table adds three columns, so a source can have at most 97 under [D1’s limits](https://developers.cloudflare.com/d1/platform/limits/). Size the initial backfill on test data before applying it to a large table. Use updates or upserts for corrections. SQLite `REPLACE` can bypass delete triggers.

[Run the local and hosted checks](../CONTRIBUTING.md#direct-d1-checks) · [Use Drizzle time-series helpers](../integrations/drizzle/timeseries.md) · [Read row history](../integrations/drizzle/temporal.md)
