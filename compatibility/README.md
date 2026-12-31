# D1Works compatibility

This page describes the current checkout. See the [alpha.2 compatibility matrix](https://github.com/ak5/d1works/blob/v0.1.0-alpha.2/compatibility/README.md) for the published archive.

D1Works and [D1Works Gateway](../gateway/README.md) each ship ESM modules, TypeScript declarations and a CLI. Only the Gateway archive contains the prebuilt Rust Worker. Use Node.js 22.18 or later for the CLIs. We test with pnpm 10.32.1, Wrangler 4.166.0 and the optional `drizzle-orm@0.45.4` peer.

## Package sizes

The [package test](package.mjs) installs the alpha.3 development archives in ten clean projects. It checks direct D1, tenant routing, read-only reporting, service roles and both packages together. Each configuration runs with and without Drizzle on local and hosted D1.

| Installed packages | Archive bytes | Client bytes without Drizzle | Client bytes with Drizzle |
| --- | ---: | ---: | ---: |
| D1Works | 23,499 | 530 | 18,059 |
| D1Works Gateway | 259,259 | 1,406 | 18,572 |
| Both | 282,758 | 1,810 | 21,527 |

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
| [Read-only reports](../gateway/README.md#read-only-reports-on-one-database) | Give one private Worker a single D1 database and a list of readable tables. Every caller receives the same access. |
| [Service roles](../gateway/README.md#service-roles) | One private Gateway and one D1 database. Each service binding selects a role. Limit reads by table or account. Allow updates by column on unscoped roles. Use separate deployments for roles, read-only access and tenant routing. [Hosted measurements](service-permissions.md). |
| D1 | `prepare`, positional `bind`, `all`, `run`, `first`, `raw`, `batch` and `withSession`. Binary values and duplicate positional column names supported. Global-only `exec`. No `dump`. |
| Drizzle | Optional peer `drizzle-orm@0.45.4`, official `drizzle-orm/d1` driver. Queries, relationships, prepared statements, returning rows, batches and conflict updates within the SQL subset. |
| Shards | Static map to shared or dedicated D1 databases. Same tenant-aware schema on every shard. One tenant per binding instance. App supplies IDs and enforces membership. |
| Tenant schema | Lowercase ASCII identifiers, composite keys starting with `tenant_id`, tenant-aware uniqueness and explicit composite foreign keys. SQL files or Drizzle migration folders. Generated history and hourly helper tables are read-only through tenant bindings. |
| Temporal | `temporalTable`, `temporalDDL`, `history`, `asOf` and `validAt` from `d1works/drizzle`. One immutable logical key. App owns interval gaps, overlaps, retention and restoration. |
| Experimental | `timeBucket`, `materializedView`, live registry, paused promotion of small plain-table tenants, KV snapshots and explicit cross-tenant aggregates. |
| Outside the alpha | Per-tenant sequences, automatic resharding, interactive and distributed transactions, cross-shard joins, accepting untrusted SQL, general SQLite compatibility and production guarantees. |

## Gateway SQL and isolation

### One database

Set `database` and choose either `permissions.read` or `roles` in `d1works.json`. Use ordinary application tables with lowercase names. The CLI rejects SQL views, virtual tables, migration ledgers and tables with a `tenant_id` column. A read grant exposes all columns and, by default, all rows. Each `SELECT` can reference only granted tables. Checks include joins, subqueries, compound queries and common table expressions.

- `permissions.read` allows only supported `SELECT` statements. All callers have the same permissions.
- `roles` requires the `Access` entrypoint and a role in the caller’s service binding. Give each role a nonempty `read` list. Optionally add `update` with a list of columns per readable table. Use 1–64 lowercase ASCII letters, digits, hyphens or underscores for the role name. Start with a letter. The serialized role map must fit in 5,000 bytes.
- For [account-scoped reads](../gateway/README.md#limit-reads-to-one-account), set `scopeColumn` on a role without `update`. Use the same lowercase column name on each table. It must be an ordinary `TEXT NOT NULL` column with `BINARY` collation and a non-partial index that starts with this column using the same collation. The app verifies access and passes `{ scopeId: account.id }` to `d1works`. Case matters.
- A role with an update grant can use `UPDATE table SET column = expression, … WHERE condition` with optional `RETURNING`. Each assignment must name one granted column. The condition can match every row. Updates cannot use subqueries, `WITH`, `FROM`, conflict clauses, `ORDER BY` or `LIMIT`. Insert, delete, schema changes and `exec` are disabled.
- The CLI rejects updates to primary keys, hidden or generated columns, managed history and rollup tables, and tables with triggers or `ON CONFLICT REPLACE`. It also rejects targets of foreign keys with `ON UPDATE CASCADE`, `SET NULL` or `SET DEFAULT`. Verify your deployed schema separately.

The Gateway checks every statement before it sends a batch to D1. A forbidden statement rejects the entire batch with `PERMISSION_DENIED`. A scoped role uses one bound parameter to filter all source tables in each statement. Allow 99 application parameters and 100,000 bytes after rewriting. Unscoped statements allow 100 parameters.

### Tenant routing

Tenant reads cover positional parameters, joins, subqueries, nonrecursive top-level CTEs, common aggregates and window expressions. Writes cover multi-row values, updates, deletes, returning and common conflict clauses. The parser restricts functions, schema qualifiers, hidden columns and CTE shadowing. Tenant DDL, PRAGMA, write subqueries, write CTEs, REPLACE and UPDATE FROM are unavailable. Use a separate migration process.

Allow at most 99 application parameters in a scoped statement and 100,000 bytes after rewriting. Physical metadata such as database size, last row ID and revision gaps can reflect shard-wide activity. A tenant binding does not provide complete metadata isolation. Keep large result sets paginated.

### Clients and sessions

Each batch belongs to one client or one session. Start with `withSession('first-primary')` when the first read must use the primary. Resume a bookmark only on its original database and account or tenant. Discard bookmarks after a move. A batch is atomic within one D1 database.

Use `{ tenant }` for tenant routing and `{ scopeId }` for scoped roles. Use `d1works(binding)` for read-only, unscoped role and global services. An unrestricted global service also allows writes and `exec`. Both ends require protocol version 1. Deploy matching client and Gateway versions together. A rejected or lost response may follow an executed write. Use idempotent operations where retries matter.

## Gateway errors

The raw client surfaces a `D1WorksError` with a `code` for gateway errors. Drizzle can wrap the original error in `cause`.

| Code | Meaning |
| --- | --- |
| `SCOPE_MISMATCH` | Missing or unexpected scope ID, wrong Gateway mode or session shard |
| `PERMISSION_DENIED` | Missing or unknown service role, or a statement failed a permission check. Check the binding, tables, update columns and supported SQL. |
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
