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
