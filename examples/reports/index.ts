import { d1works } from 'd1works-gateway'

// Local demo with synthetic data. The dashboard has no direct D1 binding.
export default {
  async fetch(request: Request, env: { REPORTS: Fetcher }) {
    const day = new URL(request.url).searchParams.get('day') ?? '2026-12-01'
    const reports = d1works(env.REPORTS)
    const { results } = await reports.prepare(
      'SELECT model, calls, input_tokens FROM daily_usage WHERE day = ? ORDER BY model',
    ).bind(day).all()
    return Response.json(results)
  },
}
