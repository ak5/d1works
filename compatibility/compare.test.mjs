import assert from 'node:assert/strict'
import test from 'node:test'
import { timedRequest } from './compare.mjs'
import { remoteBindings } from './remote-bindings.mjs'

test('a direct fixture needs no probe, a benchmark probes only its readiness URL', async () => {
  const direct = { env: { DB: {} } }
  assert.equal(await remoteBindings('direct.json', () => direct), direct)
  const requests = []
  const caller = { env: { CALLER: { fetch(url) {
    requests.push(url)
    return new Response(null, { status: 204 })
  } } } }
  assert.equal(await remoteBindings('bench.json', () => caller), caller)
  assert.deepEqual(requests, ['https://bench.internal/ready'])
})

test('a missing Worker gets a new remote binding before SQL, other HTTP 500s stop', async () => {
  let opened = 0, disposed = 0
  function session(response) {
    opened++
    return {
      env: { GATEWAY: { fetch(url, init) {
        assert.equal(url, 'https://gateway.internal/d1')
        assert.deepEqual(init, { headers: { 'x-d1works-version': '1' } })
        return response
      } } },
      dispose: async () => { disposed++ },
    }
  }
  const proxy = await remoteBindings('test.json', () => session(opened
    ? Response.json({ code: 'INVALID_REQUEST' }, { status: 405, headers: { 'x-d1works-version': '1' } })
    : new Response('Worker not found.', { status: 500 })))
  assert.equal(opened, 2)
  assert.equal(disposed, 1)
  await proxy.dispose()
  for (const response of [
    new Response('Internal server error', { status: 500 }),
    new Response('Worker not found.', { status: 500, headers: { 'x-d1works-version': '1' } }),
  ]) {
    await assert.rejects(remoteBindings('test.json', () => session(response)), /HTTP 500/)
  }
  assert.equal(opened, 4)
  assert.equal(disposed, 4)
})

test('only a workers.dev rollout page can retry a smoke operation', async () => {
  for (const status of [400, 404, 429, 500, 503]) {
    let calls = 0
    const { response } = await timedRequest(async () => {
      calls++
      return Response.json({ error: 'D1 failed' }, { status })
    }, 'https://app.local/measure', {})
    assert.equal(response.status, status)
    assert.equal(calls, 1)
  }
  let attempts = 0
  await assert.rejects(timedRequest(async () => {
    attempts++
    throw Error('lost response')
  }, 'https://app.local/measure', {}), /lost response/)
  assert.equal(attempts, 1)
  const { response } = await timedRequest(async () => ++attempts === 2
    ? new Response('<title>Page not found</title> workers.cloudflare', { status: 404, headers: { 'content-type': 'text/html' } })
    : Response.json({ ok: true }), 'https://app.local/measure', {})
  assert.equal(attempts, 3)
  assert.equal(response.ok, true)
})
