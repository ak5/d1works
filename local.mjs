import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { globSync } from 'node:fs'
import { resolve } from 'node:path'

export async function withLocal(run) {
  const base = {
    compatibilityDate: '2026-10-23',
    modules: true,
    d1Databases: { DB: 'bench' },
    kvNamespaces: { KV: 'bench' },
  }
  const rust = globSync('gateway/rust/bench-build/**/*.{js,wasm}').sort()
  const modules = (paths) =>
    paths.map((path) => ({
      path: resolve(path),
      type: path.endsWith('.wasm') ? 'CompiledWasm' : 'ESModule',
    }))
  const m = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      d1Persist: false,
      kvPersist: false,
      durableObjectsPersist: false,
      workers: [
        {
          ...base,
          name: 'client',
          modules: modules(['workers/client.mjs', 'workers/js.mjs', 'compute/kernels.mjs', ...rust]),
          bindings: { TOKEN: 'local', D1WORKS_BENCH: '1' },
          serviceBindings: { JS: 'js', RUST: 'rust', OBJECT: 'object' },
        },
        { ...base, name: 'js', modules: modules(['workers/js.mjs', 'compute/kernels.mjs']) },
        { ...base, name: 'rust', bindings: { D1WORKS_BENCH: '1' }, modules: modules(rust) },
        {
          ...base,
          name: 'object',
          scriptPath: resolve('workers/object.mjs'),
          durableObjects: { STORE: { className: 'Store', useSQLite: true } },
        },
      ],
    }),
  )
  try {
    await run((await m.ready).origin, 'local')
  } finally {
    await m.dispose()
  }
}
