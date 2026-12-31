import { rollupDDL } from '../timeseries-ddl.js'
import { definition, type Rollup } from '../definition.js'
import { bucketSeconds, bucketSQL, type Duration } from '../duration.js'
import { getTableName, sql, type SQL } from 'drizzle-orm'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'

type IntegerColumn = AnySQLiteColumn<{ columnType: 'SQLiteInteger', notNull: true }>

export type BucketAggregate = { bucket: number, count: number, sum: number, avg: number }
export type HourlyAggregate = BucketAggregate
export type MaterializedView = {
  [definition]: Rollup
  migration: string[]
  /** Read [from, to) in Unix seconds. The report interval must be a multiple of the stored interval. */
  read(id: string, from: number, to: number, options?: { interval: Duration }): SQL<BucketAggregate>
  refresh(db: D1Database, id: string, start: number, tenantId?: string): Promise<D1Result[]>
  refreshPending(db: D1Database, limit?: number): Promise<number>
}

export function materializedView(name: string, config: {
  series: AnySQLiteColumn<{ data: string, notNull: true }>
  timestamp: IntegerColumn
  value: IntegerColumn
  mode: 'immediate' | 'deferred'
  /** Fixed UTC interval for stored summaries. Defaults to one hour. */
  interval?: Duration
  tenant?: boolean
}): MaterializedView {
  const { series, timestamp, value, mode, tenant = false } = config
  if (series.table !== timestamp.table || series.table !== value.table) throw new Error('Expected one source table')
  const spec: Rollup = {
    kind: 'rollup', name,
    source: getTableName(timestamp.table), series: series.name, timestamp: timestamp.name,
    value: value.name, mode, tenant, interval: config.interval,
  }
  const { migration, source, view, key, at, amount, build, group, seconds } = rollupDDL(name, spec)
  const width = sql.raw(String(seconds))

  function read(id: string, from: number, to: number, options?: { interval: Duration }): SQL<BucketAggregate> {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) throw new RangeError('Invalid time range')
    const report = options === undefined ? seconds : bucketSeconds(options.interval)
    if (report % seconds !== 0) throw new RangeError('Report interval must be a multiple of the stored interval')
    if (tenant && report !== seconds) throw new RangeError('Pooled views require a one-hour interval')
    const start = Math.floor(from / seconds) * seconds
    const range = sql`FROM ${sql.raw(view)} WHERE series=${id} AND bucket>=${start} AND bucket<${to}`
    const stored = sql`SELECT bucket, n AS count, total AS sum, total*1.0/n AS avg`
    // Complete immediate buckets need only one scan. Otherwise probe the source index for each partial or dirty bucket.
    const complete = mode === 'immediate' && start === from && to % seconds === 0
    const rows = complete ? sql`${stored} ${range}` : sql`
      WITH __d1works_chosen AS (
        SELECT *, dirty OR bucket < ${from} OR bucket+${width} > ${to} AS recalc
        ${range}
      )
      ${stored} FROM __d1works_chosen WHERE NOT recalc
      UNION ALL
      SELECT b.bucket, count(*), sum(s.${sql.raw(amount)}), avg(s.${sql.raw(amount)})
      FROM __d1works_chosen b CROSS JOIN ${sql.raw(source)} s
      WHERE b.recalc AND s.${sql.raw(key)}=b.series
        AND s.${sql.raw(at)}>=max(b.bucket,${from}) AND s.${sql.raw(at)}<min(b.bucket+${width},${to})
      GROUP BY b.bucket`
    if (report === seconds) return sql<BucketAggregate>`${rows} ORDER BY 1`
    return sql<BucketAggregate>`
      SELECT ${sql.raw(bucketSQL('bucket', report))} AS bucket,
        sum(count) AS count, sum(sum) AS sum, sum(sum)*1.0/sum(count) AS avg
      FROM (${rows}) GROUP BY 1 ORDER BY 1`
  }

  function rebuild(db: D1Database, id: string, start: number, tenantId?: string) {
    if (!Number.isSafeInteger(start) || start % seconds !== 0 || !Number.isSafeInteger(start + seconds))
      throw new RangeError('Expected a stored interval boundary')
    if (tenant ? typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId) : tenantId !== undefined)
      throw new Error('Invalid tenant for refresh')
    const filter = tenant ? 'tenant_id=? AND ' : ''
    const params = tenant ? [tenantId, id] : [id]
    return [
      db.prepare(`DELETE FROM ${view} WHERE ${filter}series=? AND bucket=?`).bind(...params, start),
      db.prepare(`${build} WHERE ${filter}${key}=? AND ${at}>=? AND ${at}<? GROUP BY ${group}`).bind(...params, start, start+seconds),
    ]
  }

  async function refresh(db: D1Database, id: string, start: number, tenantId?: string) {
    return db.batch(rebuild(db, id, start, tenantId))
  }

  /** Refresh a bounded number of dirty buckets from an application's scheduled handler. */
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
