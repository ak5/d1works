import { d1works } from 'd1works-gateway'

// Local demo. In your app, authenticate the agent and check account access first.
export default {
  async fetch(request: Request, env: { DB: Fetcher }) {
    const id = new URL(request.url).searchParams.get('id') ?? '1042'
    const invoice = await d1works(env.DB, { scopeId: 'atlas' }).prepare(
      'SELECT id, amount_cents, status, paid_at FROM invoices WHERE id = ?',
    ).bind(id).first()
    return Response.json(invoice, { status: invoice ? 200 : 404 })
  },
}
