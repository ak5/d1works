import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { discover } from './schema.mjs'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const json = value => JSON.stringify(value, null, 2) + '\n'
const record = value => value && typeof value === 'object' && !Array.isArray(value)

function check(ok, message) {
  if (!ok) throw Error(message)
}

export function init(config, migrations) {
  check(!existsSync(config), 'Configuration already exists: ' + config)
  const path = migrations ?? 'migrations/tenant'
  const dir = resolve(dirname(config), path)
  if (migrations) check(existsSync(dir), 'Missing migration directory: ' + dir)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
    cpSync(new URL('schema.sql', import.meta.url), join(dir, '0001_documents.sql'), { force: false, errorOnExist: true })
  }
  writeFileSync(config, json({
    name: 'd1works-gateway', migrations: path,
    shards: { SHARD_001: 'REPLACE_WITH_D1_UUID' },
    tenants: { a: 'SHARD_001', b: 'SHARD_001' },
  }), { flag: 'wx', mode: 0o600 })
  return { config, migrations: dir, next: 'Set your Worker name, database UUIDs and authorized tenant routes, then run d1works-gateway check' }
}

export function readProject(config) {
  const project = JSON.parse(readFileSync(config, 'utf8'))
  check(record(project) && typeof project.migrations === 'string' && project.migrations.length,
    'Expected a migrations directory in ' + config)
  return { ...project, migrations: resolve(dirname(config), project.migrations) }
}

export function tenantVars(routes) {
  const encoded = JSON.stringify(routes)
  check(Buffer.byteLength(encoded) <= 5000, routes.tenants
    ? 'Route map exceeds the Worker variable limit. Use a registry (--registry for local fleets)'
    : 'Schema metadata exceeds the Worker variable limit')
  return { D1WORKS_SCOPE: 'tenant', D1WORKS_ROUTES: encoded }
}

export function wrangler(name, d1_databases, vars, main = 'worker/index.js') {
  check(typeof name === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(name), 'Use a lowercase Worker name of 1–63 characters')
  check(Buffer.byteLength(JSON.stringify({ d1_databases, vars })) <= 1_000_000, 'Worker binding metadata exceeds 1 MB')
  return { name, main, compatibility_date: '2026-10-23', workers_dev: false, preview_urls: false, d1_databases, vars }
}

export async function project(command, config, global) {
  const { name, shards, tenants, migrations, registry, global: globalId, database: id, permissions, ...unknown } = readProject(config)
  check(!Object.keys(unknown).length, 'Unknown configuration fields: ' + Object.keys(unknown).join(', '))
  const reader = id !== undefined || permissions !== undefined
  if (reader) {
    check(!global && [shards, tenants, registry, globalId].every(v => v === undefined),
      'Read permissions require a separate project without tenant routes or global access')
    check(record(permissions) && Object.keys(permissions).length === 1
      && Array.isArray(permissions.read) && permissions.read.length, 'Set permissions.read to a nonempty list of tables')
  } else check(record(shards) && Object.keys(shards).length, 'Expected at least one shard')
  const seen = new Set()
  function database(binding, id) {
    check(typeof id === 'string' && uuid.test(id), 'Expected D1 UUID for ' + binding)
    const database_id = id.toLowerCase()
    check(!seen.has(database_id), 'Duplicate database ID for ' + binding)
    seen.add(database_id)
    return { binding, database_id }
  }
  const out = join(dirname(config), '.d1works')
  const databases = Object.entries(reader ? { DB: id } : shards).map(([binding, id]) => {
    check(reader || /^SHARD_\d+$/.test(binding), 'Invalid shard binding: ' + binding)
    return { ...database(binding, id), migrations_dir: relative(out, migrations) || '.' }
  })
  if (registry !== undefined) {
    check(tenants === undefined, 'Set either tenants or registry')
    databases.push(database('DB', registry))
  } else if (!reader) {
    check(record(tenants), 'Expected a tenants map or registry UUID')
    for (const [tenant, binding] of Object.entries(tenants)) {
      check(/^[A-Za-z0-9_-]{1,128}$/.test(tenant), 'Invalid tenant ID: ' + tenant)
      check(typeof binding === 'string' && Object.hasOwn(shards, binding), 'Unknown shard for tenant ' + tenant)
    }
  }
  const admin = globalId === undefined ? undefined : database('DB', globalId)
  check(!global || admin, 'Set a separate global D1 UUID for --global')
  const schema = await discover(migrations, permissions?.read)
  if (schema.nested) for (const db of databases) {
    if (db.migrations_dir) db.migrations_pattern = db.migrations_dir + '/*/migration.sql'
  }
  const { tables, readOnly, fingerprint } = schema
  const version = schema.migrations.length
  let vars
  if (reader) {
    const encoded = JSON.stringify(readOnly)
    check(Buffer.byteLength(encoded) <= 5000, 'Read permissions exceed the Worker variable limit')
    vars = { D1WORKS_SCOPE: 'read-only', D1WORKS_READ_TABLES: encoded }
  } else {
    vars = tenantVars({ tables, readOnly, ...(registry ? { registryVersion: version } : { tenants }) })
  }
  const primary = wrangler(name, databases, vars)
  const globalConfig = admin && wrangler(name + '-global', [admin], { D1WORKS_SCOPE: 'global' })
  const selected = global ? globalConfig : primary
  const report = { name: selected.name, scope: selected.vars.D1WORKS_SCOPE,
    databases: selected.d1_databases.map(d => d.binding), version, tables, readOnly, fingerprint }
  if (command === 'check') return report

  mkdirSync(out, { recursive: true, mode: 0o700 })
  if (!existsSync(join(out, '.gitignore'))) writeFileSync(join(out, '.gitignore'), '*\n', { flag: 'wx' })
  for (const file of ['index.js', 'index_bg.js', 'index_bg.wasm', 'package.json', 'snippets']) {
    cpSync(new URL('../rust/build/' + file, import.meta.url), join(out, 'worker', file), { recursive: true })
  }
  const output = join(out, global ? 'global.json' : reader ? 'read-only.json' : 'wrangler.json')
  writeFileSync(output, json(selected), { mode: 0o600 })
  return { ...report, config: output }
}
