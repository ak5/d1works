import { createHash } from 'node:crypto'
import { glob, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { historyDDL } from '../dist/integrations/temporal-ddl.js'
import { manifest } from './migrate.mjs'
import { detectRollups } from './rollups.mjs'

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function identifier(name) {
  check(/^[a-z_][a-z0-9_]*$/.test(name) && !['rowid', '_rowid_', 'oid', 'tenant_id', '__proto__'].includes(name),
    `Unsupported tenant identifier: ${name}`)
}

// Regenerate the exact allowed history objects. A suffix alone never grants the PK exception.
function verifyHistory(name, columns, schema, triggers) {
  const base = name.slice(0, -'__history'.length)
  const source = columns.get(base)
  check(source && !base.endsWith('__history'), `Missing history source for ${name}`)
  const fields = source.filter(c => c.name !== 'tenant_id')
  const keys = fields.filter(c => c.pk)
  check(keys.length === 1, `${base} history requires one logical key`)
  const [table, index, , ...expected] = historyDDL(base, keys[0].name,
    fields.map(c => ({ name: c.name, type: c.type, notNull: !!c.notnull })), true)
  const normalize = sql => sql.replace(/'[^']*'|[^']+/g, part =>
    part.startsWith("'") ? part : part.replace(/\s+/g, ' ').toLowerCase()).trim()
  for (const sql of [table, index, ...expected]) {
    const entry = schema.find(row => normalize(row.sql) === normalize(sql))
    check(entry, `Unverified history schema or trigger for ${name}`)
    if (entry.type === 'trigger') triggers.delete(entry.name)
  }
  return base
}

export function inspect(db) {
  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const schema = all(`SELECT type,name,tbl_name,sql FROM main.sqlite_schema
    WHERE sql IS NOT NULL AND (type NOT IN ('table','index') OR (
      tbl_name NOT GLOB 'sqlite_*' AND tbl_name NOT GLOB '_cf_*'
      AND tbl_name NOT IN ('_d1works_migrations','d1_migrations')))
    ORDER BY type,name`)
  const triggers = new Set()
  const columns = new Map()
  for (const row of schema) {
    if (row.type === 'trigger') triggers.add(row.name)
    if (row.type === 'index' || row.type === 'trigger') continue
    const { name } = row
    check(row.type === 'table' && !/^CREATE VIRTUAL/i.test(row.sql), `Unsupported tenant object: ${name}`)
    identifier(name)
    const fields = all("SELECT * FROM pragma_table_xinfo(?, 'main') ORDER BY cid", name)
    check(fields.length <= 100, `${name} exceeds D1's 100-column table limit`)
    const tenant = fields.find(c => c.name === 'tenant_id')
    check(tenant?.type === 'TEXT' && tenant.notnull, `${name} requires tenant_id TEXT NOT NULL`)
    for (const field of fields) {
      check(!field.hidden, `Generated or hidden column in ${name}`)
      if (field !== tenant) identifier(field.name)
    }
    // An index may override the column's own collation. Check the comparison used by the gateway.
    const comparison = all(`EXPLAIN SELECT tenant_id = ? FROM main."${name}"`, 'a').find(r => r.opcode === 'Eq')
    check(comparison?.p4?.toUpperCase().startsWith('BINARY-'), `${name}.tenant_id requires BINARY collation`)
    for (const index of all("SELECT * FROM pragma_index_list(?, 'main') WHERE \"unique\"", name)) {
      const terms = all("SELECT * FROM pragma_index_xinfo(?, 'main') WHERE key=1", index.name)
      check(terms.some(t => t.name === 'tenant_id' && t.coll.toUpperCase() === 'BINARY'),
        `${name} unique key ${index.name} requires a BINARY tenant_id`)
    }
    columns.set(name, fields)
  }

  const tables = {}, keys = {}, readOnly = []
  const visiting = new Set()
  function visit(name) {
    if (Object.hasOwn(tables, name)) return
    check(!visiting.has(name), `Cyclic tenant foreign keys at ${name}`)
    visiting.add(name)
    const fields = columns.get(name)
    const pk = fields.filter(c => c.pk).sort((a, b) => a.pk - b.pk)
    if (name.endsWith('__history')) {
      const parent = verifyHistory(name, columns, schema, triggers)
      visit(parent)
      readOnly.push(name)
    } else {
      check(pk[0]?.name === 'tenant_id' && pk.length > 1 && pk.every(c => c.notnull),
        `${name} requires a non-null primary key starting with tenant_id`)
    }
    const relations = all("SELECT * FROM pragma_foreign_key_list(?, 'main') ORDER BY id,seq", name)
    for (const fk of relations.filter(r => r.seq === 0)) {
      const parent = fk.table
      check(columns.has(parent) && !parent.endsWith('__history'), `Invalid foreign key target ${parent}`)
      const pairs = relations.filter(r => r.id === fk.id)
      const scoped = pairs.filter(p => p.from.toLowerCase() === 'tenant_id' || p.to?.toLowerCase() === 'tenant_id')
      check(scoped.length === 1 && scoped[0].from === 'tenant_id' && scoped[0].to === 'tenant_id'
        && ![fk.on_update, fk.on_delete].some(action => action.startsWith('SET ')),
        `${name} foreign key must preserve tenant_id`)
      if (parent !== name) visit(parent)
    }
    // Preparing a write checks that SQLite can resolve the referenced unique keys without changing data.
    if (relations.length) db.prepare(`EXPLAIN INSERT INTO main."${name}" DEFAULT VALUES`)
    keys[name] = pk.map(c => c.name).filter(n => n !== 'tenant_id')
    tables[name] = fields.map(c => c.name).filter(n => n !== 'tenant_id')
  }
  for (const name of columns.keys()) visit(name)
  const rollups = detectRollups(db)
  readOnly.push(...rollups.readOnly)
  for (const name of rollups.triggers) triggers.delete(name)
  check(!triggers.size, `Unmanaged tenant trigger: ${[...triggers].join(', ')}`)
  const fingerprint = createHash('sha256').update(JSON.stringify(schema)).digest('hex')
  return { tables, readOnly, keys, fingerprint }
}

