import { d1works } from 'd1works-gateway'
import InvoiceReader, { account, invoices } from './role-rpc.js'

type Env = { direct: D1Database, rpc: Service<InvoiceReader>, reader: Fetcher, roles: Fetcher, scoped: Fetcher }
const services = ['rpc', 'reader', 'roles', 'scoped'] as const
const paths = ['direct', ...services] as const

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    if (url.pathname === '/ready') return new Response(null, { status: 204 })
    const round = Number(url.searchParams.get('round'))
    const samples = []
    for (const workload of ['point', 'batch8', 'aggregate'] as const) {
      for (let i = 0; i < paths.length; i++) {
        const path = paths[(round + i) % paths.length]
        if (url.pathname !== '/' && url.pathname !== '/' + path + '/' + workload) continue
        let calls = 0
        let db = env.direct
        if (path !== 'direct' && path !== 'rpc') {
          const binding: Pick<Fetcher, 'fetch'> = {
            fetch(input, init) {
              calls++
              return env[path].fetch(input, init)
            },
          }
          db = path === 'scoped' ? d1works(binding, { scopeId: account }) : d1works(binding)
        }
        const start = performance.now()
        const result = path === 'rpc' ? await env.rpc.read(workload) : await invoices(db, workload, path === 'scoped')
        const ms = performance.now() - start
        if (path === 'rpc') calls++
        samples.push({ path, workload, ms, services: calls, result })
      }
    }
    const controls = []
    if (url.pathname === '/') {
      // The packaged Gateway returns 404 before parsing SQL or opening D1.
      for (let i = 0; i < services.length; i++) {
        const path = services[(round + i) % services.length]
        const start = performance.now()
        if (path === 'rpc') {
          if (!await env.rpc.ping()) throw Error('RPC control failed')
        } else {
          const response = await env[path].fetch('https://gateway.internal/ping')
          if (response.status !== 404 || await response.text() !== 'Not found') throw Error('Gateway control failed')
        }
        controls.push({ path, ms: performance.now() - start })
      }
    }
    return Response.json({ colo: request.cf?.colo, samples, controls })
  },
} satisfies ExportedHandler<Env>
