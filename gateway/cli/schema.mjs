import { createHash } from 'node:crypto'
import { replay } from '../dist/cli/replay.mjs'
import { DatabaseSync } from 'node:sqlite'
import { historyDDL } from '../dist/integrations/temporal-ddl.js'
import { manifest } from '../dist/cli/migrate.mjs'
import { detectRollups } from './rollups.mjs'

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function identifier(name, kind = 'tenant') {
  check(/^[a-z_][a-z0-9_]*$/.test(name) && !['rowid', '_rowid_', 'oid', 'tenant_id', '__proto__'].includes(name),
    `Unsupported ${kind} identifier: ${name}`)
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

function checkScopeColumn(db, name, fields, column) {
  const field = fields.find(c => c.name === column)
  check(field?.type === 'TEXT' && field.notnull && !field.hidden, `${name} requires ${column} TEXT NOT NULL`)
  // An index can override the column's collation. Check the column itself too.
  const comparison = db.prepare(`EXPLAIN SELECT "${column}" = ? FROM main."${name}"`).all('a').find(r => r.opcode === 'Eq')
  check(comparison?.p4?.toUpperCase().startsWith('BINARY-'), `${name}.${column} requires BINARY collation`)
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
    checkScopeColumn(db, name, fields, 'tenant_id')
    for (const field of fields) {
      check(!field.hidden, `Generated or hidden column in ${name}`)
      if (field.name !== 'tenant_id') identifier(field.name)
    }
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

function checkUpdates(db, name, sql, fields, writable) {
  // Direct rollups can have application-defined names. Reserve their physical shape too.
  check(!name.endsWith('__history') && !name.endsWith('__rollup')
    && fields.map(c => c.name.toLowerCase()).join(',') !== 'series,bucket,n,total,dirty',
    'Cannot update a managed table: ' + name)
  check(!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? COLLATE NOCASE").get(name),
    'Cannot update a table with triggers: ' + name)
  // Conservatively include comments between keywords. REPLACE can implicitly delete another row.
  check(!/\bon\b[\s\S]*\bconflict\b[\s\S]*\breplace\b/i.test(sql), 'Replacement conflict policy on ' + name)
  const cascade = db.prepare(`SELECT 1 FROM pragma_table_list t, pragma_foreign_key_list(t.name, 'main') fk
    WHERE t.schema='main' AND t.type='table' AND fk."table"=? COLLATE NOCASE
    AND fk.on_update NOT IN ('NO ACTION', 'RESTRICT')`).get(name)
  check(!cascade, 'Foreign key update action on ' + name)
  for (const column of writable) {
    check(typeof column === 'string', 'Expected an update column name')
    identifier(column, 'update')
    const field = fields.find(c => c.name === column)
    check(field && !field.pk && !field.hidden, `Cannot update unknown, key or generated column ${name}.${column}`)
  }
}

function inspectPermissions(db, { read, update, scopes }) {
  const tables = {}
  const schema = []
  const lookup = db.prepare(`SELECT sql FROM main.sqlite_schema
    WHERE type='table' AND name = ? AND name IN (SELECT name FROM pragma_table_list WHERE schema='main' AND type='table')`)
  const fields = db.prepare("SELECT * FROM pragma_table_xinfo(?, 'main') ORDER BY cid")
  for (const name of read) {
    check(typeof name === 'string' && /^[a-z_][a-z0-9_]*$/.test(name)
      && !/^(sqlite_|_cf_|_d1works_|d1_migrations$|__drizzle_migrations$)/.test(name),
      'Expected a lowercase application table name in permissions.read')
    identifier(name, 'read')
    check(!Object.hasOwn(tables, name), `Duplicate read permission for ${name}`)
    const table = lookup.get(name)
    check(table, `Expected an ordinary table for read permission: ${name}`)
    const columns = fields.all(name)
    check(!columns.some(c => c.name.toLowerCase() === 'tenant_id'),
      `Use tenant routing for ${name}`)
    for (const column of scopes?.get(name) ?? []) {
      identifier(column, 'scope')
      checkScopeColumn(db, name, columns, column)
      const index = db.prepare(`SELECT 1 FROM pragma_index_list(?, 'main') i, pragma_index_xinfo(i.name, 'main') x
        WHERE i.partial=0 AND x.seqno=0 AND x.name=? AND x.coll='BINARY' COLLATE NOCASE`).get(name, column)
      check(index, `${name} requires a non-partial BINARY index starting with ${column}`)
    }
    if (update?.has(name)) checkUpdates(db, name, table.sql, columns, update.get(name))
    tables[name] = columns.map(c => c.name)
    schema.push(table.sql)
  }
  return { tables, readOnly: read.filter(name => !update?.has(name)),
    fingerprint: createHash('sha256').update(JSON.stringify(schema)).digest('hex') }
}

export async function discover(directory, permissions) {
  const db = new DatabaseSync(':memory:')
  try {
    const { sources, nested } = await replay(db, directory, permissions ? '' : 'tenant ')
    const result = permissions ? inspectPermissions(db, permissions) : inspect(db)
    check(Object.keys(result.tables).length, 'No tenant tables found')
    return { ...result, migrations: await manifest(...sources), ...(nested ? { nested } : {}) }
  } finally {
    db.close()
  }
}
