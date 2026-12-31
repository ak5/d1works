# Row history and bitemporal queries

## Inspect a model call after a rollback

An hour after a deployment, you restore the previous search index. A customer then asks about a reply from the rollout. Reading the current prompt would show the restored index.

The [token usage example](timeseries.md#run-the-example) stores the instructions and embedding index ID together in `prompts`. The app records the exact prompt ID and revision with each call in `model_calls`.

Follow the [migration steps](timeseries.md#set-up-your-worker) first. The `install` function runs `temporalDDL(prompts)` once. This creates `prompts__history`, copies existing rows and adds triggers for inserts, updates and deletes. D1 cannot infer changes that happened before the migration.

### Select a revision before sending the request

The application can assign specific revisions to groups of users during a rollout. Read the assigned revision and use the values from that row.

```ts
import { and, eq, ne } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { history } from 'd1works/temporal'
import { prompts } from './queries'

const db = drizzle(env.DB)
const revisions = history(prompts)
const selectedPrompt = await db.select().from(revisions).where(and(
  eq(revisions.id, 'draft-reply'),
  eq(revisions._revision, assignedRevision),
  ne(revisions._operation, 'delete'),
)).get()
if (!selectedPrompt) throw new Error('Assigned prompt revision is unavailable')
```

Use `selectedPrompt.instructions` and the index named by `selectedPrompt.embeddingId`. [Record the call](timeseries.md#record-a-model-call) with `selectedPrompt.id` and `selectedPrompt._revision`.

### Compare the original request with the current configuration

```ts
import { promptForCall } from './queries'

const original = await promptForCall(env.DB, 'call-141')
const current = await db.select().from(prompts).where(eq(prompts.id, 'draft-reply')).get()
```

In the example, `original.embeddingId` is `help-pages-v1` and `current.embeddingId` is `help-sections-v3`. Both revisions have the same instructions. Check the amount of text retrieved from each index.

Keep the referenced history and index artifacts available. An index ID alone does not preserve the retrieved text or the model output.

## Read an earlier version of a table

Use `asOf` to see the state of the table at a recorded time or revision. For example, compare the prompt before and after a rollback.

```ts
import { asOf } from 'd1works/temporal'

const before = asOf(prompts, { revision: 2 })
const comparison = await db.select({
  before: before.embeddingId,
  now: prompts.embeddingId,
}).from(before).innerJoin(prompts, eq(before.id, prompts.id))
  .where(eq(prompts.id, 'draft-reply'))
```

Both cutoffs are inclusive. D1 stores the statement time in `_recorded_at` as Unix milliseconds. If two changes have the same time, the highest eligible revision wins.

Revisions order changes within one physical history table. A revision can fall partway through a multi-row update. It cannot identify a transaction across tables. Save the exact revision used for a request when multiple revisions can serve traffic at once.

## Two clocks for prompts and embeddings

A store changes the return deadline for holiday orders. On December 3, support learns that the new policy applied to purchases from November 25. The original configuration applied it from December 1.

For a purchase on November 28, two reports now give different answers.

| Purchase date | Records available on | Policy |
| --- | --- | --- |
| November 28 | December 2 | Standard returns |
| November 28 | December 4 | Holiday returns |

Use the separate [returns example](../../examples/prompts/README.md) for this query. Its schema gives each policy an effective start and end time.

```js
import { and, eq } from 'drizzle-orm'
import { asOf, validAt } from 'd1works/temporal'
import { versions } from './index.mjs'

const purchasedAt = Date.parse('2026-11-28T12:00:00Z')
function policyAtRevision(db, revision) {
  const past = asOf(versions, { revision })
  return db.select().from(past).where(and(
    eq(past.prompt, 'returns'),
    validAt(past.validFrom, past.validTo, purchasedAt),
  ))
}
```

`asOf` selects what D1 had recorded when you made the report. `validAt` selects the policy for the purchase date. Use `asOf(versions, reportDate)` with a JavaScript `Date` if you have the report time.

Each interval includes its start and excludes its end. A null end means the interval is open. To change a boundary, update both adjacent intervals in one D1 batch. Your app must handle gaps and prevent unwanted overlaps. The [tests](../../compatibility/temporal.test.mjs) cover backdated corrections.

## Migrations and retention

- Give each row one immutable key. To restore an earlier version, write its values back to the live table.
- On [shared shards](../../gateway/README.md), use `PRIMARY KEY (tenant_id, id)` in SQL. Omit `tenant_id` from the Drizzle table for queries. Add `temporalDDL(prompts, { tenant: true })` to each shard’s migration. Run `d1works-gateway generate` to discover the read-only history table. Tenants on the same shard share a revision sequence.
- If you rebuild a table, migrate its history columns and recreate its triggers before resuming writes.
- Avoid SQLite `REPLACE` because it can delete a conflicting row without firing delete triggers. Use an update or an upsert.
- Prefer the live table for current reads. A snapshot without a filter can read the entire history.
