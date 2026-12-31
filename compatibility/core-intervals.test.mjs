import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { integer, sqliteTable, SQLiteSyncDialect, text } from 'drizzle-orm/sqlite-core'
import { materializedView } from 'd1works/materialized'

const events = sqliteTable('events', {
  series: text().notNull(), timestamp: integer().notNull(), value: integer().notNull(),
})
const config = { ...events, mode: 'immediate' }
const dialect = new SQLiteSyncDialect()

test('fixed intervals default to one hour and reject incompatible reads', () => {
  const hourly = materializedView('summary', config)
  assert.deepEqual(hourly.migration, materializedView('summary', { ...config, interval: '60 minutes' }).migration)
  const view = materializedView('five', { ...config, interval: '5 minutes' })
  for (const interval of [null, 0, -1, 0.5, Infinity, '30 days; DROP TABLE events', '1 month']) {
    assert.throws(() => materializedView('bad', { ...config, interval }), RangeError)
    assert.throws(() => view.read('a', 0, 600, { interval }), RangeError)
  }
  for (const interval of [60, '7 minutes']) {
    assert.throws(() => view.read('a', 0, 600, { interval }), /multiple/)
  }
  assert.throws(() => materializedView('bad', { ...config, interval: 300, tenant: true }), /Pooled/)
  const pooled = materializedView('tenant_hourly', { ...config, tenant: true })
  assert.throws(() => pooled.read('a', 0, 86400, { interval: '1 day' }), /Pooled/)
})

test('SQLite compares fixed intervals with raw data across boundaries, gaps and edits', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE events(series TEXT NOT NULL, timestamp INTEGER NOT NULL, value INTEGER NOT NULL);
    CREATE INDEX event_time ON events(series, timestamp);
    INSERT INTO events VALUES ('a',-601,1),('a',-300,2),('a',-1,7),('a',0,10),('a',30,3),
      ('a',299,4),('a',300,5),('a',7200,-16),('a',86399,8),('a',86400,9),('b',1,80);`)
  const views = [
    materializedView('immediate', { ...config, interval: 300 }),
    materializedView('deferred', { ...config, interval: '5 minutes', mode: 'deferred' }),
    materializedView('odd', { ...config, interval: '15 seconds' }),
  ]
  for (const view of views) for (const stmt of view.migration) db.exec(stmt)
  const raw = db.prepare(`SELECT CAST(floor(timestamp * 1.0 / ?) AS INTEGER) * ? AS bucket,
    count(*) AS count, sum(value) AS sum, avg(value) AS avg FROM events
    WHERE series = ? AND timestamp >= ? AND timestamp < ? GROUP BY 1 ORDER BY 1`)
  function check() {
    for (const [from, to] of [[-900, 86700], [-600, 300], [-299, 301], [1, 31], [301, 600], [300, 86401]]) {
      for (const interval of [300, 900, 3600, 86400]) {
        const expected = raw.all(interval, interval, 'a', from, to)
        for (const view of views) {
          const { sql, params } = dialect.sqlToQuery(view.read('a', from, to, { interval }))
          assert.deepEqual(db.prepare(sql).all(...params), expected)
        }
      }
    }
  }
  check()
  db.exec(`UPDATE events SET series='a', timestamp=-301 WHERE series='b';
    UPDATE events SET value=-5, timestamp=600 WHERE timestamp=30;
    DELETE FROM events WHERE timestamp=7200;
    INSERT INTO events VALUES ('a',-600,100);`)
  check()
  const { sql, params } = dialect.sqlToQuery(views[1].read('a', 1, 600, { interval: 3600 }))
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(r => r.detail).join('\n')
  assert.match(plan, /SEARCH deferred USING PRIMARY KEY \(series=\? AND bucket>\? AND bucket<\?\)/)
  assert.match(plan, /SEARCH s USING INDEX event_time \(series=\? AND timestamp>\? AND timestamp<\?\)/)
  const aligned = dialect.sqlToQuery(views[0].read('a', 0, 86400, { interval: '1 hour' }))
  assert.doesNotMatch(aligned.sql, /events|UNION/)
})
