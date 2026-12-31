import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { D1WorksConfig } from 'd1works'
import { sharding } from 'd1works/sharding'
import { asOf, temporal } from 'd1works/temporal'
import { timeBucket as bucket } from 'd1works/timeseries'
import { materializedView as view, type BucketAggregate, type HourlyAggregate } from 'd1works/materialized'
import { snapshots } from 'd1works/snapshots'
// @ts-expect-error Gateway has a separate client package
import { d1works } from 'd1works'

const documents = sqliteTable('documents', {
  id: integer('id').primaryKey(),
  title: text('title').notNull(),
  ownerId: integer('owner_id'),
})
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
