import { eq, relations } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { d1works, type D1WorksConfig } from 'd1works'
import { sharding } from 'd1works/sharding'
import { temporal } from 'd1works/temporal'
import { timeBucket as bucket } from 'd1works/timeseries'
import { materializedView as view, type BucketAggregate, type HourlyAggregate } from 'd1works/materialized'
import { snapshots } from 'd1works/snapshots'
import { asOf, history, temporalTable, timeBucket, validAt, materializedView } from 'd1works/drizzle'

const owners = sqliteTable('owners', { id: integer('id').primaryKey() })
const documents = sqliteTable('documents', {
  id: integer('id').primaryKey(),
  title: text('title').notNull(),
  ownerId: integer('owner_id'),
})
const schema = {
  documents, owners,
  documentRelations: relations(documents, ({ one }) => ({
    owner: one(owners, { fields: [documents.ownerId], references: [owners.id] }),
  })),
}

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Check<T extends true> = T

export const tracked = temporal(documents)
const readings = sqliteTable('readings', {
  series: text().notNull(), timestamp: integer().notNull(), value: integer().notNull(),
})
export const hourly = view('hourly', { ...readings, mode: 'deferred' })
export const config = { migrations: 'migrations', extensions: [tracked, hourly] } satisfies D1WorksConfig

export async function modules(db: D1Database, kv: KVNamespace) {
  const shard = sharding({ east: db }, { tenants: { atlas: 'east' } })
  const rows = await drizzle(shard({ tenant: 'atlas' })).select().from(asOf(tracked, new Date()))
  const check: Check<Equal<typeof rows, (typeof documents.$inferSelect)[]>> = true
  bucket(readings.timestamp, '5 minutes')
  const usage = view('usage', { ...readings, mode: 'immediate', interval: '5 minutes' })
  const daily = await drizzle(db).all<BucketAggregate>(usage.read('abc', 0, 86400, { interval: '1 day' }))
  const hours = await drizzle(db).all<HourlyAggregate>(hourly.read('abc', 0, 86400))
  // @ts-expect-error materialized intervals are fixed
  view('invalid', { ...readings, mode: 'immediate', interval: '1 month' })
  // @ts-expect-error reports also require fixed intervals
  usage.read('abc', 0, 86400, { interval: '1 year' })
  // @ts-expect-error calendar months have no fixed duration
  bucket(readings.timestamp, '1 month')
  // @ts-expect-error the binding must exist
  sharding({ east: db }, { tenants: { atlas: 'west' } })
  // @ts-expect-error choose only one strategy
  shard({ key: 'abc', tenant: 'atlas' })
  return { check, daily, hours, report: snapshots(kv, { tenant: 'atlas', view: 'daily' }) }
}

// Typecheck only. The stock driver must see the same client and schema with either binding.
export async function parity(binding: D1Database, gateway: Fetcher) {
  // @ts-expect-error an explicit scope must include a tenant
  d1works(gateway, {})
  // @ts-expect-error an absent tenant must not be passed as a global binding
  d1works(gateway, undefined)
  const direct = drizzle(binding, { schema })
  const db = drizzle(d1works(gateway), { schema })
  const tenant = drizzle(d1works(gateway, { tenant: 'a' }), { schema })
  const nested = await db.query.documents.findMany({ with: { owner: true } })
  const joined = await tenant.select().from(documents).leftJoin(owners, eq(documents.ownerId, owners.id))
  const batch = await db.batch([
    db.insert(documents).values({ title: 'test' }).returning({ key: documents.id }),
    db.select().from(documents),
  ])
  type Document = typeof documents.$inferSelect
  type Owner = typeof owners.$inferSelect
  const checks: [
    Check<Equal<typeof direct, typeof db>>,
    Check<Equal<typeof direct, typeof tenant>>,
    Check<Equal<typeof joined, { documents: Document, owners: Owner | null }[]>>,
    Check<Equal<typeof batch, [{ key: number }[], Document[]]>>,
  ] = [true, true, true, true]
  for (const row of nested) {
    // @ts-expect-error optional owner requires a null check
    row.owner.id
  }
  // @ts-expect-error document title is required
  db.insert(documents).values({ id: 1 })
  // @ts-expect-error foreign keys are numeric
  db.update(documents).set({ ownerId: '1' })
  // @ts-expect-error physical tenant keys are absent from the public schema
  tenant.select({ scope: documents.tenantId }).from(documents)
  return checks
}

const prompts = temporalTable('prompts', {
  id: text().primaryKey(),
  content: text().notNull(),
  start: integer().notNull(),
  end: integer(),
})
export async function extensions(gateway: Fetcher) {
  const db = drizzle(d1works(gateway, { tenant: 'one' }))
  const prior = asOf(prompts, { revision: 1 })
  const rows = await db.select().from(prior).where(validAt(prior.start, prior.end, 42))
  const changes = await db.select().from(history(prompts))
  const a: Check<Equal<typeof rows, (typeof prompts.$inferSelect)[]>> = true
  const b: Check<Equal<typeof changes[number]['_operation'], 'insert' | 'update' | 'delete'>> = true
  const samples = sqliteTable('samples', {
    series: text().notNull(), timestamp: integer().notNull(), value: integer().notNull(),
  })
  const hourly = materializedView('hourly', { ...samples, mode: 'deferred', tenant: true })
  // @ts-expect-error buckets take integer timestamps
  timeBucket(samples.series, 60)
  // @ts-expect-error the valid-from column is required
  validAt(prior.end, prior.start, 42)
  return { a, b, report: hourly.read('abc', 0, 3600) }
}
