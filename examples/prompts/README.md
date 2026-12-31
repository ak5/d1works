# Reproduce the inputs to an inference

The application chooses a prompt by name and effective time. A run pins the selected interval ID and its exact recorded revision. Replaying the run still returns the original prompt, embedding artifact ID and input after a backdated change.

## Run locally

From the D1Works repo root, after installing dependencies and building the package and gateway, run the [two-tenant example test](../../compatibility/prompts.test.mjs).

```sh
nice -n 10 node --test --test-concurrency=1 compatibility/prompts.test.mjs
```

The test provisions disposable local D1 shards and two tenants with colliding IDs. It closes one interval and inserts another at the same instant in an atomic batch. It then corrects an embedding, deletes the active row and restores an earlier revision. The test checks the original run after each change.

## Use in a Worker

Copy [index.mjs](index.mjs) and the [migration](migrations/0001_prompts.sql) into an app with `d1works` and `drizzle-orm` installed. Apply the migration to empty tenant shards and configure the gateway from that schema. The migration already includes the statements from `temporalDDL(versions, { tenant: true })`. Use the authenticated tenant's ID and a private gateway binding. Supply application IDs for versions and runs.

```js
import { d1works } from 'd1works'
import { drizzle } from 'drizzle-orm/d1'
import { versions, pinInference, inferenceInputs } from './index.mjs'

const db = drizzle(d1works(env.GATEWAY, { tenant: tenantId }))
// Publish once.
await db.insert(versions).values({
  id: 'summary-v1', prompt: 'summarize', content: 'Describe the topic in one line.',
  embeddingId: 'course-index-2026-12-01', validFrom: Date.parse('2026-12-01T00:00:00Z'),
})

// For each inference, send these pinned inputs to the model.
const run = await pinInference(db, {
  id: crypto.randomUUID(), prompt: 'summarize', effectiveAt: Date.now(), input: 'Six units about SQL.',
})
const inputs = await inferenceInputs(db, run.id)
```

Validity uses Unix milliseconds and half-open intervals. A null end means open-ended. The application manages interval edits. A gap or multiple matches causes `pinInference` to reject the request. Selection and insertion are separate statements. A concurrent correction leaves the selected version pinned as long as the history is retained.

Treat run records as append-only in the application. Keep the referenced history and embedding artifacts available. The example stores input text verbatim and uses synthetic data. It makes no model calls and cannot guarantee identical model outputs.
