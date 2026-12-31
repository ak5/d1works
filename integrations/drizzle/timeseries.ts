import { bucketSeconds, type Duration } from '../duration.js'
import { sql, type SQL } from 'drizzle-orm'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'

export type { Duration } from '../duration.js'

type IntegerColumn = AnySQLiteColumn<{ columnType: 'SQLiteInteger', notNull: true }>

export function timeBucket(column: IntegerColumn, duration: Duration): SQL<number> {
  const seconds = bucketSeconds(duration)
  const width = sql.raw(String(seconds))
  // SQLite remainders are signed. Normalize so that -1 belongs to the preceding bucket.
  return sql<number>`(${column} - ((${column} % ${width} + ${width}) % ${width}))`
}
