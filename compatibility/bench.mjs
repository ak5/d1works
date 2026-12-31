import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { writeReport } from '../report.mjs'
import { openDatabases } from './fixture.mjs'
import { registryControl, seed } from './benchmark-worker.mjs'
import { compare, sample } from './compare.mjs'
import { summarize } from './measure.mjs'

const sharding = process.argv.includes('--sharding')
const rows = Number(process.env.ROWS ?? 128)
const rounds = Number(process.env.ROUNDS ?? 12)
const counts = sharding ? (process.env.SHARDS ?? '1,2,5').split(',').map(Number) : [1]
const concurrency = sharding ? Number(process.env.CONCURRENCY ?? 4) : 1
assert(Number.isSafeInteger(rows) && rows >= 32 && rows <= 10000, 'ROWS must be 32..10000')
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 10000, 'ROUNDS must be 1..10000')
assert(
  counts.every((n) => Number.isInteger(n) && n >= 1 && n <= 100),
  'SHARDS must be 1..100',
)
assert(Number.isInteger(concurrency) && concurrency >= (sharding ? 2 : 1) && concurrency <= 16)
const maxShards = Math.max(2, ...counts)
const results = []
const samples = []
const shard = (n) => 'SHARD_' + String(n).padStart(3, '0')
async function drizzleBench({ direct, admin, request }) {
  await seed(direct, 't1', false, rows)
  await seed(admin('DB'), 't1', false, rows)
  const local = admin(shard(1))
  await seed(local, 't1', true, rows)
  await seed(local, 'a', true, rows)
  const run = await compare(request, 'https://app.local', 'local', rows, rounds)
  results.push(...run.results)
  samples.push(...run.samples)
  const other = await local
    .prepare('SELECT title FROM documents WHERE tenant_id=? AND id=?')
    .bind('a', rows)
    .first()
  assert.equal(other.title, 'a-' + rows)
}

async function scaling({ admin, request }) {
  const tenants = new Map([
    ['a', 1],
    ['b', 1],
    ['c', 2],
  ])
  for (let i = 1; i <= Math.max(...counts); i++) tenants.set('t' + i, i)
  for (const [name, index] of tenants) await seed(admin(shard(index)), name, true, rows)
  const total = Math.max(rounds, concurrency, 10 * Math.max(...counts))
  async function scenario(workload, route, assign) {
    // Materialize the deterministic work schedule before the timed interval.
    const lanes = Array.from({ length: concurrency }, () => [])
    const jobs = new Map()
    for (let i = 0; i < total; i++) {
      const [name, kind] = assign(i)
      const lane = i % concurrency
      const index = tenants.get(name)
      const job = { name, index, route, workload: kind, rows, typed: false }
      jobs.set(name + '-' + kind, job)
      lanes[lane].push(job)
    }
    const run = job => sample(request, 'https://app.local', 'local', job)
    for (const job of jobs.values()) await run(job)
    const start = performance.now()
    const data = await Promise.all(
      lanes.map(async (lane) => {
        const timed = []
        for (const job of lane)
          timed.push({
            path: route,
            workload,
            tenant: job.name,
            kind: job.workload,
            shard: job.index,
            ...(await run(job)),
          })
        return timed
      }),
    )
    const elapsed = performance.now() - start
    const timed = data.flat()
    samples.push(...timed)
    for (const kind of new Set(timed.map((s) => s.kind))) {
      const subset = timed.filter((s) => s.kind === kind)
      results.push(summarize(route, workload + ' ' + kind, subset, elapsed))
    }
  }
  for (const count of counts) {
    for (const route of ['on shard', 'tenant']) {
      await scenario(count + ' balanced', route, (i) => ['t' + (1 + (i % count)), 'point'])
      if (count > 1)
        await scenario(count + ' skewed', route, (i) => [
          i % 10 === 9 ? 't' + (2 + (Math.floor(i / 10) % (count - 1))) : 't1',
          'point',
        ])
    }
  }
  for (const [label, neighbor] of [
    ['shared', 'b'],
    ['split', 'c'],
  ])
    for (const route of ['on shard', 'tenant'])
      await scenario(label, route, (i) =>
        i % concurrency === 0 ? [neighbor, 'noise'] : ['a', 'point'],
      )
}

const dbs = await openDatabases({ shards: maxShards, benchmark: true })
let registryReads
try {
  if (!sharding) registryReads = await registryControl(dbs.admin('DB'))
  await (sharding ? scaling : drizzleBench)(dbs)
} finally {
  await dbs.dispose()
}
const name = sharding ? 'sharding' : 'drizzle'
const filename = 'results/' + name
writeFileSync(
  filename + '.json',
  JSON.stringify({ rows, rounds, counts, concurrency, registryReads, results, samples }),
)
writeReport(
  results,
  filename + '.html',
  `Local ${name} · ${rows} documents per tenant · concurrency ${concurrency}`,
  registryReads,
)
console.table(
  results.map(({ path, workload, n, p50, p95, rps, calls, fetches, reads, writes }) => ({
    path,
    workload,
    n,
    p50: p50.toFixed(3),
    p95: p95.toFixed(3),
    rps: Math.round(rps),
    calls,
    fetches,
    reads,
    writes,
  })),
)
