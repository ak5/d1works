import { DurableObject } from 'cloudflare:workers'

export class Store extends DurableObject {
  async fetch(request) {
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const { storage } = this.ctx
    try {
      const { statements } = await request.json()
      const batch = storage.transactionSync(() =>
        statements.map(({ sql, params = [] }) => {
          const cursor = storage.sql.exec(sql, ...params)
          const results = cursor.toArray()
          return {
            results,
            meta: {
              rows_read: cursor.rowsRead,
              rows_written: cursor.rowsWritten,
              size_after: storage.sql.databaseSize,
            },
          }
        }),
      )
      return Response.json(batch)
    } catch (error) {
      return Response.json({ error: error.message }, { status: 400 })
    }
  }
}

// Private benchmark binding only. The caller controls the SQL.
export default {
  fetch(request, env) {
    return env.STORE.get(env.STORE.idFromName('bench')).fetch(request)
  },
}
