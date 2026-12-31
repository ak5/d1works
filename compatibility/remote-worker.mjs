import assert from 'node:assert/strict'
import { drizzle } from 'drizzle-orm/d1'
import { eq } from 'drizzle-orm'
import { aggregate, d1works } from 'd1works-gateway'
import { snapshots } from 'd1works/snapshots'
import { asOf } from 'd1works/drizzle'
import { extensionDDL, hourly, prompts, samples } from './extension-schema.mjs'
import promptSql from '../examples/prompts/migrations/0001_prompts.sql'
import { inferenceInputs, pinInference, versions } from '../examples/prompts/index.mjs'
import { applyMigrations, manifest } from '../cli/migrate.mjs'
import globalSql from '../gateway/cli/global.sql'
import schema from '../gateway/cli/schema.sql'
import { measure, registryControl, seed } from './benchmark-worker.mjs'

const rows = 64
async function setup(env) {
  const catalog = env.CATALOG
  await applyMigrations(catalog, await manifest(globalSql))
  const migrations = await manifest([schema, promptSql, ...extensionDDL].join('\n--> statement-breakpoint\n'))
  for (const shard of [env.SHARD_001, env.SHARD_002]) await applyMigrations(shard, migrations)
  await catalog.batch([
    catalog.prepare("INSERT INTO shards(binding,dedicated,status,version) VALUES ('SHARD_001',0,'ready',1),('SHARD_002',1,'ready',1)"),
    catalog.prepare("INSERT INTO tenants VALUES ('a','SHARD_001','active'),('t1','SHARD_001','active'),('b','SHARD_001','active'),('c','SHARD_002','active')"),
  ])
  await seed(env.DB, 't1', false, rows)
  for (const name of ['t1', 'a','b','c']) await seed(name === 'c' ? env.SHARD_002 : env.SHARD_001, name, true, rows)
  return { rows, registryReads: await registryControl(catalog) }
}

async function verify(env) {
  const a = d1works(env.GATEWAY, { tenant: 'a' })
  const b = d1works(env.REGISTRY, { tenant: 'b' })
  const c = d1works(env.GATEWAY, { tenant: 'c' })
  for (const [db, name] of [[a,'a'], [b,'b'], [c,'c']]) {
    assert.deepEqual(await db.prepare('SELECT * FROM documents WHERE id=?').bind(1).first(),
      { id: 1, title: name + '-1', owner_id: 1 })
  }
  await assert.rejects(a.prepare('SELECT * FROM main.documents').all())
  await assert.rejects(a.batch([a.prepare('DELETE FROM documents'), a.prepare("INSERT INTO owners VALUES (1,'duplicate')")]))
  const totals = await aggregate(env.GATEWAY, { tenants: ['a','b','c'], table: 'documents', column: 'id' })
  assert.equal(totals.count, 3 * rows)
  const session = a.withSession('first-primary')
  assert.equal(await session.prepare('SELECT title FROM documents WHERE id=1').first('title'), 'a-1')
  const bookmark = session.getBookmark()
  if (bookmark) {
    assert.throws(() => b.withSession(bookmark))
    assert.equal(await a.withSession(bookmark).prepare('SELECT count(*) AS n FROM documents').first('n'), rows)
  }
  const raw = d1works(env.GLOBAL)
  assert.deepEqual(await raw.prepare('SELECT ? AS id, ? AS id').bind(42, new Uint8Array([0,255])).raw({ columnNames: true }),
    [['id','id'],[42,[0,255]]])
  const store = snapshots(env.KV, { tenant: 'a', view: 'documents' })
  const generation = await store.publish(totals, 600)
  const hit = await store.read(generation, 60000)
  if (hit !== null) assert.deepEqual(hit, totals)
  assert.equal(await snapshots(env.KV, { tenant: 'b', view: 'documents' }).read(generation, 60000), null)
  return { totals, sessionBookmark: !!bookmark, kvVisible: hit !== null, rollback: true, binary: true }
}

