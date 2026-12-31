import assert from 'node:assert/strict'
import test from 'node:test'
import { snapshots } from 'd1works'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

test('KV generations isolate tenants, views and updates and expire logically', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, kvPersist: false, modules: true, script: 'export default {}',
    compatibilityDate: '2026-10-23', kvNamespaces: { kv: 'snapshots' },
  }))
  t.after(() => mf.dispose())
  const { kv } = await mf.getBindings()
  const open = (tenant, view) => snapshots(kv, { tenant, view })
  const reports = open('a', 'hourly')
  const first = await reports.publish([{ hour: 1, count: 2 }], 120)
  const latest = await reports.publish([{ hour: 1, count: 5 }], 120)
  assert.notEqual(first, latest)
  assert.deepEqual(await reports.read(first, 60000), [{ hour: 1, count: 2 }])
  assert.deepEqual(await reports.read(latest, 60000), [{ hour: 1, count: 5 }])
  assert.equal(await open('b', 'hourly').read(latest, 1000), null)
  assert.equal(await open('a', 'daily').read(latest, 1000), null)
  await kv.put('d1works/a/hourly/old', JSON.stringify({ created: Date.now()-10000, value: [1] }))
  assert.equal(await reports.read('old', 100), null)
  await assert.rejects(reports.publish({}, 10), /TTL/)
  await assert.rejects(reports.read('../b/other', 1), /identifier/)
  assert.throws(() => open(undefined, 'hourly'), /identifier/)
})
