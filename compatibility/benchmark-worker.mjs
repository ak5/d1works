import assert from 'node:assert/strict'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { client } from './measure.mjs'

const documents = sqliteTable('documents', {
  id: integer('id'),
  title: text('title'),
  owner_id: integer('owner_id'),
  tenant: text('tenant_id'),
})
const owners = sqliteTable('owners', {
  id: integer('id'),
  name: text('name'),
  tenant: text('tenant_id'),
})
const { id, title, owner_id } = documents
const fields = { id, title, owner_id }
const sqlBuilder = drizzle({}) // Compile the raw control's SQL outside the clock.

export async function registryControl(db) {
  const result = await db.prepare(`SELECT CASE WHEN s.version=?2 THEN t.binding ELSE '' END AS binding FROM tenants t JOIN shards s USING(binding)
    WHERE t.tenant_id=?1 AND t.status='active' AND s.status='ready'`).bind('a', 1).all()
  assert.equal(result.results[0].binding, 'SHARD_001')
  return result.meta.rows_read
}

export async function seed(db, name, scoped, rows) {
  const statements = scoped
    ? []
    : [
        db.prepare('CREATE TABLE owners(id INTEGER PRIMARY KEY, name TEXT NOT NULL)'),
        db.prepare(
          'CREATE TABLE documents(id INTEGER PRIMARY KEY, title TEXT NOT NULL, owner_id INTEGER REFERENCES owners(id))',
        ),
      ]
  const col = scoped ? 'tenant_id,' : ''
  const value = scoped ? '?,' : ''
  const scope = scoped ? [name] : []
  await db.batch([
    ...statements,
    db.prepare(`INSERT INTO owners(${col}id,name) VALUES (${value}1,?)`).bind(...scope, name),
    db
      .prepare(
        `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
      INSERT INTO documents(${col}id,title,owner_id) SELECT ${value}i,? || i,1 FROM ids`,
      )
      .bind(rows, ...scope, name + '-'),
  ])
}

function operation(workload, name, physical, typed, revision, rows) {
  const filter = physical ? eq(documents.tenant, name) : undefined
  const doc = (i) => ({ id: i, title: name + '-' + i, owner_id: 1 })
  const point = (db, i) =>
    db
      .select(fields)
      .from(documents)
      .where(and(filter, eq(id, i)))
  let build, expected
  if (workload === 'batch8') {
    build = (db) => Array.from({ length: 8 }, (_, i) => point(db, i + 1))
    expected = Array.from({ length: 8 }, (_, i) => [doc(i + 1)])
  } else if (workload === 'update') {
    build = (db) =>
      db
        .update(documents)
        .set({ title: revision })
        .where(and(filter, eq(id, rows)))
        .returning(fields)
    expected = [{ ...doc(rows), title: revision }]
  } else if (workload === 'join') {
    build = (db) =>
      db
        .select({ ...fields, name: owners.name })
        .from(documents)
        .innerJoin(
          owners,
          and(eq(owner_id, owners.id), physical ? eq(owners.tenant, documents.tenant) : undefined),
        )
        .where(filter)
        .orderBy(id)
        .limit(16)
    expected = Array.from({ length: 16 }, (_, i) => ({ ...doc(i + 1), name }))
  } else if (workload === 'page' || workload === 'noise') {
    const limit = workload === 'noise' ? Math.min(rows, 256) : 16
    build = (db) => db.select(fields).from(documents).where(filter).orderBy(id).limit(limit)
    expected = Array.from({ length: limit }, (_, i) => doc(i + 1))
  } else {
    assert.equal(workload, 'point')
    build = (db) => point(db, 1)
    expected = [doc(1)]
  }
  const batch = workload === 'batch8'
  if (typed)
    return [
      async (_, db) => {
        const query = build(db)
        if (batch) return db.batch(query)
        if (workload === 'point' || workload === 'update') return [await query.get()]
        return query.all()
      },
      expected,
    ]
  const specs = [build(sqlBuilder)].flat().map((q) => q.toSQL())
  return [
    async (raw) => {
      const bound = specs.map(({ sql, params }) => raw.prepare(sql).bind(...params))
      if (batch) return (await raw.batch(bound)).map((r) => r.results)
      return (await bound[0].all()).results
    },
    expected,
  ]
}


export async function measure(env, { route, typed, name, index, workload, revision, rows }) {
  assert(['direct', 'gateway', 'on shard', 'tenant', 'registry'].includes(route))
  assert(['point', 'page', 'join', 'batch8', 'update', 'noise'].includes(workload))
  assert(Number.isInteger(rows) && rows >= 32 && rows <= 10000)
  assert(typeof name === 'string' && /^(?:[abc]|t[0-9]{1,3})$/.test(name))
  assert(Number.isInteger(index) && index <= 100 && index >= 1)
  if (workload === 'update') assert(/^edited-\d+-\d+$/.test(revision))
  const physical = route === 'on shard'
  const options = {
    direct: { binding: env.DIRECT ?? env.DB },
    gateway: { gateway: env.GLOBAL },
    'on shard': { binding: env['SHARD_' + String(index).padStart(3, '0')] },
    tenant: { gateway: env.GATEWAY, tenant: name },
    registry: { gateway: env.REGISTRY, tenant: name },
  }
  const run = client(options[route])
  const stats = await run(...operation(workload, name, physical, typed, revision, rows))
  stats.registryLookups = Number(route === 'registry')
  return stats
}

export default {
  async fetch(req, env) {
    if (req.method !== 'POST' || !env.TOKEN || req.headers.get('authorization') !== 'Bearer ' + env.TOKEN)
      return new Response(null, { status: 403 })
    const data = await req.json()
    return Response.json({ ...await measure(env, data), colo: req.cf?.colo })
  },
}
