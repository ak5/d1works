import { rollupDDL } from '../timeseries-ddl.js'
import { definition, type Rollup } from '../definition.js'
import { getTableName, sql, type SQL } from 'drizzle-orm'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'

type IntegerColumn = AnySQLiteColumn<{ columnType: 'SQLiteInteger', notNull: true }>

export type HourlyAggregate = { bucket: number, count: number, sum: number, avg: number }
export type MaterializedView = {
  [definition]: Rollup
  migration: string[]
  read(id: string, from: number, to: number): SQL<HourlyAggregate>
  refresh(db: D1Database, id: string, start: number, tenantId?: string): Promise<D1Result[]>
  refreshPending(db: D1Database, limit?: number): Promise<number>
}

export function materializedView(name: string, config: {
  series: AnySQLiteColumn<{ data: string, notNull: true }>
  timestamp: IntegerColumn
  value: IntegerColumn
  mode: 'immediate' | 'deferred'
  tenant?: boolean
}): MaterializedView {
  const { series, timestamp, value, mode, tenant = false } = config
  if (series.table !== timestamp.table || series.table !== value.table) throw new Error('Expected one source table')
  const spec: Rollup = {
    kind: 'rollup', name,
    source: getTableName(timestamp.table), series: series.name, timestamp: timestamp.name,
    value: value.name, mode, tenant,
  }
  const { migration, source, view, key, at, amount, build, group } = rollupDDL(name, spec)

  function read(id: string, from: number, to: number): SQL<HourlyAggregate> {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) throw new RangeError('Invalid time range')
    // Start with the selected buckets so each fallback uses one bounded (series, time) index probe.
    return sql<HourlyAggregate>`
      WITH __d1works_chosen AS (
        SELECT *, dirty OR bucket < ${from} OR bucket+3600 > ${to} AS recalc
        FROM ${sql.raw(view)} WHERE series=${id} AND bucket>=${Math.floor(from / 3600) * 3600} AND bucket<${to}
      )
      SELECT bucket, n AS count, total AS sum, total*1.0/n AS avg FROM __d1works_chosen WHERE NOT recalc
      UNION ALL
      SELECT b.bucket, count(*), sum(s.${sql.raw(amount)}), avg(s.${sql.raw(amount)})
      FROM __d1works_chosen b CROSS JOIN ${sql.raw(source)} s
      WHERE b.recalc AND s.${sql.raw(key)}=b.series
        AND s.${sql.raw(at)}>=max(b.bucket,${from}) AND s.${sql.raw(at)}<min(b.bucket+3600,${to})
      GROUP BY b.bucket ORDER BY 1`
  }

  function rebuild(db: D1Database, id: string, start: number, tenantId?: string) {
    if (!Number.isSafeInteger(start) || start % 3600 !== 0) throw new RangeError('Expected an hour boundary')
    if (tenant ? typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId) : tenantId !== undefined)
      throw new Error('Invalid tenant for refresh')
    const filter = tenant ? 'tenant_id=? AND ' : ''
    const params = tenant ? [tenantId, id] : [id]
    return [
      db.prepare(`DELETE FROM ${view} WHERE ${filter}series=? AND bucket=?`).bind(...params, start),
      db.prepare(`${build} WHERE ${filter}${key}=? AND ${at}>=? AND ${at}<? GROUP BY ${group}`).bind(...params, start, start+3600),
    ]
  }

  async function refresh(db: D1Database, id: string, start: number, tenantId?: string) {
    return db.batch(rebuild(db, id, start, tenantId))
  }

  /** Refresh a bounded number of dirty hours from an application's scheduled handler. */
  async function refreshPending(db: D1Database, limit = 12) {
    if (mode !== 'deferred' || tenant) throw new Error('Expected a direct D1 deferred view')
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Expected a positive refresh limit')
    const { results } = await db.prepare(
      `SELECT series, bucket FROM ${view} WHERE dirty = 1 ORDER BY bucket, series LIMIT ?`,
    ).bind(limit).all<{ series: string, bucket: number }>()
    if (results.length) await db.batch(results.flatMap(row => rebuild(db, row.series, row.bucket)))
    return results.length
  }

  return { [definition]: spec, migration, read, refresh, refreshPending }
}
