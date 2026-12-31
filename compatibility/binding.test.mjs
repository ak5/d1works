import assert from 'node:assert/strict'
import test from 'node:test'
import { d1works } from 'd1works-gateway'
import { withDatabases } from './fixture.mjs'

const headers = { 'x-d1works-version': '1' }
function stable({ success, results, meta }) {
  assert.equal(success, true)
  for (const k of ['duration', 'rows_read', 'rows_written', 'size_after']) {
    assert.ok(Number.isFinite(meta[k]) && meta[k] >= 0, k)
  }
  const { changes, last_row_id, rows_read, rows_written, changed_db } = meta
  return { results, changes, last_row_id, rows_read, rows_written, changed_db }
}

async function exercise(db) {
  const exec = await db.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY, title TEXT, data BLOB)')
  assert.equal(exec.count, 1)
  assert.ok(Number.isFinite(exec.duration))
  const insert = db.prepare('INSERT INTO notes VALUES (?, ?, ?) RETURNING id, title')
  const bytes = new Uint8Array([33, 0, 240, 255, 44])
  const first = insert.bind(1, "it's ? 東京", bytes.subarray(1, 4))
  const second = insert.bind(2, null, bytes.buffer)
  const written = stable(await first.run())
  const batch = (await db.batch([second, insert.bind(3, 'third', [0, 127, 255]),
    db.prepare('SELECT * FROM notes ORDER BY id')])).map(stable)
  const read = db.prepare('SELECT * FROM notes ORDER BY id')
  const all = stable(await read.all())
  assert.deepEqual(all.results.map(r => r.data), [[0, 240, 255], [...bytes], [0, 127, 255]])
  const raw = await db.prepare('SELECT id, title AS id FROM notes ORDER BY id').raw({ columnNames: true })
  assert.deepEqual(raw[0], ['id', 'id'])
  assert.equal(await read.first('title'), "it's ? 東京")
  assert.equal(await db.prepare('SELECT id FROM notes WHERE 0').first(), null)
  assert.deepEqual(await db.prepare('SELECT ?, ?').bind(true, false).raw(), [[1, 0]])
  const errors = []
  for (const op of [
    () => read.first('missing'),
    () => db.prepare('SELECT * FROM missing').all(),
    () => db.batch([db.prepare('DELETE FROM notes WHERE id=2'), first]),
  ]) {
    await assert.rejects(op(), error => {
      errors.push([error.message, error.cause?.message])
      return true
    })
  }
  assert.deepEqual((await read.all()).results, all.results)
  const session = db.withSession('first-primary')
  assert.equal(session.getBookmark(), null)
  const row = await session.prepare('SELECT id FROM notes WHERE id=?').bind(3).first()
  const result = await session.batch([session.prepare('SELECT count(*) AS n FROM notes')])
  return { written, batch, all, raw, errors, row, count: result[0].results }
}

test('D1 binding matches native results, counters, errors, rollback, blobs and sessions', () =>
  withDatabases(async ({ direct, gateway }) => {
    const expected = await exercise(direct)
    assert.deepEqual(await exercise(d1works(gateway)), expected)
    await assert.rejects(d1works(gateway, { scopeId: 'a' }).prepare('SELECT 1').first(), { code: 'SCOPE_MISMATCH' })
  }))

test('missing and conflicting permissions never grant unrestricted database access', async () => {
  for (const [databaseVars, code] of [
    [{ D1WORKS_SCOPE: 'read-only' }, 'INVALID_CONFIG'],
    [{ D1WORKS_SCOPE: 'global', D1WORKS_READ_TABLES: '["documents"]' }, 'SCOPE_MISMATCH'],
    [{ D1WORKS_SCOPE: 'roles' }, 'INVALID_CONFIG'],
    [{ D1WORKS_SCOPE: 'global', D1WORKS_ROLES: '{}' }, 'INVALID_CONFIG'],
    [{ D1WORKS_SCOPE: 'read-only', D1WORKS_ROLES: '{}', D1WORKS_READ_TABLES: '["documents"]' }, 'INVALID_CONFIG'],
    [{ D1WORKS_SCOPE: 'roles', D1WORKS_ROLES: '{}', D1WORKS_READ_TABLES: '["documents"]' }, 'INVALID_CONFIG'],
  ]) {
    await withDatabases(async ({ gateway }) => {
      await assert.rejects(d1works(gateway).prepare('SELECT 1').first(), { code })
    }, { databaseVars })
  }
})

