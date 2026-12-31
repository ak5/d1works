export function quote(name: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Unsupported identifier: ${name}`)
  return `"${name}"`
}

type Field = { name: string, type: string, notNull: boolean }

export function historyDDL(table: string, key: string, columns: Field[], tenant: boolean) {
  const base = quote(table)
  const name = table + '__history'
  const log = quote(name)
  if (tenant && columns.some(c => c.name.toLowerCase() === 'tenant_id')) {
    throw new Error('tenant_id must be hidden in the logical schema')
  }
  const scope = tenant ? ['"tenant_id"'] : []
  const identity = [...scope, quote(key)]
  const fields = [...scope, ...columns.map(c => quote(c.name))]
  const names = fields.join(', ')
  const definitions = columns.map(c =>
    `${quote(c.name)} ${c.type}${c.notNull ? ' NOT NULL' : ''}`)
  const changed = identity.map(k => `OLD.${k} IS NOT NEW.${k}`).join(' OR ')
  const triggers = ['insert', 'update', 'delete'].map(operation => {
    const row = operation === 'delete' ? 'OLD' : 'NEW'
    const values = fields.map(field => `${row}.${field}`).join(', ')
    const check = operation === 'update'
      ? `SELECT RAISE(ABORT, 'temporal key is immutable') WHERE ${changed};`
      : ''
    return `CREATE TRIGGER ${quote(name + '_' + operation)} AFTER ${operation} ON ${base}
      BEGIN ${check}
        INSERT INTO ${log} (${names}, _operation) VALUES (${values}, '${operation}');
      END`
  })
  return [
    `CREATE TABLE ${log} (
      _revision INTEGER PRIMARY KEY,
      _recorded_at INTEGER NOT NULL DEFAULT (CAST(round(unixepoch('subsec') * 1000) AS INTEGER)),
      _operation TEXT NOT NULL,
      ${tenant ? 'tenant_id TEXT NOT NULL,' : ''}
      ${definitions.join(', ')}
    )`,
    `CREATE INDEX ${quote(name + '_lookup')} ON ${log} (${identity.join(', ')}, _revision DESC)`,
    `INSERT INTO ${log} (${names}, _operation) SELECT ${names}, 'insert' FROM ${base}`,
    ...triggers,
  ]
}
