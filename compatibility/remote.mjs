import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { extensionDDL } from './extension-schema.mjs'
import { withCloud } from '../cloud.mjs'
import { writeReport } from '../report.mjs'
import { withDatabases } from './fixture.mjs'
import { compare, timedRequest } from './compare.mjs'

const remote = process.argv.includes('--remote')
const rounds = remote ? 10 : 1

async function run(request, url, token) {
  let calls = 0
  const send = (url, init) => {
    assert(++calls <= 650, 'Smoke request budget exhausted')
    return request(url, init)
  }
  const post = async path => {
    const { response: res } = await timedRequest(send, url + '/' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: '{}',
      redirect: 'error', signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) throw Error(path + ' ' + res.status + ' ' + (await res.text()).slice(0, 500))
    return res.json()
  }
  assert.equal((await timedRequest(send, url + '/measure', { method: 'POST' })).response.status, 403)
  assert.equal((await post('direct')).echo, 'ready')
  const setup = await post('setup')
  const smoke = { setup, checks: await post('verify'), extensions: await post('extensions') }
  console.log(smoke)
  const data = await compare(send, url, token, setup.rows, rounds)
  for (const control of data.results.filter(r => r.path === 'on shard raw')) {
    const tenant = data.results.find(r => r.path === 'tenant raw' && r.workload === control.workload)
    assert.deepEqual([tenant.reads, tenant.writes], [control.reads, control.writes], control.workload)
  }
  for (const kind of ['raw', 'Drizzle']) {
    const point = path => data.results.find(r => r.workload === 'point' && r.path === path + ' ' + kind)
    const delta = point('tenant').p50 - point('on shard').p50
    console.log(kind, 'median overhead (ms)', delta.toFixed(2))
    if (remote && delta > 5) console.warn('Investigate point latency before release')
  }
  const probes = []
  for (let i = 0; i < rounds; i++) probes.push(...await post('probe'))
  const finish = await post('finish')
  const rolloutRetries = calls - (6 + rounds + 50 * (rounds + 2))
  console.log({ finish, calls, rolloutRetries })
  if (remote) {
    writeFileSync('results/drizzle-remote.json', JSON.stringify({ ...data, smoke, finish, calls, rolloutRetries, probes }))
    writeReport(data.results, 'results/drizzle-remote.html', 'Cloudflare · Drizzle and raw · 64 rows per tenant', setup.registryReads)
  }
}
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const gatewayArchive = resolve('.wrangler/gateway/d1works-gateway-' + read('gateway/package.json').version + '.tgz')
const coreArchive = resolve('.wrangler/core/d1works-' + read('package.json').version + '.tgz')
const scratch = mkdtempSync(join(tmpdir(), 'd1works-packed-'))
try {
  // Use the same archived CLI, Wasm, migrations and runtime modules locally and on Cloudflare.
  const modules = join(scratch, 'node_modules')
  const pkg = join(modules, 'd1works-gateway')
  for (const [archive, dir] of [[gatewayArchive, pkg], [coreArchive, join(modules, 'd1works')]]) {
    mkdirSync(dir, { recursive: true })
    execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', dir])
  }
  cpSync('examples/prompts', join(scratch, 'examples/prompts'), { recursive: true })
  cpSync(join(pkg, 'cli'), join(scratch, 'gateway/cli'), { recursive: true })
  cpSync(join(pkg, 'dist/cli'), join(scratch, 'cli'), { recursive: true })
  const source = join(scratch, 'compatibility')
  mkdirSync(source)
  for (const file of ['remote-worker.mjs', 'extension-schema.mjs', 'measure.mjs', 'benchmark-worker.mjs'])
    copyFileSync(join(import.meta.dirname, file), join(source, file))
  const client = join(scratch, 'client.mjs')
  await build({ entryPoints: [join(source, 'remote-worker.mjs')], outfile: client, bundle: true,
    loader: { '.sql': 'text' }, format: 'esm', external: ['node:*', 'cloudflare:*'],
    nodePaths: [resolve('node_modules')], target: 'es2022' })
  const migrations = join(scratch, 'migrations')
  mkdirSync(migrations)
  const ddl = ['gateway/cli/schema.sql', 'examples/prompts/migrations/0001_prompts.sql']
    .map(file => readFileSync(join(scratch, file), 'utf8'))
  writeFileSync(join(migrations, '0001.sql'), [...ddl, extensionDDL.join(';\n') + ';'].join('\n'))
  function prepare(cwd, prefix, databases) {
    const { DB, CATALOG, ...shards } = Object.fromEntries(databases.map(d => [d.binding, d.database_id]))
    const tenants = { t1: 'SHARD_001', a: 'SHARD_001', b: 'SHARD_001', c: 'SHARD_002' }
    const generate = (name, route, global = false) => {
      const project = join(cwd, 'd1works.json')
      writeFileSync(project, JSON.stringify({ name, migrations, shards, ...route }))
      const args = [join(pkg, 'cli/index.mjs'), 'generate', ...(global ? ['--global'] : [])]
      const { config } = JSON.parse(execFileSync(process.execPath, args, { cwd, env: {}, encoding: 'utf8' }))
      const settings = read(config)
      assert.equal(settings.workers_dev, false)
      assert.equal(settings.preview_urls, false)
      settings.main = resolve(cwd, '.d1works', settings.main)
      return settings
    }
    return {
      client,
      gateway: generate(prefix + '-gateway', { tenants }),
      registry: generate(prefix + '-registry', { registry: CATALOG }),
      global: generate(prefix, { tenants, global: DB }, true),
    }
  }
  if (remote) {
    await withCloud((url, token) => run(fetch, url, token), prepare)
  } else {
    const databases = ['DB', 'CATALOG', 'SHARD_001', 'SHARD_002'].map(binding => ({ binding, database_id: crypto.randomUUID() }))
    const packaged = prepare(scratch, 'local', databases)
    await withDatabases(({ request }) => run(request, 'https://app.local', 'local'), { benchmark: true, packaged })
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
