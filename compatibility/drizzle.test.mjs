import assert from 'node:assert/strict'
import test from 'node:test'
import { count, eq, placeholder, relations, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { alias, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { d1works } from 'd1works-gateway'
import { withDatabases } from './fixture.mjs'

const owners = sqliteTable('owners', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
})
const documents = sqliteTable('documents', {
  id: integer('id').primaryKey(),
  title: text('title').notNull(),
  ownerId: integer('owner_id'),
})
const schema = {
  owners, documents,
  ownersRelations: relations(owners, ({ many }) => ({ documents: many(documents) })),
  documentsRelations: relations(documents, ({ one }) => ({
    owner: one(owners, { fields: [documents.ownerId], references: [owners.id] }),
  })),
}
const events = sqliteTable('events', {
  id: integer('id').primaryKey(),
  at: integer('at', { mode: 'timestamp_ms' }).notNull(),
  active: integer('active', { mode: 'boolean' }).notNull(),
  data: text('data', { mode: 'json' }),
})

async function createTables(db) {
  await db.run(sql`CREATE TABLE owners(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`)
  await db.run(sql`CREATE TABLE documents(id INTEGER PRIMARY KEY, title TEXT NOT NULL, owner_id INTEGER)`)
}

async function seed(db, name) {
  await db.insert(owners).values({ id: 7, name })
  await db.insert(documents).values({ id: 1, title: name, ownerId: 7 })
  await db.insert(documents).values({ id: 2, title: 'orphan', ownerId: null })
}

async function read(db) {
  const prepared = db.select().from(documents).where(eq(documents.id, placeholder('id'))).prepare()
  return {
    first: await prepared.get({ id: 1 }),
    second: await prepared.get({ id: 2 }),
    missing: await prepared.get({ id: 3 }),
    joined: await db.select().from(documents).leftJoin(owners, eq(documents.ownerId, owners.id))
      .orderBy(documents.id),
  }
}

async function exercise(client) {
  const db = drizzle(client, { schema })
  await createTables(db)
  await db.run(sql`CREATE TABLE events(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, active INTEGER NOT NULL, data TEXT)`)
  await seed(db, 'Ada')
  const basic = await read(db)
  // D1 raw() must preserve both id columns in positional order, even though their names collide.
  assert.equal(basic.joined[0].documents.id, 1)
  assert.equal(basic.joined[0].owners.id, 7)
  assert.equal(basic.joined[1].owners, null)
  assert.equal(basic.missing, undefined)

  const nested = await db.query.documents.findMany({ with: { owner: true }, orderBy: documents.id })
  const parent = await db.query.owners.findFirst({ with: { documents: true } })
  const author = alias(owners, 'author')
  const grouped = await db.select({ author: author.name, docs: count(documents.id) })
    .from(author).innerJoin(documents, eq(author.id, documents.ownerId))
    .groupBy(author.id).having(sql`count(*) > ${0}`)
  const ranked = db.$with('ranked').as(db.select({
    title: documents.title,
    position: sql`row_number() over (order by ${documents.id} desc)`.as('position'),
  }).from(documents))
  const top = await db.with(ranked).select().from(ranked).where(eq(ranked.position, 1))
  const date = new Date('2026-01-02T03:04:05.678Z')
  const values = [
    { id: 1, at: date, active: true, data: { tags: ['東京', "a'b", '?'], key: null } },
    { id: 2, at: date, active: false, data: null },
  ]
  const inserted = await db.insert(events).values(values).returning()
  assert.deepEqual(inserted, values)
  const instant = sql.param(placeholder('instant'), events.at)
  const typed = db.select().from(events).where(eq(events.at, instant)).orderBy(events.id).prepare()
  const mapped = await typed.all({ instant: date })
  assert.deepEqual(mapped, values)
  assert.deepEqual(await typed.all({ instant: new Date(0) }), [])
  const upserted = await db.insert(events).values(values[0])
    .onConflictDoUpdate({ target: events.id, set: { active: false } }).returning()
  const batch = await db.batch([
    db.update(events).set({ data: { edited: true } }).where(eq(events.id, 1)).returning(),
    db.select().from(events).orderBy(events.id),
    db.delete(events).where(eq(events.id, 2)).returning({ removed: events.id }),
  ])
  assert.deepEqual(batch[0][0], batch[1][0])
  assert.deepEqual(batch[2], [{ removed: 2 }])
  await assert.rejects(db.insert(events).values(values[0]).run(), /failed query|unique/i)
  await assert.rejects(db.batch([
    db.delete(events).where(eq(events.id, 1)),
    db.insert(owners).values({ id: 7, name: 'duplicate' }),
  ]), /unique|constraint/i)
  const afterFailure = await db.select().from(events)
  assert.deepEqual(afterFailure, batch[0])
  return { basic, nested, parent, grouped, top, inserted, mapped, upserted, batch, afterFailure }
}

test('Drizzle D1 driver returns matching rows, relations, decoded types and atomic batches', () =>
  withDatabases(async ({ direct, gateway }) => {
    const expected = await exercise(direct)
    assert.deepEqual(await exercise(d1works(gateway)), expected)
  }))

test('Drizzle reads permitted tables and cannot change them or include unlisted relations', () =>
  withDatabases(async ({ admin, gateway }) => {
    const writer = drizzle(admin('DB'))
    await createTables(writer)
    await seed(writer, 'Ada')
    const reader = drizzle(d1works(gateway), { schema })
    const permitted = reader.select().from(documents).where(eq(documents.id, placeholder('id'))).prepare()
    const first = { id: 1, title: 'Ada', ownerId: 7 }
    assert.deepEqual(await permitted.get({ id: 1 }), first)
    const denied = error => (error.cause ?? error).code === 'PERMISSION_DENIED'
    await assert.rejects(reader.query.documents.findMany({ with: { owner: true } }).execute(), denied)
    await assert.rejects(reader.update(documents).set({ title: 'edited' }).returning().all(), denied)
    assert.deepEqual(await writer.select().from(documents).where(eq(documents.id, 1)).get(), first)
  }, { databaseVars: { D1WORKS_SCOPE: 'read-only', D1WORKS_READ_TABLES: '["documents"]' } }))

test('Drizzle keeps colliding keys and joined owners isolated on one shard', () =>
  withDatabases(async ({ direct, tenant }) => {
    const reference = drizzle(direct)
    await createTables(reference)
    const a = drizzle(tenant('a'))
    const b = drizzle(tenant('b'))
    await seed(reference, 'Ada')
    await seed(a, 'Ada')
    await seed(b, 'Bea')
    assert.deepEqual(await read(a), await read(reference))
    const before = await read(b)
    assert.deepEqual(before.joined.map(r => r.owners?.name), ['Bea', undefined])
    for (const db of [reference, a]) {
      const updated = await db.update(documents).set({ title: 'edited' }).where(eq(documents.id, 1)).returning()
      assert.deepEqual(updated, [{ id: 1, title: 'edited', ownerId: 7 }])
      const removed = await db.delete(documents).where(eq(documents.id, 2)).returning({ id: documents.id })
      assert.deepEqual(removed, [{ id: 2 }])
    }
    assert.deepEqual(await read(a), await read(reference))
    assert.deepEqual(await read(b), before)
  }))

test('tenant Drizzle relations, conflict targets, window CTEs and mixed batches match a single logical database', () =>
  withDatabases(async ({ direct, tenant }) => {
    const a = drizzle(tenant('a'), { schema })
    const b = drizzle(tenant('b'), { schema })
    const reference = drizzle(direct, { schema })
    await createTables(reference)
    await seed(reference, 'Ada')
    await seed(a, 'Ada')
    await seed(b, 'Bea')
    const nested = async db => ({
      children: await db.query.documents.findMany({ with: { owner: true }, orderBy: documents.id }),
      parent: await db.query.owners.findFirst({ with: { documents: true } }),
    })
    assert.deepEqual(await nested(a), await nested(reference))
    const before = await nested(b)
    async function change(db) {
      const ranked = db.$with('ranked').as(db.select({
        title: documents.title,
        pos: sql`row_number() over (order by ${documents.id} desc)`.as('pos'),
      }).from(documents))
      const upserted = await db.insert(documents).values({ id: 1, title: 'new', ownerId: 7 })
        .onConflictDoUpdate({ target: documents.id, set: { title: 'updated' } }).returning()
      const top = await db.with(ranked).select().from(ranked).where(eq(ranked.pos, 1))
      const batch = await db.batch([
        db.update(owners).set({ name: 'Ed' }).where(eq(owners.id, 7)).returning(),
        db.select().from(documents).orderBy(documents.id),
        db.delete(documents).where(eq(documents.id, 2)).returning(),
      ])
      return { upserted, top, batch, nested: await nested(db) }
    }
    assert.deepEqual(await change(a), await change(reference))
    assert.deepEqual(await nested(b), before)
  }))
