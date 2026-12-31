import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { fixtures } from './workloads.mjs'
for (const n of [240, 1440, 86400, 1000000]) {
  test('SQLite rollup, corrections and rollback ' + n, () => {
    const db = new DatabaseSync(':memory:')
    try {
      const { cases, report, setup } = fixtures(n)
      const run = ({ sql, params }) => db.prepare(sql).all(...params)
      setup.forEach(run)
      const verify = () => assert.deepEqual(run(report), run(cases.hourly[0]))
      verify()
      const initial = run(report)
      db.exec('BEGIN')
      run(cases.correction[0])
      verify()
      assert.notDeepEqual(run(report), initial)
      db.exec('ROLLBACK')
      assert.deepEqual(run(report), initial)
      for (const queries of Object.values(cases)) assert.deepEqual(queries.map(run), queries.map(run))
      verify()
    } finally {
      db.close()
    }
  })
}

test('local Worker authentication, atomic Rust batch, KV fallback', async () => {
  const { withLocal } = await import('./local.mjs')
  await withLocal(async (url, token) => {
    assert.equal((await fetch(url + '/ready')).status, 403)
    const send = (path, payload) =>
      fetch(url + '/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
      })
    const { setup, report } = fixtures(240)
    assert.ok((await send('rust', { statements: setup })).ok)
    const read = async () => (await (await send('rust', { statements: [report] })).json())[0].results
    const rows = await read()
    const fail = await send('rust', {
      statements: [
        { sql: 'UPDATE readings SET value=0 WHERE seq=1', params: [] },
        { sql: 'INSERT INTO devices VALUES (1, ?)', params: ['duplicate'] },
      ],
    })
    assert.equal(fail.ok, false)
    await fail.text()
    assert.deepEqual(await read(), rows)
    const cache = { generation: 'v1', statements: [report], age: 60000 }
    const query = async (extra) => (await (await send('kv', { ...cache, ...extra })).json())[0]
    assert.deepEqual((await query()).results, rows)
    assert.ok((await send('publish', { generation: 'v1', rows })).ok)
    assert.equal((await query()).meta.hit, true)
    assert.equal((await query({ age: -1 })).meta.rows_read, 1)
  })
})
