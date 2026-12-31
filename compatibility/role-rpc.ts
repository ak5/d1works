import { WorkerEntrypoint } from 'cloudflare:workers'

// Every path runs these same fixed lookups against the billing fixture.
export async function invoices(db: D1Database, batch: boolean) {
  const lookup = (id: number) => db.prepare(
    'SELECT id, amount_cents, status, paid_at FROM invoices WHERE id = ?',
  ).bind(id)
  return batch
    ? db.batch(Array.from({ length: 8 }, (_, i) => lookup(1042 + i % 2)))
    : [await lookup(1042).all()]
}

export default class InvoiceReader extends WorkerEntrypoint<{ DB: D1Database }> {
  ping() {
    return true
  }

  read(batch: boolean) {
    return invoices(this.env.DB, batch)
  }
}
