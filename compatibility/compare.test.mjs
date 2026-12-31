import assert from 'node:assert/strict'
import test from 'node:test'
import { timedRequest } from './compare.mjs'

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
