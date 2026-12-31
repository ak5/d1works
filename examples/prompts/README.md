# Audit a support reply after a policy correction

A customer asks when they can return an item bought on November 28. On December 2, the support assistant uses the standard 30-day policy. On December 3, the store corrects the start of its holiday policy from December 1 to November 25.

The original ticket must still show which instructions the assistant used. A new reply to the same question should use the corrected holiday deadline.

## Set up the example

Copy [index.mjs](index.mjs) and the [migration](migrations/0001_prompts.sql) into a test Worker with D1Works, D1Works Gateway and Drizzle. This example uses separate tables from the [token usage example](../token-usage/queries.ts).

Apply the migration to empty tenant shards and [configure the gateway](../../gateway/README.md#from-application-migrations-to-a-gateway). The SQL includes the output of `temporalDDL(versions, { tenant: true })`. Use a private gateway binding. Check the user’s access to the store before you create the client.

```js
import { d1works } from 'd1works-gateway'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { versions, pinInference, inferenceInputs } from './index.mjs'

const db = drizzle(d1works(env.GATEWAY, { tenant: storeId }))
const originalStart = Date.parse('2026-12-01T00:00:00Z')

await db.insert(versions).values([
  {
    id: 'standard', prompt: 'returns', embeddingId: 'returns-standard-v4',
    content: 'Explain how to return items within 30 days of purchase.',
    validFrom: Date.parse('2026-01-01T00:00:00Z'), validTo: originalStart,
  },
  {
    id: 'holiday', prompt: 'returns', embeddingId: 'returns-holiday-v1',
    content: 'Explain how to return holiday purchases through January 15, 2027.',
    validFrom: originalStart, validTo: Date.parse('2027-01-01T00:00:00Z'),
  },
])
```

## Save the inputs for the first reply

Select the policy by **purchase date**. The helper records the selected policy ID and revision with the run. Use the saved inputs to generate the reply.

```js
const ticket = {
  prompt: 'returns',
  effectiveAt: Date.parse('2026-11-28T12:00:00Z'),
  input: 'Can I send this back after New Year?',
}
const first = await pinInference(db, { ...ticket, id: 'ticket-183-reply-1' })
const inputs = await inferenceInputs(db, first.id)
// inputs.embeddingId === 'returns-standard-v4'
```

## Correct the policy and prepare a new reply

Move both boundaries in one batch. The standard policy ends at the instant the holiday policy starts.

```js
const correctedStart = Date.parse('2026-11-25T00:00:00Z')
await db.batch([
  db.update(versions).set({ validTo: correctedStart }).where(eq(versions.id, 'standard')),
  db.update(versions).set({ validFrom: correctedStart }).where(eq(versions.id, 'holiday')),
])

const second = await pinInference(db, { ...ticket, id: 'ticket-183-reply-2' })
const corrected = await inferenceInputs(db, second.id)
const original = await inferenceInputs(db, first.id)
// corrected.embeddingId === 'returns-holiday-v1'
// original.embeddingId === 'returns-standard-v4'
```

The [bitemporal query](../../integrations/drizzle/temporal.md#two-clocks-for-prompts-and-embeddings) shows how to reconstruct the policy as recorded at two different times. A run’s saved revision identifies one policy row. It can predate other changes visible to the app when the run started.

## Test the history guarantees

After [building D1Works](../../CONTRIBUTING.md), run the [local test](../../compatibility/prompts.test.mjs) from the repository root.

```sh
nice -n 10 node --test --test-concurrency=1 compatibility/prompts.test.mjs
```

The test checks that the original inputs survive corrections, deletion and restoration. It also checks two tenants with the same IDs.

## Limits

- Use Unix milliseconds for policy dates. Each interval includes its start and excludes its end. A null end means the interval stays open.
- `pinInference` rejects gaps and overlapping matches. Selection and insertion use separate statements. A concurrent correction preserves the selected revision if you retain history.
- Treat run records as append-only. Retain the referenced embedding artifacts. Use synthetic data because this example stores the question verbatim.
- The example makes no model calls. Saving the inputs does not guarantee identical model outputs.