async function extensions(env) {
  const a = drizzle(d1works(env.GATEWAY, { tenant: 'a' }))
  const b = drizzle(d1works(env.GATEWAY, { tenant: 'b' }))
  await a.insert(prompts).values({ id: 'prompt', content: 'old' })
  await b.insert(prompts).values({ id: 'prompt', content: 'other' })
  await a.update(prompts).set({ content: 'new' }).where(eq(prompts.id, 'prompt'))
  const old = asOf(prompts, { revision: 2 })
  assert.deepEqual(await a.select().from(old), [{ id: 'prompt', content: 'old' }])
  assert.deepEqual(await b.select().from(old), [{ id: 'prompt', content: 'other' }])
  const sample = { id: 1, series: 's', timestamp: 0, value: 10 }
  const written = await a.insert(samples).values(sample).run()
  await b.insert(samples).values({ ...sample, value: 50 })
  await a.update(samples).set({ value: 11 }).where(eq(samples.id, 1))
  assert.deepEqual(await a.all(hourly.read('s', 0, 3600)), [{ bucket: 0, count: 1, sum: 11, avg: 11 }])
  assert.deepEqual(await b.all(hourly.read('s', 0, 3600)), [{ bucket: 0, count: 1, sum: 50, avg: 50 }])
  await a.insert(versions).values({ id: 'v1', prompt: 'demo', content: 'One line', embeddingId: 'e1', validFrom: 0 })
  await pinInference(a, { id: 'run', prompt: 'demo', effectiveAt: 10, input: 'Example' })
  await a.update(versions).set({ content: 'Corrected', embeddingId: 'e2' })
  assert.deepEqual(await inferenceInputs(a, 'run'), { content: 'One line', embeddingId: 'e1', input: 'Example' })
  assert.equal(await inferenceInputs(b, 'run'), undefined)
  return { history: true, pinnedInference: true, hourly: true, insertWrites: written.meta.rows_written }
}

// Interleave controls within one request to remove client network time and compare warm calls.
async function probe(env, colo) {
  const db = d1works(env.GATEWAY, { tenant: 't1' })
  const results = []
  const paths = ['direct', 'jsPing', 'rustPing', 'jsPoint', 'tenant']
  for (let round = 0; round < 4; round++) {
    for (const path of paths) {
      const start = performance.now()
      let inner, serviceColo
      if (path === 'jsPing' || path === 'rustPing') {
        const service = path === 'jsPing' ? env.CONTROL : env.GATEWAY
        const res = await service.fetch('https://diagnostic.internal/')
        assert.equal(res.status, 404)
        await res.text()
      } else if (path === 'jsPoint') {
        const data = await (await env.CONTROL.fetch('https://diagnostic.internal/point')).json()
        assert.equal(data.title, 't1-1')
        assert.equal(data.reads, 1)
        inner = data.ms
        serviceColo = data.colo
      } else {
        const data = path === 'direct'
          ? await env.SHARD_001.prepare('SELECT title FROM documents WHERE tenant_id=? AND id=?').bind('t1', 1).all()
          : await db.prepare('SELECT title FROM documents WHERE id=?').bind(1).all()
        assert.equal(data.results[0].title, 't1-1')
        assert.equal(data.meta.rows_read, 1)
      }
      results.push({ round, path, ms: performance.now() - start, inner, colo, serviceColo })
    }
    paths.push(paths.shift())
  }
  return results
}

// This endpoint runs only the synthetic fixture. No user-supplied SQL crosses the public Worker.
export default {
  async fetch(req, env) {
    if (req.method !== 'POST' || !env.TOKEN || req.headers.get('authorization') !== 'Bearer ' + env.TOKEN)
      return new Response(null, { status: 403 })
    try {
      switch (new URL(req.url).pathname) {
        case '/direct':
          assert.equal(await d1works(env.GLOBAL).prepare('SELECT 1 AS n').first('n'), 1)
          for (const service of [env.GATEWAY, env.REGISTRY])
            await assert.rejects(d1works(service).prepare('SELECT 1').first(), { code: 'SCOPE_MISMATCH' })
          return Response.json({ echo: 'ready' })
        case '/setup': return Response.json(await setup(env))
        case '/verify': return Response.json(await verify(env))
        case '/extensions': return Response.json(await extensions(env))
        case '/measure': return Response.json({ ...await measure(env, await req.json()), colo: req.cf?.colo })
        case '/probe': return Response.json(await probe(env, req.cf?.colo))
        case '/finish': {
          const other = await env.SHARD_001.prepare("SELECT title FROM documents WHERE tenant_id='a' AND id=?").bind(rows).first('title')
          assert.equal(other, 'a-' + rows)
          return Response.json({ isolated: true })
        }
        default: return new Response(null, { status: 404 })
      }
    } catch (error) {
      return Response.json({ error: error.message, cause: error.cause?.message }, { status: 500 })
    }
  },
}
