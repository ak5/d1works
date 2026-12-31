import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { remoteBindings } from './remote-bindings.mjs'
import { summarize } from './measure.mjs'

// Tail only the Worker that calls D1, in a separate pass so logging cannot affect the latency test.
async function cpuTimes(caller, path, workload, { name, wrangler, cwd, env }) {
  const suffix = { direct: 'caller', roles: 'gateway', scoped: 'gateway', reader: 'reader', rpc: 'rpc' }[path]
  const worker = name + '-' + suffix
  const tail = spawn(wrangler, ['tail', worker, '--format', 'json'], {
    cwd, env, timeout: 45_000, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const done = once(tail, 'close')
  const times = []
  let json = ''
  createInterface({ input: tail.stdout }).on('line', line => {
    if (line.startsWith('{')) json = ''
    json += line
    if (line !== '}' && !line.startsWith('{"')) return
    try {
      const { scriptName, cpuTime, outcome } = JSON.parse(json)
      if (scriptName === worker && outcome === 'ok' && Number.isFinite(cpuTime)) times.push(cpuTime)
    } catch { console.warn('Discarded an incomplete tail event') }
  })
  try {
    // Allow time for the log stream to attach and flush. Keep a cap if no events arrive.
    for (let i = 0; i < 36 && times.length < 16 && tail.exitCode === null && !tail.signalCode; i++) {
      await delay(times.length ? 120 : 750)
      const response = await caller.fetch('https://bench.internal/' + path + '/' + workload)
      assert.ok(response.ok)
      const { samples } = await response.json()
      assert.equal(samples.length, 1)
      assert.equal(samples[0].path, path)
      assert.equal(samples[0].workload, workload)
    }
  } finally {
    tail.kill()
    await done
  }
  console.log(path, workload, Math.min(16, times.length), 'CPU samples')
  return times.slice(0, 16)
}

export async function measureRoles(configPath, wasmBytes, deployment) {
  const rounds = 50, warmups = 5
  const paths = ['direct', 'rpc', 'reader', 'roles', 'scoped']
  const workloads = ['point', 'batch8', 'aggregate']
  const samples = [], results = [], cpu = [], controls = []
  const proxy = await remoteBindings(configPath)
  try {
    for (let round = 0; round < warmups + rounds; round++) {
      const response = await proxy.env.CALLER.fetch('https://bench.internal/?round=' + round)
      assert.ok(response.ok, 'Benchmark caller returned HTTP ' + response.status)
      const data = await response.json()
      assert.equal(data.samples.length, paths.length * workloads.length)
      assert.equal(data.controls.length, paths.length - 1)
      if (round >= warmups) controls.push(...data.controls)
      for (const { path, workload, ms, services, result } of data.samples) {
        assert.equal(services, path === 'direct' ? 0 : 1)
        assert.equal(result.length, workload === 'batch8' ? 8 : 1)
        assert.ok(Number.isFinite(ms) && ms >= 0)
        let sqlMs = 0, reads = 0, writes = 0
        for (const [index, { results, meta }] of result.entries()) {
          assert.deepEqual(results, workload === 'aggregate' ? [{ n: 64, cents: 135424 }] : [{
            id: 10000 + index * 64, amount_cents: 100 + index * 64, status: 'open', paid_at: null,
          }])
          reads += meta.rows_read
          writes += meta.rows_written
          sqlMs += meta.timings?.sql_duration_ms ?? meta.duration
        }
        assert.ok(Number.isFinite(reads) && reads > 0)
        if (workload !== 'aggregate') assert.equal(reads, result.length)
        assert.equal(writes, 0)
        if (round >= warmups) samples.push({ path, workload, ms, services, reads, writes, sqlMs,
          caller: data.colo, database: result[0].meta.served_by_colo })
      }
    }
    for (const workload of workloads) {
      const rows = samples.filter(s => s.workload === workload).map(s => s.reads)
      assert.equal(new Set(rows).size, 1, 'Investigate inconsistent rows read for ' + workload)
      for (const path of paths) {
        const group = samples.filter(s => s.path === path && s.workload === workload)
        assert.equal(group.length, rounds)
        const { p50, p95, reads, writes, sqlMs } = summarize(path, workload, group)
        const times = await cpuTimes(proxy.env.CALLER, path, workload, deployment)
        cpu.push({ workload, path, times })
        const cpuMs = times.length ? times.reduce((sum, ms) => sum + ms, 0) / times.length : null
        results.push({ workload, path, p50, p95, reads, writes, services: group[0].services, sqlMs, cpuMs, cpuN: times.length })
      }
    }
  } finally {
    await proxy.dispose()
  }
  console.table(results)
  mkdirSync('results', { recursive: true })
  writeFileSync('results/scopes-remote.json', JSON.stringify({ rounds, warmups, wasmBytes, results, cpu, controls, samples }) + '\n')
}
