import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { temporalTable, temporalDDL, asOf, materializedView } from 'd1works/drizzle'
import { withDatabases } from './fixture.mjs'

const results = []
function record(workload, { meta, results: rows }) {
  results.push({
    workload, reads: meta.rows_read, writes: meta.rows_written, bytes: meta.size_after,
    returned: rows.length, sqlMs: meta.timings?.sql_duration_ms ?? meta.duration,
  })
  return rows
}

const prompts = temporalTable('prompts', { id: text().primaryKey(), content: text().notNull() })
const samples = sqliteTable('samples', {
  id: integer().primaryKey(), series: text('device').notNull(),
  timestamp: integer('observed_at').notNull(), value: integer('reading').notNull(),
})

async function temporal(client) {
  const db = drizzle(client)
  const keys = 100, edits = 10
  const update = "UPDATE prompts SET content=? WHERE id='p1'"
  await client.prepare('CREATE TABLE prompts(id TEXT PRIMARY KEY NOT NULL,content TEXT NOT NULL)').run()
  await client.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<?)
    INSERT INTO prompts SELECT 'p'||n,'original' FROM ids`).bind(keys).run()
  record('plain edit', await client.prepare(update).bind('first').run())
  const ddl = temporalDDL(prompts)
  const installed = await client.batch(ddl.map(sql => client.prepare(sql)))
  record('history backfill', installed[2])
  for (let i = 1; i <= edits; i++) {
    const r = await client.prepare('UPDATE prompts SET content=?').bind('edit' + i).run()
    if (i === edits) record('100 history edits', r)
  }
  record('versioned edit', await client.prepare(update).bind('current').run())
  const revision = keys * 5
  const past = asOf(prompts, { revision })
  async function select(label, query) {
    const { sql, params } = query.toSQL()
    return record(label, await client.prepare(sql).bind(...params).all())
  }
  const live = await select('live point', db.select().from(prompts).where(eq(prompts.id, 'p1')))
  assert.equal(live[0].content, 'current')
  const point = await select('historical point', db.select().from(past).where(eq(past.id, 'p1')))
  assert.deepEqual(point, [{ id: 'p1', content: 'edit4' }])
  const snapshot = await select('historical table', db.select().from(past))
  assert.equal(snapshot.length, keys)
  assert.ok(snapshot.every(row => row.content === 'edit4'))
}

async function series(client, mode) {
  await client.batch([
    client.prepare('CREATE TABLE samples(id INTEGER PRIMARY KEY,device TEXT NOT NULL,observed_at INTEGER NOT NULL,reading INTEGER NOT NULL)'),
    client.prepare('CREATE INDEX sample_time ON samples(device,observed_at)'),
  ])
  const view = materializedView('hourly', { ...samples, mode: mode ?? 'immediate' })
  const name = mode ?? 'plain'
  const insert = `WITH RECURSIVE times(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM times WHERE n<1439)
    INSERT INTO samples SELECT n,'x',n*60,1 FROM times`
  if (mode) await client.batch(view.migration.map(s => client.prepare(s)))
  record(name + ' ingest', await client.prepare(insert).run())
  record(name + ' correction', await client.prepare('UPDATE samples SET reading=2 WHERE id=61').run())
  const raw = await client.prepare(`SELECT observed_at/3600*3600 AS bucket,count(*) AS count,sum(reading) AS sum,avg(reading) AS avg
    FROM samples WHERE device='x' AND observed_at>=0 AND observed_at<86400 GROUP BY 1 ORDER BY 1`).all()
  assert.equal(raw.results.length, 24)
  assert.equal(raw.results[1].sum, 61)
  if (!mode) record('raw day', raw)
  else {
    const read = async label => {
      const result = await drizzle(client).run(view.read('x', 0, 86400))
      assert.deepEqual(record(label, result), raw.results)
    }
    await read(name + ' day')
    if (mode === 'deferred') {
      let reads = 0, writes = 0
      for (let i = 0; i < 24; i++) {
        for (const { meta } of await view.refresh(client, 'x', i * 3600)) {
          reads += meta.rows_read
          writes += meta.rows_written
        }
      }
      results.push({ workload: 'refresh 24 hours', reads, writes })
      await read('deferred clean day')
    }
    await client.prepare('DROP TABLE hourly').run()
  }
  await client.prepare('DROP TABLE samples').run()
}

await withDatabases(async ({ direct }) => {
  await temporal(direct)
  for (const mode of [null, 'immediate', 'deferred']) await series(direct, mode)
})
console.table(results)
writeFileSync('results/extensions.json', JSON.stringify({ engine: 'Miniflare D1', keys: 100, samples: 1440, results }, null, 2) + '\n')
