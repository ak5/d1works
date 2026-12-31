import js from './js.mjs'
import wasm from '../gateway/rust/bench-build/index.js'

export default {
  async fetch(req, env, ctx) {
    if (!env.TOKEN || req.headers.get('authorization') !== 'Bearer ' + env.TOKEN)
      return new Response(null, { status: 403 })
    const start = performance.now()
    const response = await dispatch(req, env, ctx)
    const timed = new Response(response.body, response)
    timed.headers.set('Server-Timing', 'binding;dur=' + (performance.now() - start))
    return timed
  },
}
async function dispatch(req, env, ctx) {
  const path = new URL(req.url).pathname.slice(1)
  if (path === 'ready') return new Response('ok')
  const type = req.headers.get('content-type')
  const body = type === 'application/octet-stream' ? await req.arrayBuffer() : await req.text()
  const request = (data) =>
    new Request('https://bench.internal/' + new URL(req.url).searchParams.get('op'), {
      method: 'POST',
      body: data,
      headers: { 'content-type': type },
    })
  if (path === 'publish') {
    const { generation, rows } = JSON.parse(body)
    await env.KV.put('view:' + generation, JSON.stringify({ generation, rows, created: Date.now() }))
    return Response.json(true)
  }
  if (path === 'kv' || path === 'miss') {
    const { generation, age, statements } = JSON.parse(body)
    const res = await env.RUST.fetch(request(JSON.stringify({ key: 'view:' + generation })))
    if (!res.ok) return res
    const hit = await res.json()
    if (hit?.generation === generation && Date.now() - hit.created <= age)
      return Response.json([{ results: hit.rows, meta: { hit: true, rows_read: 0, rows_written: 0 } }])
    return env.RUST.fetch(request(JSON.stringify({ statements })))
  }
  const inner = request(body)
  if (path === 'direct') return js.fetch(inner, env)
  if (path === 'embedded') return new wasm(ctx, env).fetch(inner)
  return { js: env.JS, rust: env.RUST, object: env.OBJECT }[path].fetch(inner)
}
