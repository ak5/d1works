import { summarize } from './measure.mjs'
import { setTimeout as sleep } from 'node:timers/promises'

export async function timedRequest(request, url, init) {
  for (let attempt = 0; ; attempt++) {
    const start = performance.now()
    const response = await request(url, init)
    if (response.status !== 404 || attempt >= 4 || !response.headers.get('content-type')?.includes('text/html'))
      return { response, start }
    const body = await response.text()
    if (!body.includes('<title>Page not found</title>') || !body.includes('workers.cloudflare'))
      throw Error('Unexpected benchmark 404')
    // A workers.dev rollout page is generated before our handler can run.
    await sleep(800)
  }
}

export async function sample(request, url, token, job) {
  const init = {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(job), redirect: 'error', signal: AbortSignal.timeout(15000),
  }
  const { response, start } = await timedRequest(request, url + '/measure', init)
  if (!response.ok) throw Error('Worker benchmark failed ' + response.status + ' ' + (await response.text()).slice(0, 500))
  const { ms: workerMs, ...stats } = await response.json()
  return { ...stats, workerMs, ms: performance.now() - start }
}

export async function compare(request, url, token, rows, rounds) {
  const results = [], samples = []
  const paths = ['direct','gateway','on shard','tenant','registry'].flatMap(route =>
    [false,true].map(typed => ({ route, typed, path: route + (typed ? ' Drizzle' : ' raw') })))
  for (const workload of ['point','page','join','batch8','update']) {
    const start = samples.length
    for (let i = 0; i < rounds + 2; i++) {
      for (let j = 0; j < paths.length; j++) {
        const { route, typed, path } = paths[(i + j) % paths.length]
        const stats = await sample(request, url, token, {
          workload, route, typed, index: 1, name: 't1', revision: 'edited-' + i + '-' + j, rows,
        })
        if (i >= 2) samples.push({ path, workload, ...stats })
      }
    }
    for (const { path } of paths)
      results.push(summarize(path, workload, samples.slice(start).filter(s => s.path === path)))
  }
  return { rows, rounds, results, samples }
}
