import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { applyMigrations } from '../cli/migrate.mjs'
import { discover } from '../cli/schema.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const { version, devDependencies } = read('package.json')
const input = process.argv[2] ?? '.wrangler/d1works-' + version + '.tgz'
const artifact = input.startsWith('https://') ? input : resolve(input)
const wrangler = resolve('node_modules/.bin/wrangler')
if (!process.argv[2]) execFileSync('pnpm', ['pack', '--pack-destination', '.wrangler'])
for (const typed of [false, true]) {
  const cwd = mkdtempSync(join(tmpdir(), 'd1works-consumer-'))
  try {
    const path = file => join(cwd, file)
    const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: cwd }
    for (const key of Object.keys(env)) if (/^(CLOUDFLARE_|CF_|CARGO|RUST)/.test(key)) delete env[key]
    const run = (bin, ...args) => execFileSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 120_000 })
    writeFileSync(path('package.json'), JSON.stringify({ private: true, type: 'module' }))
    run('pnpm', 'add', artifact, ...(typed ? ['drizzle-orm@' + devDependencies['drizzle-orm']] : []))
    const pkg = path('node_modules/d1works')
    const metadata = read(join(pkg, 'package.json'))
    assert.equal(metadata.version, version)
    assert.equal(existsSync(path('node_modules/drizzle-orm')), typed)
    const cli = (...args) => JSON.parse(run(path('node_modules/.bin/d1works'), ...args))
    const features = ['sharding', 'snapshots', ...(typed ? ['materialized', 'temporal', 'timeseries'] : [])]
    for (const feature of features) {
      const entry = metadata.exports['./' + feature]
      assert.ok(existsSync(join(pkg, entry.types)), feature)
    }
    mkdirSync(path('direct'))
    writeFileSync(path('direct/0001_prices.sql'), `CREATE TABLE prices (id INTEGER PRIMARY KEY,
      sku TEXT NOT NULL, observed_at INTEGER NOT NULL, cents INTEGER NOT NULL)`)
    writeFileSync(path('prices.sql'), `ALTER TABLE prices ADD SYSTEM VERSIONING;
      CREATE MATERIALIZED VIEW by_sku AS
      SELECT sku, time_bucket('5 minutes', observed_at) AS bucket, avg(cents) AS price
      FROM prices GROUP BY 1, 2;`)
    writeFileSync(path('direct.mjs'), [
      ...features.map(name => `import 'd1works/${name}'`),
      "export default { migrations: 'direct', sql: 'prices.sql' }",
    ].join('\n'))
    assert.equal(cli('generate', '--config', 'direct.mjs').extensions, 2)
    assert.equal(cli('check', '--config', 'direct.mjs').statements, 0)
    if (typed) {
      cpSync(join(pkg, 'examples/prompts'), path('prompts'), { recursive: true })
      mkdirSync(path('prompts/migrations/0001_prompts'))
      renameSync(path('prompts/migrations/0001_prompts.sql'), path('prompts/migrations/0001_prompts/migration.sql'))
    }
    const { config, migrations } = cli('init', ...(typed ? ['--migrations', 'prompts/migrations'] : []))
    const settings = read(config)
    settings.shards.SHARD_001 = crypto.randomUUID()
    writeFileSync(config, JSON.stringify(settings))
    const check = cli('check')
    const generated = cli('generate')
    assert.equal(check.fingerprint, generated.fingerprint)
    const options = read(generated.config)
    assert.equal(options.workers_dev, false)
    assert.equal(options.preview_urls, false)
    assert.deepEqual(options.d1_databases.map(row => row.binding), ['SHARD_001'])
    const worker = path('.d1works/worker')
    const wasm = readFileSync(join(worker, 'index_bg.wasm'))
    for (const value of ['/Users/', '/home/', '/build/Projects/', '/private/tmp/', 'D1WORKS_BENCH']) assert.equal(wasm.includes(value), false, value)
    run(wrangler, 'deploy', '--dry-run', '--config', generated.config)
    run(wrangler, 'd1', 'migrations', 'apply', 'SHARD_001', '--local', '--config', generated.config)
    run(wrangler, 'd1', 'execute', 'SHARD_001', '--local', '--config', generated.config, '--command',
      'SELECT count(*) FROM ' + (typed ? 'prompt_versions__history' : 'documents'))

    const modules = globSync(['*.js', '*.wasm', 'snippets/**/*.js'], { cwd: worker }).sort().map(file => ({
      type: file.endsWith('.wasm') ? 'CompiledWasm' : 'ESModule', path: join(worker, file),
    }))
    const m = new Miniflare(convertV4MiniflareOptions({
      host: '127.0.0.1', port: 0, d1Persist: false,
      workers: [
        { name: 'app', compatibilityDate: options.compatibility_date, serviceBindings: { GATEWAY: options.name },
          modules: true, script: 'export default {}' },
        { name: options.name, compatibilityDate: options.compatibility_date, modulesRoot: worker, modules,
          bindings: options.vars, d1Databases: { SHARD_001: settings.shards.SHARD_001 } },
      ],
    }))
    try {
      const db = (await m.getBindings(options.name)).SHARD_001
      await applyMigrations(db, (await discover(migrations)).migrations)
      const { GATEWAY } = await m.getBindings('app')
      writeFileSync(path('app.mjs'), `
        import { d1works } from 'd1works'
        export const open = (gateway, tenant) => d1works(gateway, { tenant })
        ${typed ? "export { drizzle } from 'drizzle-orm/d1'; export * from './prompts/index.mjs'" : ''}
      `)
      const app = await import(pathToFileURL(path('app.mjs')))
      for (const tenant of ['a', 'b']) {
        const raw = app.open(GATEWAY, tenant)
        if (typed) {
          const db = app.drizzle(raw)
          await db.insert(app.versions).values({ id: 'v1', prompt: 'demo', content: tenant, embeddingId: 'e1', validFrom: 0 })
          await app.pinInference(db, { id: 'run', prompt: 'demo', effectiveAt: 1, input: 'example' })
          await db.update(app.versions).set({ content: 'corrected' })
          assert.equal((await app.inferenceInputs(db, 'run')).content, tenant)
        } else {
          await raw.prepare('INSERT INTO documents(id,title) VALUES (?,?)').bind(1, tenant).run()
          assert.deepEqual(await raw.prepare('SELECT * FROM documents').first(), { id: 1, title: tenant, owner_id: null })
        }
      }
    } finally {
      await m.dispose()
    }
    console.log('Installed and verified', version, typed ? 'with Drizzle and prompt history' : 'without Drizzle')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
