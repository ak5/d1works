import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { d1works } from 'd1works-gateway'

export const invoices = sqliteTable('invoices', {
  id: integer('id').primaryKey(),
  status: text('status').notNull(),
  paidAt: integer('paid_at'),
})
const payments = sqliteTable('payments', {
  invoiceId: integer('invoice_id').primaryKey(),
  receivedAt: integer('received_at').notNull(),
})

// Local demo. Reconcile one already recorded payment exactly once.
export default {
  async fetch(request: Request, env: { DB: Fetcher }) {
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const id = Number(new URL(request.url).searchParams.get('id') ?? 1042)
    if (!Number.isSafeInteger(id)) return new Response(null, { status: 400 })
    const db = drizzle(d1works(env.DB))
    const payment = await db.select().from(payments).where(eq(payments.invoiceId, id)).get()
    if (!payment) return new Response('No payment recorded', { status: 404 })
    const paid = await db.update(invoices).set({ status: 'paid', paidAt: payment.receivedAt })
      .where(and(eq(invoices.id, id), eq(invoices.status, 'open'))).returning().get()
    return Response.json({ updated: paid ?? null })
  },
}
