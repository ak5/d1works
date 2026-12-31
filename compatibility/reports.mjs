import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { writeReport } from '../report.mjs'

for (const name of ['drizzle', 'sharding', 'drizzle-remote']) {
  const file = 'results/' + name
  if (name !== 'drizzle-remote' && !existsSync(file + '.json')) continue
  const data = JSON.parse(readFileSync(file + '.json'))
  const { results, rows, samples, concurrency } = data
  const remote = name === 'drizzle-remote'
  assert.equal(samples.length, results.reduce((n,r) => n+r.n, 0))
  for (const result of results) {
    assert.equal(result.errors, 0)
    assert.equal(result.calls, 1)
    assert.ok(Number.isFinite(result.workerMs) && result.p50 <= result.p95 && result.p95 <= result.p99)
  }
  if (name !== 'sharding') {
    for (const r of results.filter(r => r.path === 'on shard raw')) {
      for (const path of ['tenant raw', 'registry raw']) {
        const scoped = results.find(s => s.path === path && s.workload === r.workload)
        assert.deepEqual([scoped.reads,scoped.writes],[r.reads,r.writes])
      }
    }
  }
  const label = remote ? 'Cloudflare · Drizzle and raw · 64 rows per tenant'
    : `Local ${name} · ${rows} documents per tenant · concurrency ${concurrency}`
  writeReport(results, file + '.html', label, remote ? data.smoke.setup.registryReads : data.registryReads)
}
