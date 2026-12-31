import { values, writes } from './compute/inputs.mjs'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { fixtures } from './workloads.mjs'
import { writeReport } from './report.mjs'

const remote = process.argv.includes('--remote')
const n = remote ? 240 : Number(process.env.ROWS || 1440)
const rounds = remote ? 6 : Number(process.env.ROUNDS || 30)
assert(Number.isSafeInteger(rounds) && rounds > 0)
const { setup, cases, report } = fixtures(n)
const samples = [],
  results = [],
  usage = { requests: 0, reads: 0, writes: 0, kv: 0 }
const label = remote ? 'remote' : 'local'
const filename = 'results/' + label + (remote || n === 1440 ? '' : '-' + n)
const mean = (a, key) => a.reduce((v, r) => v + r[key], 0) / a.length
const pct = (a, p) => a[Math.ceil(p * a.length) - 1].ms

async function benchmark(url, token) {
  async function call(route, payload, retry=0) {
    if (remote)
      assert(
        usage.requests < 990 && usage.reads < 240000 && usage.writes < 4100 && usage.kv < 99,
        'Cloud smoke budget exhausted',
      )
    usage.requests++
    if (route === 'publish') usage.kv++
    const binary = payload.binary
    const body = binary ?? JSON.stringify(payload)
    if (binary) route += '?op=' + (payload.compute ?? 'echo')
    const start = performance.now()
    const res = await fetch(url + '/' + route, {
      method: 'POST',
      body,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': binary ? 'application/octet-stream' : 'application/json',
      },
      redirect: 'error',
    })
    const text = await res.text()
    const ms = performance.now() - start
    if(remote && res.status===404 && !res.headers.has('server-timing') && retry<4){
      await new Promise(resolve=>setTimeout(resolve,2000))
      return call(route.split('?')[0],payload,retry+1)
    }
    if (!res.ok) throw Error(route + ' ' + res.status + ' ' + (text.match(/<title>(.*?)<\/title>/)?.[1]??text.slice(0, 200)))
    let data = binary && !payload.compute ? { echo: text } : JSON.parse(text)
    if (payload.compute) data = { output: data }
    const stats = {
      ms,
      bindingMs: Number(res.headers.get('server-timing')?.split('=')[1]),
      colo: res.headers.get('cf-ray')?.split('-')[1],
      reads: 0,
      writes: 0,
      bytes: Buffer.byteLength(text),
      sizeAfter: 0,
      sqlMs: 0,
    }
    if (Array.isArray(data))
      for (const { meta } of data) {
        assert(
          Number.isFinite(meta.rows_read) && Number.isFinite(meta.rows_written),
          'missing SQL counters',
        )
        stats.reads += meta.rows_read
        stats.writes += meta.rows_written
        stats.sqlMs += meta.timings?.sql_duration_ms ?? meta.duration ?? 0
        stats.sizeAfter = meta.size_after ?? 0
      }
    usage.reads += stats.reads
    usage.writes += stats.writes
    if (remote) assert(stats.sizeAfter < 10000000)
    return { stats, data }
  }
  for (const route of ['direct', 'object']) {
    const { stats } = await call(route, { statements: setup })
    console.log(route, 'setup', stats)
  }
  const rows = (await call('direct', { statements: [report] })).data[0].results
  const generation = crypto.randomUUID()
  await call('publish', { generation, rows })
  const cached = { generation, age: 3600000, statements: [report] }
  assert.deepEqual((await call('kv', cached)).data[0].results, rows)
  assert(!(await call('kv', { ...cached, age: -1 })).data[0].meta.hit)

  const main = ['direct', 'js', 'embedded', 'rust']
  const probes = {}
  for (const size of [0, 1024, 10240, 102400, 1048576])
    probes['echo' + size] = { echo: 'x'.repeat(size) }
  probes.binaryEcho = { binary: Buffer.alloc(1048576, 120) }
  probes.binaryDownsample = { binary: new Uint16Array(values), compute: 'downsample' }
  probes.reconcile = { compute: 'reconcile', writes }
  for (const compute of ['downsample', 'compress', 'percentiles']) probes[compute] = { compute, values }
  for (const [name, statements] of Object.entries(cases)) probes[name] = { statements }
  let binaryResult
  for (const [workload, body] of Object.entries(probes)) {
    const paths = !body.statements ? [...main] : [...main, 'object']
    if (workload === 'hourly') paths.push('materialized', 'serialized', 'kv', 'miss')
    if (workload === 'hourly') {
      await call('direct', {
        statements: [
          { sql: 'CREATE TABLE cached(id INTEGER PRIMARY KEY,payload TEXT)', params: [] },
          { sql: 'INSERT INTO cached VALUES(1,?)', params: [JSON.stringify(rows)] },
        ],
      })
    }
    const runs = remote && ['batch100', 'echo1048576', 'binaryEcho'].includes(workload) ? 1 : rounds
    let expected
    const groups = Object.fromEntries(paths.map((p) => [p, []]))
    for (let i = 0; i < runs + (remote ? 0 : 2); i++) {
      const order = [...paths]
      if (i)
        for (let j = order.length - 1; j > 0; j--) {
          const k = Math.floor(Math.random() * (j + 1))
          ;[order[j], order[k]] = [order[k], order[j]]
        }
      for (const path of order) {
        const route = ['materialized', 'serialized'].includes(path) ? 'rust' : path
        const payload =
          path === 'materialized'
            ? { statements: [report] }
            : path === 'serialized'
              ? { statements: [{ sql: 'SELECT payload FROM cached WHERE id=1', params: [] }] }
              : path === 'kv'
                ? cached
                : path === 'miss'
                  ? { ...cached, generation: crypto.randomUUID() }
                  : body
        const { data, stats } = await call(route, payload)
        if (path === 'kv' || path === 'miss')
          assert.equal(!!data[0].meta.hit, path === 'kv', 'Unexpected KV state')
        const value =
          path === 'serialized'
            ? [JSON.parse(data[0].results[0].payload)]
            : Array.isArray(data)
              ? data.map((r) => r.results)
              : data
        if (workload === 'binaryEcho') assert.equal(data.echo, 'x'.repeat(1048576))
        if (workload === 'binaryDownsample') binaryResult = value
        if (workload === 'downsample') assert.deepEqual(value, binaryResult)
        expected ??= value
        assert.deepEqual(value, expected, path + ' ' + workload)
        if (workload.startsWith('echo')) assert.deepEqual(data, body)
        const warmup = !remote && i < 2
        samples.push({ workload, path, i, warmup, ...stats })
        if (!warmup) groups[path].push(stats)
      }
    }
    for (const [path, a] of Object.entries(groups)) {
      a.sort((x, y) => x.ms - y.ms)
      const avg = (k) => mean(a, k)
      results.push({
        path,
        workload,
        n: a.length,
        p50: pct(a, 0.5),
        p95: pct(a, 0.95),
        p99: pct(a, 0.99),
        bindingMs: avg('bindingMs'),
        sqlMs: path === 'object' || !body.statements || path === 'kv' ? null : avg('sqlMs'),
        reads: avg('reads'),
        writes: avg('writes'),
        bytes: avg('bytes'),
        errors: 0,
        rps: 1000 / avg('ms'),
        cpuMs: null,
        sizeAfter: a.at(-1).sizeAfter,
      })
    }
    if(remote)writeFileSync(filename+'-progress.json',JSON.stringify({usage,results,samples}))
    console.log(workload, usage)
  }
}
try {
  if (remote) await (await import('./cloud.mjs')).withCloud(benchmark)
  else await (await import('./local.mjs')).withLocal(benchmark)
  writeReport(results, filename + '.html', label + ' · ' + n + ' rows · serial client latency')
  writeFileSync(filename + '.json', JSON.stringify({ n, usage, results, samples }, null, 0))
} finally {
  console.log('Usage', usage)
}
