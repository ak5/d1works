import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { materializedView } from 'd1works/drizzle'
import { discover } from '../gateway/cli/schema.mjs'
import { withDatabases } from './fixture.mjs'

const meter = sqliteTable('meter', {
  series: text('sensor').notNull(),
  timestamp: integer('at_second').notNull(),
  value: integer('watts').notNull(),
})
const source = `CREATE TABLE meter(tenant_id TEXT NOT NULL, id INTEGER NOT NULL, sensor TEXT NOT NULL,
  at_second INTEGER NOT NULL, watts INTEGER NOT NULL, PRIMARY KEY(tenant_id,id))`
const instant = materializedView('hourly_usage', { ...meter, mode: 'immediate', tenant: true })
const pending = materializedView('usage_cache', { ...meter, mode: 'deferred', tenant: true })

test('discovery recognizes exact generated tenant rollups and rejects drift', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'd1works-rollups-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  async function inspect(statements) {
    await writeFile(join(directory, '001.sql'), statements.join(';\n') + ';\n')
    return discover(directory)
  }
  const schema = await inspect([source, ...instant.migration, ...pending.migration])
  assert.deepEqual(schema.readOnly, ['hourly_usage', 'usage_cache'])
  assert.deepEqual(schema.tables.hourly_usage, ['series', 'bucket', 'n', 'total', 'dirty'])
  assert.deepEqual(schema.keys.usage_cache, ['series', 'bucket'])
  await withDatabases(async ({ tenant }) => {
    const a = tenant('a'), b = tenant('b')
    const insert = 'INSERT INTO meter(id,sensor,at_second,watts) VALUES(1,?,?,?)'
    await a.prepare(insert).bind('x', 60, 11).run()
    await b.prepare(insert).bind('x', 60, 72).run()
    for (const view of [instant, pending]) {
      assert.deepEqual(await drizzle(a).all(view.read('x', 0, 3600)), [{ bucket: 0, count: 1, sum: 11, avg: 11 }])
    }
    for (const name of schema.readOnly) await assert.rejects(a.prepare('DELETE FROM ' + name).run(), /read only/i)
  }, { schema })
  for (const change of [
    'DROP TRIGGER hourly_usage_UPDATE',
    'ALTER TABLE hourly_usage ADD COLUMN other TEXT',
    'CREATE TRIGGER tamper AFTER UPDATE ON meter BEGIN DELETE FROM hourly_usage; END',
  ]) {
    await assert.rejects(inspect([source, ...instant.migration, change]), /trigger/i)
  }
  const modified = pending.migration.map(s => s.replace('dirty=1 WHERE dirty=0', 'dirty=0 WHERE dirty=0'))
  await assert.rejects(inspect([source, ...modified]), /trigger/i)
  await assert.rejects(inspect([source, instant.migration[0]]), /trigger/i)
})
