#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { applyMigrations, manifest } from './migrate.mjs'
import { init, project, readProject, wrangler } from './project.mjs'
import { discover, inspect } from './schema.mjs'

const globalPlan = await manifest(readFileSync(new URL('global.sql', import.meta.url), 'utf8'))

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function atomic(db, run) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// Defer preparation until batch execution. A statement can use a table created earlier in the batch.
function local(db) {
  return {
    prepare(sql) {
      return {
        sql,
        bind: (...params) => ({ sql, params }),
        run: () => db.exec(sql),
        all: () => ({ results: db.prepare(sql).all() }),
      }
    },
    batch: statements => atomic(db, () => {
      for (const { sql, params = [] } of statements) db.prepare(sql).run(...params)
    }),
  }
}

export async function cli(args) {
  const { values, positionals: [command, id, target, ...extra] } = parseArgs({
    args, allowPositionals: true,
    options: {
      dir: { type: 'string', default: '.wrangler/fleet' },
      config: { type: 'string' },
      into: { type: 'string' },
      migrations: { type: 'string' },
      global: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      dedicated: { type: 'boolean' },
      wrangler: { type: 'boolean' },
      registry: { type: 'boolean' },
    },
  })
  if (values.help || !command) return {
    usage: 'd1works <command> [--config d1works.config.ts]',
    init: 'Create a config and sample migration or use --migrations <existing directory>',
    check: 'Replay migrations and validate D1Works declarations and compiled queries',
    generate: 'Generate migrations and query modules from d1works.config.ts or .mjs. Use --into <file.sql> for a blank custom migration.',
    gateway: 'Use --config d1works.json for the private Worker and Wrangler configuration',
    local: 'migrate:global, shard:create, tenant:create <id>, migrate:all, migrate:status, routes. See the fleet guide.',
  }
  if (['check', 'generate'].includes(command)) {
    const direct = values.config ?? ['d1works.config.ts', 'd1works.config.mjs'].find(existsSync)
    if (direct && /\.(?:ts|mjs)$/.test(direct)) {
      check(!id && !values.global && !values.dedicated && !values.registry && !values.wrangler &&
        !values.migrations && (command === 'generate' || !values.into), 'Unexpected arguments')
      const { compile } = await import('./compile.mjs')
      return compile(resolve(direct), command, values.into)
    }
  }
  check(!values.into, '--into requires generate with a D1Works config module')
  const config = resolve(values.config ?? 'd1works.json')
  if (['init', 'check', 'generate'].includes(command)) {
    check(!id && !values.dedicated && !values.registry && !values.wrangler, 'Unexpected arguments')
    if (command === 'init') {
      check(!values.global, 'Unexpected --global')
      return init(config, values.migrations)
    }
    check(!values.migrations, 'Set migrations in ' + config)
    return project(command, config, values.global)
  }
  check(!values.global, 'Unexpected --global')
  const { tables, readOnly, keys, migrations: tenantPlan, fingerprint } =
    await discover(values.migrations ?? readProject(config).migrations)
  const dir = resolve(values.dir)
  const path = binding => {
    check(binding === 'DB' || /^SHARD_\d+$/.test(binding), 'Invalid binding')
    return join(dir, binding + '.sqlite')
  }
  check(!extra.length && (!target || ['binding:set', 'tenant:promote'].includes(command)), 'Unexpected arguments')
  check(!id || /^(tenant:|migrate:tenant$|binding:set$)/.test(command) && command !== 'tenant:list', 'Unexpected argument')
  check(!values.dedicated || ['shard:create','tenant:create'].includes(command), 'Unexpected --dedicated')
  check(!values.wrangler || command === 'routes', 'Unexpected --wrangler')
  check(!values.registry || command === 'routes', 'Unexpected --registry')
  if (command === 'migrate:global') mkdirSync(dir, { recursive: true, mode: 0o700 })
  else check(existsSync(path('DB')), 'Run migrate:global first')
  const db = new DatabaseSync(path('DB'))
  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const one = (sql, ...params) => db.prepare(sql).get(...params)
  const run = (sql, ...params) => db.prepare(sql).run(...params)
  const tenant = () => {
    const row = one(`SELECT t.*, s.dedicated, s.status AS shard_status, s.version, s.error
      FROM tenants t JOIN shards s USING(binding) WHERE tenant_id=?`, id)
    check(row, 'Unknown tenant')
    return row
  }
  const ready = shard => shard?.status === 'ready' && shard.version === tenantPlan.length
  const getShard = binding => one('SELECT * FROM shards WHERE binding=?', binding)

  async function migrate(binding) {
    run("UPDATE shards SET status='pending',error=NULL WHERE binding=?", binding)
    let shard
    try {
      check(!getShard(binding).version || existsSync(path(binding)), 'Missing shard file')
      shard = new DatabaseSync(path(binding))
      const version = await applyMigrations(local(shard), tenantPlan)
      check(inspect(shard).fingerprint === fingerprint, 'Tenant schema drift')
      run("UPDATE shards SET status='ready',version=? WHERE binding=?", version, binding)
    } catch (error) {
      run("UPDATE shards SET status='failed',error=? WHERE binding=?", error.message, binding)
      throw new Error(`${binding} failed: ${error.message}`)
    } finally {
      shard?.close()
    }
    return getShard(binding)
  }

  async function createShard() {
    const number = one('SELECT count(*) AS n FROM shards').n + 1
    const binding = 'SHARD_' + String(number).padStart(3, '0')
    run("INSERT INTO shards(binding,dedicated,status) VALUES (?,?,'pending')", binding, Number(!!values.dedicated))
    return migrate(binding)
  }

  function snapshot(alias) {
    return Object.fromEntries(Object.keys(tables).map(table =>
      [table, all(`SELECT * FROM ${alias}."${table}" WHERE tenant_id=? ORDER BY ${keys[table].map(k => `"${k}"`).join(",")}`, id)]))
  }

  try {
    if (command === 'migrate:global') return { version: await applyMigrations(local(db), globalPlan) }
    if (command === 'migrate:status') return all('SELECT * FROM shards ORDER BY binding')
    if (command === 'migrate:all') {
      const failures = []
      for (const { binding } of all('SELECT binding FROM shards ORDER BY binding')) {
        try { await migrate(binding) } catch (e) { failures.push(e.message) }
      }
      check(!failures.length, failures.join('\n'))
      return all('SELECT * FROM shards ORDER BY binding')
    }
    if (command === 'shard:create') return await createShard()
    if (command === 'binding:set') {
      check(id === 'DB' || getShard(id), 'Unknown binding')
      check(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(target), 'Expected a D1 UUID')
      run('INSERT INTO bindings VALUES (?,?)', id, target.toLowerCase())
      return { binding: id }
    }
    if (command === 'routes') {
      const tenants = Object.fromEntries(all(`SELECT tenant_id,binding FROM tenants t JOIN shards s USING(binding)
        WHERE t.status='active' AND s.status='ready' AND version=? ORDER BY tenant_id`, tenantPlan.length)
        .map(({ tenant_id, binding }) => [tenant_id, binding]))
      const routes = { tables, readOnly, ...(values.registry ? { registryVersion: tenantPlan.length } : { tenants }) }
      const active = values.registry
        ? all("SELECT binding FROM shards WHERE status='ready' AND version=? ORDER BY binding", tenantPlan.length).map(row => row.binding)
        : [...new Set(Object.values(tenants))]
      for (const binding of active) {
        check(existsSync(path(binding)), `Missing shard ${binding}`)
        const shard = new DatabaseSync(path(binding), { readOnly: true })
        try {
          check(inspect(shard).fingerprint === fingerprint, `Tenant schema drift on ${binding}`)
          const ledger = shard.prepare('SELECT version,hash FROM _d1works_migrations ORDER BY version').all()
          check(ledger.length === tenantPlan.length && ledger.every((row, i) =>
            row.version === i + 1 && row.hash === tenantPlan[i].hash), `Migration history mismatch on ${binding}`)
        } finally {
          shard.close()
        }
      }
      if (!values.wrangler) return routes
      const d1_databases = (values.registry ? ['DB', ...active] : active).map(binding => {
        const row = one('SELECT database_id FROM bindings WHERE binding=?', binding)
        check(row, `Missing D1 UUID for ${binding}`)
        return { binding, ...row }
      })
      return wrangler('d1works-gateway', d1_databases, routes,
        fileURLToPath(new URL('../rust/build/index.js', import.meta.url)))
    }
    if (command === 'tenant:list') return all('SELECT * FROM tenants ORDER BY tenant_id')
    check(id && /^[A-Za-z0-9_-]{1,128}$/.test(id), 'Expected a tenant ID')
    if (command === 'tenant:create') {
      check(!one('SELECT 1 FROM tenants WHERE tenant_id=?', id), 'Duplicate tenant')
      const pooled = !values.dedicated && one(`SELECT s.binding FROM shards s LEFT JOIN tenants t USING(binding)
        WHERE dedicated=0 AND s.status='ready' AND version=? GROUP BY s.binding
        ORDER BY count(tenant_id),s.binding LIMIT 1`, tenantPlan.length)
      const { binding } = pooled || await createShard()
      check(existsSync(path(binding)), 'Missing shard file')
      run("INSERT INTO tenants VALUES (?,?,'active')", id, binding)
      return tenant()
    }
    const current = tenant()
    if (command === 'tenant:inspect') return current
    if (command === 'migrate:tenant' || command === 'tenant:migrate') return await migrate(current.binding)
    if (command === 'tenant:pause' || command === 'tenant:resume') {
      const resume = command === 'tenant:resume'
      if (resume) check(ready(getShard(current.binding)) && existsSync(path(current.binding)), 'Shard unavailable')
      run('UPDATE tenants SET status=? WHERE tenant_id=?', resume ? 'active' : 'paused', id)
      return tenant()
    }
    check(command === 'tenant:export' || command === 'tenant:promote', 'Unknown command')
    check(ready(getShard(current.binding)) && existsSync(path(current.binding)), 'Shard unavailable')
    run('ATTACH DATABASE ? AS source', path(current.binding))
    if (command === 'tenant:export') return atomic(db, () => snapshot('source'))
    check(!readOnly.length, 'Promotion of history and rollup tables requires a separate migration')
    const dest = target && getShard(target)
    check(ready(dest) && dest.dedicated && !current.dedicated && existsSync(path(target)),
      'Expected a pooled source and dedicated destination')
    run('ATTACH DATABASE ? AS dest', path(target))
    return atomic(db, () => {
      check(tenant().status === 'paused' && tenant().binding === current.binding, 'Pause the tenant before promotion')
      check(!one('SELECT 1 FROM tenants WHERE binding=?', target), 'Destination already assigned')
      for (const table of Object.keys(tables)) {
        check(!one(`SELECT 1 FROM dest."${table}" LIMIT 1`), 'Destination contains data')
        const fields = ['tenant_id', ...tables[table]].map(k => `"${k}"`).join(', ')
        run(`INSERT INTO dest."${table}" (${fields}) SELECT ${fields} FROM source."${table}" WHERE tenant_id=?`, id)
      }
      check(!one('PRAGMA dest.foreign_key_check'), 'Foreign key check failed')
      check(JSON.stringify(snapshot('source')) === JSON.stringify(snapshot('dest')), 'Promotion verification failed')
      run('UPDATE tenants SET binding=? WHERE tenant_id=?', target, id)
      return tenant()
    })
  } finally {
    db.close()
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    console.log(JSON.stringify(await cli(process.argv.slice(2)), null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
