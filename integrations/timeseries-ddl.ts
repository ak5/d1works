import { bucketSeconds, bucketSQL, type Duration } from './duration.js'

function identifier(name: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error('Invalid SQL identifier')
  return `"${name}"`
}

export function rollupTable(name: string, tenant: boolean) {
  return `CREATE TABLE ${identifier(name)} (${tenant ? 'tenant_id TEXT NOT NULL,' : ''}series TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL,
       total INTEGER NOT NULL, dirty INTEGER NOT NULL, PRIMARY KEY(${tenant ? 'tenant_id,' : ''}series,bucket)) WITHOUT ROWID`
}

export function rollupDDL(name: string, config: {
  source: string
  series: string
  timestamp: string
  value: string
  mode: 'immediate' | 'deferred'
  interval?: Duration
  tenant?: boolean
}) {
  const { mode, interval = '1 hour', tenant = false } = config
  const seconds = bucketSeconds(interval)
  if (tenant && seconds !== 3600) throw new RangeError('Pooled views require a one-hour interval')
  if (mode !== 'immediate' && mode !== 'deferred') throw new Error('Invalid maintenance mode')
  const source = identifier(config.source)
  const view = identifier(name)
  if ([source, view].some(s => s.toLowerCase() === '"__d1works_chosen"')) throw new Error('Reserved view name')
  const scope = tenant ? 'tenant_id,' : ''
  const group = tenant ? '1,2,3' : '1,2'
  const owner = (row: string) => tenant ? row + '.tenant_id,' : ''
  const key = identifier(config.series), at = identifier(config.timestamp), amount = identifier(config.value)
  const bucket = (t: string) => bucketSQL(t, seconds)
  const mark = (row: 'OLD' | 'NEW') => `
    INSERT INTO ${view} VALUES (${owner(row)}${row}.${key}, ${bucket(row + '.' + at)}, 0, 0, 1)
    ON CONFLICT DO UPDATE SET dirty=1 WHERE dirty=0;`
  const oldKey = `${tenant ? 'tenant_id=OLD.tenant_id AND ' : ''}series=OLD.${key} AND bucket=${bucket('OLD.' + at)}`
  const remove = mode === 'deferred' ? mark('OLD') : `
    DELETE FROM ${view} WHERE ${oldKey} AND n=1;
    UPDATE ${view} SET n=n-1, total=total-OLD.${amount} WHERE ${oldKey};`
  const add = mode === 'deferred' ? mark('NEW') : `
    INSERT INTO ${view} VALUES (${owner('NEW')}NEW.${key}, ${bucket('NEW.' + at)}, 1, NEW.${amount}, 0)
    ON CONFLICT DO UPDATE SET n=n+1, total=total+excluded.total;`
  const trigger = (event: string, body: string, when = '') =>
    `CREATE TRIGGER ${identifier(name + '_' + event)} AFTER ${event} ON ${source}${when} BEGIN ${body} END`
  const pending = !tenant && mode === 'deferred'
  // Keep the measurement in the schema so changing it cannot silently reuse old totals.
  const changed = pending ? ' WHEN ' + [key, at, amount].map(c => `OLD.${c} IS NOT NEW.${c}`).join(' OR ') : ''
  const build = `INSERT INTO ${view} SELECT ${scope}${key}, ${bucket(at)}, count(*), sum(${amount}), 0 FROM ${source}`
  const migration = [
    rollupTable(name, tenant),
    ...(pending ? [
      `CREATE INDEX ${identifier(name + '_pending')} ON ${view} (bucket, series) WHERE dirty = 1`,
    ] : []),
    `${build} GROUP BY ${group}`,
    trigger('INSERT', add), trigger('DELETE', remove), trigger('UPDATE', remove + add, changed),
  ]

  return { migration, source, view, key, at, amount, build, group, seconds }
}
