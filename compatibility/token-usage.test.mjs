import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { history } from 'd1works/temporal'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { applyMigrations, manifest } from '../cli/migrate.mjs'
import {
  calls, compareRevisions, install, promptForCall, prompts, tokens,
} from '../examples/token-usage/queries.ts'

test('trace a rise in input tokens to the prompt revisions used during a rollout', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, d1Persist: false, modules: true, script: 'export default {}',
    compatibilityDate: '2026-10-23', d1Databases: { DB: 'usage' },
  }))
  t.after(() => mf.dispose())
  const { DB } = await mf.getBindings()
  const schema = readFileSync(new URL('../examples/token-usage/schema.sql', import.meta.url), 'utf8')
  await applyMigrations(DB, await manifest(schema))
  await install(DB)
  const db = drizzle(DB)
  const promptId = 'draft-reply'
  const instructions = 'Answer the ticket using the supplied help articles. Cite the relevant section.'
  await db.insert(prompts).values({ id: promptId, instructions, embeddingId: 'help-sections-v3' })
  await db.update(prompts).set({ embeddingId: 'help-pages-v1' }).where(eq(prompts.id, promptId))
  const log = history(prompts)
  const [before, after] = await db.select().from(log).orderBy(log._revision)

  // Move 20% of calls to revision 2 at 10:10, 80% at 10:15 and all calls at 10:20.
  const start = Date.parse('2026-12-01T09:00:00Z') / 1000
  const rows = Array.from({ length: 240 }, (_, i) => {
    const minute = Math.floor(i / 2)
    const canary = i % 5 === 1
    const useNew = minute >= 80 || (minute >= 70 && (minute < 75 ? canary : !canary))
    return {
      id: 'call-' + i, promptId, promptRevision: useNew ? after._revision : before._revision,
      startedAt: start + i * 30, inputTokens: (useNew ? 2100 : 900) + (minute % 5 - 2) * 40,
    }
  })
  for (let i = 0; i < rows.length; i += 20) await db.insert(calls).values(rows.slice(i, i + 20))

  const hourly = () => db.all(tokens.read(promptId, start, start + 7200, { interval: '1 hour' }))
  const hours = await hourly()
  const detail = await db.all(tokens.read(promptId, start + 4200, start + 4800))
  const daily = await db.all(tokens.read(promptId, start, start + 7200, { interval: '1 day' }))
  assert.deepEqual(daily, [{ bucket: start - 9 * 3600, count: 240, sum: 324000, avg: 1350 }])
  assert.deepEqual(detail, [
    { bucket: start + 4200, count: 10, sum: 11400, avg: 1140 },
    { bucket: start + 4500, count: 10, sum: 18600, avg: 1860 },
  ])
  const split = await compareRevisions(DB, promptId, start + 4200, start + 4800)
  assert.deepEqual(hours, [
    { bucket: start, count: 120, sum: 108000, avg: 900 },
    { bucket: start + 3600, count: 120, sum: 216000, avg: 1800 },
  ])
  assert.deepEqual(split, [
    { bucket: start + 4200, revision: 1, requests: 8, tokensPerCall: 905 },
    { bucket: start + 4200, revision: 2, requests: 2, tokensPerCall: 2080 },
    { bucket: start + 4500, revision: 1, requests: 2, tokensPerCall: 880 },
    { bucket: start + 4500, revision: 2, requests: 8, tokensPerCall: 2105 },
  ])

  // A rollback changes the live row. Both calls must still resolve to the inputs they used.
  await db.update(prompts).set({ embeddingId: before.embeddingId }).where(eq(prompts.id, promptId))
  const originals = await Promise.all(['call-140', 'call-141'].map(id => promptForCall(DB, id)))
  assert.deepEqual(originals, [
    { revision: 1, instructions, embeddingId: 'help-sections-v3' },
    { revision: 2, instructions, embeddingId: 'help-pages-v1' },
  ])
  // A provider can redeliver a usage event or correct the original count.
  await db.insert(calls).values(rows[0]).onConflictDoNothing()
  await db.update(calls).set({ inputTokens: rows[0].inputTokens + 120 }).where(eq(calls.id, rows[0].id))
  const corrected = await hourly()
  assert.deepEqual(corrected, [{ bucket: start, count: 120, sum: 108120, avg: 901 }, hours[1]])

  const utc = ({ bucket, ...values }) => ({ utc: new Date(bucket * 1000).toISOString().slice(11, 16), ...values })
  console.table(hours.map(utc))
  console.table(detail.map(utc))
  console.table(split.map(utc))
  console.table(originals.map(({ revision, embeddingId }) => ({ revision, embeddingId })))
})
