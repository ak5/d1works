import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { remoteBindings } from './remote-bindings.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const wrangler = resolve('node_modules/.bin/wrangler')
const core = read('package.json'), gateway = read('gateway/package.json')
const remote = process.argv.includes('--remote')
const bench = process.argv.includes('--bench')
const [only, archive] = process.argv.slice(2).filter(arg => arg !== '--remote' && arg !== '--bench')
if (bench && (!remote || only !== 'roles')) throw new Error('Use roles --remote --bench')
const gatewayProfiles = ['gateway', 'reader', 'roles']
const all = ['core', ...gatewayProfiles, 'both']
const profiles = only === 'gateway' ? gatewayProfiles : only ? [only] : all
if (!profiles.every(p => all.includes(p)) || (archive && only === 'both'))
  throw new Error('Use [core|gateway|reader|roles|both] [single archive path or URL] [--remote]')

function artifact(pkg) {
  if (archive) return archive.startsWith('https://') ? archive : resolve(archive)
  const path = resolve('.wrangler', pkg === core ? 'core' : 'gateway', pkg.name + '-' + pkg.version + '.tgz')
  console.log(pkg.name, 'archive bytes', statSync(path).size)
  return path
}

// Stay outside the workspace so missing dependencies cannot resolve through its node_modules.
for (const profile of profiles) {
  const packages = profile === 'both' ? [core, gateway] : [profile === 'core' ? core : gateway]
  const inputs = packages.map(artifact)
  for (const typed of bench ? [false] : [false, true]) {
    const cwd = mkdtempSync(join(tmpdir(), 'd1works-consumer-'))
    try {
      await verify(cwd, packages, inputs, typed, profile)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }
}

async function verify(cwd, packages, inputs, typed, profile) {
  const direct = packages.includes(core), routed = packages.includes(gateway)
  const reader = profile === 'reader', roles = profile === 'roles'
  const prompts = direct && routed && typed
  const path = file => join(cwd, file)
  const write = (file, data) => writeFileSync(path(file), typeof data === 'string' ? data : JSON.stringify(data))
  const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: cwd }
  const localEnv = { ...env }
  for (const key of Object.keys(localEnv)) if (/^(CLOUDFLARE_|CF_|CARGO|RUST)/.test(key)) delete localEnv[key]
  const run = (bin, ...args) => execFileSync(bin, args, {
    cwd, env: remote && bin === wrangler ? env : localEnv, encoding: 'utf8', timeout: 120_000,
  })
  const cli = (pkg, ...args) => JSON.parse(run(path('node_modules/.bin/' + pkg.name), ...args))
  write('package.json', { private: true, type: 'module' })
  run('pnpm', 'add', '--ignore-scripts', ...inputs, ...(typed ? ['drizzle-orm@' + core.devDependencies['drizzle-orm']] : []))
  assert.equal(existsSync(path('node_modules/drizzle-orm')), typed)
  for (const pkg of [core, gateway]) {
    const dir = path('node_modules/' + pkg.name)
    assert.equal(existsSync(dir), packages.includes(pkg))
    assert.equal(existsSync(path('node_modules/.bin/' + pkg.name)), packages.includes(pkg))
    if (!packages.includes(pkg)) continue
    const metadata = read(join(dir, 'package.json'))
    assert.equal(metadata.version, pkg.version)
    assert.equal(metadata.name, pkg.name)
    assert.ok(existsSync(join(dir, 'LICENSE')))
    assert.equal(existsSync(join(dir, 'rust')), pkg === gateway)
    assert.equal(existsSync(join(dir, 'cli/compile.mjs')), pkg === core)
    for (const entry of Object.values(metadata.exports)) {
      for (const file of [entry.types, entry.import]) assert.ok(existsSync(join(dir, file)), file)
    }
  }
  if (direct) {
    mkdirSync(path('direct'))
    write('direct/0001_prices.sql', `CREATE TABLE prices (id INTEGER PRIMARY KEY,
      sku TEXT NOT NULL, observed_at INTEGER NOT NULL, cents INTEGER NOT NULL);`)
    write('prices.sql', `ALTER TABLE prices ADD SYSTEM VERSIONING;
      CREATE MATERIALIZED VIEW by_sku AS
      SELECT sku, time_bucket('5 minutes', observed_at) AS bucket, avg(cents) AS price
      FROM prices GROUP BY 1, 2;`)
    write('d1works.config.mjs', "export default { migrations: 'direct', sql: 'prices.sql' }")
    assert.equal(cli(core, 'generate').extensions, 2)
    assert.equal(cli(core, 'check').statements, 0)
  }
  if (prompts) {
    cpSync('examples/prompts', path('prompts'), { recursive: true })
    mkdirSync(path('prompts/migrations/0001_prompts'))
    renameSync(path('prompts/migrations/0001_prompts.sql'), path('prompts/migrations/0001_prompts/migration.sql'))
  }
  write('app.mjs', [
    direct && "export { sharding } from 'd1works/sharding'",
    direct && typed && "export { timeBucket } from 'd1works/timeseries'",
    routed && "export { d1works } from 'd1works-gateway'",
    typed && "export { drizzle } from 'drizzle-orm/d1'; export { sql } from 'drizzle-orm'",
    prompts && "export * from './prompts/index.mjs'",
  ].filter(Boolean).join('\n'))
  const app = await import(pathToFileURL(path('app.mjs')))
  const bundle = await build({ entryPoints: [path('app.mjs')], format: 'esm', platform: 'browser',
    bundle: true, minify: true, write: false, metafile: true })
  assert.ok(!Object.keys(bundle.metafile.inputs).some(key => /\.(wasm|sql)$|\/cli\/|sqlite3-parser/.test(key)))
  const bytes = bundle.outputFiles[0].contents
  const label = packages.map(p => p.name).join(' + ') + (reader ? ' read-only' : roles ? ' roles' : '') + (typed ? ' with Drizzle' : ' without Drizzle')
  console.log(label, 'client bytes', bytes.length, 'gzip', gzipSync(bytes).length)

  const name = 'd1wp-' + crypto.randomUUID()
  const base = { name, compatibility_date: '2026-10-23', workers_dev: false, preview_urls: false }
  const location = remote ? ['--remote'] : ['--local', '--persist-to', 'state']
  write('wrangler.json', base)
  let database = { binding: 'DB', database_name: name, database_id: crypto.randomUUID() }
  const deployed = []
  function deploy(config) {
    if (remote) deployed.push(config)
    run(wrangler, 'deploy', ...(remote ? [] : ['--dry-run']), '--config', config)
  }
  let workerConfig
  if (remote) {
    console.log('Creating temporary D1', name)
    run(wrangler, 'd1', 'create', name, '--update-config', '--binding', 'DB')
  }
  try {
    if (remote) {
      database = read(path('wrangler.json')).d1_databases[0]
      assert.equal(database.database_name, name)
      assert.ok(database.database_id)
    }
    const settings = { ...base, d1_databases: [{ ...database, migrations_dir: 'direct', remote }] }
    write('wrangler.json', settings)
    if (direct) run(wrangler, 'd1', 'migrations', 'apply', 'DB', ...location)
    if (routed) {
      const service = name + '-gateway'
      if (reader || roles) {
        const example = roles ? 'examples/billing' : 'examples/reports'
        cpSync(example + '/migrations', path('migrations'), { recursive: true })
        const project = read(example + '/d1works.json')
        if (bench) project.roles.manual = { read: project.roles.support.read }
        write('d1works.json', { ...project, name: service, database: database.database_id })
      } else {
        const { config } = cli(gateway, 'init', ...(prompts ? ['--migrations', 'prompts/migrations'] : []))
        const project = read(config)
        project.name = service
        project.shards.SHARD_001 = database.database_id
        writeFileSync(config, JSON.stringify(project))
      }
      const check = cli(gateway, 'check')
      const generated = cli(gateway, 'generate')
      assert.equal(check.fingerprint, generated.fingerprint)
      const options = read(generated.config)
      assert.equal(options.workers_dev, false)
      assert.equal(options.preview_urls, false)
      const binding = reader || roles ? 'DB' : 'SHARD_001'
      assert.deepEqual(options.d1_databases.map(row => row.binding), [binding])
      const wasm = readFileSync(path('.d1works/worker/index_bg.wasm'))
      for (const value of ['/Users/', '/home/', '/build/Projects/', '/private/tmp/', 'D1WORKS_BENCH'])
        assert.equal(wasm.includes(value), false, value)
      run(wrangler, 'd1', 'migrations', 'apply', binding, ...location, '--config', generated.config)
      settings.services = roles ? [
        ...['support', 'billing'].map((role, i) => {
          cpSync('examples/billing/' + role + '.ts', path(role + '.ts'))
          const [binding] = read('examples/billing/' + role + '.json').services
          return { ...binding, binding: i ? 'BILLING' : 'GATEWAY', service, remote }
        }),
        { binding: 'UNASSIGNED', service, entrypoint: 'Access', remote },
        { binding: 'UNKNOWN', service, entrypoint: 'Access', props: { role: 'unknown' }, remote },
      ] : [{ binding: 'GATEWAY', service, remote }]
      write('wrangler.json', settings)
      workerConfig = generated.config
      deploy(workerConfig)
      if (bench) {
        // Interleave 64 accounts so one account's 64 invoices are spread across the table.
        run(wrangler, 'd1', 'execute', 'DB', '--remote', '--command', `
          WITH RECURSIVE ids(n) AS (VALUES (0) UNION ALL SELECT n+1 FROM ids WHERE n<63)
          INSERT INTO subscriptions SELECT 'bench_' || n, 'annual' FROM ids;
          WITH RECURSIVE ids(n) AS (VALUES (0) UNION ALL SELECT n+1 FROM ids WHERE n<4095)
          INSERT INTO invoices SELECT 10000+n, 'bench_' || (n%64), 100+n, 'open', NULL FROM ids;`)
        write('reader.json', { name: name + '-reader', database: database.database_id,
          migrations: 'migrations', permissions: { read: ['invoices'] } })
        const reader = cli(gateway, 'generate', '--config', 'reader.json')
        deploy(reader.config)
        for (const file of ['role-rpc.ts', 'role-worker.ts']) cpSync('compatibility/' + file, path(file))
        write('rpc.json', { ...base, name: name + '-rpc', main: 'role-rpc.ts', d1_databases: [database] })
        deploy('rpc.json')
        write('caller.json', { ...base, name: name + '-caller', main: 'role-worker.ts',
          d1_databases: [{ ...database, binding: 'direct' }], services: [
            { binding: 'reader', service: reader.name }, { binding: 'rpc', service: name + '-rpc' },
            { binding: 'roles', service, entrypoint: 'Access', props: { role: 'manual' } },
            { binding: 'scoped', service, entrypoint: 'Access', props: { role: 'support' } },
          ] })
        deploy('caller.json')
        write('proxy.json', { ...base, services: [{ binding: 'CALLER', service: name + '-caller', remote: true }] })
        const { measureRoles } = await import('./roles-bench.mjs')
        await measureRoles(path('proxy.json'), wasm.length, { name, wrangler, cwd, env })
      }
    }
    // The administrative config can access the shard. Gateway-only callers get just a service binding.
    write('client.json', direct ? settings : { ...base, services: settings.services })
    const proxy = remote
      ? await remoteBindings(path('client.json'))
      : await localBindings(cwd, database.database_id, workerConfig, direct, settings.services)
    try {
      const { DB, GATEWAY } = proxy.env
      assert.equal(Boolean(DB), direct)
      assert.equal(Boolean(GATEWAY), routed)
      if (direct) {
        const db = app.sharding({ shop: DB })({ key: 'one' })
        await db.prepare("INSERT INTO prices VALUES (1,'x',20,10),(2,'x',280,30),(3,'x',300,40)").run()
        const rows = typed
          ? await app.drizzle(db).all(app.sql`SELECT bucket,price FROM by_sku ORDER BY bucket`)
          : (await db.prepare('SELECT bucket,price FROM by_sku ORDER BY bucket').all()).results
        assert.deepEqual(rows, [{ bucket: 0, price: 20 }, { bucket: 300, price: 40 }])
        assert.equal(await db.prepare('SELECT count(*) FROM prices__history').first('count(*)'), 3)
      }
      if (roles) {
        await verifyRoles(app, proxy.env, typed, path)
      } else if (reader) {
        await verifyReader(app, GATEWAY, typed)
      } else if (routed) {
        for (const tenant of ['a', 'b']) {
          const raw = app.d1works(GATEWAY, { tenant })
          if (prompts) {
            const db = app.drizzle(raw)
            await db.insert(app.versions).values({ id: 'v1', prompt: 'demo', content: tenant, embeddingId: 'e1', validFrom: 0 })
            await app.pinInference(db, { id: 'run', prompt: 'demo', effectiveAt: 1, input: 'example' })
            await db.update(app.versions).set({ content: 'corrected' })
            assert.equal((await app.inferenceInputs(db, 'run')).content, tenant)
          } else {
            await raw.prepare('INSERT INTO documents(id,title) VALUES (?,?)').bind(1, tenant).run()
            const row = typed ? await app.drizzle(raw).get(app.sql`SELECT * FROM documents`)
              : await raw.prepare('SELECT * FROM documents').first()
            assert.deepEqual(row, { id: 1, title: tenant, owner_id: null })
          }
        }
      }
    } finally {
      await proxy.dispose()
    }
    const table = reader ? 'daily_usage' : prompts ? 'inference_runs' : routed ? 'documents' : 'prices'
    const [check] = JSON.parse(run(wrangler, 'd1', 'execute', 'DB', ...location, '--json',
      '--command', roles ? 'SELECT id, amount_cents, status, paid_at FROM invoices' + (bench ? ' WHERE id < 10000' : '') + ' ORDER BY id'
        : 'SELECT count(*) AS n FROM ' + table))
    assert.deepEqual(check.results, roles ? [
      { id: 1042, amount_cents: 12500, status: 'paid', paid_at: 1796126400 },
      { id: 1043, amount_cents: 2800, status: 'open', paid_at: null },
    ] : [{ n: routed ? 2 : 3 }])
    console.log('Verified', label, remote ? 'on hosted D1' : 'on local D1')
  } finally {
    if (remote) {
      const failures = []
      for (const config of deployed.reverse()) {
        try {
          run(wrangler, 'delete', '--force', '--config', config)
          console.log('Deleted private Worker', read(resolve(cwd, config)).name)
        } catch (error) { failures.push(error) }
      }
      run(wrangler, 'd1', 'delete', name, '-y')
      console.log('Deleted temporary D1', name)
      if (failures.length) throw new AggregateError(failures, 'Worker cleanup failed for ' + name)
    }
  }
}

