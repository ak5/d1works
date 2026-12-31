import { WorkerEntrypoint } from 'cloudflare:workers'

export const account = 'bench_0'
type Workload = 'point' | 'batch8' | 'aggregate'

export async function invoices(db: D1Database, workload: Workload, scoped = false) {
  const filter = scoped ? '' : ' AND account_id = ?'
  const params = scoped ? [] : [account]
  if (workload === 'aggregate') {
    return [await db.prepare("SELECT count(*) AS n, sum(amount_cents) AS cents FROM invoices WHERE status = ?" + filter)
      .bind('open', ...params).all()]
  }
  const lookup = (id: number) => db.prepare(
    'SELECT id, amount_cents, status, paid_at FROM invoices WHERE id = ?' + filter,
  ).bind(id, ...params)
  return workload === 'batch8'
    ? db.batch(Array.from({ length: 8 }, (_, i) => lookup(10000 + 64 * i)))
    : [await lookup(10000).all()]
}

export default class InvoiceReader extends WorkerEntrypoint<{ DB: D1Database }> {
  ping() {
    return true
  }

  read(workload: Workload) {
    return invoices(this.env.DB, workload)
  }
}
