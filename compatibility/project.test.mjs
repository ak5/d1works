import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cli } from '../gateway/cli/index.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))

test('Gateway CLI accepts JSON projects and rejects compiler-only options', async () => {
  assert.match((await cli(['--help'])).usage, /^d1works-gateway /)
  await assert.rejects(cli(['check', '--config', 'd1works.config.ts']), /d1works\.json/)
  await assert.rejects(cli(['generate', '--into', '0001.sql']), /Unknown option/)
})

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'd1works-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = join(dir, 'd1works.json')
  const run = (...args) => cli([...args, '--config', config])
  return { dir, run, config, save: settings => writeFileSync(config, JSON.stringify(settings)) }
}

test('read permissions expose only named ordinary tables from a single database', async t => {
  const { dir, run, save } = setup(t)
  const migrations = join(dir, 'migrations')
  mkdirSync(migrations)
  writeFileSync(join(migrations, '001.sql'), `
    CREATE TABLE daily_usage(day TEXT, input_tokens INTEGER);
    CREATE TABLE model_calls(prompt TEXT);
    CREATE VIEW call_text AS SELECT prompt FROM model_calls;
    CREATE TABLE pooled(TENANT_ID TEXT, data TEXT);`)
  const settings = { name: 'usage-reports', database: crypto.randomUUID(), migrations,
    permissions: { read: ['daily_usage'] } }
  save(settings)
  const checked = await run('check')
  assert.equal(checked.scope, 'read-only')
  assert.deepEqual(checked.tables, { daily_usage: ['day', 'input_tokens'] })
  assert.equal(existsSync(join(dir, '.d1works')), false)
  const generated = await run('generate')
  const cfg = read(generated.config)
  assert.equal(generated.fingerprint, checked.fingerprint)
  assert.deepEqual(cfg.vars, { D1WORKS_SCOPE: 'read-only', D1WORKS_READ_TABLES: '["daily_usage"]' })
  assert.deepEqual(cfg.d1_databases, [{ binding: 'DB', database_id: settings.database, migrations_dir: '../migrations' }])
  assert.equal(cfg.workers_dev, false)
  assert.equal(cfg.preview_urls, false)
  await assert.rejects(run('generate', '--global'), /separate project/)
  for (const change of [
    { database: undefined }, { permissions: undefined }, { permissions: { read: ['daily_usage'], write: [] } },
    { shards: {} }, { tenants: {} }, { registry: settings.database }, { global: settings.database },
  ]) {
    save({ ...settings, ...change })
    await assert.rejects(run('generate'), /D1 UUID|permissions.read|separate project/)
  }
  for (const list of [null, 'daily_usage', [], ['*'], [42], ['unknown'], ['call_text'], ['pooled'],
    ['daily_usage', 'daily_usage'], ['daily_usage', 'sqlite_schema'], ['__proto__']]) {
    save({ ...settings, permissions: { read: list } })
    await assert.rejects(run('generate'), /permissions.read|permission|identifier|tenant routing/i)
  }
  assert.deepEqual(read(generated.config), cfg)
})

test('service roles use a named entrypoint and validate all grants before generation', async t => {
  const { dir, run, save } = setup(t)
  const settings = read('examples/billing/d1works.json')
  const migrations = join(dir, settings.migrations)
  mkdirSync(migrations)
  const schema = readFileSync('examples/billing/migrations/0001_invoices.sql', 'utf8')
  writeFileSync(join(migrations, '001.sql'), schema)
  save(settings)
  const checked = await run('check')
  assert.deepEqual(checked.roles, settings.roles)
  assert.deepEqual(checked.readOnly, ['payments', 'subscriptions'])
  const generated = await run('generate')
  const cfg = read(generated.config)
  assert.equal(cfg.main, 'worker/access.js')
  assert.equal(cfg.vars.D1WORKS_SCOPE, 'roles')
  assert.deepEqual(JSON.parse(cfg.vars.D1WORKS_ROLES), settings.roles)
  assert.equal(cfg.d1_databases.length, 1)
  assert.equal(cfg.d1_databases[0].binding, 'DB')
  assert.equal(cfg.workers_dev || cfg.preview_urls, false)
  await assert.rejects(run('generate', '--global'), /separate project/)
  for (const change of [
    { roles: {} }, { roles: null }, { roles: { '*': { read: ['invoices'] } } },
    { permissions: { read: ['invoices'] } }, { tenants: {} }, { global: crypto.randomUUID() },
    { roles: Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['role' + i, { read: ['invoices'] }])) },
  ]) {
    save({ ...settings, ...change })
    await assert.rejects(run('generate'), /role|separate project/i)
  }
  const invalidColumns = [[], ['*'], ['id'], ['missing'], ['status', 'status'], ['rowid'], [42]]
  for (const grant of [
    { read: [] }, { read: ['missing'] }, { read: ['invoices'], delete: ['invoices'] },
    { read: ['invoices'], update: { payments: ['provider_ref'] } },
    { read: ['invoices'], update: {} }, { read: ['invoices'], update: null },
    { read: ['invoices'], scopeColumn: 'account_id', update: { invoices: ['status'] } },
    ...[null, 1, '', 'owner.id', 'rowid', 'tenant_id'].map(scopeColumn => ({ read: ['invoices'], scopeColumn })),
    ...invalidColumns.map(invoices => ({ read: ['invoices'], update: { invoices } })),
  ]) {
    save({ ...settings, roles: { ...settings.roles, support: grant } })
    await assert.rejects(run('generate'), /read|update|identifier|grant|scopeColumn/i)
  }
  assert.deepEqual(read(generated.config), cfg)
})

