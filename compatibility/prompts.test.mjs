import assert from 'node:assert/strict'
import test from 'node:test'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { asOf, validAt } from 'd1works/drizzle'
import { discover } from '../gateway/cli/schema.mjs'
import { inferenceInputs, pinInference, versions } from '../examples/prompts/index.mjs'
import { withDatabases } from './fixture.mjs'

test('a pinned inference survives corrections, deletion and restoration on a shared shard', async () => {
  const schema = await discover('examples/prompts/migrations')
  await withDatabases(async ({ tenant }) => {
    const a = drizzle(tenant('a'))
    const b = drizzle(tenant('b'))
    const first = { id: 'v1', prompt: 'summarize', content: 'One line', embeddingId: 'emb-1', validFrom: 10 }
    const request = { id: 'run-1', prompt: first.prompt, effectiveAt: 20, input: 'The course has six units.' }
    const original = { content: first.content, embeddingId: first.embeddingId, input: request.input }
    await a.insert(versions).values(first)
    await b.insert(versions).values({ ...first, content: 'Private', embeddingId: 'emb-b' })
    const run = await pinInference(a, request)
    assert.equal(await inferenceInputs(b, request.id), undefined)
    await pinInference(b, request)

    // Backdate a switch to v2 at exactly the original inference time.
    const next = { ...first, id: 'v2', content: 'Two lines', embeddingId: 'emb-2', validFrom: 20 }
    await a.batch([
      a.update(versions).set({ validTo: 20 }).where(eq(versions.id, first.id)),
      a.insert(versions).values(next),
    ])
    const corrected = await pinInference(a, { ...request, id: 'run-2' })
    assert.equal(corrected.versionId, next.id)
    assert.ok(corrected.revision > run.revision)
    const past = asOf(versions, { revision: run.revision })
    const then = await a.select().from(past).where(and(
      eq(past.prompt, request.prompt), validAt(past.validFrom, past.validTo, request.effectiveAt),
    ))
    assert.deepEqual(then, [{ ...first, validTo: null }])
    assert.deepEqual(await inferenceInputs(a, request.id), original)

    await a.update(versions).set({ embeddingId: 'emb-3' }).where(eq(versions.id, next.id))
    const pinned = { content: next.content, embeddingId: next.embeddingId, input: request.input }
    assert.deepEqual(await inferenceInputs(a, corrected.id), pinned)
    await a.delete(versions).where(eq(versions.id, next.id))
    await assert.rejects(pinInference(a, { ...request, id: 'run-3' }), /No active prompt/)
    assert.deepEqual(await inferenceInputs(a, corrected.id), pinned)
    const prior = asOf(versions, { revision: corrected.revision })
    const restored = await a.select().from(prior).where(eq(prior.id, next.id)).get()
    await a.insert(versions).values(restored)
    const rerun = await pinInference(a, { ...request, id: 'run-3' })
    assert.ok(rerun.revision > corrected.revision)
    assert.deepEqual(await inferenceInputs(a, rerun.id), pinned)
    assert.deepEqual(await inferenceInputs(a, corrected.id), pinned)
    assert.deepEqual(await inferenceInputs(b, request.id),
      { content: 'Private', embeddingId: 'emb-b', input: request.input })

    await a.insert(versions).values({ ...next, id: 'v3' })
    await assert.rejects(pinInference(a, { ...request, id: 'run-4' }), /Overlapping prompt intervals/)
    await assert.rejects(a.insert(versions).values({ ...next, id: 'bad', validTo: 20 }).run())
  }, { schema })
})
