import { globSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { build } from 'esbuild'
import { d1works } from 'd1works-gateway'
import { applyMigrations, manifest } from '../cli/migrate.mjs'

const root = resolve(import.meta.dirname, '..')
const compatibilityDate = '2026-10-23'
export const tables = {
  samples: ['id', 'device', 'observed_at', 'reading'],
  instant: ['series', 'bucket', 'n', 'total', 'dirty'],
  pending: ['series', 'bucket', 'n', 'total', 'dirty'],
  documents: ['id', 'title', 'owner_id'],
  owners: ['id', 'name'],
  prompts: ['id', 'content'],
  prompts__history: ['id', 'content', '_revision', '_recorded_at', '_operation'],
}

export async function openDatabases({ shards = 2, benchmark = false, registry = benchmark, schema, packaged, databaseVars } = {}) {
  const cloud = !!packaged
  const worker = cloud ? resolve(packaged.gateway.main, '..') : resolve(root, 'gateway/rust/build')
  const names = Array.from({ length: shards }, (_, i) => 'SHARD_' + String(i + 1).padStart(3, '0'))
  const tenants = { a: names[0], b: names[0], c: names[1] }
  names.forEach((name, i) => tenants['t' + (i + 1)] = name)
  const d1Databases = Object.fromEntries(['DB', ...names].map(key => [key, key]))
  const modules = globSync(['*.js', '*.wasm', 'snippets/**/*.js'], { cwd: worker }).sort().map(file => ({
    path: resolve(worker, file), type: file.endsWith('.wasm') ? 'CompiledWasm' : 'ESModule',
  }))
  const routes = schema ? { tables: schema.tables, readOnly: schema.readOnly } : { tables, readOnly: ['instant', 'pending'] }
  const services = { GATEWAY: 'gateway', GLOBAL: 'global' }
  const base = { compatibilityDate, modulesRoot: worker, modules }
  const workers = [
    { ...base, name: 'global', d1Databases: { DB: 'DB' }, bindings: databaseVars ?? packaged?.global.vars ?? { D1WORKS_SCOPE: 'global' } },
    { ...base, name: 'gateway', d1Databases: Object.fromEntries(names.map(key => [key, key])),
      bindings: packaged?.gateway.vars ?? { D1WORKS_SCOPE: 'tenant', D1WORKS_ROUTES: JSON.stringify({ tenants, ...routes }) } },
  ]
  if (cloud) {
    services.CONTROL = 'control'
    workers.push({ name: 'control', compatibilityDate, modules: true,
      scriptPath: resolve(root, 'compatibility/service-control.mjs'), d1Databases: { SHARD_001: 'SHARD_001' } })
  }
  if (registry) {
    services.REGISTRY = 'registry'
    workers.push({ ...base, name: 'registry', d1Databases: { ...d1Databases, DB: cloud ? 'catalog' : 'DB' },
      bindings: packaged?.registry.vars ?? { D1WORKS_SCOPE: 'tenant', D1WORKS_ROUTES: JSON.stringify({ registryVersion: schema?.migrations.length ?? 1, ...routes }) } })
  }
  const script = cloud ? readFileSync(packaged.client, 'utf8') : benchmark ? (await build({
    entryPoints: [resolve(root, 'compatibility/benchmark-worker.mjs')],
    loader: { '.sql': 'text' }, format: 'esm', bundle: true,
    external: ['node:*', 'cloudflare:*'], write: false, target: 'es2022',
  })).outputFiles[0].text : 'export default { fetch() { return new Response(null, {status: 404}) } }'
  const m = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, d1Persist: false, r2Persist: false, kvPersist: false,
    workers: [
      {
        name: 'app', compatibilityDate, modules: true,
        script, compatibilityFlags: benchmark ? ['nodejs_compat'] : [],
        d1Databases: { DIRECT: cloud ? 'DB' : 'direct', ...(cloud ? { CATALOG: 'catalog' } : {}), ...(benchmark ? d1Databases : {}) }, serviceBindings: services,
        bindings: benchmark ? { TOKEN: 'local' } : {},
        r2Buckets: { PRIVATE_ATTACHMENTS: 'attachments' }, kvNamespaces: { KV: 'snapshots' },
      },
      ...workers,
    ],
  }))
  try {
    const { DIRECT: direct, GATEWAY: tenantGateway, GLOBAL: gateway, REGISTRY: registryGateway, PRIVATE_ATTACHMENTS: privateAttachments, KV: kv } = await m.getBindings('app')
    const physical = { ...await m.getBindings('gateway'), ...await m.getBindings('global') }
    const plan = schema?.migrations ?? await manifest(readFileSync(resolve(root, 'gateway/cli/schema.sql'), 'utf8'))
    if (!cloud) for (const name of names) await applyMigrations(physical[name], plan)
    if (registry && !cloud) {
      const db = physical.DB
      await applyMigrations(db, await manifest(readFileSync(resolve(root, 'gateway/cli/global.sql'), 'utf8')))
      await db.batch([
        ...names.map(name => db.prepare("INSERT INTO shards(binding,dedicated,status,version) VALUES (?,0,'ready',?)").bind(name, plan.length)),
        ...Object.entries(tenants).filter(([, name]) => name).map(([id, name]) =>
          db.prepare("INSERT INTO tenants VALUES (?,?,'active')").bind(id, name)),
      ])
    }
    return {
      request: (url, init) => m.dispatchFetch(url, init),
      direct, gateway, tenantGateway, registryGateway, privateAttachments, kv, admin: name => physical[name],
      tenant: tenant => d1works(tenantGateway, { tenant }), dispose: () => m.dispose(),
    }
  } catch (error) {
    await m.dispose()
    throw error
  }
}

export async function withDatabases(run, options) {
  const databases = await openDatabases(options)
  try {
    return await run(databases)
  } finally {
    await databases.dispose()
  }
}
