import assert from 'node:assert/strict'
import test from 'node:test'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, text } from 'drizzle-orm/sqlite-core'
import { d1works } from 'd1works-gateway'
import { asOf, history, temporalDDL, temporalTable, validAt } from 'd1works/drizzle'
import { withDatabases } from './fixture.mjs'

const prompts = temporalTable('prompts', {
  id: text().primaryKey(),
  content: text().notNull(),
})
const log = history(prompts)
const first = { id: 'one', content: 'initial' }
const second = { id: 'one', content: 'edited' }

async function migrate(binding, tenant = false) {
  const setup = tenant
    ? ['CREATE TABLE prompts(tenant_id TEXT NOT NULL, id TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(tenant_id,id))']
    : ['CREATE TABLE prompts(id TEXT PRIMARY KEY NOT NULL, content TEXT NOT NULL)',
       "INSERT INTO prompts VALUES ('one', 'initial')"]
  const ddl = [...setup, ...temporalDDL(prompts, { tenant })]
  await binding.batch(ddl.map(statement => binding.prepare(statement)))
}

async function exercise(binding) {
  await migrate(binding)
  const db = drizzle(binding)
  const snapshot = revision => db.select().from(asOf(prompts, { revision }))
  const changes = () => db.select().from(log).orderBy(log._revision)
  assert.deepEqual(await db.select().from(asOf(prompts, new Date(0))), [])
  assert.deepEqual(await snapshot(1), [first])
  await db.update(prompts).set({ content: second.content }).where(eq(prompts.id, first.id))
  const old = asOf(prompts, { revision: 1 })
  const joined = await db.select({ before: old.content, after: prompts.content })
    .from(prompts).innerJoin(old, eq(prompts.id, old.id))
  assert.deepEqual(joined, [{ before: first.content, after: second.content }])
  await db.delete(prompts).where(eq(prompts.id, first.id))
  assert.deepEqual(await snapshot(3), [])
  assert.deepEqual(await snapshot(2), [second])
  // Restoring an older value is an ordinary insert that records a fresh revision.
  await db.insert(prompts).values(await snapshot(1))
  const rows = await changes()
  assert.deepEqual(rows.map(r => [r._revision, r._operation, r.content]), [
    [1, 'insert', 'initial'], [2, 'update', 'edited'], [3, 'delete', 'edited'], [4, 'insert', 'initial'],
  ])
  assert.ok(rows.every(row => Number.isSafeInteger(row._recorded_at) && row._recorded_at > 0))
  assert.deepEqual(await db.select().from(asOf(prompts, new Date(rows[3]._recorded_at))), [first])
  await assert.rejects(db.update(prompts).set({ id: 'other' }).run())
  await assert.rejects(db.batch([db.delete(prompts), db.insert(prompts).values([first, first])]))
  assert.deepEqual(await changes(), rows)
  assert.deepEqual(await db.select().from(prompts), [first])
}

test('Drizzle system history preserves updates, deletes, restores, joins and rollback', () =>
  withDatabases(async ({ direct, gateway }) => {
    await exercise(direct)
    await exercise(d1works(gateway))
  }))

test('historical queries scope both the candidate rows and the latest revision to one tenant', () =>
  withDatabases(async ({ tenant, admin }) => {
    await migrate(admin('SHARD_001'), true)
    const a = drizzle(tenant('a'))
    const b = drizzle(tenant('b'))
    await a.insert(prompts).values(first)
    await b.insert(prompts).values(second)
    const past = asOf(prompts, { revision: 2 })
    assert.deepEqual(await a.select().from(past), [first])
    assert.deepEqual(await b.select().from(past), [second])
    await a.delete(prompts).where(eq(prompts.id, first.id))
    const latest = asOf(prompts, { revision: 3 })
    assert.deepEqual(await a.select().from(latest), [])
    assert.deepEqual(await b.select().from(latest), [second])
    const aHistory = await a.select().from(log).orderBy(log._revision)
    assert.deepEqual(aHistory.map(r => [r._operation, r.content]), [['insert', first.content], ['delete', first.content]])
    assert.deepEqual(await b.select({ content: log.content }).from(log), [{ content: second.content }])
  }))

test('reject invalid temporal declarations and cutoffs before emitting SQL', () => {
  assert.throws(() => temporalTable('invalid', { id: text() }), /primaryKey/)
  assert.throws(() => temporalTable('invalid', { id: text().primaryKey(), note: text('_revision') }), /Reserved/)
  assert.throws(() => asOf(prompts, new Date(NaN)), /Date/)
  assert.throws(() => asOf(prompts, { revision: 1.5 }), /integer/)
})

test('bitemporal reads distinguish a retroactive prompt correction from the original run', () =>
  withDatabases(async ({ direct, gateway }) => {
    const versions = temporalTable('versions', {
      id: integer().primaryKey(), prompt: text().notNull(), embedding: text().notNull(),
      start: integer().notNull(), end: integer(),
    })
    for (const binding of [direct, d1works(gateway)]) {
      const ddl = [
        'CREATE TABLE versions(id INTEGER PRIMARY KEY, prompt TEXT NOT NULL, embedding TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER CHECK(end IS NULL OR start < end))',
        ...temporalDDL(versions),
      ]
      await binding.batch(ddl.map(s => binding.prepare(s)))
      const db = drizzle(binding)
      await db.insert(versions).values({ id: 1, prompt: 'v1', embedding: 'm1', start: 10 })
      await db.batch([
        db.update(versions).set({ end: 20 }).where(eq(versions.id, 1)),
        db.insert(versions).values({ id: 2, prompt: 'v2', embedding: 'm2', start: 20 }),
      ])
      async function at(revision, when) {
        const past = asOf(versions, { revision })
        return db.select({ prompt: past.prompt, embedding: past.embedding }).from(past)
          .where(validAt(past.start, past.end, when))
      }
      assert.deepEqual(await at(1, 20), [{ prompt: 'v1', embedding: 'm1' }])
      assert.deepEqual(await at(3, 9), [])
      assert.deepEqual(await at(3, 19), [{ prompt: 'v1', embedding: 'm1' }])
      assert.deepEqual(await at(3, 20), [{ prompt: 'v2', embedding: 'm2' }])
      await db.update(versions).set({ embedding: 'm3' }).where(eq(versions.id, 2))
      assert.deepEqual(await at(4, 20), [{ prompt: 'v2', embedding: 'm3' }])
      assert.deepEqual(await at(3, 20), [{ prompt: 'v2', embedding: 'm2' }])
      await assert.rejects(db.update(versions).set({ end: 20 }).where(eq(versions.id, 2)).run())
    }
  }))
