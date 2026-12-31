import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const wrangler = join(import.meta.dirname, 'node_modules/.bin/wrangler')
const entries = {
  js: 'workers/js.mjs',
  rust: 'gateway/rust/bench-build/index.js',
  object: 'workers/object.mjs',
  client: 'workers/client.mjs',
}

export async function withCloud(run, compatibility) {
  await access(wrangler)
  if (!compatibility) for (const file of Object.values(entries)) await access(join(import.meta.dirname, file))
  const prefix = 'd1works-' + randomBytes(12).toString('hex')
  const token = randomBytes(32).toString('hex')
  const cwd = await mkdtemp(join(tmpdir(), 'd1works-'))
  const config = join(cwd, 'wrangler.json')
  const secrets = join(cwd, 'secrets.json')
  const cleanup = []
  const errors = []
  const env = { ...process.env, CI: 'true', NO_COLOR: '1', WRANGLER_LOG_PATH: cwd }
  const base = { compatibility_date: '2026-10-23', workers_dev: false, preview_urls: false }
  async function command(...args) {
    try {
      const { stdout } = await execute('nice', ['-n', '10', wrangler, ...args, '--config', config], {
        cwd,
        env,
        timeout: 120_000,
      })
      return stdout
    } catch (error) {
      const detail = error.stderr || error.stdout || error.message
      throw new Error(`wrangler ${args.join(' ')} failed: ${detail.replaceAll(token, '[redacted]')}`)
    }
  }
  async function deploy(kind, bindings, entry = entries[kind]) {
    const name = `${prefix}-${kind}`
    const main = resolve(import.meta.dirname, entry)
    await writeFile(config, JSON.stringify({ ...base, ...bindings, name, main }))
    // A failed deploy can still have uploaded the Worker before configuring routes.
    cleanup.push(['delete', name, '--force'])
    console.log('Deploying',kind)
    return command('deploy', ...(kind === 'client' ? ['--secrets-file', secrets] : []))
  }

  let result
  console.error(`Disposable Cloudflare resources: ${prefix}`)
  try {
    await writeFile(config, JSON.stringify(base))
    const identity = await command('whoami', '--json')
    if (!JSON.parse(identity).loggedIn) throw Error('Wrangler needs a working login or account token')
    const names = compatibility ? ['DB', 'CATALOG', 'SHARD_001', 'SHARD_002'] : ['DB']
    for (const binding of names) {
      const name = binding === 'DB' ? prefix : prefix + '-' + binding.toLowerCase().replace('shard_', '')
      cleanup.push(['d1', 'delete', name, '-y'])
      await command('d1', 'create', name, '--update-config', '--binding', binding)
    }
    cleanup.push(['kv', 'namespace', 'delete', prefix, '-y'])
    await command('kv', 'namespace', 'create', prefix, '--update-config', '--binding', 'KV')
    const { d1_databases, kv_namespaces } = JSON.parse(await readFile(config, 'utf8'))
    if (!names.every(binding => d1_databases?.some(db => db.binding === binding && db.database_id)) || !kv_namespaces?.[0]?.id) {
      throw new Error('Wrangler did not populate the disposable DB and KV bindings')
    }
    cleanup[cleanup.length - 1] = ['kv', 'namespace', 'delete', '--namespace-id', kv_namespaces[0].id, '-y']
    const storage = { d1_databases, kv_namespaces }
    let client = entries.client
    if (compatibility) {
      const prepared = await compatibility(cwd, prefix, d1_databases)
      client = prepared.client
      await deploy('control', { d1_databases: d1_databases.filter(d => d.binding === 'SHARD_001') },
        'compatibility/service-control.mjs')
      for (const kind of ['gateway', 'registry', 'global']) {
        await deploy(kind, prepared[kind], prepared[kind].main)
      }
    } else {
      await deploy('js', storage)
      await deploy('rust', { ...storage, vars: { D1WORKS_BENCH: '1' } })
      await deploy('object', {
        durable_objects: { bindings: [{ name: 'STORE', class_name: 'Store' }] },
        migrations: [{ tag: 'v1', new_sqlite_classes: ['Store'] }],
      })
    }
    await writeFile(secrets, JSON.stringify({ TOKEN: token }), { mode: 0o600 })
    const output = await deploy('client', {
      ...storage,
      workers_dev: true,
      ...(compatibility
        ? { compatibility_flags: ['nodejs_compat'], rules: [{ type: 'Text', globs: ['**/*.sql'], fallthrough: true }] }
        : { vars: { D1WORKS_BENCH: '1' } }),
      services: (compatibility ? ['GATEWAY', 'REGISTRY', 'GLOBAL', 'CONTROL'] : ['JS', 'RUST', 'OBJECT']).map((binding) => ({
        binding,
        service: `${prefix}-${binding.toLowerCase()}`,
      })),
    }, client)
    const url = output.match(new RegExp(`https://${prefix}-client\\.[a-z0-9-]+\\.workers\\.dev\\b`))?.[0]
    if (!url) throw new Error('Wrangler returned no client workers.dev URL')
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await fetch(url + '/direct', {
          method: 'POST', body: JSON.stringify({echo:'ready'}),
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      }).catch(() => null)
      if (response?.ok && (await response.json()).echo==='ready') {await sleep(5000);break}
      if (attempt === 19)
        throw new Error(`Client unavailable at ${url} (${response?.status ?? 'network error'})`)
      await sleep(1500)
    }
    result = await run(url, token)
  } catch (error) {
    errors.push(error)
  } finally {
    for (const args of cleanup.reverse()) {
      await command(...args).catch((error) => errors.push(error))
    }
    await rm(cwd, { recursive: true, force: true }).catch((error) => errors.push(error))
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, `Cloudflare run or teardown failed for ${prefix}`)
  return result
}
