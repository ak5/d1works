# D1Works

Use Cloudflare D1 with tenant routing, row history and time-aware queries. Open a binding once for an authorized workspace, then run ordinary D1 statements or pass it to the official Drizzle driver.

```ts
import { drizzle } from 'drizzle-orm/d1'
import { d1works } from 'd1works'

const binding = d1works(env.GATEWAY, { tenant: workspaceId })
const db = drizzle(binding, { schema })
```

**GitHub alpha · MIT · self-hosted.** The package includes the TypeScript client, declarations, CLI and a compiled Rust Worker. It requires no Rust toolchain in your app. Use synthetic data while evaluating the alpha. See the [compatibility matrix](compatibility/README.md) and [security guidance](SECURITY.md).

- **Tenant routing** lets small workspaces share a shard and larger ones use dedicated databases. Each shard has the same tables. A tenant's rows live on one shard.
- **[Bitemporal queries](integrations/drizzle/temporal.md)** answer “Which prompt was effective on Monday, based on what we knew on Wednesday?” The [inference example](examples/prompts/README.md) pins the exact prompt revision and embedding reference used for a run.
- **[Hourly rollups](integrations/drizzle/timeseries.md)** trade extra writes for fewer reads on repeated reports. Rollups, KV snapshots, live routing, promotion and cross-tenant aggregation are experimental.

For a single database you can use the temporal and time-series helpers directly on a D1 binding. The private gateway handles tenant routing and SQL rewriting.

## Install

Use Node 22.18+ and pnpm 10. In your application directory, install the [GitHub prerelease](https://github.com/ak5/d1works/releases/tag/v0.1.0-alpha.1).

```sh
pnpm add https://github.com/ak5/d1works/releases/download/v0.1.0-alpha.1/d1works-0.1.0-alpha.1.tgz
pnpm add -D wrangler@4.166.0
```

Drizzle is optional. For the typed examples run `pnpm add drizzle-orm@0.45.4`.

## Route two workspaces to one D1 database

1. Run `pnpm exec d1works init` to create `d1works.json` and a sample migration in a new `migrations/tenant` directory. To point at your own tenant SQL files instead, run `pnpm exec d1works init --migrations ./drizzle`. The CLI leaves existing migrations alone.
2. Use a fresh D1 database in your own account. Choose a unique Worker name and put the database UUID in the config. Keep your real tenant map and generated assets private.

```json
{
  "name": "my-app-gateway",
  "migrations": "migrations/tenant",
  "shards": { "SHARD_001": "REPLACE_WITH_D1_UUID" },
  "tenants": { "a": "SHARD_001", "b": "SHARD_001" }
}
```

3. Validate the SQL and generate the private Worker. Try the schema with local D1 first.

```sh
pnpm exec d1works check
pnpm exec d1works generate
pnpm exec wrangler d1 migrations apply SHARD_001 --local --config .d1works/wrangler.json
pnpm exec wrangler deploy --dry-run --config .d1works/wrangler.json
```

4. When ready, apply the migrations to the fresh remote shard and deploy the gateway. These commands modify your Cloudflare account and may incur charges. For databases with an existing migration ledger, use your application's migration process and verify the resulting schema on every shard.

```sh
pnpm exec wrangler d1 migrations apply SHARD_001 --remote --config .d1works/wrangler.json
pnpm exec wrangler deploy --config .d1works/wrangler.json
```

5. Add this service binding to the calling Worker's Wrangler config and deploy that Worker. The gateway has no public URL.

```json
{
  "services": [{ "binding": "GATEWAY", "service": "my-app-gateway" }]
}
```

Authenticate the user and authorize their workspace in your Worker before creating the binding. Anyone with the service binding can request any routed tenant. Use trusted application SQL and bound values. Never proxy user SQL or let callers select an unchecked workspace.

### Raw D1

```ts
import { d1works } from 'd1works'

const db = d1works(env.GATEWAY, { tenant: authorizedWorkspace })
const results = await db.batch([
  db.prepare('INSERT INTO documents(id, title) VALUES (?, ?)').bind(42, 'Draft'),
  db.prepare('SELECT * FROM documents WHERE id = ?').bind(42),
])
// results[1].results contains [{ id: 42, title: 'Draft', owner_id: null }]
```

### Drizzle

Use a logical table declaration for application queries. Keep the tenant-aware physical keys in your [SQL migrations](cli/schema.sql).

```ts
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { d1works } from 'd1works'

const documents = sqliteTable('documents', {
  id: integer().primaryKey(),
  title: text().notNull(),
  ownerId: integer('owner_id'),
})
const db = drizzle(d1works(env.GATEWAY, { tenant: authorizedWorkspace }))
const document = await db.select().from(documents).where(eq(documents.id, 42)).get()
```

The database can hold document 42 for both workspaces. Supply logical IDs in the app. Use `crypto.randomUUID()` for text IDs or supply explicit integers. SQLite auto-increment applies to a single integer primary key and cannot allocate separate sequences within a composite key. Use `RETURNING id` to read a logical ID.

## How it works

Drizzle compiles SQLite SQL. The [adapter](src/index.ts) sends SQL and bindings in one private request per execution or batch. The [gateway](rust/src/routing.rs) parses supported SQL, selects the shard, adds a bound tenant parameter and invokes D1. A point lookup becomes a query like this.

```sql
WITH documents AS (
  SELECT id, title, owner_id FROM main.documents WHERE tenant_id = ?2
)
SELECT * FROM documents WHERE id = ?1
```

Each referenced table gets a scoped projection, preserving outer joins and the logical shape of `SELECT *`. Writes add tenant keys, conflict targets and predicates. Unsupported statements fail before the batch reaches the shard. The gateway reserves one of D1's 100 bound parameters.

Static routes need no registry lookup. Apply the same migrations to a new shard before adding it to the config. Adding a tenant to an existing shard changes only the map. Generate and redeploy after each change. Changing an existing tenant's route does **not** move rows. See the [fleet guide](cli/README.md) for migrations, a separate global gateway and paused moves.

## Performance and development

The [deployed comparison](compatibility/performance.md) measures direct D1, manually scoped queries on the same shard, the Rust gateway and live routing. Use [Free and Paid capacity estimates](compatibility/platform.md) to budget requests, CPU and row operations. A [local temporal and rollup workload](results/extensions.json) reduced a repeated hourly report from 2,880 rows read to 49. Immediate maintenance added 1,440 writes during ingestion.

See [benchmark methodology](compatibility/benchmarks.md), [transport and compute experiments](compatibility/transport.md), [prior work](compatibility/prior-art.md) and [contributor instructions](CONTRIBUTING.md).
