import { historyDDL, quote } from '../temporal-ddl.js'
import { getTableColumns, getTableName, sql } from 'drizzle-orm'
import {
  QueryBuilder, sqliteTable, type AnySQLiteColumn, type SQLiteColumnBuilderBase, type SQLiteTable,
} from 'drizzle-orm/sqlite-core'

const versions = Symbol('d1works.history')
type Columns = Record<string, SQLiteColumnBuilderBase>
type Temporal<T extends SQLiteTable> = {
  [versions]: { source: T, key: string }
}
export type TemporalTable<Name extends string, C extends Columns> =
  ReturnType<typeof sqliteTable<Name, C>> & Temporal<ReturnType<typeof sqliteTable<`${Name}__history`, C>>>

/** Declare the live Drizzle table. Install temporalDDL once, after creating it. */
export function temporalTable<Name extends string, C extends Columns>(
  name: Name, columns: C,
): TemporalTable<Name, C> {
  quote(name)
  const table = sqliteTable(name, columns)
  const fields = getTableColumns(table)
  const keys = Object.values(fields).filter(column => column.primary)
  if (keys.length !== 1) throw new Error('Expected one column declared with primaryKey()')
  const reserved = ['_revision', '_recorded_at', '_operation']
  for (const [property, column] of Object.entries(fields)) {
    quote(column.name)
    if (reserved.includes(column.name.toLowerCase()) || reserved.includes(property)) {
      throw new Error(`Reserved history column: ${column.name}`)
    }
  }
  const source = sqliteTable(`${name}__history` as const, columns)
  return Object.assign(table, { [versions]: { source, key: keys[0]!.name } })
}

/** One migration statement per element. Run as an admin in one D1 batch. */
export function temporalDDL(table: SQLiteTable & Temporal<SQLiteTable>, { tenant = false } = {}) {
  const columns = Object.values(getTableColumns(table)).map(c => ({
    name: c.name, type: c.getSQLType(), notNull: c.primary || c.notNull,
  }))
  return historyDDL(getTableName(table), table[versions].key, columns, tenant)
}

/** All versions, including the last contents of deleted rows. */
export function history<T extends SQLiteTable>(table: Temporal<T>) {
  const { source } = table[versions]
  return new QueryBuilder().select({
    ...getTableColumns(source),
    _revision: sql<number>`_revision`.as('_revision'),
    _recorded_at: sql<number>`_recorded_at`.as('_recorded_at'),
    _operation: sql<'insert' | 'update' | 'delete'>`_operation`.as('_operation'),
  }).from(source).as(`${getTableName(source)}_rows`)
}

/** Inclusive system-time cutoff. A revision identifies one mutation of this table. */
export function asOf<T extends SQLiteTable>(
  table: SQLiteTable & Temporal<T>, at: Date | { revision: number }, alias = `${getTableName(table)}_as_of`,
) {
  const { source, key } = table[versions]
  const cutoff = at instanceof Date ? at.getTime() : at.revision
  if (!Number.isSafeInteger(cutoff)) throw new Error('Expected a valid Date or integer revision')
  quote(alias)
  const axis = sql.identifier(at instanceof Date ? '_recorded_at' : '_revision')
  const id = sql.identifier(key)
  // Pick the winner including tombstones, then suppress a winning delete.
  return new QueryBuilder().select().from(source).where(sql`
    _operation <> 'delete' AND _revision = (
      SELECT v._revision FROM ${source} AS v
      WHERE v.${id} = ${source}.${id} AND v.${axis} <= ${cutoff}
      ORDER BY v._revision DESC LIMIT 1
    )`).as(alias)
}

/** Filter a live table or recorded snapshot by its half-open application-time interval. */
export function validAt(
  from: AnySQLiteColumn<{ data: number, notNull: true }>,
  to: AnySQLiteColumn<{ data: number }>,
  instant: number,
) {
  if (!Number.isSafeInteger(instant)) throw new RangeError('Expected an integer application time')
  return sql<boolean>`(${from} <= ${instant} AND (${to} IS NULL OR ${instant} < ${to}))`
}
