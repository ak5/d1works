import { and, avg, count, eq, gte, lt, ne } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { materializedView, type HourlyAggregate } from 'd1works/materialized'
import { history, temporalDDL, temporalTable } from 'd1works/temporal'
import { timeBucket } from 'd1works/timeseries'

export const prompts = temporalTable('prompts', {
  id: text().primaryKey(),
  instructions: text().notNull(),
  embeddingId: text('embedding_id').notNull(),
})

export const calls = sqliteTable('model_calls', {
  id: text().primaryKey(),
  promptId: text('prompt_id').notNull(),
  promptRevision: integer('prompt_revision').notNull(),
  startedAt: integer('started_at').notNull(),
  inputTokens: integer('input_tokens').notNull(),
})

export const hourlyTokens = materializedView('hourly_tokens', {
  series: calls.promptId,
  timestamp: calls.startedAt,
  value: calls.inputTokens,
  mode: 'immediate',
})

// Run once after schema.sql, before the first prompt is published.
export async function install(binding: D1Database) {
  const statements = [...temporalDDL(prompts), ...hourlyTokens.migration]
  await binding.batch(statements.map(sql => binding.prepare(sql)))
}

export function usageByHour(binding: D1Database, promptId: string, from: number, to: number) {
  return drizzle(binding).all<HourlyAggregate>(hourlyTokens.read(promptId, from, to))
}

export function compareRevisions(binding: D1Database, promptId: string, from: number, to: number) {
  const bucket = timeBucket(calls.startedAt, '5 minutes')
  return drizzle(binding).select({
    bucket,
    revision: calls.promptRevision,
    requests: count(),
    tokensPerCall: avg(calls.inputTokens).mapWith(Number),
  }).from(calls).where(and(
    eq(calls.promptId, promptId),
    gte(calls.startedAt, from),
    lt(calls.startedAt, to),
  )).groupBy(bucket, calls.promptRevision).orderBy(bucket, calls.promptRevision)
}

export function promptForCall(binding: D1Database, callId: string) {
  const revisions = history(prompts)
  return drizzle(binding).select({
    revision: calls.promptRevision,
    instructions: revisions.instructions,
    embeddingId: revisions.embeddingId,
  }).from(calls).innerJoin(revisions, and(
    eq(revisions.id, calls.promptId),
    eq(revisions._revision, calls.promptRevision),
    ne(revisions._operation, 'delete'),
  )).where(eq(calls.id, callId)).get()
}
