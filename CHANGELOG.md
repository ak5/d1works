# Changelog

## v0.1.0-alpha.1

- Open a scoped D1-compatible binding for raw SQL or the official Drizzle D1 driver. Each eligible batch makes one service call.
- Route tenants to shared or dedicated databases. Verify application-owned tenant keys and foreign keys by replaying SQL migrations in disposable SQLite.
- Generate private Wrangler configuration and a precompiled Rust Worker. Keep global access on a separate binding.
- Keep row history and query recorded and effective time. The prompt example pins exact prompt and embedding references for inference replay.
- Experiment with hourly rollups, live registry routing, paused tenant moves, explicit cross-tenant aggregates and versioned KV snapshots.

See the [compatibility matrix](compatibility/README.md) and [performance report](compatibility/performance.md) for measured limits.