test('tenant scope cannot change or fall back to global, including in a batch', async () => {
  const sent = []
  const gateway = { fetch: async (_, init) => {
    sent.push(JSON.parse(init.body))
    return Response.json({ result: 1 }, { headers })
  } }
  for (const options of [undefined, null, {}, { tenant: undefined }, { tenant: '' }, { tenant: ' ' },
    { tenant: 'ab:c' }, { tenant: 'a'.repeat(129) }, { tenant: 1 }]) {
    assert.throws(() => d1works(gateway, options), /tenant/i)
  }
  const options = { tenant: 'a' }
  const db = d1works(gateway, options)
  options.tenant = 'b'
  const own = db.prepare('SELECT ?').bind(1)
  for (const other of [d1works(gateway), d1works(gateway, options), d1works(gateway, { tenant: 'a' }), db.withSession()]) {
    await assert.rejects(db.batch([own, other.prepare('SELECT 1')]), /another client/)
  }
  for (const value of [undefined, {}, 1n, NaN, Infinity, [256]]) {
    assert.throws(() => own.bind(value), /D1_TYPE_ERROR/)
  }
  await assert.rejects(db.exec('SELECT 1'), /tenant/)
  await assert.rejects(db.dump(), /unsupported/)
  assert.equal(sent.length, 0)
  await own.first()
  assert.equal(sent[0].tenant, 'a')
})

test('account scope stays fixed across sessions and cannot mix with tenants or other accounts', async () => {
  const sent = []
  const gateway = { fetch: async (_, init) => {
    sent.push(JSON.parse(init.body))
    return Response.json({ result: 1, bookmark: '001' }, { headers })
  } }
  for (const scopeId of [undefined, null, '', 'a:b', 'a b', 42, 'x'.repeat(129)]) {
    assert.throws(() => d1works(gateway, { scopeId }), /scope/)
  }
  assert.throws(() => d1works(gateway, { tenant: 'a', scopeId: 'a' }), /scope/)
  const options = { scopeId: 'a' }
  const db = d1works(gateway, options)
  options.scopeId = 'b'
  const session = db.withSession()
  await session.prepare('SELECT 1').first()
  const token = session.getBookmark()
  assert.ok(token)
  for (const other of [d1works(gateway), d1works(gateway, options), d1works(gateway, { tenant: 'scope' })]) {
    assert.throws(() => other.withSession(token), /bookmark/)
    await assert.rejects(db.batch([db.prepare('SELECT 1'), other.prepare('SELECT 1')]), /another client/)
  }
  await assert.rejects(db.exec('SELECT 1'), /scope/)
  await db.withSession(token).prepare('SELECT 1').first()
  assert.deepEqual(sent.map(({ scopeId, session }) => [scopeId, session]), [['a', 'first-unconstrained'], ['a', '001']])
})

test('bookmarks stay scoped, concurrent responses cannot regress them, failures never retry', async () => {
  const sent = []
  const pending = []
  const gateway = { fetch: (_, init) => {
    sent.push(JSON.parse(init.body))
    return new Promise(resolve => pending.push(resolve))
  } }
  const db = d1works(gateway, { tenant: 'a' })
  const session = db.withSession()
  const stmt = session.prepare('SELECT 1 AS n')
  const calls = [stmt.first('n'), stmt.first('n')]
  assert.equal(sent[0].session, 'first-unconstrained')
  pending[1](Response.json({ result: 1, bookmark: '002' }, { headers }))
  await calls[1]
  pending[0](Response.json({ result: 1, bookmark: '001' }, { headers }))
  await calls[0]
  const token = session.getBookmark()
  assert.ok(token)
  assert.throws(() => d1works(gateway, { tenant: 'b' }).withSession(token), /bookmark/)
  assert.throws(() => d1works(gateway).withSession(token), /bookmark/)
  assert.throws(() => db.withSession('002'), /bookmark/)
  const resumed = db.withSession(token)
  const failure = resumed.prepare('SELECT 1').run()
  assert.equal(sent[2].session, '002')
  pending[2](Response.json({ code: 'D1_ERROR', error: 'unavailable', cause: 'overloaded' }, { status: 503, headers }))
  await assert.rejects(failure, e => e.message === 'unavailable' && e.cause.message === 'overloaded')
  assert.equal(sent.length, 3)
  assert.equal(resumed.getBookmark(), token)
})

test('version mismatches fail on both sides of the service binding before a write can run', () =>
  withDatabases(async ({ gateway }) => {
    const db = d1works(gateway)
    await db.exec('CREATE TABLE untouched (id INTEGER PRIMARY KEY)')
    for (const version of [undefined, '2']) {
      const response = await gateway.fetch('https://gateway.internal/d1', {
        method: 'POST', headers: version ? { 'x-d1works-version': version } : {},
        body: JSON.stringify({ method: 'run', statements: [{ sql: 'INSERT INTO untouched VALUES (1)' }] }),
      })
      assert.equal(response.status, 400)
      assert.equal(response.headers.get('x-d1works-version'), '1')
      assert.equal((await response.json()).code, 'VERSION_MISMATCH')
    }
    assert.equal(await db.prepare('SELECT count(*) AS n FROM untouched').first('n'), 0)
    const old = d1works({ fetch: async () => Response.json({ result: 42 }) })
    await assert.rejects(old.prepare('SELECT 42').first(), { code: 'VERSION_MISMATCH' })
  }))