async function verifyReader(app, gateway, typed) {
  const db = app.d1works(gateway)
  const day = '2026-12-01'
  const rows = typed
    ? await app.drizzle(db).all(app.sql`SELECT model, calls, input_tokens FROM daily_usage WHERE day = ${day} ORDER BY model`)
    : (await db.prepare('SELECT model, calls, input_tokens FROM daily_usage WHERE day = ? ORDER BY model').bind(day).all()).results
  assert.deepEqual(rows, [
    { model: 'large', calls: 1, input_tokens: 3200 },
    { model: 'small', calls: 2, input_tokens: 2000 },
  ])
  const denied = { code: 'PERMISSION_DENIED' }
  await assert.rejects(db.prepare('SELECT prompt FROM model_calls').first(), denied)
  await assert.rejects(db.prepare('DELETE FROM daily_usage RETURNING *').all(), denied)
  await assert.rejects(db.exec('DELETE FROM daily_usage'), denied)
  await assert.rejects(db.batch([db.prepare('SELECT unknown_column FROM daily_usage'),
    db.prepare('UPDATE daily_usage SET calls = 0')]), denied)
  await assert.rejects(app.d1works(gateway, { tenant: 'a' }).prepare('SELECT 1').first(), { code: 'SCOPE_MISMATCH' })
  await assert.rejects(app.d1works(gateway, { scopeId: 'a' }).prepare('SELECT 1').first(), { code: 'SCOPE_MISMATCH' })
  const session = db.withSession('first-primary')
  const [total] = await session.batch([session.prepare('SELECT sum(calls) AS calls FROM daily_usage')])
  assert.deepEqual(total.results, [{ calls: 3 }])
  await assert.rejects(session.prepare('SELECT * FROM daily_usage JOIN model_calls USING(day)').raw(), denied)
  if (typed) await assert.rejects(app.drizzle(db).all(app.sql`SELECT * FROM model_calls`),
    error => (error.cause ?? error).code === denied.code)
}

