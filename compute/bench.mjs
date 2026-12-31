import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const repetitions = 31
import { writes, values } from './inputs.mjs'
import { compute } from './kernels.mjs'
const js = Object.fromEntries(
  ['reconcile', 'downsample', 'percentiles', 'compress'].map((op) => [
    op,
    () => compute({ compute: op, writes, values }),
  ]),
)
const sql = {
  reconcile: `
    WITH edges(x) AS (SELECT a FROM edits UNION SELECT b FROM edits),
    winner AS MATERIALIZED (
      SELECT x, (SELECT id FROM edits WHERE a<=x AND b>x ORDER BY id DESC LIMIT 1) AS id
      FROM edges
    ),
    changes AS (SELECT x, id, lag(id) OVER (ORDER BY x) AS prev FROM winner),
    spans AS (SELECT x, lead(x) OVER (ORDER BY x) AS stop, id FROM changes WHERE id IS NOT prev)
    SELECT x, stop, id FROM spans WHERE id IS NOT NULL ORDER BY x`,
  downsample: 'SELECT min(v), max(v) FROM samples GROUP BY i/64 ORDER BY i/64',
  percentiles: `
    WITH bins AS (SELECT v/16 AS bin, count(*) AS n FROM samples GROUP BY v/16),
    ranks AS (SELECT bin, sum(n) OVER (ORDER BY bin) AS rank, sum(n) OVER () AS total FROM bins),
    ps(p) AS (VALUES(50),(95),(99))
    SELECT p, min(bin)*16+15 FROM ps JOIN ranks ON rank*100 >= p*total GROUP BY p ORDER BY p`,
  compress: `
    WITH neighbors AS (SELECT i, v, lag(v) OVER (ORDER BY i) AS prev FROM samples)
    SELECT v, lead(i,1,(SELECT count(*) FROM samples)) OVER (ORDER BY i)-i
    FROM neighbors WHERE v IS NOT prev ORDER BY i`,
}

function native() {
  const dir = mkdtempSync(join(tmpdir(), 'd1works-compute-'))
  const exe = join(dir, 'native')
  try {
    execFileSync('rustc', ['-O', 'native.rs', '-o', exe], { cwd: import.meta.dirname })
    const input = [repetitions, writes.length, ...writes.flat(), ...values].join(' ')
    return execFileSync(exe, { input, encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function stats(ns) {
  ns.sort((a, b) => a - b)
  const us = (p) => +(ns[Math.ceil(ns.length * p) - 1] / 1000).toFixed(2)
  return { p50_us: us(0.5), p95_us: us(0.95) }
}

function measure(fn, expected) {
  assert.deepEqual(fn(), expected)
  for (let i = 0; i < 5; i++) fn()
  const ns = []
  for (let i = 0; i < repetitions; i++) {
    const start = process.hrtime.bigint()
    const rows = fn()
    ns.push(Number(process.hrtime.bigint() - start))
    assert.equal(rows.length, expected.length)
  }
  return stats(ns)
}

const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE edits(id INTEGER PRIMARY KEY,a INTEGER,b INTEGER); CREATE TABLE samples(i INTEGER PRIMARY KEY,v INTEGER); BEGIN',
)
const edit = db.prepare('INSERT INTO edits VALUES(?,?,?)')
const insert = db.prepare('INSERT INTO samples VALUES(?,?)')
writes.forEach(([a, b], id) => edit.run(id, a, b))
values.forEach((v, i) => insert.run(i, v))
db.exec('COMMIT')
const sorted = [...values].sort((a, b) => a - b)
for (const [p, estimate] of js.percentiles()) {
  const actual = sorted[Math.ceil((p * values.length) / 100) - 1]
  assert.ok(actual <= estimate && estimate - actual < 16)
}
assert.deepEqual(
  js.compress().flatMap(([v, count]) => Array(count).fill(v)),
  values,
)
const results = {}
for (const { name, ns, rows } of native()) {
  const statement = db.prepare(sql[name])
  statement.setReturnArrays(true)
  results[name] = {
    rows: rows.length,
    rust: stats(ns),
    js: measure(js[name], rows),
    sqlite: measure(() => statement.all(), rows),
  }
}
assert.deepEqual(Object.keys(results), Object.keys(js))
const sqlite = db.prepare('SELECT sqlite_version() AS version').get().version
db.close()
console.log(
  JSON.stringify(
    {
      node: process.version,
      sqlite,
      rust: execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(),
      repetitions,
      intervals: writes.length,
      samples: values.length,
      results,
    },
    null,
    2,
  ),
)
