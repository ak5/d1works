import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { drizzle } from 'drizzle-orm/d1'
import { getPlatformProxy } from 'wrangler'
import { asOf, history } from 'd1works/temporal'
import { sharding } from 'd1works/sharding'
import { timeBucket } from 'd1works/timeseries'
import { cli } from '../cli/index.mjs'
import { compileQuery, declarations } from '../cli/dialect.mjs'

const remote = process.argv.includes('--remote')

test('direct CLI accepts only compiler commands and module configs', async () => {
  assert.match((await cli(['--help'])).usage, /^d1works /)
  await assert.rejects(cli(['init']), /Expected d1works check/)
  await assert.rejects(cli(['check', '--config', 'd1works.json']), /d1works\.config\.ts/)
  await assert.rejects(cli(['generate', '--global']), /Unknown option/)
  await assert.rejects(cli(['check', '--into', '0001.sql']), /Expected d1works check/)
})

function project(t, typed = false) {
  const root = join(import.meta.dirname, '../tmp')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'compile-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = file => join(dir, file)
  mkdirSync(path('migrations'))
  mkdirSync(path('queries'))
  const write = (file, data) => writeFileSync(path(file), data)
  const config = typed ? 'd1works.config.ts' : 'd1works.config.mjs'
  const run = (...args) => cli([...args, '--config', path(config)])
  const load = file => import(pathToFileURL(path(file)).href)
  return { path, write, config, run, load }
}

const schema = `CREATE TABLE usage (
  id INTEGER PRIMARY KEY, model TEXT NOT NULL, started_at INTEGER NOT NULL, tokens INTEGER NOT NULL
);
INSERT INTO usage VALUES (1, 'text', 60, 100);
CREATE TABLE policies (
  id TEXT PRIMARY KEY NOT NULL, active INTEGER NOT NULL, valid_from INTEGER NOT NULL, valid_to INTEGER
);
INSERT INTO policies VALUES ('returns', 1, 100, 200);`
const report = `CREATE MATERIALIZED VIEW hourly AS
  SELECT model, time_bucket('1 hour', started_at) AS bucket,
    count(*) AS calls, sum(tokens) AS total, avg(tokens) AS average
  FROM usage GROUP BY model, bucket;`
const raw = `export default { migrations: 'migrations', sql: 'extensions.sql',
  queries: { dir: 'queries', out: 'compiled.mjs' } }`

