import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { materializedView, temporalDDL, temporalTable } from 'd1works/drizzle'

export const prompts = temporalTable('prompts', { id: text().primaryKey(), content: text().notNull() })
export const samples = sqliteTable('samples', {
  id: integer().primaryKey(), series: text('device').notNull(),
  timestamp: integer('observed_at').notNull(), value: integer('reading').notNull(),
})
export const hourly = materializedView('instant', { ...samples, tenant: true, mode: 'immediate' })

export const extensionDDL = [
  'CREATE TABLE prompts(tenant_id TEXT NOT NULL,id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(tenant_id,id))',
  ...temporalDDL(prompts, { tenant: true }),
  'CREATE TABLE samples(tenant_id TEXT NOT NULL,id INTEGER NOT NULL,device TEXT NOT NULL,observed_at INTEGER NOT NULL,reading INTEGER NOT NULL,PRIMARY KEY(tenant_id,id))',
  'CREATE INDEX sample_time ON samples(tenant_id,device,observed_at)',
  ...hourly.migration,
]
