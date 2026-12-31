import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { text } from 'drizzle-orm/sqlite-core'
import { temporalDDL, temporalTable } from 'd1works/drizzle'
import { discover, inspect } from '../gateway/cli/schema.mjs'

const base = 'CREATE TABLE prompts(tenant_id TEXT NOT NULL, id TEXT NOT NULL, content TEXT, PRIMARY KEY(tenant_id,id));'

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'd1works-discover-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('replay sorted migrations, order parent keys first and detect schema drift without writing', async t => {
  const dir = folder(t)
  writeFileSync(join(dir, '02.sql'), 'ALTER TABLE docs ADD COLUMN note TEXT; -- end')
  writeFileSync(join(dir, '01.sql'), `/* schema */
    ${base}--> statement-breakpoint
    CREATE TABLE docs (slug TEXT NOT NULL, tenant_id TEXT COLLATE BINARY NOT NULL, version INTEGER NOT NULL,
      prompt TEXT, PRIMARY KEY(tenant_id,version,slug),
      FOREIGN KEY(tenant_id,prompt) REFERENCES prompts(tenant_id,id) ON DELETE CASCADE);
    CREATE UNIQUE INDEX unique_doc ON docs(slug,tenant_id);`)
  const { migrations, ...shape } = await discover(dir)
  assert.deepEqual(migrations.map(m => m.statements.length), [3, 1])
  assert.deepEqual(Object.keys(shape.tables), ['prompts', 'docs'])
  assert.deepEqual(shape.tables.docs, ['slug', 'version', 'prompt', 'note'])
  assert.deepEqual(shape.keys.docs, ['version', 'slug'])
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE d1_migrations(id); CREATE TABLE _d1works_migrations(version); CREATE TABLE _cf_KV(key);')
  for (const { statements } of migrations) for (const sql of statements) db.exec(sql)
  db.exec('PRAGMA query_only=ON')
  assert.deepEqual(inspect(db), shape)
  db.exec('PRAGMA query_only=OFF; DROP INDEX unique_doc')
  assert.notEqual(inspect(db).fingerprint, shape.fingerprint)
})

test('accept only verified immutable history, including complete multi-statement triggers', async t => {
  const dir = folder(t)
  const table = temporalTable('prompts', { id: text().primaryKey(), content: text() })
  const sql = temporalDDL(table, { tenant: true }).join(';--> statement-breakpoint\n')
  const file = join(dir, '01.sql')
  writeFileSync(file, base + sql + ';')
  const schema = await discover(dir)
  assert.deepEqual(schema.readOnly, ['prompts__history'])
  assert.deepEqual(schema.keys.prompts__history, ['_revision'])
  assert.deepEqual(schema.tables.prompts__history, ['_revision', '_recorded_at', '_operation', 'id', 'content'])
  assert.equal(schema.migrations[0].statements.length, 7)
  writeFileSync(file, base + sql.replace('NEW."tenant_id"', "'other'"))
  await assert.rejects(discover(dir), /history/i)
  writeFileSync(file, base + sql.replace("'delete'", "'DELETE'"))
  await assert.rejects(discover(dir), /history/i)
  writeFileSync(file, base + sql + '; CREATE TRIGGER prompts__history AFTER INSERT ON prompts BEGIN DELETE FROM prompts; END')
  await assert.rejects(discover(dir), /Unmanaged tenant trigger/)
})

test('reject unsafe tenant schemas and arbitrary triggers', () => {
  for (const sql of [
    base.replace('tenant_id TEXT', 'tenant_id INTEGER'),
    base.replace('tenant_id TEXT NOT NULL', 'tenant_id TEXT'),
    base.replace('tenant_id TEXT', 'tenant_id TEXT COLLATE NOCASE').replace('tenant_id,id', 'tenant_id COLLATE BINARY,id'),
    base.replace('tenant_id,id', 'id,tenant_id'),
    base.replace('id TEXT NOT NULL, content', 'id TEXT, content'),
    base.replace('content TEXT', 'rowid TEXT'),
    base.replace('content TEXT', '"bad-name" TEXT'),
    base + 'CREATE UNIQUE INDEX global_id ON prompts(id)',
    base + 'CREATE UNIQUE INDEX bad ON prompts(tenant_id COLLATE NOCASE,content)',
    base + 'CREATE VIEW all_prompts AS SELECT * FROM prompts',
    base + 'CREATE TRIGGER unsafe AFTER INSERT ON prompts BEGIN DELETE FROM prompts; END',
    base + 'CREATE TABLE fake__history(tenant_id TEXT NOT NULL, _revision INTEGER PRIMARY KEY)',
    ...['(id) REFERENCES prompts(id)', '(tenant_id,id) REFERENCES prompts(id,tenant_id)',
      '(tenant_id,id) REFERENCES prompts(tenant_id,id) ON DELETE SET NULL',
      '(tenant_id,id) REFERENCES prompts(tenant_id,id) ON UPDATE SET DEFAULT',
      '(tenant_id,id) REFERENCES prompts(tenant_id,content)'].map(fk =>
      base + `CREATE TABLE docs(tenant_id TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY ${fk})`),
  ]) {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(sql)
      assert.throws(() => inspect(db), /tenant|foreign key|history/i, sql)
    } finally {
      db.close()
    }
  }
})

test('discovery never opens external databases in migration sources', async t => {
  const dir = folder(t)
  await assert.rejects(discover(dir), /No SQL/)
  writeFileSync(join(dir, '01.sql'), base + "ATTACH ':memory:' AS outside;")
  await assert.rejects(discover(dir), /Unsupported tenant migration/)
})