test(`compile TypeScript and SQL, then run the migration on ${remote ? 'hosted' : 'local'} D1`, async t => {
  const { path, write, config, run, load } = project(t, true)
  write('migrations/0001_app.sql', schema)
  write('extensions.sql', report + report.replace('hourly', 'five_minutes').replace('1 hour', '5 minutes'))
  write(config, `
    import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
    import { temporal } from 'd1works/temporal'
    import { materializedView } from 'd1works/materialized'
    export const policies = temporal(sqliteTable('policies', {
      id: text().primaryKey(), active: integer({ mode: 'boolean' }).notNull(),
      validFrom: integer('valid_from').notNull(), validTo: integer('valid_to')
    }))
    export const usage = sqliteTable('usage', {
      id: integer().primaryKey(), model: text().notNull(),
      startedAt: integer('started_at').notNull(), tokens: integer().notNull()
    })
    export const pending = materializedView('pending', {
      series: usage.model, timestamp: usage.startedAt, value: usage.tokens, mode: 'deferred', interval: '5 minutes'
    })
    export default { migrations: 'migrations', extensions: [policies, pending],
      sql: 'extensions.sql', queries: { dir: 'queries', out: 'compiled.ts' } }
  `)
  write('queries/usage.sql', "SELECT time_bucket('5 minutes', u.started_at) AS t, sum(tokens) AS n FROM usage AS u GROUP BY t ORDER BY t")
  write('queries/report.sql', 'SELECT * FROM hourly ORDER BY bucket')
  write('queries/daily.sql', `SELECT time_bucket('1 day', bucket) AS day,
    sum(calls) AS calls, sum(total) AS tokens, sum(total)*1.0/sum(calls) AS average
    FROM five_minutes WHERE model = ? GROUP BY 1 ORDER BY 1`)
  write('queries/policy.sql', `SELECT p.id, p.active FROM policies
    FOR SYSTEM_TIME AS OF ? FOR VALID_TIME AS OF ? AS p WHERE p.id = ?`)
  await assert.rejects(run('check'), /generate/)
  assert.ok(!existsSync(path('compiled.ts')))
  const { migration } = await run('generate')
  assert.equal(migration, path('migrations/0002_d1works.sql'))
  assert.equal((await run('check')).statements, 0)
  assert.equal((await run('generate')).migration, undefined)
  write('changed.ts', `
    import { usage } from './d1works.config.ts'
    import { materializedView } from 'd1works/materialized'
    export default { migrations: 'migrations', extensions: [
      materializedView('pending', { series: usage.model, timestamp: usage.startedAt, value: usage.id, mode: 'deferred', interval: 300 })
    ] }
  `)
  await assert.rejects(cli(['check', '--config', path('changed.ts')]), /changed pending_UPDATE/)
  write('extensions.sql', report.replace('1 hour', '2 hours'))
  for (const command of ['check', 'generate']) await assert.rejects(run(command), /new view name/)
  write('extensions.sql', report + report.replace('hourly', 'five_minutes').replace('1 hour', '300 seconds'))
  assert.equal((await run('check')).statements, 0)

  const features = await load(config)
  const { queries } = await load('compiled.ts')
  const name = 'd1works-test-' + crypto.randomUUID()
  const configPath = path('wrangler.json')
  const options = { name, compatibility_date: '2026-10-23', workers_dev: false, preview_urls: false }
  const wrangler = (...args) => execFileSync(join(import.meta.dirname, '../node_modules/.bin/wrangler'),
    ['d1', ...args, '--config', configPath], {
      cwd: path('.'), encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, CI: 'true', WRANGLER_LOG_PATH: path('.'), WRANGLER_SEND_METRICS: 'false' },
    })
  const location = remote ? ['--remote'] : ['--local', '--persist-to', path('state')]
  let binding = { binding: 'DB', database_name: name, database_id: crypto.randomUUID() }
  if (remote) {
    console.log('Creating disposable D1 database', name)
    write('wrangler.json', JSON.stringify(options))
    wrangler('create', name, '--update-config', '--binding', 'DB')
  }
  try {
    if (remote) binding = JSON.parse(readFileSync(configPath, 'utf8')).d1_databases[0]
    assert.equal(binding.database_name, name)
    assert.ok(binding.database_id)
    write('wrangler.json', JSON.stringify({ ...options, d1_databases: [{ ...binding, remote }] }))
    wrangler('migrations', 'apply', 'DB', ...location)
    const proxy = await getPlatformProxy({ configPath, remoteBindings: remote, persist: { path: path('state/v3') } })
    try {
      await verify(proxy.env.DB, features, queries)
      if (process.argv.includes('--bench')) {
        const { benchmark } = await import('./rollup-bench.mjs')
        await benchmark(proxy.env.DB, remote)
      }
    } finally {
      await proxy.dispose()
    }
    // Read back through a separate CLI process so a local fallback cannot pass as remote.
    const [check] = JSON.parse(wrangler('execute', 'DB', ...location, '--json', '--command',
      'SELECT (SELECT count(*) FROM policies__history) AS revisions, total FROM hourly WHERE bucket=0'))
    assert.deepEqual(check.results, [{ revisions: 3, total: 240 }])
  } finally {
    if (remote) {
      wrangler('delete', name, '-y')
      console.log('Deleted disposable D1 database', name)
    }
  }
})

