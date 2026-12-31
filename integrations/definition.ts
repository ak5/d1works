import type { historyDDL } from './temporal-ddl.js'
import type { rollupDDL } from './timeseries-ddl.js'

// Loaded by the CLI as well as schema modules. No Drizzle import in the SQL-only path.
export const definition = Symbol.for('d1works.definition')
export type History = {
  kind: 'history'
  source: string
  key: string
  columns: Parameters<typeof historyDDL>[2]
}
export type Rollup = { kind: 'rollup', name: string } & Parameters<typeof rollupDDL>[1]

export type D1WorksConfig = {
  /** Existing application migrations in Wrangler order. */
  migrations: string
  extensions?: readonly { [definition]: History | Rollup }[]
  /** Optional extended SQL declarations. */
  sql?: string
  /** Directory of individual SELECT files and the generated module path. */
  queries?: { dir: string, out: string }
}
