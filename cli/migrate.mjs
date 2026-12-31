// Share the migration program between the offline CLI and private admin Workers.
export async function manifest(...sources) {
  return Promise.all(sources.map(async (input, index) => {
    // CLI discovery splits with SQLite. Bundled Worker fixtures supply explicit breakpoints.
    const { source, statements } = typeof input === 'string'
      ? { source: input, statements: input.split(/--> statement-breakpoint[ \t]*\r?$/m).map(s => s.trim()) }
      : input
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
    if (!statements.length || statements.some(sql => !sql)) throw new Error('Empty migration statement')
    return { version: index + 1, hash, statements }
  }))
}

export async function applyMigrations(db, migrations) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS _d1works_migrations (
    version INTEGER PRIMARY KEY, hash TEXT NOT NULL, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)`).run()
  const { results } = await db.prepare('SELECT version,hash FROM _d1works_migrations ORDER BY version').all()
  for (const [i, row] of results.entries()) {
    if (row.version !== i + 1 || row.hash !== migrations[i]?.hash) {
      throw new Error(`Migration history mismatch at version ${row.version}`)
    }
  }
  for (const { version, hash, statements } of migrations.slice(results.length)) {
    await db.batch([
      ...statements.map(sql => db.prepare(sql)),
      db.prepare('INSERT INTO _d1works_migrations(version, hash) VALUES (?, ?)').bind(version, hash),
    ])
  }
  return migrations.length
}
