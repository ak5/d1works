import { checkIdentifier } from '../src/identifier.js'

type Param = null | number | string | { $bytes: number[] }
type Query = { sql: string, params: Param[] }
type Method = 'all' | 'run' | 'first' | 'raw' | 'batch' | 'exec'

const versionHeader = 'x-d1works-version'
const version = '1'

export type D1WorksErrorCode = 'VERSION_MISMATCH' | 'SCOPE_MISMATCH' | 'UNKNOWN_TENANT'
  | 'SCHEMA_MISMATCH' | 'LIMIT_EXCEEDED' | 'UNSUPPORTED_SQL' | 'INVALID_CONFIG'
  | 'PERMISSION_DENIED' | 'INVALID_REQUEST' | 'D1_ERROR'

export class D1WorksError extends Error {
  constructor(readonly code: D1WorksErrorCode, message: string, cause?: string) {
    super(message, cause === undefined ? undefined : { cause: new Error(cause) })
    this.name = 'D1WorksError'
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

type Scope = { tenant: string, scopeId?: never } | { scopeId: string, tenant?: never }

export function d1works(gateway: Pick<Fetcher, 'fetch'>, ...scope: [] | [Scope]): D1Database {
  const tenant = scope[0]?.tenant
  const scopeId = scope[0]?.scopeId
  if (scope.length) {
    if (scope.length !== 1 || !scope[0] || Object.keys(scope[0]).length !== 1) {
      throw new TypeError('Expected one tenant or scopeId')
    }
    checkIdentifier(Object.hasOwn(scope[0], 'scopeId') ? scopeId : tenant)
  }
  // '=' cannot occur in a tenant ID, even for a tenant named "scope".
  const prefix = scopeId ? `d1works:scope=${scopeId}:` : tenant ? `d1works:${tenant}:` : ''

  function client(initial?: string) {
    let session = initial
    function bookmark() {
      return session === 'first-primary' || session === 'first-unconstrained' ? null : session ?? null
    }

    async function send<T>(method: Method, statements: Query[], extra?: { column?: string, columnNames?: boolean }): Promise<T> {
      const response = await gateway.fetch('https://gateway.internal/d1', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [versionHeader]: version },
        body: JSON.stringify({ tenant, scopeId, method, statements, session, ...extra }),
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
        if (prefix) throw new Error('exec is unavailable for tenant and account scopes')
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
      if (!constraint && (prefix ? !start.startsWith(prefix) || start === prefix : start.startsWith('d1works:'))) {
        throw new Error('Session bookmark does not belong to this scope')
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
