import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { sharding } from 'd1works/sharding'

test('each Worker entry point bundles only the requested feature', async () => {
  const entries = [
    ['materialized', 'materializedView', ['drizzle/materialized', 'timeseries-ddl', 'definition', 'duration']],
    ['temporal', 'asOf', ['drizzle/index', 'definition', 'temporal-ddl']],
    ['temporal', 'validAt', ['drizzle/index']],
    ['timeseries', 'timeBucket', ['drizzle/timeseries', 'duration']],
    ['sharding', 'sharding', ['src/sharding']],
    ['snapshots', 'snapshots', ['src/snapshots', 'src/identifier']],
  ]
  for (const [path, symbol, allowed] of entries) {
    const drizzle = !['sharding', 'snapshots'].includes(path)
    let direct
    for (const entry of [`d1works/${path}`, drizzle ? 'd1works/drizzle' : 'd1works']) {
      const bundle = await build({
        stdin: { contents: `export { ${symbol} } from '${entry}'`, resolveDir: process.cwd() },
        format: 'esm', platform: 'browser', bundle: true, write: false, metafile: true, minify: true,
      })
      const output = Object.values(bundle.metafile.outputs)[0]
      assert.deepEqual(output.exports, [symbol])
      const files = Object.keys(output.inputs).filter(file => output.inputs[file].bytesInOutput).sort()
      direct ??= files
      assert.deepEqual(files, direct, `${entry} changed the dependencies of ${symbol}`)
      for (const file of files) {
        if (file === '<stdin>') continue
        if (drizzle && file.includes('/drizzle-orm/')) continue
        const feature = file.replace(/^dist\/(integrations\/)?/, '').replace(/\.js$/, '')
        assert.ok(allowed.includes(feature), `${entry} imported ${file}`)
      }
    }
  }
})

test('binding selection is explicit, stable across ordering, and only moves keys to a new shard', () => {
  const east = { prepare() {} }, west = { prepare() {} }, south = { prepare() {} }
  const bindings = { east, west }
  const tenants = { atlas: 'east', birch: 'east', cedar: 'west' }
  const shard = sharding(bindings, { tenants })
  const reverse = sharding({ west, east })
  const expanded = sharding({ ...bindings, south })
  assert.equal(shard({ tenant: 'atlas' }), east)
  assert.equal(shard({ tenant: 'birch' }), east)
  assert.equal(shard({ tenant: 'cedar' }), west)
  assert.deepEqual(['sku:1', 'sku:2', 'sku:3', '東京'].map(key => expanded({ key })), [east, west, south, west])
  const chosen = new Set()
  for (let i = 0; i < 500; i++) {
    const key = 'item-' + i
    const before = shard({ key })
    assert.equal(reverse({ key }), before)
    const after = expanded({ key })
    chosen.add(after)
    assert.ok(after === before || after === south)
  }
  assert.equal(chosen.size, 3)
  for (const input of [{}, { key: '' }, { tenant: 'unknown' }, { tenant: 'toString' }, { key: 'a', tenant: 'atlas' }]) {
    assert.throws(() => shard(input))
  }
  assert.throws(() => sharding({}))
  assert.throws(() => sharding({ east }, { tenants: { atlas: 'west' } }))
})
