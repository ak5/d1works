# D1Works compatibility

This page describes the current checkout. See the [alpha.2 compatibility matrix](https://github.com/ak5/d1works/blob/v0.1.0-alpha.2/compatibility/README.md) for the published archive.

D1Works and [D1Works Gateway](../gateway/README.md) each ship ESM modules, TypeScript declarations and a CLI. Only the Gateway archive contains the prebuilt Rust Worker. Use Node.js 22.18 or later for the CLIs. We test with pnpm 10.32.1, Wrangler 4.166.0 and the optional `drizzle-orm@0.45.4` peer.

## Package sizes

The [package test](package.mjs) installs the alpha.3 development archives in eight clean projects. It checks direct D1, tenant routing, read-only reporting and both packages together. Each configuration runs with and without Drizzle on local and hosted D1.

| Installed packages | Archive bytes | Client bytes without Drizzle | Client bytes with Drizzle |
| --- | ---: | ---: | ---: |
| D1Works | 22,979 | 530 | 18,059 |
| D1Works Gateway | 245,593 | 1,319 | 18,485 |
| Both | 268,572 | 1,723 | 21,445 |

Archive sizes exclude dependencies. Client sizes are minified and gzipped. The plain clients export the shard selector, the Gateway client or both. The Drizzle clients also export the driver and SQL helper. D1Works adds `timeBucket`. The combined Drizzle example also includes the [prompt history queries](../examples/prompts/README.md).

The CLI and Rust Worker stay out of the application bundle. Installing both packages duplicates a small amount of shared code. [Run the checks](../CONTRIBUTING.md#test-both-products) to measure a different build.

## Direct D1

These features use your app’s D1 bindings. They require no gateway. You can keep the standard `drizzle-orm/d1` driver or use D1 prepared statements with the [SQL compiler](../cli/direct.md).

| Feature | Support and limits |
| --- | --- |
| Migrations | `generate` and `check` replay app migrations in SQLite. Use numbered SQL files or numbered directories containing `migration.sql`. For a Drizzle Kit journal, use `generate --into` with an empty custom migration. |
| Plain SQL | The CLI accepts `ALTER TABLE … ADD SYSTEM VERSIONING` and `CREATE MATERIALIZED VIEW` with one fixed interval. Query files support one `SELECT`, positional parameters, `time_bucket` and time clauses on declared tables. D1 receives the compiled SQLite SQL. |
| `d1works/temporal` | Use `temporal` with an existing Drizzle table or declare one with `temporalTable`. History requires a single immutable non-null key. Use `asOf` for a revision or date, `validAt` for effective time and `history` for all versions. Your app handles gaps, overlaps and retention. |
| `d1works/timeseries` | Fixed intervals in seconds, minutes, hours or days. Timestamps use Unix seconds. No calendar months or gap filling. |
| `d1works/materialized` | Counts, sums and weighted averages for one text series and one integer measurement. Store a fixed interval (default one hour). Read any whole multiple. Both modes use triggers. Reads recompute partial and pending buckets from the original rows. |
| `d1works/sharding` | A tenant map or rendezvous hashing selects a D1 binding. The app authorizes access, filters shared rows and moves data if the mapping changes. |
| `d1works/snapshots` | Store JSON results under a new KV generation. Check access and freshness before using a cached result. |

The Drizzle helpers are also available from `d1works/drizzle`. The SQL compiler, shard selector and KV snapshots work without Drizzle. Time-series helpers and materialized views are experimental.

## Optional private gateway

| Interface | Alpha support |
| --- | --- |
| Workers | Compiled Rust/Wasm gateway, compatibility date 2026-10-23. Private Cloudflare service binding. No Rust tools needed for consumers. |
| [Read-only reports](../gateway/README.md#read-only-reports-on-one-database) | Give one private Worker a single D1 database and a list of readable tables. Every caller receives the same access. Read-only and tenant configurations require separate deployments. |
| D1 | `prepare`, positional `bind`, `all`, `run`, `first`, `raw`, `batch` and `withSession`. Binary values and duplicate positional column names supported. Global-only `exec`. No `dump`. |
| Drizzle | Optional peer `drizzle-orm@0.45.4`, official `drizzle-orm/d1` driver. Queries, relationships, prepared statements, returning rows, batches and conflict updates within the SQL subset. |
| Shards | Static map to shared or dedicated D1 databases. Same tenant-aware schema on every shard. One tenant per binding instance. App supplies IDs and enforces membership. |
| Schema | Lowercase ASCII identifiers, composite keys starting with tenant_id, tenant-aware uniqueness and explicit composite foreign keys. SQL files or Drizzle migration folders. Generated history and hourly helper tables are read-only through tenant bindings. |
| Temporal | `temporalTable`, `temporalDDL`, `history`, `asOf` and `validAt` from `d1works/drizzle`. One immutable logical key. App owns interval gaps, overlaps, retention and restoration. |
| Experimental | `timeBucket`, `materializedView`, live registry, paused promotion of small plain-table tenants, KV snapshots and explicit cross-tenant aggregates. |
| Outside the alpha | Per-tenant sequences, automatic resharding, interactive and distributed transactions, cross-shard joins, accepting untrusted SQL, general SQLite compatibility and production guarantees. |

## Gateway SQL and isolation

The read-only Gateway accepts a single supported `SELECT` per statement. It checks all referenced tables, including joins, subqueries, compound queries and common table expressions. It rejects the entire batch if any statement fails the check. It denies writes, schema changes, `exec` and unsupported SQL with `PERMISSION_DENIED`.

In a read-only project, specify `database` and `permissions.read` in `d1works.json`. List ordinary application tables with lowercase names. Do not list SQL views, virtual tables, migration ledgers or tables with a `tenant_id` column. The Gateway passes accepted queries to D1 without adding row filters. The application can read all columns of each listed table.

Tenant reads cover positional parameters, joins, subqueries, nonrecursive top-level CTEs, common aggregates and window expressions. Writes cover multi-row values, updates, deletes, returning and common conflict clauses. The parser restricts functions, schema qualifiers, hidden columns and CTE shadowing. Tenant DDL, PRAGMA, write subqueries, write CTEs, REPLACE and UPDATE FROM are unavailable. Use a separate migration process.

Allow at most 99 application parameters in a scoped statement and 100,000 bytes after rewriting. Physical metadata such as database size, last row ID and revision gaps can reflect shard-wide activity. A tenant binding does not provide complete metadata isolation. Keep large result sets paginated.

Each batch belongs to one client or one session. Start with `withSession('first-primary')` when the first read must use the primary. Resume a bookmark only on its originating tenant and shard. Discard bookmarks after a move. A batch is atomic within one D1 database.

A tenant gateway rejects requests without a tenant. Both the read-only and global gateways reject tenant selection. Use `d1works(env.REPORTS)` for a read-only binding. An unrestricted `d1works(env.GLOBAL)` service also allows writes and `exec`. Both ends require protocol version 1. Deploy matching client and gateway versions together. A rejected or lost response may follow an executed write. Use idempotent operations where retries matter.

## Gateway errors

The raw client surfaces a `D1WorksError` with a `code` for gateway errors. Drizzle can wrap the original error in `cause`.

| Code | Meaning |
| --- | --- |
| `SCOPE_MISMATCH` | Wrong gateway mode or session shard |
| `PERMISSION_DENIED` | The read-only Gateway rejected a statement or an entire batch. Check the permitted tables and the SQL subset. |
| `UNKNOWN_TENANT` | Missing or inactive placement |
| `SCHEMA_MISMATCH` | Invalid table metadata or incompatible registry schema version |
| `UNSUPPORTED_SQL` | Outside the scoped SQL subset |
| `LIMIT_EXCEEDED` | SQL byte or parameter limit |
| `INVALID_REQUEST`, `INVALID_CONFIG`, `VERSION_MISMATCH` | Check request, configuration and client/gateway versions |
| `D1_ERROR` | Native database operation failed |

## Explicit reads across tenants

```ts
import { aggregate } from 'd1works-gateway'
const result = await aggregate(env.GATEWAY, {
  tenants: authorizedWorkspaceIds, table: 'readings', column: 'amount',
})
```

The table must be in the migrated schema. Each of 1–100 distinct tenants gets one read, four at a time. Stay within the calling Worker's invocation and subrequest budgets. The response includes rows, non-null count, sum, weighted average, minimum and maximum. A failed read fails the report. There is no consistent cross-shard snapshot. Use finite values that fit JavaScript number precision.
