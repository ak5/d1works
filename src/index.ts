type Param = null | number | string | { $bytes: number[] }
type Query = { sql: string, params: Param[] }
type Method = 'all' | 'run' | 'first' | 'raw' | 'batch' | 'exec'

const versionHeader = 'x-d1works-version'
const version = '1'

export type D1WorksErrorCode = 'VERSION_MISMATCH' | 'SCOPE_MISMATCH' | 'UNKNOWN_TENANT'
  | 'SCHEMA_MISMATCH' | 'LIMIT_EXCEEDED' | 'UNSUPPORTED_SQL' | 'INVALID_CONFIG'
  | 'INVALID_REQUEST' | 'D1_ERROR'

export class D1WorksError extends Error {
  constructor(readonly code: D1WorksErrorCode, message: string, cause?: string) {
    super(message, cause === undefined ? undefined : { cause: new Error(cause) })
    this.name = 'D1WorksError'
  }
}

function checkIdentifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new TypeError('Invalid tenant or snapshot identifier')
  }
}

function param(value: unknown): Param {
  if (value === null || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return Number(value)
  if (value instanceof ArrayBuffer) return { $bytes: Array.from(new Uint8Array(value)) }
  if (ArrayBuffer.isView(value)) {
    return { $bytes: Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) }
  }
  if (Array.isArray(value) && value.every(b => Number.isInteger(b) && b >= 0 && b <= 255)) {
    return { $bytes: [...value] }
  }
  const cause = new Error(`Type '${typeof value}' not supported for value '${String(value)}'`)
  throw new Error('D1_TYPE_ERROR: ' + cause.message, { cause })
}

export function d1works(gateway: Pick<Fetcher, 'fetch'>, ...scope: [] | [{ tenant: string }]): D1Database {
  const tenant = scope[0]?.tenant
  if (scope.length) checkIdentifier(tenant)
  const prefix = tenant ? `d1works:${tenant}:` : ''

  function client(initial?: string) {
    let session = initial
    function bookmark() {
      return session === 'first-primary' || session === 'first-unconstrained' ? null : session ?? null
    }

    async function send<T>(method: Method, statements: Query[], extra?: { column?: string, columnNames?: boolean }): Promise<T> {
      const response = await gateway.fetch('https://gateway.internal/d1', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [versionHeader]: version },
        body: JSON.stringify({ tenant, method, statements, session, ...extra }),
      })
      if (response.headers.get(versionHeader) !== version) {
        throw new D1WorksError('VERSION_MISMATCH', 'Incompatible D1Works gateway. Expected protocol version ' + version)
      }
      if (!response.ok) {
        const { code, error, cause } = await response.json<{ code: D1WorksErrorCode, error: string, cause?: string }>()
        throw new D1WorksError(code, error, cause)
      }
      const { result, bookmark: next } = await response.json<{ result: T, bookmark?: string }>()
      // Concurrent responses may arrive in reverse bookmark order.
      if (session && next && (bookmark() ?? '') < next) session = next
      return result
    }

    // Scope statements to this exact binding or session without exposing mutable query data.
    const queries = new WeakMap<D1PreparedStatement, Query>()
    function prepare(sql: string, params: Param[] = []): D1PreparedStatement {
      const query = { sql, params }
      function raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>
      function raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>
      function raw<T>(options?: { columnNames?: boolean }) {
        return send<T[] | [string[], ...T[]]>('raw', [query], { columnNames: options?.columnNames })
      }
      const statement: D1PreparedStatement = {
        bind: (...values) => prepare(sql, values.map(param)),
        run: <T>() => send<D1Result<T>>('run', [query]),
        all: <T>() => send<D1Result<T>>('all', [query]),
        first: <T>(column?: string) => send<T | null>('first', [query], { column }),
        raw,
      }
      queries.set(statement, query)
      return statement
    }
    async function batch<T>(statements: D1PreparedStatement[]) {
      return send<D1Result<T>[]>('batch', statements.map(statement => {
        const query = queries.get(statement)
        if (!query) throw new TypeError('Cannot batch statements from another client or session')
        return query
      }))
    }
    return {
      prepare: (sql: string) => prepare(sql),
      batch,
      getBookmark() {
        const current = bookmark()
        return current === null ? null : prefix + current
      },
      async exec(sql: string) {
        if (tenant) throw new Error('exec is unavailable for tenants')
        return send<D1ExecResult>('exec', [{ sql, params: [] }])
      },
    }
  }

  const { prepare, batch, exec } = client()
  return {
    prepare, batch, exec,
    withSession(input) {
      const start = input?.trim() || 'first-unconstrained'
      const constraint = start === 'first-primary' || start === 'first-unconstrained'
      if (!constraint && (tenant ? !start.startsWith(prefix) || start === prefix : start.startsWith('d1works:'))) {
        throw new Error('Session bookmark does not belong to this tenant')
      }
      const { prepare, batch, getBookmark } = client(constraint ? start : start.slice(prefix.length))
      return { prepare, batch, getBookmark }
    },
    async dump() {
      throw new Error('D1 dump is unsupported')
    },
  }
}

