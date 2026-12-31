import { and, desc, eq, ne, sql } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { history, temporalTable, validAt } from 'd1works/drizzle'

export const versions = temporalTable('prompt_versions', {
  id: text().primaryKey(),
  prompt: text().notNull(),
  content: text().notNull(),
  embeddingId: text('embedding_id').notNull(),
  validFrom: integer('valid_from').notNull(),
  validTo: integer('valid_to'),
})
const log = history(versions)
const runs = sqliteTable('inference_runs', {
  id: text().primaryKey(),
  versionId: text('version_id').notNull(),
  revision: integer().notNull(),
  effectiveAt: integer('effective_at').notNull(),
  input: text().notNull(),
})

export async function pinInference(db, { id, prompt, effectiveAt, input }) {
  // Resolve each candidate's latest revision with an index seek in the same snapshot.
  const latest = db.select({ revision: log._revision }).from(log)
    .where(eq(log.id, versions.id)).orderBy(desc(log._revision)).limit(1)
  const matches = await db.select({ versionId: versions.id, revision: sql`${latest}` }).from(versions)
    .where(and(eq(versions.prompt, prompt), validAt(versions.validFrom, versions.validTo, effectiveAt)))
    .limit(2)
  if (matches.length !== 1) throw new Error(matches.length ? 'Overlapping prompt intervals' : 'No active prompt')
  const run = { id, ...matches[0], effectiveAt, input }
  await db.insert(runs).values(run)
  return run
}

export function inferenceInputs(db, runId) {
  return db.select({ content: log.content, embeddingId: log.embeddingId, input: runs.input })
    .from(runs).innerJoin(log, and(
      eq(log.id, runs.versionId), eq(log._revision, runs.revision), ne(log._operation, 'delete'),
    )).where(eq(runs.id, runId)).get()
}
