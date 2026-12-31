import assert from 'node:assert/strict'
import { d1works } from 'd1works-gateway'
import { drizzle } from 'drizzle-orm/d1'

// Use one client per serial lane so concurrent operations never share counters.
export function client({ binding, gateway, tenant }) {
  let stats
  const counted = {
    fetch(...args) {
      stats.fetches++
      return gateway.fetch(...args)
    },
  }
  const db = binding ?? (tenant ? d1works(counted, { tenant }) : d1works(counted))
  async function record(promise, method) {
    stats.calls++
    const result = await promise
    if (method === 'raw') return result // D1 raw() exposes no metadata.
    const replies = method === 'batch' ? result : [result]
    stats.reads = stats.writes = stats.sqlMs = 0
    for (const { meta } of replies) {
      stats.reads += meta.rows_read
      stats.writes += meta.rows_written
      stats.sqlMs += meta.timings?.sql_duration_ms ?? meta.duration
      stats.sizeAfter = meta.size_after
    }
    return result
  }
  function wrap(stmt) {
    return {
      stmt,
      bind: (...args) => wrap(stmt.bind(...args)),
      all: () => record(stmt.all(), 'all'),
      raw: () => record(stmt.raw(), 'raw'),
      run: () => record(stmt.run(), 'run'),
    }
  }
  const raw = {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: (stmts) => record(db.batch(stmts.map((s) => s.stmt)), 'batch'),
  }
  const orm = drizzle(raw)
  return async (execute, expected) => {
    stats = { calls: 0, fetches: 0 }
    const start = performance.now()
    const value = await execute(raw, orm)
    stats.ms = performance.now() - start
    assert.deepEqual(value, expected)
    assert.equal(stats.calls, 1, 'Unexpected D1 round trips')
    assert.equal(stats.fetches, gateway ? 1 : 0, 'Unexpected gateway round trips')
    stats.bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength
    return stats
  }
}

export function summarize(path, workload, samples, elapsed) {
  const n = samples.length
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b)
  const pct = (p) => sorted[Math.ceil(p * n) - 1]
  const mean = (key) =>
    samples.every((s) => Number.isFinite(s[key]))
      ? samples.reduce((sum, s) => sum + s[key], 0) / n
      : null
  return {
    path,
    workload,
    n,
    errors: 0,
    p50: pct(0.5),
    p95: pct(0.95),
    p99: pct(0.99),
    rps: (1000 * n) / (elapsed ?? samples.reduce((sum, s) => sum + s.ms, 0)),
    calls: mean('calls'),
    fetches: mean('fetches'),
    registryLookups: mean('registryLookups'),
    workerMs: mean('workerMs'),
    bytes: mean('bytes'),
    sqlMs: mean('sqlMs'),
    reads: mean('reads'),
    writes: mean('writes'),
    cpuMs: null,
    sizeAfter: mean('sizeAfter'),
  }
}