test('every table in a scoped role needs an indexed, case-sensitive account key', async t => {
  const { dir, run, save } = setup(t)
  const { name, database } = read('examples/billing/d1works.json')
  mkdirSync(join(dir, 'migrations'))
  save({ name, database, migrations: 'migrations', roles: {
    support: { read: ['plans', 'invoices'], scopeColumn: 'account_id' },
    finance: { read: ['invoices'] },
  } })
  const schema = (column, index = '') => writeFileSync(join(dir, 'migrations/001.sql'), `
    CREATE TABLE plans(account_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY, ${column});
    ${index && 'CREATE INDEX idx ON invoices' + index + ';'}`)
  for (const column of ['owner TEXT NOT NULL', 'account_id TEXT', 'account_id INTEGER NOT NULL',
    'account_id TEXT NOT NULL AS (id) STORED']) {
    schema(column)
    await assert.rejects(run('check'), /invoices requires account_id TEXT NOT NULL/)
  }
  schema('account_id TEXT NOT NULL COLLATE NOCASE', '(account_id COLLATE BINARY)')
  await assert.rejects(run('check'), /BINARY collation/)
  for (const index of ['', '(id, account_id)', '(account_id COLLATE NOCASE)', '(account_id) WHERE id>0']) {
    schema('account_id TEXT NOT NULL', index)
    await assert.rejects(run('check'), /index starting with account_id/)
  }
  schema('account_id TEXT NOT NULL', '(account_id, id)')
  assert.deepEqual((await run('check')).tables.invoices, ['id', 'account_id'])
})

test('update grants reject indirect writes, generated fields and managed tables', async t => {
  const { dir, run, save } = setup(t)
  const settings = read('examples/billing/d1works.json')
  const migrations = join(dir, settings.migrations)
  mkdirSync(migrations)
  for (const [name, schema, error] of [
    ['items', 'CREATE TABLE items(id INTEGER PRIMARY KEY, value INT AS (id+1))', /generated/],
    ['items', 'CREATE TABLE items(value TEXT UNIQUE ON CONFLICT /* comment */ REPLACE)', /Replacement/],
    ['items', 'CREATE TABLE items(value INT); CREATE TRIGGER t AFTER UPDATE ON items BEGIN SELECT 1; END;', /trigger/],
    ['items', 'CREATE TABLE items(value INT UNIQUE); CREATE TABLE stock(x INT REFERENCES ITEMS(value) ON UPDATE CASCADE)', /Foreign key/],
    ['items__history', 'CREATE TABLE items__history(value TEXT)', /managed/],
    ['hourly', 'CREATE TABLE hourly(series TEXT, bucket INT, n INT, total INT, dirty INT)', /managed/],
  ]) {
    writeFileSync(join(migrations, '001.sql'), schema)
    save({ ...settings, roles: { app: { read: [name], update: { [name]: [name === 'hourly' ? 'total' : 'value'] } } } })
    await assert.rejects(run('check'), error)
  }
})

