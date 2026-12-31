import assert from 'node:assert/strict'
import test from 'node:test'
import { aggregate } from 'd1works-gateway'
import { discover } from '../gateway/cli/schema.mjs'
import { claimOrder, shippingQueue } from '../examples/shipping/orders.ts'
import { withDatabases } from './fixture.mjs'

const insert = 'INSERT INTO documents(id,title,owner_id) VALUES (?1,?2,?3) RETURNING *'
const rows = db => db.prepare('SELECT * FROM documents ORDER BY id').raw({ columnNames: true })

test('only one packer can claim an order, even if other stores use the same number', async () => {
  const schema = await discover('examples/shipping/migrations')
  await withDatabases(async ({ tenant }) => {
    const stores = ['a', 'b', 'c'].map(tenant)
    for (const store of stores) {
      await store.prepare(`INSERT INTO orders (order_no, paid_at, status)
        VALUES (1042, 200, 'paid'), (1043, 100, 'paid'), (1044, 50, 'shipped')`).run()
    }
    const [first, shared, dedicated] = stores
    const claims = await Promise.all(['maya', 'sam'].map(id => claimOrder(first, 1042, id)))
    assert.equal(claims.filter(Boolean).length, 1)
    assert.equal(claims.find(Boolean).order_no, 1042)
    assert.equal(await claimOrder(first, 1042, 'lee'), null)
    assert.deepEqual(await shippingQueue(first), [1043])
    assert.deepEqual(await shippingQueue(shared), [1043, 1042])
    assert.deepEqual(await shippingQueue(dedicated), [1043, 1042])
  }, { schema })
})

test('same logical keys, pooled and dedicated storage, scoped inserts, upserts, reads, deletes and foreign keys', () =>
  withDatabases(async ({ tenant, admin }) => {
    const a = tenant('a'), b = tenant('b'), c = tenant('c')
    await Promise.all([a, b, c].map(async (db, index) => {
      const who = ['a', 'b', 'c'][index]
      const [, result] = await db.batch([
        db.prepare('INSERT INTO owners VALUES (?, ?)').bind(1, who),
        db.prepare(insert).bind(1, who + '?', 1),
      ])
      assert.deepEqual(result.results, [{ id: 1, title: who + '?', owner_id: 1 }])
      assert.deepEqual(await rows(db), [['id', 'title', 'owner_id'], [1, who + '?', 1]])
    }))
    const physical = name => admin(name).prepare('SELECT tenant_id, title FROM documents ORDER BY tenant_id').raw()
    assert.deepEqual(await physical('SHARD_001'), [['a', 'a?'], ['b', 'b?']])
    assert.deepEqual(await physical('SHARD_002'), [['c', 'c?']])
    const before = await rows(b)
    await b.prepare("INSERT INTO owners VALUES (2, 'Bea')").run()
    await assert.rejects(a.prepare(insert).bind(2, 'invalid', 2).run(), /FOREIGN KEY/)
    await a.prepare("INSERT INTO documents VALUES (2, '?', NULL), (3, 'last', 1)").run()
    await a.prepare("INSERT INTO documents (id, title) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET title = excluded.title")
      .bind('new').run()
    const query = a.prepare(`/* test */ WITH ranked AS (
      SELECT d.id, d.title, o.name, row_number() OVER (ORDER BY d.id) AS pos
      FROM documents d LEFT JOIN owners o ON d.owner_id=o.id
      WHERE d.id IN (SELECT id FROM documents WHERE id >= ?1))
      SELECT * FROM ranked WHERE pos <= ?2 ORDER BY pos;`).bind(1, 2)
    assert.deepEqual(await query.raw(), [[1, 'new', 'a', 1], [2, '?', null, 2]])
    const updated = await a.prepare(`UPDATE documents SET title=upper(?) WHERE id=? OR id=? RETURNING *`)
      .bind('ok', 2, 3).all()
    assert.equal(updated.results.length, 2)
    assert.equal(await a.prepare('SELECT COUNT(*) AS n FROM documents WHERE title=?').bind('OK').first('n'), 2)
    assert.equal((await a.prepare('DELETE FROM documents RETURNING id').all()).results.length, 3)
    assert.deepEqual(await rows(a), [['id', 'title', 'owner_id']])
    assert.deepEqual(await rows(b), before)
    assert.deepEqual(await rows(c), [['id', 'title', 'owner_id'], [1, 'c?', 1]])
  }))