/** One read per explicitly authorized tenant. No cross-database snapshot is implied. */
export async function aggregate(gateway: Pick<Fetcher, 'fetch'>, request: {
  tenants: readonly string[]
  table: string
  column: string
}) {
  const { tenants, table, column } = request
  if (!Array.isArray(tenants) || !tenants.length || tenants.length > 100 || new Set(tenants).size !== tenants.length) {
    throw new TypeError('Expected 1–100 distinct tenants')
  }
  for (const name of [table, column]) {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError('Invalid identifier')
  }
  const dbs = Array.from(tenants, tenant => d1works(gateway, { tenant }))
  const field = `t."${column}"`
  const sql = `SELECT count(*) AS rows, count(${field}) AS n, total(${field}) AS total,
    min(${field}) AS lo, max(${field}) AS hi,
    count(*) FILTER (WHERE typeof(${field}) NOT IN ('real','integer','null')) AS invalid
    FROM "${table}" AS t`
  type Part = { rows: number, n: number, total: number, lo: number | null, hi: number | null, invalid: number }
  let rows = 0, count = 0, sum = 0, min = Infinity, max = -Infinity
  for (let i = 0; i < dbs.length; i += 4) {
    const parts = await Promise.all(dbs.slice(i, i + 4).map(db => db.prepare(sql).first<Part>()))
    for (const part of parts) {
      if (!part || part.invalid || !Number.isFinite(part.total)) throw new TypeError('Expected finite numeric values')
      rows += part.rows
      count += part.n
      sum += part.total
      if (part.lo !== null) min = Math.min(min, part.lo)
      if (part.hi !== null) max = Math.max(max, part.hi)
    }
  }
  if (!Number.isFinite(sum)) throw new RangeError('Aggregate overflow')
  return { rows, count, sum: count ? sum : null, avg: count ? sum / count : null,
    min: count ? min : null, max: count ? max : null }
}

/** Immutable JSON reports. Callers keep the generation with the trusted source revision. */
export function snapshots<T>(kv: Pick<KVNamespace, 'get' | 'put'>, { tenant, view }: { tenant: string, view: string }) {
  checkIdentifier(tenant)
  checkIdentifier(view)
  const prefix = `d1works/${tenant}/${view}/`
  return {
    async publish(value: T, ttlSeconds: number) {
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60) throw new RangeError('KV TTL must be at least 60 seconds')
      const generation = crypto.randomUUID()
      const data = JSON.stringify({ created: Date.now(), value })
      await kv.put(prefix + generation, data, { expirationTtl: ttlSeconds })
      return generation
    },
    async read(generation: string, maxAgeMs: number) {
      checkIdentifier(generation)
      if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) throw new RangeError('Expected nonnegative maxAgeMs')
      const entry = await kv.get<{ created: number, value: T }>(prefix + generation, 'json')
      if (!entry) return null
      const age = Date.now() - entry.created
      return age >= 0 && age <= maxAgeMs ? entry.value ?? null : null
    },
  }
}
