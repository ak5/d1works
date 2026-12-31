import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { integer, sqliteTable, SQLiteSyncDialect, text } from 'drizzle-orm/sqlite-core'
import { materializedView } from 'd1works/materialized'

const intervals = [300, 3600, 86400]
const rounds = 7
const dialect = new SQLiteSyncDialect()
const duration = meta => meta.timings?.sql_duration_ms ?? meta.duration
const median = values => Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(4))

// Use the compiler test's disposable database. Keep each table so the next run cannot reuse its pages.
export async function benchmark(db, remote) {
  const results = []
  for (const events of [144, 1440, 4320]) {
    const expected = new Map()
    for (const views of [0, 1, 3]) {
      const table = `samples_${events}_${views}`
      const samples = sqliteTable(table, {
        series: text().notNull(), timestamp: integer().notNull(), value: integer().notNull(),
      })
      const summaries = intervals.slice(0, views).map(interval =>
        materializedView(`${table}_${interval}`, { ...samples, mode: 'immediate', interval }))
      const before = (await db.prepare('SELECT 1').all()).meta.size_after
      const ddl = [
        `CREATE TABLE ${table}(series TEXT NOT NULL, timestamp INTEGER NOT NULL, value INTEGER NOT NULL)`,
        `CREATE INDEX ${table}_time ON ${table}(series, timestamp)`,
        ...summaries.flatMap(s => s.migration),
      ]
      await db.batch(ddl.map(sql => db.prepare(sql)))
      const { meta } = await db.prepare(`WITH RECURSIVE seq(n) AS
        (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n < ?)
        INSERT INTO ${table} SELECT 'x', n*86400/?, n%11 FROM seq`).bind(events - 1, events).run()
      const reports = []
      for (const [i, interval] of intervals.entries()) {
        const summary = summaries[i] ?? summaries[0]
        const { sql, params } = summary ? dialect.sqlToQuery(summary.read('x', 0, 86400, { interval })) : {
          sql: `SELECT timestamp/${interval}*${interval} AS bucket, count(*) AS count, sum(value) AS sum, avg(value) AS avg
            FROM ${table} WHERE series=? AND timestamp>=? AND timestamp<? GROUP BY 1 ORDER BY 1`,
          params: ['x', 0, 86400],
        }
        const query = db.prepare(sql).bind(...params)
        const warm = await query.all()
        if (!summary) {
          assert.equal(warm.results.reduce((n, r) => n + r.count, 0), events)
          expected.set(interval, warm.results)
        }
        const sqlMs = [], bindingMs = []
        for (let round = 0; round < rounds; round++) {
          const start = performance.now()
          const result = await query.all()
          bindingMs.push(performance.now() - start)
          sqlMs.push(duration(result.meta))
          assert.deepEqual(result.results, expected.get(interval))
          assert.equal(result.meta.rows_read, warm.meta.rows_read)
          assert.equal(result.meta.rows_written, 0)
        }
        reports.push({ interval, rows: warm.results.length, reads: warm.meta.rows_read,
          medianSqlMs: median(sqlMs), medianBindingMs: median(bindingMs) })
      }
      results.push({ events, views, bytesAdded: meta.size_after - before,
        ingestReads: meta.rows_read, ingestWrites: meta.rows_written, ingestSqlMs: duration(meta), reports })
      console.log({ events, views, writes: meta.rows_written, reads: reports.map(r => r.reads) })
    }
  }
  const engine = remote ? 'Hosted D1' : 'Wrangler local D1 (SQLite)'
  writeFileSync(`results/rollups-${remote ? 'remote' : 'local'}.json`,
    JSON.stringify({ engine, rounds, results }, null, 2) + '\n')
}
