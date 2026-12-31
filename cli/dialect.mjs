import { parseStmt, tokenize, tokenName } from 'sqlite3-parser'
import { bucketSeconds } from '../dist/integrations/duration.js'
import { quote } from '../dist/integrations/temporal-ddl.js'

function tokens(sql) {
  if (sql.includes('\0')) throw new Error('Unexpected NUL in SQL')
  return [...tokenize(sql)].map(t => {
    const kind = tokenName(t.type)
    if (kind === 'ILLEGAL') throw new Error(`Invalid token on line ${t.span.line}`)
    return { text: t.text, kind }
  })
}

function parse(sql) {
  const result = parseStmt(sql)
  if (result.status !== 'ok') throw new Error(String(result.errors[0]))
  return result.root
}

function identifier(word) {
  if (!word) throw new Error('Expected an identifier')
  const name = word.replace(/^(?:"(\w+)"|\x60(\w+)\x60|\[(\w+)\])$/, '$1$2$3')
  quote(name)
  return name
}

const expectedView = 'Expected one hourly view: SELECT series, time_bucket(\'1 hour\', ts) AS bucket, count(*) AS n, sum(value) AS total FROM source GROUP BY 1, 2'

function viewSpec(statement) {
  // Removing MATERIALIZED leaves a normal SQLite view. Check the entire
  // shape before mapping the SELECT to the same rollup as the Drizzle API.
  const root = parse(['CREATE', ...statement.slice(2)].join(' '))
  const query = root.select, body = query?.select, table = body?.from?.select
  if (root.type !== 'CreateViewStmt' || root.ifNotExists || root.viewName.dbName || root.columns ||
      query.with || query.orderBy || query.limit || query.compounds || body.type !== 'SelectFrom' ||
      body.distinctness || body.whereClause || body.having || body.windowClause || body.from?.joins ||
      table?.type !== 'TableSelectTable' || table.alias || table.indexed || table.tblName.dbName ||
      body.groupBy?.length !== 2 || body.columns.length < 3) throw new Error(expectedView)

  const [key, time, ...metrics] = body.columns
  const fn = time.expr
  if (key.expr?.type !== 'Id' || fn?.type !== 'FunctionCallExpr' || fn.name.name.toLowerCase() !== 'time_bucket' ||
      fn.args?.length !== 2 || fn.args[0].type !== 'StringLiteral' || bucketSeconds(fn.args[0].value) !== 3600 ||
      fn.args[1].type !== 'Id' || fn.distinctness || fn.filterOver || fn.orderBy) throw new Error(expectedView)
  const series = key.expr.name
  const labels = [key.alias?.name.text ?? series, time.alias?.name.text]
  if (!labels[1] || !body.groupBy.every((expr, i) =>
    (expr.type === 'NumericLiteral' && expr.value === String(i + 1)) ||
    (expr.type === 'Id' && (expr.name === labels[i] || (i === 0 && expr.name === series))))) {
    throw new Error(expectedView)
  }
  const fields = ['series', 'bucket']
  let value
  for (const { expr, alias } of metrics) {
    const name = expr?.name?.name?.toLowerCase()
    if (!alias || expr.filterOver || expr.orderBy || expr.distinctness) throw new Error(expectedView)
    if (expr.type === 'FunctionCallStarExpr' && name === 'count') fields.push('n')
    else if (expr.type === 'FunctionCallExpr' && (name === 'sum' || name === 'avg') &&
        expr.args?.length === 1 && expr.args[0].type === 'Id') {
      if (value && value !== expr.args[0].name) throw new Error('Expected one measurement per view')
      value = expr.args[0].name
      fields.push(name === 'sum' ? 'total' : 'total * 1.0 / n')
    } else throw new Error(expectedView)
    labels.push(alias.name.text)
  }
  if (!value || new Set(labels.map(s => s.toLowerCase())).size !== labels.length) throw new Error(expectedView)
  const view = root.viewName.objName.text
  const name = view + '__rollup'
  const selection = fields.map((expr, i) => `${expr} AS ${quote(labels[i])}`).join(', ')
  return {
    kind: 'rollup', source: table.tblName.objName.text, name, series,
    timestamp: fn.args[1].name, value, mode: 'immediate',
    groupAliases: body.groupBy.flatMap((expr, i) => expr.type === 'Id' && (i === 1 || expr.name !== series) ? [expr.name] : []),
    projection: `CREATE VIEW ${quote(view)} AS SELECT ${selection} FROM ${quote(name)}`,
  }
}

