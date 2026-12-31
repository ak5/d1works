import { rollupDDL } from '../timeseries-ddl.js'
import { getTableName, sql, type SQL } from 'drizzle-orm'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'

type IntegerColumn = AnySQLiteColumn<{ columnType: 'SQLiteInteger', notNull: true }>

export function timeBucket(column: IntegerColumn, seconds: number): SQL<number> {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new RangeError('Expected positive integer seconds')
  const width = sql.raw(String(seconds))
  // SQLite remainders are signed. Normalize so that -1 belongs to the preceding bucket.
  return sql<number>`(${column} - ((${column} % ${width} + ${width}) % ${width}))`
}

export type HourlyAggregate = { bucket: number, count: number, sum: number, avg: number }

export function materializedView(name: string, config: {
  series: AnySQLiteColumn<{ data: string, notNull: true }>
  timestamp: IntegerColumn
  value: IntegerColumn
  mode: 'immediate' | 'deferred'
  tenant?: boolean
}) {
  const { series, timestamp, value, mode, tenant = false } = config
  if (series.table !== timestamp.table || series.table !== value.table) throw new Error('Expected one source table')
  const { migration, source, view, key, at, amount, build, group } = rollupDDL(name, {
    source: getTableName(timestamp.table), series: series.name, timestamp: timestamp.name,
    value: value.name, mode, tenant,
  })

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

  async function refresh(db: D1Database, id: string, start: number, tenantId?: string) {
    if (!Number.isSafeInteger(start) || start % 3600 !== 0) throw new RangeError('Expected an hour boundary')
    if (tenant ? typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId) : tenantId !== undefined)
      throw new Error('Invalid tenant for refresh')
    const filter = tenant ? 'tenant_id=? AND ' : ''
    const params = tenant ? [tenantId, id] : [id]
    return db.batch([
      db.prepare(`DELETE FROM ${view} WHERE ${filter}series=? AND bucket=?`).bind(...params, start),
      db.prepare(`${build} WHERE ${filter}${key}=? AND ${at}>=? AND ${at}<? GROUP BY ${group}`).bind(...params, start, start+3600),
    ])
  }

  return { migration, read, refresh }
}
