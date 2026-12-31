import { rollupDDL, rollupTable } from '../dist/integrations/timeseries-ddl.js'

export function detectRollups(db) {
  const readOnly = [], triggers = []
  const tables = db.prepare("SELECT name,sql FROM main.sqlite_schema WHERE type='table' ORDER BY name").all()
  const catalog = new Map(db.prepare("SELECT name,tbl_name,sql FROM main.sqlite_schema WHERE type='trigger'")
    .all().map(row => [row.name, row]))
  const columns = db.prepare(`SELECT name,type FROM pragma_table_info(?, 'main') WHERE "notnull" AND name <> 'tenant_id'`)

  for (const { name, sql } of tables) {
    if (!/^[a-zA-Z_]\w*$/.test(name) || sql !== rollupTable(name, true)) continue
    const names = ['INSERT', 'DELETE', 'UPDATE'].map(event => name + '_' + event)
    if (!names.some(key => catalog.has(key))) throw new Error(`Missing rollup triggers for ${name}`)
    const insert = catalog.get(names[0])
    if (!insert) continue
    const source = insert.tbl_name
    // The bucket expression references the timestamp twice. Deferred triggers only mark the bucket.
    const [series, timestamp, , value] = Array.from(insert.sql.matchAll(/NEW\."([A-Za-z_]\w*)"/g), m => m[1])
    const fields = new Map(columns.all(source).map(c => [c.name, c.type]))
    if (fields.get(series) !== 'TEXT' || fields.get(timestamp) !== 'INTEGER') continue
    if (value && fields.get(value) !== 'INTEGER') continue
    const { migration } = rollupDDL(name, {
      source, series, timestamp, value: value ?? '_unused', tenant: true,
      mode: value ? 'immediate' : 'deferred',
    })
    if (names.some((key, i) => catalog.get(key)?.sql !== migration[i + 2])) continue
    readOnly.push(name)
    triggers.push(...names)
  }
  return { readOnly, triggers }
}