async function verify(DB, { policies, usage, pending }, queries) {
  const shard = sharding({ orders: DB }, { tenants: { outlet: 'orders' } })
  const db = drizzle(shard({ tenant: 'outlet' }))
  const rows = async (sql, ...params) => (await DB.prepare(sql).bind(...params).all()).results

  // A change to the current policy must not overwrite an earlier revision.
  await DB.prepare('UPDATE policies SET active=0, valid_to=NULL').run()
  const old = await db.select().from(asOf(policies, { revision: 1 })).get()
  assert.deepEqual(old, { id: 'returns', active: true, validFrom: 100, validTo: 200 })
  const now = Date.now() + 60000
  assert.deepEqual(await rows(queries.policy, now, 200, 'returns'), [{ id: 'returns', active: 0 }])
  assert.deepEqual(await rows(queries.policy, now, 99, 'returns'), [])
  assert.deepEqual(await rows(queries.policy, 0, 150, 'returns'), [])
  await assert.rejects(DB.batch([
    DB.prepare('UPDATE policies SET active=1'),
    DB.prepare("UPDATE policies SET id='renamed'"),
  ]), /temporal key is immutable/)
  assert.deepEqual(await rows(queries.policy, now, 200, 'returns'), [{ id: 'returns', active: 0 }])
  await DB.prepare('DELETE FROM policies').run()
  assert.deepEqual(await rows(queries.policy, now, 200, 'returns'), [])
  assert.equal((await db.select().from(history(policies))).length, 3)

  await DB.prepare("INSERT INTO usage VALUES(2,'text',-1,70),(3,'text',280,40)").run()
  await DB.prepare('UPDATE usage SET tokens=200 WHERE id=1').run()
  const buckets = await db.select({ t: timeBucket(usage.startedAt, '5 minutes') }).from(usage).orderBy(usage.id)
  assert.deepEqual(buckets, [{ t: 0 }, { t: -300 }, { t: 0 }])
  assert.deepEqual(await rows(queries.usage), [{ t: -300, n: 70 }, { t: 0, n: 240 }])
  assert.deepEqual(await rows(queries.report), [
    { model: 'text', bucket: -3600, calls: 1, total: 70, average: 70 },
    { model: 'text', bucket: 0, calls: 2, total: 240, average: 120 },
  ])
  const read = () => db.all(pending.read('text', -3600, 3600))
  const expected = await read()
  assert.deepEqual(expected.map(r => r.sum), [70, 240])
  await assert.rejects(pending.refreshPending(DB, 0), /limit/)
  assert.equal(await pending.refreshPending(DB, 1), 1)
  assert.deepEqual(await read(), expected)
  assert.equal(await pending.refreshPending(DB), 1)
  await DB.prepare('UPDATE usage SET tokens=tokens').run()
  assert.equal(await pending.refreshPending(DB), 0)
  await DB.prepare('DELETE FROM usage WHERE id=2').run()
  assert.equal(await pending.refreshPending(DB), 1)
  assert.deepEqual(await read(), expected.slice(1))
  await DB.prepare('UPDATE usage SET started_at=3660 WHERE id=1').run()
  assert.equal(await pending.refreshPending(DB), 2)
  assert.deepEqual((await rows(queries.report)).map(r => r.total), [40, 200])
  assert.deepEqual((await db.all(pending.read('text', 0, 7200))).map(r => r.sum), [40, 200])
  await DB.prepare('UPDATE usage SET started_at=60 WHERE id=1').run()
  assert.equal(await pending.refreshPending(DB), 2)
  assert.deepEqual(await read(), expected.slice(1))
  assert.equal((await rows(queries.report)).length, 1)

  // Two calls in a clean bucket and one in a dirty bucket must carry different weights.
  await DB.prepare("INSERT INTO usage VALUES(4,'text',300,60),(5,'text',86400,700)").run()
  const daily = () => db.all(pending.read('text', 0, 86401, { interval: '1 day' }))
  const days = [{ bucket: 0, count: 3, sum: 300, avg: 100 }, { bucket: 86400, count: 1, sum: 700, avg: 700 }]
  assert.deepEqual(await daily(), days)
  assert.deepEqual(await rows(queries.daily, 'text'), [
    { day: 0, calls: 3, tokens: 300, average: 100 }, { day: 86400, calls: 1, tokens: 700, average: 700 },
  ])
  assert.deepEqual(await db.all(pending.read('text', 61, 301, { interval: '1 hour' })),
    [{ bucket: 0, count: 2, sum: 100, avg: 50 }])
  await assert.rejects(pending.refresh(DB, 'text', 301), /boundary/)
  await pending.refresh(DB, 'text', 300)
  assert.equal(await pending.refreshPending(DB), 1)
  assert.deepEqual(await daily(), days)
  await DB.prepare("UPDATE usage SET model='audio', started_at=-1 WHERE id=4").run()
  await DB.prepare('DELETE FROM usage WHERE id=5').run()
  assert.deepEqual(await db.all(pending.read('audio', -300, 0, { interval: '1 hour' })),
    [{ bucket: -3600, count: 1, sum: 60, avg: 60 }])
  assert.deepEqual(await daily(), expected.slice(1))
  assert.equal(await pending.refreshPending(DB), 3)
  assert.deepEqual(await daily(), expected.slice(1))
  assert.deepEqual(await rows(queries.daily, 'text'), [{ day: 0, calls: 2, tokens: 240, average: 120 }])
}

