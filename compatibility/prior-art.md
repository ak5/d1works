# Database features worth reusing

Start with [Drizzle’s D1 driver](https://orm.drizzle.team/docs/sqlite/connect-cloudflare-d1). History triggers and rollup tables can run directly on a binding. The Rust gateway earns its extra hop when applications need centralized tenant routing and SQL rewriting. Compare both paths with the [compatibility benchmarks](benchmarks.md).

## What did we know, and when was it true?

Suppose a prompt correction recorded on Friday applies from Monday. A bitemporal query can ask which prompt was effective Monday **as known on Wednesday**. [XTDB](https://docs.xtdb.com/about/time-in-xtdb.html) exposes both clocks in SQL. [MariaDB](https://mariadb.com/docs/server/reference/sql-structure/temporal-tables/bitemporal-tables) combines system versioning and application periods in one table. For an actual AI run, also keep the revision it used.

| Prior work | What carries over |
| --- | --- |
| [PostgreSQL temporal tables](https://www.postgresql.org/docs/19/ddl-temporal-tables.html) | Application-time keys constrain overlapping validity intervals. Automatic system history still requires triggers or extensions. |
| [pg_bitemporal](https://github.com/hettie-d/pg_bitemporal) and [periods](https://github.com/xocolatl/periods) | Study corrections across two clocks and generated SQL helpers. These PostgreSQL projects require their own installation. |
| [temporal_tables](https://github.com/arkhipov/temporal_tables) and its [PL/pgSQL counterpart](https://github.com/nearform/temporal_tables) | Archive prior row versions on mutation. Compare full-row history costs with [sqlite-history](https://github.com/simonw/sqlite-history), a Python tool that generates SQLite triggers. |
| [Historia](https://github.com/thatdevsherry/historia) | This Python SQLite prototype rewrites temporal queries. Its documented history-only lookup illustrates why tests must include unchanged current rows. |

[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) restores databases. D1Works [history tests](temporal.test.mjs) cover row snapshots by recording time or revision, including deletes and restores. Combine a recorded snapshot with `validAt` to see a retroactive correction. The application owns its effective intervals.

## Exact time-series summaries

[Timescale continuous aggregates](https://docs.timescale.com/use-timescale/latest/continuous-aggregates/about-continuous-aggregates/) provide a model for combining materialized history and fresh observations. [ivmlite](https://github.com/SFARL/ivmlite) is an experimental loadable SQLite extension for incremental grouped aggregates. It falls outside [D1’s documented extensions](https://developers.cloudflare.com/d1/sql-api/sql-statements/). Borrow its comparison against triggers and full recomputation.

For exact totals, [compare immediate and deferred summaries](timeseries.test.mjs) against raw samples after corrections, deletes and partial-hour queries. Count the extra writes alongside saved reads. [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/sampling/) suits telemetry that tolerates sampling.

## SQL generation, execution and sharding

- [TypeSQL](https://github.com/wsporto/typesql) generates typed clients from SQL for SQLite and D1. [Kysely](https://kysely.dev/docs/recipes/splitting-query-building-and-execution) exposes compiled statements separately from execution. [kysely-cloudflare](https://github.com/rc4/kysely-cloudflare) supports D1 and SQLite Durable Objects. These offer additional sources of query fixtures.
- [TypeGraph](https://typegraph.dev/backend-setup/#cloudflare-d1) documents where history and schema operations require interactive transactions. On D1, keep each [migration](../gateway/README.md) and its ledger entry in one [atomic batch](https://developers.cloudflare.com/d1/worker-api/d1-database/) on one database.
- [Vitess Vindexes](https://vitess.io/docs/24.0/reference/features/vindexes/) map keys to shards. [ShardingSphere](https://shardingsphere.apache.org/document/current/en/reference/sharding/rewrite/) separates routing from physical SQL rewriting. D1Works uses a tenant map or registry and the [SQLite parser for Rust](https://github.com/gwenn/lemon-rs) to scope supported statements. Reject unsupported forms before execution.
- [Citus](https://docs.citusdata.com/en/stable/develop/migration_mt_schema.html) shows why the tenant key belongs in primary and foreign keys. [Isolation tests](sharding.test.mjs) reuse identical logical IDs across tenants and check joins, upserts and foreign keys. Picking a shard alone cannot isolate tenants sharing it.

This comparison draws on project documentation. It does not establish performance parity or exhaustive package coverage.
