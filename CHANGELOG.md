# Changelog

## Unreleased

- Limit a read-only service role to [one account per request](gateway/README.md#limit-reads-to-one-account). Set `scopeColumn` on the role. After your app checks access, pass `{ scopeId: account.id }` to `d1works`. The Gateway filters plain SQL and Drizzle queries.
- Give Workers different [service roles](gateway/README.md#service-roles) on one private Gateway. Allow reads by table and updates by column. The [billing example](examples/billing) uses both plain SQL and Drizzle. [Compare latency and D1 row counts](compatibility/service-permissions.md).
- Give a reporting Worker [read-only access to selected tables](gateway/README.md#read-only-reports-on-one-database) in one D1 database. Use `permissions.read` in the Gateway configuration. No tenant keys are required.
- Install D1Works for direct D1 access and D1Works Gateway for transparent tenant routing. Each package has a separate CLI and GitHub archive. You can use either one alone.
- Import `d1works`, `aggregate` and `D1WorksError` from `d1works-gateway`. Use `d1works-gateway` for `d1works.json` projects. The `d1works` command handles direct SQL and Drizzle configurations.
- Set a fixed interval in `materializedView` or SQL `CREATE MATERIALIZED VIEW` on direct D1. The default stays one hour.
- Use one view for multiple report intervals. For example, use `view.read(id, from, to, { interval: '1 day' })` to combine five-minute summaries. [Compare the costs on hosted D1](integrations/drizzle/timeseries.md#what-does-it-cost).

## v0.1.0-alpha.2

- Import only the helpers you need from `d1works/materialized`, `d1works/temporal`, `d1works/timeseries`, `d1works/sharding` or `d1works/snapshots`.
- [Generate D1 migrations and queries](cli/direct.md) from plain SQL or Drizzle declarations. Run `d1works check` to catch missing triggers and stale generated queries.
- Add history to an existing Drizzle table with `temporal(table)`. Query recorded and effective time with `FOR SYSTEM_TIME` and `FOR VALID_TIME` in SQL files.
- Use fixed intervals such as `'5 minutes'`. Rebuild pending hourly summaries in one D1 batch with `refreshPending`.
- [Choose a D1 binding](README.md#sharding-across-d1-databases) by tenant or key inside your Worker. The app must authorize access and filter shared rows.

The [GitHub archive](https://github.com/ak5/d1works/releases/tag/v0.1.0-alpha.2) includes the optional private gateway. See [compatibility](compatibility/README.md) and [Cloudflare measurements](compatibility/performance.md).

## v0.1.0-alpha.1

- Open a scoped D1-compatible binding for raw SQL or the official Drizzle D1 driver. Each eligible batch makes one service call.
- Route tenants to shared or dedicated databases. Verify application-owned tenant keys and foreign keys by replaying SQL migrations in disposable SQLite.
- Generate private Wrangler configuration and a precompiled Rust Worker. Keep global access on a separate binding.
- Keep row history and query recorded and effective time. The prompt example pins exact prompt and embedding references for inference replay.
- Experiment with hourly rollups, live registry routing, paused tenant moves, explicit cross-tenant aggregates and versioned KV snapshots.

See the [alpha.1 compatibility matrix](https://github.com/ak5/d1works/blob/v0.1.0-alpha.1/compatibility/README.md) and [performance report](https://github.com/ak5/d1works/blob/v0.1.0-alpha.1/compatibility/performance.md) for measured limits.
