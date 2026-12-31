// Single admin, after pausing and draining writers. A failed copy must never switch a route.
export async function promotePaused(env, tenant, target, { tables, keys, readOnly, migrations }) {
  if (readOnly.length || !Object.keys(tables).length) throw Error('Expected plain tenant tables')
  const quote = name => {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw Error('Invalid column or table name')
    return `"${name}"`
  }
  const registry = env.DB
  const source = await registry.prepare(`SELECT t.binding, s.version FROM tenants t JOIN shards s USING(binding)
    WHERE t.tenant_id=? AND t.status='paused' AND s.status='ready' AND s.dedicated=0`).bind(tenant).first()
  if (!source || !/^SHARD_\d+$/.test(source.binding)) throw Error('Expected a paused tenant on a ready pool')
  const destination = `SELECT 1 FROM shards s WHERE s.binding=? AND s.dedicated=1 AND s.status='ready'
    AND s.version=? AND NOT EXISTS(SELECT 1 FROM tenants t WHERE t.binding=s.binding)`
  if (!/^SHARD_\d+$/.test(target) || !await registry.prepare(destination).bind(target, source.version).first())
    throw Error('Expected an unused dedicated shard at the same version')
  const from = env[source.binding], to = env[target]
  const ledger = 'SELECT version,hash FROM _d1works_migrations ORDER BY version'
  const history = await from.prepare(ledger).raw()
  if (history.length !== source.version || JSON.stringify(history) !== JSON.stringify(migrations.map(m => [m.version, m.hash]))
    || JSON.stringify(history) !== JSON.stringify(await to.prepare(ledger).raw()))
    throw Error('Shard migrations differ')
  for (const db of [from, to]) {
    const extras = await db.prepare(`SELECT name,type FROM sqlite_schema WHERE type IN ('trigger','table','view')
      AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT IN ('_d1works_migrations','d1_migrations')`).raw()
    if (extras.length !== Object.keys(tables).length || extras.some(([name,type]) => type !== 'table' || !Object.hasOwn(tables, name)))
      throw Error('Unmanaged schema, refusing promotion')
    for (const table of Object.keys(tables)) {
      const [columns] = await db.prepare(`SELECT * FROM ${quote(table)} LIMIT 0`).raw({ columnNames: true })
      if (JSON.stringify(columns.filter(c => c !== 'tenant_id')) !== JSON.stringify(tables[table]) || !columns.includes('tenant_id'))
        throw Error('Unexpected table shape')
    }
  }
  const copies = [], expected = []
  const fields = table => ['tenant_id', ...tables[table]].map(quote).join(', ')
  async function read(db, table) {
    const order = keys[table].map(quote).join(', ')
    const rows = await db.prepare(`SELECT ${fields(table)} FROM ${quote(table)} WHERE tenant_id=? ORDER BY ${order} LIMIT 501`)
      .bind(tenant).raw()
    if (rows.some(row => row.some(value => typeof value === 'number' && !Number.isSafeInteger(value))))
      throw Error('Unsafe numeric value')
    return rows
  }
  for (const table of Object.keys(tables)) {
    if (await to.prepare(`SELECT 1 FROM ${quote(table)} LIMIT 1`).first()) throw Error('Destination contains data')
    const rows = await read(from, table)
    if (rows.length + copies.length > 500) throw Error('Small-tenant promotion supports at most 500 rows')
    expected.push([table, rows])
    for (const row of rows) {
      copies.push(to.prepare(`INSERT INTO ${quote(table)} (${fields(table)}) VALUES (${row.map(() => '?').join(',')})`).bind(...row))
    }
  }
  if (copies.length) await to.batch(copies)
  for (const [table, rows] of expected) {
    for (const db of [from, to]) {
      if (JSON.stringify(rows) !== JSON.stringify(await read(db, table))) throw Error('Copy verification failed')
    }
  }
  if (await to.prepare('PRAGMA foreign_key_check').first()) throw Error('Foreign key check failed')
  const switched = await registry.prepare(`UPDATE tenants SET binding=? WHERE tenant_id=? AND status='paused'
    AND binding=? AND EXISTS (${destination})`).bind(target, tenant, source.binding, target, source.version).run()
  if (switched.meta.changes !== 1) throw Error('Placement changed during promotion')
  return { tenant, binding: target, copied: copies.length, status: 'paused' }
}
