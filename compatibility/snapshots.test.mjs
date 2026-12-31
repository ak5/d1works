import assert from 'node:assert/strict'
import test from 'node:test'
import { snapshots } from 'd1works'
import { withDatabases } from './fixture.mjs'

test('KV generations isolate tenants, views and updates and expire logically', () =>
  withDatabases(async ({ kv }) => {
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
  }))
