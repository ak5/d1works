import { d1works } from 'd1works-gateway'

// Local demo with synthetic invoices. Authenticate the user in a real app.
export default {
  async fetch(request: Request, env: { DB: Fetcher }) {
    const id = new URL(request.url).searchParams.get('id') ?? '1042'
    const invoice = await d1works(env.DB).prepare(
      'SELECT id, amount_cents, status, paid_at FROM invoices WHERE id = ?',
    ).bind(id).first()
    return Response.json(invoice, { status: invoice ? 200 : 404 })
  },
}
