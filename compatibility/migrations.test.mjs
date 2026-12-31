import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { cli } from '../gateway/cli/index.mjs'
import { discover } from '../gateway/cli/schema.mjs'
import { applyMigrations, manifest } from '../cli/migrate.mjs'

async function fleet(t) {
  mkdirSync('.wrangler', { recursive: true })
  const dir = mkdtempSync('.wrangler/fleet-test-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  copyFileSync('gateway/cli/schema.sql', join(dir, '0001.sql'))
  const run = (...args) => cli(['--dir', dir, '--migrations', dir, ...args])
  const shard = (binding, callback) => {
    const db = new DatabaseSync(join(dir, binding + '.sqlite'))
    try { return callback(db) } finally { db.close() }
  }
  await run('migrate:global')
  return { run, shard, dir }
}

test('20 shards isolate a failed migration, reject history drift and resume idempotently', async t => {
  const { run, shard } = await fleet(t)
  for (let i = 0; i < 20; i++) await run('shard:create')
  for (let i = 0; i < 20; i++) await run('tenant:create', 't' + i)
  const routes = await run('routes')
  assert.equal(new Set(Object.values(routes.tenants)).size, 20)
  assert.equal(routes.tenants.t9, 'SHARD_010')
  const restore = shard('SHARD_010', db => {
    const { hash } = db.prepare('SELECT hash FROM _d1works_migrations').get()
    db.exec("UPDATE _d1works_migrations SET hash='modified'")
    return hash
  })
  await run('tenant:pause', 't1')
  shard('DB', db => db.exec("UPDATE shards SET status='pending' WHERE binding='SHARD_020'"))
  await assert.rejects(run('migrate:all'), /SHARD_010 failed: Migration history mismatch/)
  const status = await run('migrate:status')
  assert.equal(status.filter(row => row.status === 'ready').length, 19)
  const { tenants } = await run('routes')
  assert.equal(Object.keys(tenants).length, 18)
  assert.equal(tenants.t9, undefined)
  assert.equal(tenants.t1, undefined)
  await assert.rejects(run('tenant:resume', 't9'), /unavailable/)
  shard('SHARD_010', db => db.prepare('UPDATE _d1works_migrations SET hash=?').run(restore))
  await run('migrate:tenant', 't9')
  await run('migrate:all')
  await run('tenant:resume', 't1')
  assert.deepEqual(await run('routes'), routes)
  assert.equal(shard('SHARD_010', db => db.prepare('SELECT count(*) n FROM _d1works_migrations').get().n), 1)
})

test('pool, pause and promote a single tenant with copy verification, rollback and binding generation', async t => {
  const { run, shard } = await fleet(t)
  const source = (await run('tenant:create', 'a')).binding
  assert.equal((await run('tenant:create', 'b')).binding, source)
  const dedicated = (await run('tenant:create', 'c', '--dedicated')).binding
  const dest = (await run('shard:create', '--dedicated')).binding
  await assert.rejects(run('tenant:create', 'a'), /Duplicate/)
  await assert.rejects(run('tenant:create', 'a.b'), /tenant ID/)
  shard(source, db => {
    db.exec(`INSERT INTO owners VALUES ('a',1,'Alice'),('b',1,'Bob'),('b',2,'Other');
      INSERT INTO documents VALUES ('a',1,'First',1),('a',2,'None',NULL),('b',1,'Second',1)`)
    assert.throws(() => db.exec("INSERT INTO documents VALUES ('a',3,'Wrong owner',2)"), /FOREIGN KEY/)
  })
  const before = await run('tenant:export', 'a')
  const other = await run('tenant:export', 'b')
  await assert.rejects(run('tenant:promote', 'a', dest), /Pause/)
  await run('tenant:pause', 'a')
  await assert.rejects(run('tenant:promote', 'a', dedicated), /assigned/)
  shard(dest, db => db.exec(`CREATE TRIGGER corrupt AFTER INSERT ON documents BEGIN
    UPDATE documents SET title='corrupt'; END`))
  await assert.rejects(run('tenant:promote', 'a', dest), /verification failed/)
  assert.equal((await run('tenant:inspect', 'a')).binding, source)
  shard(dest, db => {
    assert.equal(db.prepare('SELECT count(*) n FROM owners').get().n, 0)
    db.exec('DROP TRIGGER corrupt')
  })
  await run('tenant:promote', 'a', dest)
  assert.equal((await run('routes')).tenants.a, undefined)
  assert.deepEqual(await run('tenant:export', 'a'), before)
  assert.deepEqual(await run('tenant:export', 'b'), other)
  assert.equal(shard(dest, db => db.prepare('SELECT count(*) n FROM owners').get().n), 1)
  await run('tenant:resume', 'a')
  await assert.rejects(run('routes', '--wrangler'), /Missing D1 UUID/)
  for (const binding of ['DB', source, dedicated, dest]) await run('binding:set', binding, crypto.randomUUID())
  const config = await run('routes', '--wrangler')
  assert.equal(config.workers_dev, false)
  assert.equal(config.preview_urls, false)
  assert.equal(config.d1_databases.length, 3)
  assert.ok(config.d1_databases.every(db => db.binding !== 'DB'))
  assert.equal(config.vars.D1WORKS_SCOPE, 'tenant')
  assert.deepEqual(JSON.parse(config.vars.D1WORKS_ROUTES).tenants, { a: dest, b: source, c: dedicated })
  for (let i = 0; i < 48; i++) await run('tenant:create', 'x'.repeat(110) + i)
  await assert.rejects(run('routes', '--wrangler'), /--registry/)
  const dynamic = await run('routes', '--wrangler', '--registry')
  assert.equal(dynamic.d1_databases.length, 4)
  assert.deepEqual(JSON.parse(dynamic.vars.D1WORKS_ROUTES), { registryVersion: 1, readOnly: [], tables: (await run('routes')).tables })
})

test('D1 admin batch rolls failed DDL back with its ledger entry and resumes', async () => {
  const { withDatabases } = await import('./fixture.mjs')
  const schema = readFileSync(new URL('../gateway/cli/schema.sql', import.meta.url), 'utf8')
  const plan = await manifest(schema, `CREATE TABLE probe (id INTEGER PRIMARY KEY);
--> statement-breakpoint
INSERT INTO probe SELECT id FROM prerequisite`)
  await withDatabases(async ({ direct }) => {
    await assert.rejects(applyMigrations(direct, plan), /prerequisite/)
    assert.equal(await direct.prepare('SELECT count(*) n FROM _d1works_migrations').first('n'), 1)
    await direct.prepare('CREATE TABLE prerequisite (id INTEGER PRIMARY KEY)').run()
    assert.equal(await applyMigrations(direct, plan), 2)
    assert.equal(await applyMigrations(direct, plan), 2)
    await assert.rejects(applyMigrations(direct, await manifest(schema + '\n')), /history mismatch/)
  })
})

test('D1 promotion verifies an isolated copy, keeps the source and requires an explicit resume', async t => {
  const { dir } = await fleet(t)
  const schema = await discover(dir)
  const { withDatabases } = await import('./fixture.mjs')
  const { promotePaused } = await import('../gateway/cli/tenant.mjs')
  const { d1works } = await import('d1works-gateway')
  await withDatabases(async ({ admin, registryGateway }) => {
    const DB = admin('DB')
    const env = { DB, SHARD_001: admin('SHARD_001'), SHARD_003: admin('SHARD_003') }
    const a = d1works(registryGateway, { tenant: 'a' })
    const b = d1works(registryGateway, { tenant: 'b' })
    for (const [db, name] of [[a, 'a'], [b, 'b']]) {
      await db.batch([
        db.prepare('INSERT INTO owners VALUES(1,?)').bind(name),
        db.prepare('INSERT INTO documents VALUES(1,?,1)').bind(name),
      ])
    }
    const move = () => promotePaused(env, 'a', 'SHARD_003', schema)
    await assert.rejects(move(), /paused/)
    await DB.prepare("UPDATE tenants SET status='paused' WHERE tenant_id='a'").run()
    await assert.rejects(move(), /unused/)
    await DB.batch([
      DB.prepare("DELETE FROM tenants WHERE tenant_id='t3'"),
      DB.prepare("UPDATE shards SET dedicated=1 WHERE binding='SHARD_003'"),
    ])
    const dest = env.SHARD_003
    await dest.prepare('CREATE TABLE unmanaged (id TEXT)').run()
    await assert.rejects(move(), /Unmanaged/)
    await dest.prepare('DROP TABLE unmanaged').run()
    assert.deepEqual(await move(), { tenant:'a', binding:'SHARD_003', copied:2, status:'paused' })
    const read = db => db.prepare('SELECT title FROM documents').first('title')
    await assert.rejects(read(a), /inactive/)
    assert.equal(await read(b), 'b')
    assert.deepEqual(await dest.prepare('SELECT tenant_id,title FROM documents').raw(), [['a','a']])
    await DB.prepare("UPDATE tenants SET status='active' WHERE tenant_id='a'").run()
    assert.equal(await read(a), 'a')
    await a.prepare("UPDATE documents SET title='new'").run()
    assert.equal(await read(a), 'new')
    assert.equal(await env.SHARD_001.prepare("SELECT title FROM documents WHERE tenant_id='a'").first('title'), 'a')
  }, { shards:3, registry:true })
})

test('replicated schema upgrades detect out-of-band index drift and recover after repair', async t => {
  const { run, shard, dir } = await fleet(t)
  for (let i = 0; i < 20; i++) await run('shard:create')
  await run('tenant:create', 'first')
  writeFileSync(join(dir, '0002.sql'), 'ALTER TABLE documents ADD COLUMN slug TEXT; CREATE UNIQUE INDEX slug ON documents(tenant_id,slug);')
  await run('migrate:all')
  assert.deepEqual((await run('routes')).tables.documents, ['id', 'title', 'owner_id', 'slug'])
  shard('SHARD_001', db => db.exec('DROP INDEX slug'))
  await assert.rejects(run('routes'), /schema drift/)
  await assert.rejects(run('migrate:all'), /SHARD_001 failed: Tenant schema drift/)
  assert.equal((await run('migrate:status')).filter(s => s.version === 2 && s.status === 'ready').length, 19)
  assert.equal((await run('routes')).tenants.first, undefined)
  shard('SHARD_001', db => db.exec('CREATE UNIQUE INDEX slug ON documents(tenant_id,slug)'))
  await run('migrate:all')
  assert.equal((await run('routes')).tenants.first, 'SHARD_001')
})
