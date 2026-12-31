// Private latency control. Both the query and its bindings are fixed synthetic data.
export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname !== '/point') return new Response('Not found', { status: 404 })
    const start = performance.now()
    const result = await env.SHARD_001.prepare('SELECT title FROM documents WHERE tenant_id=? AND id=?')
      .bind('t1', 1).all()
    return Response.json({ title: result.results[0].title, reads: result.meta.rows_read,
      ms: performance.now() - start, colo: req.cf?.colo })
  },
}