async function verifyRoles(app, env, typed, path) {
  const support = app.d1works(env.GATEWAY, { scopeId: 'atlas' })
  const other = app.d1works(env.GATEWAY, { scopeId: 'cedar' })
  const billing = app.d1works(env.BILLING)
  const denied = { code: 'PERMISSION_DENIED' }
  const mismatch = { code: 'SCOPE_MISMATCH' }
  const { default: worker } = await import(pathToFileURL(path('support.ts')))
  const lookup = async () => (await worker.fetch(new Request('https://support/'), { DB: env.GATEWAY })).json()
  assert.equal((await lookup()).status, 'open')
  const hidden = await worker.fetch(new Request('https://support/?id=1043'), { DB: env.GATEWAY })
  assert.equal(hidden.status, 404)
  assert.equal(await hidden.json(), null)
  assert.deepEqual(await other.prepare('SELECT id, account_id FROM invoices').raw(), [[1043, 'cedar']])
  assert.deepEqual(await app.d1works(env.GATEWAY, { scopeId: 'ATLAS' }).prepare('SELECT * FROM invoices').raw(), [])
  await assert.rejects(app.d1works(env.GATEWAY).prepare('SELECT * FROM invoices').all(), mismatch)
  await assert.rejects(app.d1works(env.GATEWAY, { tenant: 'a' }).prepare('SELECT 1').first(), mismatch)
  await assert.rejects(app.d1works(env.BILLING, { scopeId: 'atlas' }).prepare('SELECT 1').first(), mismatch)
  for (const binding of [env.UNASSIGNED, env.UNKNOWN]) {
    await assert.rejects(app.d1works(binding).prepare('SELECT 1').first(), denied)
  }
  const message = { scopeId: 'atlas', method: 'first', statements: [{ sql: 'SELECT * FROM payments' }] }
  for (const [body, code] of [
    [message, 'PERMISSION_DENIED'], [{ ...message, role: 'billing' }, 'INVALID_REQUEST'],
    [{ ...message, tenant: 'atlas' }, 'SCOPE_MISMATCH'],
    ...[null, '', 'two words', 1].map(scopeId => [{ ...message, scopeId }, 'INVALID_REQUEST']),
  ]) {
    const response = await env.GATEWAY.fetch('https://gateway.internal/d1', {
      method: 'POST', headers: { 'x-d1works-version': '1', role: 'billing', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, code === 'PERMISSION_DENIED' ? 403 : 400)
    assert.equal((await response.json()).code, code)
  }
  const scoped = support.withSession('first-primary')
  const [totals, joined, combined] = await scoped.batch([
    scoped.prepare('WITH open AS (SELECT * FROM invoices WHERE status = ?) SELECT count(*) AS n, sum(amount_cents) AS cents FROM open').bind('open'),
    scoped.prepare('SELECT i.id, s.plan FROM invoices i LEFT JOIN subscriptions s ON s.account_id = ?').bind('cedar'),
    scoped.prepare(`SELECT id FROM invoices WHERE EXISTS (SELECT 1 FROM subscriptions WHERE plan=?2)
      UNION ALL SELECT id FROM invoices WHERE id=?1`).bind(1043, 'monthly'),
  ])
  assert.deepEqual(totals.results, [{ n: 1, cents: 12500 }])
  assert.deepEqual(joined.results, [{ id: 1042, plan: null }])
  assert.deepEqual(combined.results, [])
  const bookmark = scoped.getBookmark()
  if (bookmark) {
    assert.throws(() => other.withSession(bookmark), /bookmark/)
    assert.equal(await support.withSession(bookmark).prepare('SELECT id FROM invoices').first('id'), 1042)
  }
  await assert.rejects(support.batch([support.prepare('SELECT 1'), other.prepare('SELECT 1')]), /another client/)
  await assert.rejects(support.batch([support.prepare('SELECT unknown_column FROM invoices'),
    support.prepare('DELETE FROM invoices')]), denied)
  await assert.rejects(support.prepare('SELECT * FROM main.invoices').all(), denied)
  await assert.rejects(support.prepare('WITH invoices AS (SELECT 1) SELECT * FROM invoices').all(), denied)
  await assert.rejects(support.prepare('SELECT ?100 FROM invoices').bind(...Array(100).fill(0)).all(), { code: 'LIMIT_EXCEEDED' })
  await assert.rejects(support.prepare('SELECT * FROM invoices JOIN payments ON invoices.id=payments.invoice_id').all(), denied)
  const update = "UPDATE invoices SET status='paid' WHERE id=1043"
  await assert.rejects(support.withSession().prepare(update).run(), denied)
  await assert.rejects(billing.batch([billing.prepare(update), billing.prepare('DELETE FROM invoices')]), denied)
  await assert.rejects(billing.prepare("UPDATE invoices SET status='paid'").run(), denied)
  await assert.rejects(billing.prepare('UPDATE invoices SET paid_at=(SELECT 1) WHERE id=1042').run(), denied)
  await assert.rejects(billing.exec(update), denied)
  await assert.rejects(billing.prepare('UPDATE invoices SET amount_cents=1 WHERE id=1042 RETURNING *').all(), denied)
  assert.equal(await billing.prepare('SELECT status FROM invoices WHERE id=1043').first('status'), 'open')
  if (typed) {
    const { default: reconcile, invoices } = await import(pathToFileURL(path('billing.ts')))
    const db = app.drizzle(support)
    assert.deepEqual(await db.select().from(invoices), [{ id: 1042, status: 'open', paidAt: null }])
    assert.deepEqual(await db.select().from(invoices).where(app.sql`${invoices.id} = ${1043}`), [])
    const post = async binding => reconcile.fetch(new Request('https://billing/', { method: 'POST' }), { DB: binding })
    await assert.rejects(post(env.GATEWAY), error => (error.cause ?? error).code === mismatch.code)
    const paid = await (await post(env.BILLING)).json()
    assert.equal(paid.updated.paidAt, 1796126400)
    assert.equal((await (await post(env.BILLING)).json()).updated, null)
    await assert.rejects(app.drizzle(support).all(app.sql`UPDATE invoices SET status='paid' WHERE id=1043 RETURNING id`),
      error => (error.cause ?? error).code === denied.code)
  } else {
    const time = await billing.prepare('SELECT received_at FROM payments WHERE invoice_id=?').bind(1042).first('received_at')
    const row = await billing.prepare('UPDATE invoices SET status=?, paid_at=? WHERE id=? RETURNING status')
      .bind('paid', time, 1042).first()
    assert.deepEqual(row, { status: 'paid' })
  }
  assert.equal((await lookup()).status, 'paid')
  const session = billing.withSession('first-primary')
  const [payment, unchanged] = await session.batch([
    session.prepare('SELECT invoice_id FROM payments WHERE invoice_id=?').bind(1042),
    session.prepare("UPDATE invoices SET status='paid' WHERE id=? AND status='open' RETURNING id").bind(1042),
  ])
  assert.deepEqual(payment.results, [{ invoice_id: 1042 }])
  assert.deepEqual(unchanged.results, [])
}

async function localBindings(cwd, id, workerConfig, direct, services) {
  const compatibilityDate = '2026-10-23'
  const app = { name: 'app', compatibilityDate, modules: true, script: 'export default {}', d1Databases: direct ? { DB: id } : {} }
  const workers = [app]
  if (workerConfig) {
    const dir = join(cwd, '.d1works/worker')
    const { d1_databases, vars, main } = read(workerConfig)
    const files = globSync(['*.js', '*.wasm', 'snippets/**/*.js'], { cwd: dir, exclude: [basename(main)] })
    const modules = [basename(main), ...files].map(file => ({
      path: join(dir, file), type: file.endsWith('.wasm') ? 'CompiledWasm' : 'ESModule',
    }))
    app.serviceBindings = Object.fromEntries(services.map(({ binding, entrypoint, props }) =>
      [binding, { name: 'gateway', entrypoint, props }]))
    workers.push({ name: 'gateway', compatibilityDate, modules, modulesRoot: dir,
      d1Databases: { [d1_databases[0].binding]: id }, bindings: vars })
  }
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, resourcePersistencePath: join(cwd, 'state/v3'), workers,
  }))
  return { env: await mf.getBindings('app'), dispose: () => mf.dispose() }
}