export function declarations(source) {
  const specs = []
  let stmt = []
  const finish = () => {
    if (!stmt.length) return
    const [first, second, third, ...tail] = stmt.map(s => s.toUpperCase())
    if (first === 'ALTER' && second === 'TABLE' && tail.join(' ') === 'ADD SYSTEM VERSIONING') {
      specs.push({ kind: 'history', source: identifier(stmt[2]) })
    } else if (first === 'CREATE' && second === 'MATERIALIZED' && third === 'VIEW') {
      specs.push(viewSpec(stmt))
    } else throw new Error('Expected ALTER TABLE … ADD SYSTEM VERSIONING or CREATE MATERIALIZED VIEW')
    stmt = []
  }
  for (const token of tokens(source)) {
    if (token.kind === 'SEMI') finish()
    else stmt.push(token.text)
  }
  finish()
  return specs
}

function cutoff(value) {
  if (/^\?\d+$/.test(value) || (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) return value
  if (/^'\d{4}-\d{2}-\d{2}(?:T\d\d:\d\d:\d\d(?:\.\d{3})?Z)?'$/.test(value)) {
    const date = new Date(value.slice(1, -1))
    if (Number.isFinite(date.getTime()) && date.toISOString().startsWith(value.slice(1, 11))) return String(date.getTime())
  }
  throw new Error('Expected a bound parameter, integer time or quoted UTC date after AS OF')
}

function snapshot(spec, system, valid) {
  const name = quote(spec.source)
  const columns = spec.columns.map(c => quote(c.name)).join(', ')
  const predicates = []
  if (system) {
    const log = quote(spec.source + '__history'), key = quote(spec.key)
    predicates.push(`_operation <> 'delete' AND _revision = (
      SELECT v._revision FROM ${log} AS v
      WHERE v.${key} = ${log}.${key} AND v._recorded_at <= ${system}
      ORDER BY v._revision DESC LIMIT 1)`)
  }
  if (valid) {
    for (const field of ['valid_from', 'valid_to']) {
      if (!spec.columns.some(c => c.name === field && c.type.toLowerCase() === 'integer')) {
        throw new Error(`FOR VALID_TIME requires integer valid_from and valid_to columns on ${name}`)
      }
    }
    predicates.push(`valid_from <= ${valid} AND (valid_to IS NULL OR ${valid} < valid_to)`)
  }
  return `(SELECT ${columns} FROM ${system ? quote(spec.source + '__history') : name} WHERE ${predicates.join(' AND ')})`
}

export function compileQuery(source, histories) {
  // Assign ordinals first. A single VALID_TIME parameter is used twice.
  let highest = 0
  const words = tokens(source).map(({ kind, text }) => {
    if (kind !== 'VARIABLE') return text
    if (!/^\?(?:[1-9]\d*)?$/.test(text)) throw new Error('Use positional ? or ?NNN parameters')
    const index = text === '?' ? highest + 1 : Number(text.slice(1))
    highest = Math.max(highest, index)
    if (highest > 100) throw new Error('D1 permits at most 100 parameters')
    return '?' + index
  })
  const is = (i, keyword) => words[i]?.toUpperCase() === keyword
  const out = []
  for (let i = 0; i < words.length; i++) {
    if (is(i, 'TIME_BUCKET') && is(i + 1, '(')) {
      let j = i + 2
      const duration = words[j++]
      if (!/^'[^']+'$/.test(duration) || words[j++] !== ',') throw new Error("Expected time_bucket('5 minutes', column)")
      const n = bucketSeconds(duration.slice(1, -1))
      let field = quote(identifier(words[j++]))
      if (words[j] === '.') {
        j++
        field += '.' + quote(identifier(words[j++]))
      }
      if (words[j] !== ')') throw new Error('Expected one time_bucket timestamp column')
      out.push(`(${field} - ((${field} % ${n} + ${n}) % ${n}))`)
      i = j
    } else if ((is(i - 1, 'FROM') || is(i - 1, 'JOIN')) && is(i + 1, 'FOR')) {
      const name = identifier(words[i])
      const spec = histories.get(name)
      if (!spec) throw new Error(`No history declared for ${name}`)
      let system, valid
      while (is(i + 1, 'FOR')) {
        if (!is(i + 3, 'AS') || !is(i + 4, 'OF')) throw new Error('Expected AS OF')
        if (is(i + 2, 'SYSTEM_TIME') && !system && !valid) system = cutoff(words[i + 5])
        else if (is(i + 2, 'VALID_TIME') && !valid) valid = cutoff(words[i + 5])
        else throw new Error('Expected FOR SYSTEM_TIME then optional FOR VALID_TIME')
        i += 5
      }
      out.push(snapshot(spec, system, valid))
      if (!is(i + 1, 'AS')) out.push('AS', quote(name))
    } else out.push(words[i])
  }
  const sql = out.join(' ')
  if (Buffer.byteLength(sql) > 100_000) throw new Error('Compiled query exceeds the D1 100 KB limit')
  if (parse(sql).type !== 'SelectStmt') throw new Error('Expected one SELECT per query file')
  return sql
}