test('SQL-only declarations preserve parameter positions and detect trigger loss on table rebuild', async t => {
  const { path, write, config, run, load } = project(t)
  write(config, raw)
  write('migrations/9_app.sql', schema)
  write('extensions.sql', 'ALTER TABLE policies ADD SYSTEM VERSIONING;')
  write('queries/read.sql', `SELECT '東京; ?1' AS label, ? AS first FROM policies
    FOR SYSTEM_TIME AS OF ?2 FOR VALID_TIME AS OF ? /* ? */ WHERE id = ?4`)
  const { migration } = await run('generate')
  const sql = readFileSync(migration, 'utf8')
  const { queries } = await load('compiled.mjs')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(schema)
  db.exec(sql)
  const read = db.prepare(queries.read)
  const query = instant => read.get({ '?1': 'A', '?2': Date.now() + 60000, '?3': instant, '?4': 'returns' })
  assert.equal(query(100).label, '東京; ?1')
  assert.equal(query(199).first, 'A')
  assert.equal(query(200), undefined)
  write('queries/read.sql', "SELECT * FROM policies FOR SYSTEM_TIME AS OF '2026-01-01'")
  await assert.rejects(run('check'), /stale/)
  assert.equal((await run('generate')).statements, 0)
  write('migrations/11_rebuild.sql', `
    CREATE TABLE replacement (id TEXT PRIMARY KEY NOT NULL, active INTEGER NOT NULL, valid_from INTEGER NOT NULL, valid_to INTEGER);
    INSERT INTO replacement SELECT * FROM policies;
    DROP TABLE policies;
    ALTER TABLE replacement RENAME TO policies;`)
  for (const command of ['check', 'generate']) await assert.rejects(run(command), /policies__history_insert/)
  assert.equal(readFileSync(migration, 'utf8'), sql)
})

test('do not overwrite app files or execute query files as migrations', async t => {
  const { path, write, config, run } = project(t)
  write(config, raw)
  write('migrations/0001_app.sql', schema)
  write('extensions.sql', report)
  write('queries/usage.sql', 'DELETE FROM usage')
  await assert.rejects(run('generate'), /usage.sql: Expected one SELECT/)
  write('queries/usage.sql', 'SELECT * FROM hourly')
  write('compiled.mjs', 'export const userCode = true')
  await assert.rejects(run('generate'), /Refusing to replace/)
  assert.ok(!existsSync(path('migrations/0002_d1works.sql')))
  assert.equal(readFileSync(path('compiled.mjs'), 'utf8'), 'export const userCode = true')
})