test('config keeps tenant and global grants separate and never edits existing migrations', async t => {
  const { dir, run, config, save } = setup(t)
  const custom = join(dir, 'custom')
  mkdirSync(custom)
  const sql = 'CREATE TABLE tags(label TEXT NOT NULL, tenant_id TEXT NOT NULL, PRIMARY KEY (tenant_id,label));'
  const file = join(custom, '1.sql')
  writeFileSync(file, sql)
  await run('init', '--migrations', 'custom')
  await assert.rejects(run('init'), /already exists/)
  assert.equal(readFileSync(file, 'utf8'), sql)
  await assert.rejects(run('check'), /D1 UUID/)
  const settings = read(config)
  settings.shards.SHARD_001 = crypto.randomUUID()
  settings.global = crypto.randomUUID()
  save(settings)
  assert.deepEqual((await run('check')).tables, { tags: ['label'] })
  assert.equal(existsSync(join(dir, '.d1works')), false)
  const tenant = read((await run('generate')).config)
  assert.equal(tenant.vars.D1WORKS_SCOPE, 'tenant')
  assert.deepEqual(tenant.d1_databases.map(d => d.binding), ['SHARD_001'])
  const global = read((await run('generate', '--global')).config)
  assert.deepEqual(global.vars, { D1WORKS_SCOPE: 'global' })
  assert.deepEqual(global.d1_databases, [{ binding: 'DB', database_id: settings.global }])
  assert.notEqual(global.name, tenant.name)
  for (const cfg of [global, tenant]) {
    assert.equal(cfg.workers_dev, false)
    assert.equal(cfg.preview_urls, false)
    assert.ok(existsSync(join(dir, '.d1works', cfg.main)))
  }
  for (const [change, error] of [
    [{ global: settings.shards.SHARD_001 }, /Duplicate/],
    [{ tenants: { abc: 'SHARD_404' } }, /Unknown shard/],
    [{ tenants: { 'a.b': 'SHARD_001' } }, /Invalid tenant/],
    [{ registry: crypto.randomUUID() }, /either/],
    [{ workers_dev: true }, /Unknown configuration/],
    [{ tenants: Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['x'.repeat(120) + i, 'SHARD_001'])) }, /limit/],
  ]) {
    save({ ...settings, ...change })
    await assert.rejects(run('generate'), error)
    assert.deepEqual(read(join(dir, '.d1works/wrangler.json')), tenant)
  }
  delete settings.tenants
  save({ ...settings, registry: crypto.randomUUID() })
  const registry = read((await run('generate')).config)
  assert.equal(JSON.parse(registry.vars.D1WORKS_ROUTES).registryVersion, 1)
  assert.equal(registry.vars.D1WORKS_SCOPE, 'tenant')
  assert.deepEqual(registry.d1_databases.map(d => d.binding), ['SHARD_001', 'DB'])
})

test('Drizzle folders use Wrangler numeric migration order and reject mixed layouts', async t => {
  const { dir, run, save, config } = setup(t)
  const path = join(dir, 'drizzle')
  for (const [folder, sql] of [
    ['9_create', 'CREATE TABLE tags(tenant_id TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(tenant_id,label));'],
    ['10_rename', 'ALTER TABLE tags RENAME COLUMN label TO slug;'],
  ]) {
    mkdirSync(join(path, folder), { recursive: true })
    writeFileSync(join(path, folder, 'migration.sql'), sql)
  }
  await run('init', '--migrations', 'drizzle')
  save({ ...read(config), shards: { SHARD_001: crypto.randomUUID() } })
  const result = await run('generate')
  assert.deepEqual(result.tables, { tags: ['slug'] })
  assert.equal(read(result.config).d1_databases[0].migrations_pattern, '../drizzle/*/migration.sql')
  writeFileSync(join(path, 'extra.sql'), 'DROP TABLE tags;')
  await assert.rejects(run('check'), /either/)
})

test('reject migrations outside D1 statement and column limits', async t => {
  const { run, config, save } = setup(t)
  const { migrations } = await run('init')
  save({ ...read(config), shards: { SHARD_001: crypto.randomUUID() } })
  const file = join(migrations, '0002.sql')
  writeFileSync(file, "INSERT INTO owners VALUES ('a',1,'" + 'é'.repeat(50000) + "');")
  await assert.rejects(run('check'), /100 KB/)
  writeFileSync(file, 'CREATE TABLE wide(tenant_id TEXT NOT NULL, ' +
    Array.from({ length: 100 }, (_, i) => 'n' + i + ' INT NOT NULL').join(',') + ',PRIMARY KEY(tenant_id,n0));')
  await assert.rejects(run('check'), /100-column/)
})