test('unknown tenants, unsupported SQL, hidden columns and invalid batch members fail without changing data', () =>
  withDatabases(async ({ tenant, tenantGateway: gateway }) => {
    const a = tenant('a')
    await a.prepare(insert).bind(1, 'first', null).run()
    await tenant('b').prepare(insert).bind(1, 'second', null).run()
    for (const tenant of [null, '', ' ', '../', 'missing', 'DB', 'SHARD_001']) {
      const response = await gateway.fetch('https://gateway.internal/d1', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-d1works-version': '1' },
        body: JSON.stringify({ tenant, method: 'all', statements: [{ sql: 'SELECT 1' }] }),
      })
      assert.equal(response.status, 400)
    }
    for (const sql of [
      'DROP TABLE documents', 'SELECT * FROM main.documents', 'SELECT * FROM sqlite_schema',
      'SELECT * FROM _d1works_migrations', 'PRAGMA table_info(documents)', 'EXPLAIN SELECT * FROM documents',
      'WITH documents AS (SELECT 1 AS id) SELECT * FROM documents',
      'SELECT "tenant_id" FROM documents', 'SELECT d.ROWID FROM documents d',
      'SELECT (SELECT title FROM main.documents)', 'SELECT last_insert_rowid()',
      'SELECT count(*) FILTER (WHERE EXISTS (SELECT * FROM main.owners)) FROM documents',
      'SELECT * FROM documents UNION ALL SELECT * FROM main.documents',
      'SELECT id FROM documents ORDER BY (SELECT title FROM main.documents)',
      'SELECT * FROM documents WHERE id IN main.owners', 'SELECT * FROM documents; DELETE FROM documents',
      "UPDATE documents SET tenant_id='b'", 'UPDATE documents SET title=(SELECT title FROM documents)',
      'INSERT INTO documents SELECT * FROM documents', "INSERT INTO documents(tenant_id,id,title) VALUES ('b',3,'no')",
      "INSERT OR REPLACE INTO documents VALUES (1,'bad',NULL)", 'DELETE FROM documents RETURNING tenant_id',
      'DELETE FROM documents WHERE ?1', 'DELETE FROM prompts__history',
    ]) {
      await assert.rejects(a.prepare(sql).all(), /tenant|unsupported|parameter|history/i, sql)
    }
    const erase = a.prepare('DELETE FROM documents')
    await assert.rejects(a.batch([erase, a.prepare('DROP TABLE documents')]))
    await assert.rejects(a.batch([erase, a.prepare(insert).bind(2, 'x', 7)]), /FOREIGN KEY/)
    assert.equal(await a.prepare('SELECT title FROM documents').first('title'), 'first')
    assert.equal(await tenant('b').prepare('SELECT title FROM documents').first('title'), 'second')
    const disabled = await gateway.fetch('https://gateway.internal/', { method: 'POST', body: '{}' })
    assert.equal(disabled.status, 404)
  }))

test('explicit fan-out weights non-null values and rejects partial results', () =>
  withDatabases(async ({ tenant, tenantGateway: gateway }) => {
    const request = { tenants: ['a', 'b', 'c'], table: 'documents', column: 'id' }
    assert.deepEqual(await aggregate(gateway, request), { rows: 0, count: 0, sum: null, avg: null, min: null, max: null })
    for (const [name, ids] of [['a', [1, 2, 3]], ['b', [4]], ['c', [10]]]) {
      const db = tenant(name)
      await db.batch(ids.map(id => db.prepare(insert).bind(id, name, null)))
    }
    assert.deepEqual(await aggregate(gateway, request), { rows: 5, count: 5, sum: 20, avg: 4, min: 1, max: 10 })
    assert.deepEqual(await aggregate(gateway, { ...request, column: 'owner_id' }),
      { rows: 5, count: 0, sum: null, avg: null, min: null, max: null })
    for (const patch of [{ tenants: ['a','missing'] }, { tenants: ['a','a'] }, { tenants: [] },
      { table: 'unregistered' }, { column: 'title' }, { column: 'id + 1' }]) {
      await assert.rejects(aggregate(gateway, { ...request, ...patch }))
    }
  }))

test('live registry gates each request on tenant status, placement and shard version', () =>
  withDatabases(async ({ registryGateway, admin, tenant }) => {
    const { d1works } = await import('d1works-gateway')
    const db = d1works(registryGateway, { tenant: 'a' })
    const registry = admin('DB')
    const read = () => db.prepare('SELECT title FROM documents').first('title')
    await db.prepare(insert).bind(1, 'old', null).run()
    assert.equal(await read(), 'old')
    await registry.prepare("UPDATE tenants SET status='paused' WHERE tenant_id='a'").run()
    await assert.rejects(read(), /inactive/)
    await assert.rejects(db.batch([db.prepare('DELETE FROM documents')]), /inactive/)
    assert.equal(await tenant('a').prepare('SELECT title FROM documents').first('title'), 'old')
    await registry.prepare("UPDATE tenants SET status='active',binding='SHARD_002' WHERE tenant_id='a'").run()
    const priorSession = db.withSession('d1works:a:SHARD_001:old')
    await assert.rejects(priorSession.prepare('SELECT 1').first(), /different shard/)
    assert.equal(await read(), null)
    await db.prepare(insert).bind(1, 'moved', null).run()
    assert.equal(await read(), 'moved')
    for (const [status, version] of [['pending',1],['failed',1],['ready',2]]) {
      await registry.prepare("UPDATE shards SET status=?,version=? WHERE binding='SHARD_002'").bind(status,version).run()
      await assert.rejects(read(), { code: version === 2 ? 'SCHEMA_MISMATCH' : 'UNKNOWN_TENANT' })
    }
  }, { registry: true }))
