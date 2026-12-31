import assert from 'node:assert/strict'
import test from 'node:test'
import { d1works } from 'd1works-gateway'
import { eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { withDatabases } from './fixture.mjs'

test('tenant service requires a known scope even for a query without a table', () =>
  withDatabases(async ({ gateway, tenantGateway, tenant }) => {
    const read = db => db.prepare('SELECT 1 AS ready').first('ready')
    assert.equal(await read(d1works(gateway)), 1)
    assert.equal(await read(tenant('a')), 1)
    const unscoped = d1works(tenantGateway)
    const mismatch = error => error.code === 'SCOPE_MISMATCH' || /scope/i.test(error.message)
    await assert.rejects(read(unscoped), mismatch)
    await assert.rejects(unscoped.batch([unscoped.prepare('SELECT 1')]), mismatch)
    await assert.rejects(read(d1works(gateway, { tenant: 'a' })), mismatch)
    await assert.rejects(read(tenant('unassigned')), /unknown|inactive/i)
  }))

const documents = sqliteTable('documents', {
  id: integer('id').primaryKey(),
  title: text('title').notNull(),
})

test('conditional upserts and large Drizzle lists share one reserved scope parameter', () =>
  withDatabases(async ({ tenant }) => {
    const a = drizzle(tenant('a'))
    const b = drizzle(tenant('b'))
    const ids = Array.from({ length: 99 }, (_, i) => i + 1)
    await b.insert(documents).values({ id: 1, title: 'draft' })
    await a.insert(documents).values([{ id: 1, title: 'draft' }, { id: 99, title: 'final' }])
    const publish = () => a.insert(documents).values({ id: 1, title: 'published' })
      .onConflictDoUpdate({
        target: documents.id,
        set: { title: sql`excluded.title` },
        setWhere: eq(documents.title, 'draft'),
      }).returning()
    assert.deepEqual(await publish(), [{ id: 1, title: 'published' }])
    assert.deepEqual(await publish(), [])
    const selected = await a.select().from(documents).where(inArray(documents.id, ids)).orderBy(documents.id)
    assert.deepEqual(selected, [{ id: 1, title: 'published' }, { id: 99, title: 'final' }])
    const db = tenant('a')
    const overflow = db.prepare(`DELETE FROM documents WHERE id IN (${Array(100).fill('?').join(',')})`)
    await assert.rejects(overflow.bind(...ids, 100).run(), /parameter/i)
    assert.deepEqual(await a.select().from(documents).orderBy(documents.id), selected)
    assert.deepEqual(await b.select().from(documents), [{ id: 1, title: 'draft' }])
  }))

test('tenant inbox pagination combines correlated counts and owner filters on a pooled shard', () =>
  withDatabases(async ({ tenant }) => {
    for (const name of ['a', 'b']) {
      const db = tenant(name)
      await db.batch([
        db.prepare('INSERT INTO owners VALUES (1, ?), (2, ?)').bind(name, name + '-empty'),
        db.prepare('INSERT INTO documents VALUES (1, ?, 1), (2, ?, NULL)').bind(name, name + '-unassigned'),
      ])
    }
    const inbox = tenant('a').prepare(`SELECT o.name,
        (SELECT count(*) FROM documents d WHERE d.owner_id = o.id) AS n
      FROM owners o
      WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.owner_id = o.id AND d.title = ?1)
      ORDER BY n DESC, o.id LIMIT ? OFFSET ?`)
    assert.deepEqual(await inbox.bind('b', 1, 0).raw(), [['a', 1]])
    assert.deepEqual(await inbox.bind('b', 1, 1).raw(), [['a-empty', 0]])
    assert.deepEqual(await inbox.bind('a', 2, 0).raw(), [['a-empty', 0]])
  }))
