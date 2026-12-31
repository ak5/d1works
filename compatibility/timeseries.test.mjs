import assert from 'node:assert/strict'
import test from 'node:test'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { d1works } from 'd1works-gateway'
import { materializedView, timeBucket } from 'd1works/drizzle'
import { withDatabases } from './fixture.mjs'

const samples = sqliteTable('samples', {
  id: integer('id').primaryKey(),
  series: text('device').notNull(),
  timestamp: integer('observed_at').notNull(),
  value: integer('reading').notNull(),
})
const immediate = materializedView('instant', { ...samples, mode: 'immediate' })
const deferred = materializedView('pending', { ...samples, mode: 'deferred' })

function recompute(rows, series, from, to) {
  const groups = new Map()
  for (const r of rows) {
    if (r.series !== series || r.timestamp < from || r.timestamp >= to) continue
    const bucket = Math.floor(r.timestamp / 3600) * 3600
    const group = groups.get(bucket) ?? { bucket, count: 0, sum: 0 }
    group.count++
    group.sum += r.value
    groups.set(bucket, group)
  }
  return [...groups.values()].sort((a, b) => a.bucket - b.bucket).map(g => ({ ...g, avg: g.sum / g.count }))
}

async function exercise(client) {
  const db = drizzle(client)
  await db.run('CREATE TABLE samples(id INTEGER PRIMARY KEY,device TEXT NOT NULL,observed_at INTEGER NOT NULL,reading INTEGER NOT NULL)')
  await db.run('CREATE INDEX samples_by_device ON samples(device,observed_at)')
  const sample = (id, timestamp, value) => ({ id, series: 'a', timestamp, value })
  await db.insert(samples).values([sample(1, -1, 2), sample(2, 0, 1), sample(3, 3599, 4), sample(4, 3600, 10)])
  const buckets = await db.select({ bucket: timeBucket(samples.timestamp, 3600) }).from(samples).orderBy(samples.id)
  assert.deepEqual(buckets.map(r => r.bucket), [-3600, 0, 0, 3600])
  await client.batch([...immediate.migration, ...deferred.migration].map(s => client.prepare(s)))

  async function check() {
    const rows = await db.select().from(samples)
    for (const [key, from, to] of [['a', -3600, 7200], ['a', 1, 3601], ['a', 1, 3500], ['b', 0, 7200]]) {
      const expected = recompute(rows, key, from, to)
      for (const view of [immediate, deferred]) {
        assert.deepEqual(await db.all(view.read(key, from, to)), expected)
      }
    }
  }
  await check()
  const late = () => db.insert(samples).values(sample(5, 60, 8)).onConflictDoNothing()
  await late()
  await late()
  await db.update(samples).set({ value: -3 }).where(eq(samples.id, 2))
  await check()
  const pending = () => db.all('SELECT series, bucket FROM pending WHERE dirty=1 ORDER BY 1,2')
  assert.deepEqual(await pending(), [{ series: 'a', bucket: 0 }])
  await deferred.refresh(client, 'a', 0)
  await deferred.refresh(client, 'a', 0)
  assert.deepEqual(await pending(), [])
  await check()

  await db.update(samples).set({ series: 'b', timestamp: 70 }).where(eq(samples.id, 4))
  await db.delete(samples).where(eq(samples.id, 1))
  await check()
  const stale = await pending()
  assert.deepEqual(stale, [
    { series: 'a', bucket: -3600 }, { series: 'a', bucket: 3600 }, { series: 'b', bucket: 0 },
  ])
  for (const { series, bucket } of stale) await deferred.refresh(client, series, bucket)
  await check()
  assert.deepEqual(await db.all('SELECT * FROM instant ORDER BY 1,2'), await db.all('SELECT * FROM pending ORDER BY 1,2'))
}

test('time series validate bucket widths and ranges', () => {
  for (const bad of [0, -60, 1.5, NaN, Infinity]) assert.throws(() => timeBucket(samples.timestamp, bad), RangeError)
  assert.throws(() => immediate.read('a', 100, 100), RangeError)
})

test('immediate and deferred hourly views match recomputation on D1 and through the gateway', () =>
  withDatabases(async ({ direct, gateway }) => {
    await exercise(direct)
    await exercise(d1works(gateway))
  }))

test('pooled rollups isolate dirty corrections, backfills, partial reads and admin refresh', () =>
  withDatabases(async ({ admin, tenant }) => {
    const binding = admin('SHARD_001')
    const instant = materializedView('instant', { ...samples, mode: 'immediate', tenant: true })
    const pending = materializedView('pending', { ...samples, mode: 'deferred', tenant: true })
    const sql = [
      'CREATE TABLE samples(tenant_id TEXT NOT NULL,id INTEGER NOT NULL,device TEXT NOT NULL,observed_at INTEGER NOT NULL,reading INTEGER NOT NULL, PRIMARY KEY(tenant_id,id))',
      'CREATE INDEX device_time ON samples(tenant_id,device,observed_at)',
      "INSERT INTO samples VALUES('a',1,'x',0,10),('b',1,'x',0,70)",
      ...instant.migration, ...pending.migration,
    ]
    await binding.batch(sql.map(q => binding.prepare(q)))
    const a = drizzle(tenant('a')), b = drizzle(tenant('b'))
    await a.insert(samples).values({ id: 2, series: 'x', timestamp: 100, value: 4 })
    await b.update(samples).set({ value: 90 }).where(eq(samples.id, 1))
    async function verify() {
      for (const db of [a, b]) {
        const data = await db.select().from(samples)
        for (const view of [instant, pending]) {
          for (const start of [0, 10]) {
            assert.deepEqual(await db.all(view.read('x', start, 3600)), recompute(data, 'x', start, 3600))
          }
        }
      }
    }
    await verify()
    await assert.rejects(tenant('a').prepare('DELETE FROM instant').run(), /read only/)
    await assert.rejects(pending.refresh(binding, 'x', 0), /tenant/)
    await pending.refresh(binding, 'x', 0, 'a')
    assert.deepEqual(await binding.prepare('SELECT tenant_id, dirty FROM pending ORDER BY tenant_id').raw(), [['a',0],['b',1]])
    await verify()
    await a.delete(samples)
    await verify()
  }))
