import { compute } from '../compute/kernels.mjs'
export default {
  async fetch(req, env) {
    if (req.headers.get('content-type') === 'application/octet-stream') {
      const bytes = await req.arrayBuffer()
      if (new URL(req.url).pathname === '/downsample')
        return Response.json(compute({ compute: 'downsample', values: new Uint16Array(bytes) }))
      return new Response(bytes)
    }
    const payload = await req.json()
    if (payload.compute) return Response.json(compute(payload))
    const { echo, key, statements } = payload
    if (echo !== undefined) return Response.json({ echo })
    if (key) return new Response((await env.KV.get(key)) ?? 'null')
    const queries = statements.map(({ sql, params }) => env.DB.prepare(sql).bind(...params))
    return Response.json(queries.length === 1 ? [await queries[0].all()] : await env.DB.batch(queries))
  },
}
