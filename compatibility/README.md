# D1Works v0.1.0-alpha.1 compatibility

| Interface | Alpha support |
| --- | --- |
| Package | ESM with TypeScript declarations. Node 22.18+ for the CLI. Tested with pnpm 10.32.1 and Wrangler 4.166.0. |
| Workers | Compiled Rust/Wasm gateway, compatibility date 2026-10-23. Private Cloudflare service binding. No Rust tools needed for consumers. |
| D1 | `prepare`, positional `bind`, `all`, `run`, `first`, `raw`, `batch` and `withSession`. Binary values and duplicate positional column names supported. Global-only `exec`. No `dump`. |
| Drizzle | Optional peer `drizzle-orm@0.45.4`, official `drizzle-orm/d1` driver. Queries, relationships, prepared statements, returning rows, batches and conflict updates within the SQL subset. |
| Shards | Static map to shared or dedicated D1 databases. Same tenant-aware schema on every shard. One tenant per binding instance. App supplies IDs and enforces membership. |
| Schema | Lowercase ASCII identifiers, composite keys starting with tenant_id, tenant-aware uniqueness and explicit composite foreign keys. SQL files or Drizzle migration folders. Generated history and hourly helper tables are read-only through tenant bindings. |
| Temporal | `temporalTable`, `temporalDDL`, `history`, `asOf` and `validAt` from `d1works/drizzle`. One immutable logical key. App owns interval gaps, overlaps, retention and restoration. |
| Experimental | `timeBucket`, `materializedView`, live registry, paused promotion of small plain-table tenants, KV snapshots and explicit cross-tenant aggregates. |
| Outside the alpha | Per-tenant sequences, automatic resharding, interactive and distributed transactions, cross-shard joins, accepting untrusted SQL, general SQLite compatibility and production guarantees. |

## SQL and isolation

Tenant reads cover positional parameters, joins, subqueries, nonrecursive top-level CTEs, common aggregates and window expressions. Writes cover multi-row values, updates, deletes, returning and common conflict clauses. The parser restricts functions, schema qualifiers, hidden columns and CTE shadowing. Tenant DDL, PRAGMA, write subqueries, write CTEs, REPLACE and UPDATE FROM are unavailable. Use a separate migration process.

Allow at most 99 application parameters in a scoped statement and 100,000 bytes after rewriting. Physical metadata such as database size, last row ID and revision gaps can reflect shard-wide activity. A tenant binding does not provide complete metadata isolation. Keep large result sets paginated.

Each batch belongs to one client or one session. Start with `withSession('first-primary')` when the first read must use the primary. Resume a bookmark only on its originating tenant and shard. Discard bookmarks after a move. A batch is atomic within one D1 database.

A tenant gateway rejects requests without a tenant. A separate global gateway accepts only the unscoped `d1works(env.GLOBAL)` client. Both ends require protocol version 1. Deploy matching client and gateway versions together. A rejected or lost response may follow an executed write. Use idempotent operations where retries matter.

## Errors

The raw client surfaces a `D1WorksError` with a `code` for gateway errors. Drizzle can wrap the original error in `cause`.

| Code | Meaning |
| --- | --- |
| `SCOPE_MISMATCH` | Wrong gateway mode or session shard |
| `UNKNOWN_TENANT` | Missing or inactive placement |
| `SCHEMA_MISMATCH` | Invalid table metadata or incompatible registry schema version |
| `UNSUPPORTED_SQL` | Outside the scoped SQL subset |
| `LIMIT_EXCEEDED` | SQL byte or parameter limit |
| `INVALID_REQUEST`, `INVALID_CONFIG`, `VERSION_MISMATCH` | Check request, configuration and client/gateway versions |
| `D1_ERROR` | Native database operation failed |

## Explicit reads across tenants

```ts
import { aggregate } from 'd1works'
const result = await aggregate(env.GATEWAY, {
  tenants: authorizedWorkspaceIds, table: 'readings', column: 'amount',
})
```

The table must be in the migrated schema. Each of 1–100 distinct tenants gets one read, four at a time. Stay within the calling Worker's invocation and subrequest budgets. The response includes rows, non-null count, sum, weighted average, minimum and maximum. A failed read fails the report. There is no consistent cross-shard snapshot. Use finite values that fit JavaScript number precision.
