# Row history and bitemporal queries

## Set up row history

The example stores the current prompt in `prompts`. D1Works generates SQL to store each change in `prompts__history`.

If you need a sample table, create it in a D1 migration.

```sql
CREATE TABLE prompts (
  id TEXT PRIMARY KEY NOT NULL,
  content TEXT NOT NULL
);
```

Declare the table in `schema.ts`. Use one primary key that never changes. Specify the database column names if they differ from the TypeScript names.

```ts
import { text } from 'drizzle-orm/sqlite-core'
import { temporalTable } from 'd1works/drizzle'

export const prompts = temporalTable('prompts', {
  id: text().primaryKey(),
  content: text().notNull(),
})
```

Run the following migration once on the D1 binding. Each string is a complete statement, including any semicolons inside a trigger. The migration takes an initial snapshot of existing rows. It cannot infer when you created them.

```ts
import { temporalDDL } from 'd1works/drizzle'
import { prompts } from './schema'

await env.DB.batch(temporalDDL(prompts).map(statement => env.DB.prepare(statement)))
```

## Read an earlier version

Use ordinary inserts, updates and deletes. Each changed row records a full copy in `prompts__history`. Deletion records the last contents. Restore a prior version by writing its values back to the live table.

```ts
import { drizzle } from 'drizzle-orm/d1'
import { eq } from 'drizzle-orm'
import { asOf, history } from 'd1works/drizzle'
import { prompts } from './schema'

const db = drizzle(env.DB)
const versions = history(prompts)
const changes = await db.select().from(versions)
  .where(eq(versions.id, 'summarize')).orderBy(versions._revision)

const prior = asOf(prompts, new Date('2026-12-01T00:00:00Z'))
const rows = await db.select().from(prior).where(eq(prior.id, 'summarize'))

const atRevision = asOf(prompts, { revision: 42 }, 'old_prompts')
const comparison = await db.select({ before: atRevision.content, after: prompts.content })
  .from(atRevision).innerJoin(prompts, eq(atRevision.id, prompts.id))
```

Both cutoffs are inclusive. `_recorded_at` is the SQLite statement time in Unix milliseconds. The highest eligible `_revision` wins ties. Revisions order **rows within one physical history table**. A revision cutoff can select part of a multi-row write and cannot identify a cross-table transaction. Use an explicit run record when the exact inputs used by an inference must be reproducible.

For sharded tenants, provision each shard's live table with a composite primary key on `(tenant_id, id)`. Omit `tenant_id` from the logical Drizzle declaration. Save the SQL from `temporalDDL(prompts, { tenant: true })` in the tenant migration. Apply it to each shard and run `d1works generate` to discover the read-only history table. Use tenant bindings for all application reads and writes. The gateway must scope both references in a snapshot query. Revisions are shared across tenants on the same shard and may have gaps.

Keep history tables and triggers in migrations. A table rebuild can discard triggers. Migrate history columns and recreate triggers before resuming writes. Avoid SQLite `REPLACE`, which can implicitly delete a conflicting row without firing delete triggers. Use explicit updates or upserts. Unfiltered snapshots may read the entire history. Prefer the live table for current reads.

## Two clocks for prompts and embeddings

The [prompt inference example](../../examples/prompts/README.md) gives each interval its own immutable row ID. A logical prompt name can span many intervals. Each revision includes the prompt body and an immutable embedding artifact ID. The database checks that the end of a bounded interval exceeds its start.

```ts
import { and } from 'drizzle-orm'
import { validAt } from 'd1works/drizzle'
import { versions } from './examples/prompts/index.mjs'

const past = asOf(versions, { revision: knownRevision })
const candidates = await db.select().from(past).where(and(
  eq(past.prompt, 'summarize'),
  validAt(past.validFrom, past.validTo, effectiveAt),
))
```

The revision supplies the recorded cutoff for a report. The interval answers what applied at the requested instant. A correction recorded today can change a retrospective report for yesterday. To reproduce an inference, join the run to its exact row ID and revision as shown in `inferenceInputs`. A selected row's revision may predate other records the application saw when it selected that row.

Use half-open intervals `[start, end)`. To introduce a new version, close the previous interval and insert the next in one D1 batch. The helper filters existing intervals. Applications must prevent unintended overlaps or split overlapping intervals, and choose how gaps behave. No automatic interval surgery or global transaction clock is provided. The [tests](../../compatibility/temporal.test.mjs) show the before and after results of a backdated correction.
