import { glob, readFile } from 'node:fs/promises'
import { join } from 'node:path'

function check(ok, message) {
  if (!ok) throw new Error(message)
}

export async function replay(db, directory, scope = '') {
  const files = []
  for await (const file of glob(['*.sql', '*/migration.sql'], { cwd: directory })) files.push(file)
  // Wrangler orders numeric prefixes first, so 9_add.sql precedes 10_copy.sql.
  const number = path => Number(/^\d+/.exec(path)?.[0] ?? Infinity)
  files.sort((a, b) => number(a) - number(b) || (a < b ? -1 : a > b ? 1 : 0))
  const nested = files.some(f => f.includes('/'))
  check(!nested || files.every(f => f.includes('/')), 'Use either *.sql or */migration.sql, not both')
  check(files.length, `No SQL migrations found in ${directory}`)
  const sources = []
  for (const file of files) {
    const source = await readFile(join(directory, file), 'utf8')
    check(!source.includes('\0'), `Unexpected NUL in ${file}`)
    const statements = []
    db.exec('BEGIN')
    let rest = source
    while (rest) {
      rest = rest.replace(/^(?:[;\s]|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '')
      if (!rest) break
      check(/^(?:CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|WITH|REPLACE|PRAGMA\s+(?:foreign_keys|defer_foreign_keys))\b/i.test(rest),
        `Unsupported ${scope}migration statement in ${file}`)
      // SQLite determines the statement boundary, including semicolons inside trigger bodies.
      const stmt = db.prepare(rest)
      check(Buffer.byteLength(stmt.sourceSQL) <= 100_000, `Statement in ${file} exceeds D1's 100 KB SQL limit`)
      stmt.run()
      statements.push(stmt.sourceSQL)
      rest = rest.slice(stmt.sourceSQL.length)
    }
    db.exec('COMMIT')
    sources.push({ source, statements })
  }
  return { files, sources, nested }
}