export async function replay(db, directory, scope = '') {
  const files = []
  for await (const file of glob(['*.sql', '*/migration.sql'], { cwd: directory })) files.push(file)
  // Wrangler orders numeric prefixes first, so 9_add.sql precedes 10_copy.sql.
  const number = path => Number(/^\d+/.exec(path)?.[0] ?? Infinity)
  files.sort((a, b) => number(a) - number(b) || (a < b ? -1 : a > b ? 1 : 0))
  const nested = files.some(f => f.includes('/'))
  check(!nested || files.every(f => f.includes('/')), 'Use either *.sql or */migration.sql, not both')
  check(files.length, `No SQL migrations found in ${directory}`)
  const sources = []
  for (const file of files) {
    const source = await readFile(join(directory, file), 'utf8')
    check(!source.includes('\0'), `Unexpected NUL in ${file}`)
    const statements = []
    db.exec('BEGIN')
    let rest = source
    while (rest) {
      rest = rest.replace(/^(?:[;\s]|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '')
      if (!rest) break
      check(/^(?:CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|WITH|REPLACE|PRAGMA\s+(?:foreign_keys|defer_foreign_keys))\b/i.test(rest),
        `Unsupported ${scope}migration statement in ${file}`)
      // SQLite determines the statement boundary, including semicolons inside trigger bodies.
      const stmt = db.prepare(rest)
      check(Buffer.byteLength(stmt.sourceSQL) <= 100_000, `Statement in ${file} exceeds D1's 100 KB SQL limit`)
      stmt.run()
      statements.push(stmt.sourceSQL)
      rest = rest.slice(stmt.sourceSQL.length)
    }
    db.exec('COMMIT')
    sources.push({ source, statements })
  }
  return { files, sources, nested }
}

export async function discover(directory) {
  const db = new DatabaseSync(':memory:')
  try {
    const { sources, nested } = await replay(db, directory, 'tenant ')
    const result = inspect(db)
    check(Object.keys(result.tables).length, 'No tenant tables found')
    return { ...result, migrations: await manifest(...sources), ...(nested ? { nested } : {}) }
  } finally {
    db.close()
  }
}