test('fill an explicitly requested Drizzle Kit custom migration once', async t => {
  const { path, write, config, run } = project(t)
  write(config, raw)
  write('migrations/0000_app.sql', schema)
  mkdirSync(path('migrations/meta'))
  write('migrations/meta/_journal.json', '{}')
  write('extensions.sql', report)
  write('queries/usage.sql', 'SELECT * FROM hourly')
  await assert.rejects(run('generate'), /--custom/)
  await assert.rejects(run('generate', '--into', '0000_app.sql'), /empty custom migration/)
  write('migrations/0001_custom.sql', '-- Preserve this note')
  await assert.rejects(run('generate', '--into', '0001_custom.sql'), /empty custom migration/)
  write('migrations/0001_custom.sql', '-- Custom SQL migration file, put your code below! --')
  const { migration } = await run('generate', '--into', '0001_custom.sql')
  assert.equal(migration, path('migrations/0001_custom.sql'))
  assert.equal((await run('check')).statements, 0)
  assert.equal(readFileSync(path('migrations/0000_app.sql'), 'utf8'), schema)
})

test('reject ambiguous grouping, incompatible columns and D1 overflows before writing a migration', async t => {
  const { path, write, config, run } = project(t)
  write(config, raw)
  write('queries/read.sql', 'SELECT * FROM policies')
  const file = 'migrations/0001_app.sql'
  write('extensions.sql', report)
  write(file, schema.replace('tokens INTEGER', 'bucket INTEGER, tokens INTEGER').replace('60, 100', '60, 0, 100'))
  await assert.rejects(run('generate'), /Ambiguous GROUP BY/)
  write(file, schema)
  write('extensions.sql', report.replace('started_at', 'model'))
  await assert.rejects(run('generate'), /INTEGER column/)
  write('extensions.sql', 'ALTER TABLE policies ADD SYSTEM VERSIONING;')
  write(file, schema.replace('TEXT PRIMARY KEY', 'TEXT COLLATE NOCASE PRIMARY KEY'))
  await assert.rejects(run('generate'), /binary comparison/)
  write(file, schema.replace('TEXT PRIMARY KEY NOT NULL', 'TEXT PRIMARY KEY'))
  await assert.rejects(run('generate'), /non-null primary key/)
  const fields = Array.from({ length: 97 }, (_, i) => 'c' + i + ' TEXT')
  write(file, 'CREATE TABLE policies(id INTEGER PRIMARY KEY,' + fields.join(',') + ')')
  await assert.rejects(run('generate'), /97 columns/)
  write(file, schema)
  write('queries/read.sql', 'SELECT ' + Array(101).fill('1').join(','))
  await assert.rejects(run('generate'), /100 result columns/)
  assert.ok(!existsSync(path('migrations/0002_d1works.sql')))
})

test('unsupported SQL fails at compile time instead of changing the result', () => {
  for (const sql of [
    report.replace('1 hour', '0 minutes'), report.replace('1 hour', '1 month'),
    report.replace('sum(tokens)', 'sum(DISTINCT tokens)'),
    report.replace('FROM usage', 'FROM usage WHERE tokens > 0'), report.replace('FROM usage', 'FROM usage JOIN other ON 1'),
    report.replace('GROUP BY model, bucket', 'GROUP BY bucket, model'),
    report.replace('avg(tokens)', 'avg(id)'), report.replace('count(*)', 'max(tokens)'),
    'DROP TABLE model_calls',
  ]) assert.throws(() => declarations(sql))
  for (const sql of [
    "SELECT time_bucket('1 month', t) FROM usage", 'SELECT ?101', 'SELECT :name',
    'SELECT 1; DELETE FROM usage', 'SELECT * FROM usage FOR SYSTEM_TIME AS OF ?',
  ]) assert.throws(() => compileQuery(sql, new Map()))
  assert.equal(compileQuery("SELECT 'time_bucket(1, x)'", new Map()), "SELECT 'time_bucket(1, x)'")
})
