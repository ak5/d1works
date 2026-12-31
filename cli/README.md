# Sharding across D1 databases

The D1Works gateway routes queries to D1 databases by tenant ID. Your app connects to the gateway through a private Worker binding. The D1Works commands run on your computer. Wrangler can also change resources in your Cloudflare account.

## Try the documents example

This example uses three customers and two local D1 databases. Atlas and Birch share the first database. Cedar uses the second. Each customer has a document with ID `42`.

Run the same query for all three customers to test [routing and filtering](../README.md#sharding-across-d1-databases). You do not need a Cloudflare account.

### 1. Create a test project

Use Node.js 22.18 or later and pnpm 10. In an empty directory, [install D1Works](../README.md#install). Install Wrangler. Create the configuration and the [sample migration](schema.sql).

```sh
pnpm add -D wrangler@4.166.0
pnpm exec d1works init
```

The `init` command creates `d1works.json` and `migrations/tenant/0001_documents.sql`. Replace the contents of `d1works.json` with this configuration. The example uses two dummy database IDs.

```json
{
  "name": "documents-gateway",
  "migrations": "migrations/tenant",
  "shards": {
    "SHARD_001": "00000000-0000-4000-8000-000000000001",
    "SHARD_002": "00000000-0000-4000-8000-000000000002"
  },
  "tenants": {
    "atlas": "SHARD_001",
    "birch": "SHARD_001",
    "cedar": "SHARD_002"
  }
}
```

### 2. Prepare the gateway and both databases

Check the keys in the SQL migration. Generate the private Worker configuration. Apply the same migration to both databases. Use `--persist-to .wrangler/state` so the migrations and the app use the same local data.

```sh
pnpm exec d1works check
pnpm exec d1works generate
pnpm exec wrangler d1 migrations apply SHARD_001 --local --config .d1works/wrangler.json --persist-to .wrangler/state
pnpm exec wrangler d1 migrations apply SHARD_002 --local --config .d1works/wrangler.json --persist-to .wrangler/state
```

### 3. Connect the test app

Create `wrangler.json` in the project directory. The service binding gives the app a private connection to the gateway through `env.GATEWAY`.

```json
{
  "name": "documents-demo",
  "main": "index.js",
  "compatibility_date": "2026-10-23",
  "services": [{ "binding": "GATEWAY", "service": "documents-gateway" }]
}
```

Create `index.js` in the same directory. **Use this app only for local tests.** It reads all three tenants without checking user permissions.

```js
import { d1works } from 'd1works'

export default {
  async fetch(request, env) {
    const titles = {}
    const documents = { atlas: 'Budget', birch: 'Roadmap', cedar: 'Forecast' }
    for (const [tenant, title] of Object.entries(documents)) {
      const db = d1works(env.GATEWAY, { tenant })
      await db.prepare('INSERT INTO documents (id, title) VALUES (?, ?) ON CONFLICT (id) DO NOTHING')
        .bind(42, title).run()
      titles[tenant] = await db.prepare('SELECT title FROM documents WHERE id = ?')
        .bind(42).first('title')
    }
    return Response.json(titles)
  },
}
```

### 4. Check the result

Start both Workers locally. Open the local URL that Wrangler prints.

```sh
pnpm exec wrangler dev --local --config wrangler.json --config .d1works/wrangler.json
```

The app inserts each document once. The same query returns a different title for each tenant.

```json
{"atlas":"Budget","birch":"Roadmap","cedar":"Forecast"}
```

Press Ctrl+C to stop both Workers.

## How the gateway routes a query

The [client](../src/index.ts) sends the tenant ID, SQL and bound values to the [gateway](../rust/src/routing.rs). The gateway looks up the database in the tenant map. It limits the query to that tenant’s rows.

For Atlas, the query in the example has the same effect as this SQL on `SHARD_001`.

```sql
SELECT title FROM documents WHERE tenant_id = 'atlas' AND id = 42
```

For Cedar, the gateway sends the query to `SHARD_002` and filters on `cedar`. The gateway supplies `tenant_id` for inserts and limits updates and deletes to the selected tenant. It rejects [unsupported SQL](../compatibility/README.md#sql-and-isolation) before it reaches D1.

**Keep the gateway private.** Any Worker with access to the gateway can select any configured tenant. Verify the user’s access before you open a client. Pass user input as bound values. Never forward SQL from a user.

### Query the same table with Drizzle

Pass the D1Works client to the standard Drizzle driver. Omit `tenant_id` from the table definition for queries. Use the [SQL migration](schema.sql) to create the actual table.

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
const db = drizzle(d1works(env.GATEWAY, { tenant: tenantId }))
const row = await db.select({ title: documents.title }).from(documents)
  .where(eq(documents.id, 42)).get()
const title = row?.title
```

The database uses `PRIMARY KEY (tenant_id, id)`. This lets Atlas and Birch both use ID `42`. Your app must supply the IDs. The composite key cannot generate a separate sequence of numbers for each tenant.

## From application migrations to a gateway

In your own Worker project, [install D1Works](../README.md#install). Install Wrangler with `pnpm add -D wrangler@4.166.0`. Choose one starting point.

- For a new project, run `pnpm exec d1works init` to start with the documents migration.
- If you already have [SQL migrations with tenant keys](#keys-and-visibility), run `pnpm exec d1works init --migrations ./drizzle`. Replace `./drizzle` with your migration directory.

Edit `d1works.json`. Set the Worker name, database IDs and tenant IDs. Then check the migrations and prepare the gateway.

```sh
pnpm exec d1works check
pnpm exec d1works generate
pnpm exec wrangler deploy --dry-run --config .d1works/wrangler.json
```

- `init` writes a new config and refuses to replace an existing one. Without `--migrations`, it creates [example SQL](schema.sql) only if the default directory does not exist.
- `check` replays trusted migrations in disposable SQLite, inspects schema metadata, verifies keys, routes and limits, and reports a schema fingerprint. This is an offline check. Verify each real database separately.
- `generate` runs the same checks and copies the prebuilt Worker, Wasm and private Wrangler config into `.d1works/` next to your config. It disables workers.dev and previews. Use an unused Worker name and check for any public routes before deployment. The generated directory is disposable.
- Use `--config path/to/d1works.json` to select a project. Migration paths are relative to the config. Give each environment its own directory. Keep the real config, local fleet, exports and credentials private.

```json
{
  "name": "my-app-gateway",
  "migrations": "drizzle",
  "shards": {
    "SHARD_001": "POOL_D1_UUID",
    "SHARD_002": "DEDICATED_D1_UUID"
  },
  "tenants": {
    "atlas": "SHARD_001",
    "birch": "SHARD_001",
    "cedar": "SHARD_002"
  }
}
```

In this example, `atlas` and `birch` share `SHARD_001`. Only `cedar` uses `SHARD_002`. To keep its database separate, reserve `SHARD_002` for that tenant. Use the same tables and keys on both shards.

Start each database binding name with `SHARD_` followed by digits. Use 1–128 ASCII letters, digits, underscores or hyphens for tenant IDs.

The CLI reads either top-level `*.sql` files or `*/migration.sql` folders in [Wrangler migration order](https://developers.cloudflare.com/d1/reference/migrations/). Pick one layout per directory. D1Works supports multiple statements, semicolons in strings and triggers, and Drizzle statement breakpoints. Each file is a migration. Omit explicit transaction commands. Keep each statement within D1's 100 KB limit. Migrations must be able to build the schema from an empty database.

### Keys and visibility

Keep global migrations for users, subscriptions and membership in a separate directory. Apply tenant migrations to **every** shard before routing requests to it. Use the schema from a shared shard even for dedicated tenants.

- Define `tenant_id TEXT NOT NULL` with binary comparison on every tenant table. Use lowercase ASCII identifiers with letters, digits and underscores. Start with a letter or underscore. Reserve `tenant_id`, row ID aliases and internal table names.
- Use a composite primary key starting with `tenant_id` and one or more non-null application keys. Include the binary tenant key in every unique constraint. Index the tenant and frequently filtered fields together.
- Pair `tenant_id` on both sides of every foreign key. List referenced fields explicitly. Avoid cycles and actions that set the tenant key to null or a default.
- Omit the physical tenant field from application SQL and logical Drizzle models. Keep a separate physical migration definition if you use Drizzle Kit. A logical model alone would generate keys without the tenant.
- Include SQL emitted by `temporalDDL(table, { tenant: true })` or `materializedView(...).migration` in the migration source. The CLI verifies matching generated tables and triggers before exposing them as read-only. The history table alone may have a shard-wide integer revision key. Views, arbitrary triggers, virtual tables and generated columns are outside this alpha.

A schema with only `PRIMARY KEY(id)` requires an application migration before pooling. D1Works never guesses tenant ownership or alters your live schema. Use explicit row IDs. For identifiers independent of placement, a text key with an application-generated UUID is a simple choice.

### Deploy the gateway

Choose an unused name for the gateway. Set the D1 database ID for each shard. Keep `d1works.json` and `.d1works/` private. Run `check`, `generate` and the Wrangler dry run above before deployment.

**These commands change your Cloudflare account and can incur charges.** For each new, empty database, replace `SHARD_001` with its binding name. For existing databases, use your app’s migration process.

```sh
pnpm exec wrangler d1 migrations apply SHARD_001 --remote --config .d1works/wrangler.json
```

Verify the schema on every shard. Then deploy the gateway.

```sh
pnpm exec wrangler deploy --config .d1works/wrangler.json
```

Add the service binding to your app’s Wrangler configuration. Use the gateway name from `d1works.json`.

```json
{
  "services": [{ "binding": "GATEWAY", "service": "my-app-gateway" }]
}
```

Keep the gateway private. In your app, verify the user’s access to the tenant before you [create the D1Works client](../README.md#sharding-across-d1-databases). Deploy your app with the same D1Works version as the gateway.

### Moving or adding tenants

To add a tenant to an existing shard, update the tenant map. Run `d1works generate` and deploy the gateway again. The new tenant uses the existing tables. For a new shard, apply all migrations before adding tenants.

To move a tenant to another shard, follow these steps.

1. Remove the tenant’s route and deploy the gateway.
2. Wait for all active operations to finish.
3. Copy only that tenant’s rows to the destination.
4. Verify each table and its foreign keys.
5. Discard session bookmarks from the old shard.
6. Publish the new route. Keep the old copy for recovery.

Never route requests to both copies at once.

### Global and registry services

The default Worker binds only the configured shards. To use a separate unscoped service, add a distinct `"global": "GLOBAL_D1_UUID"`, then run `pnpm exec d1works generate --global`. This emits `.d1works/global.json` for `<name>-global`. Only this service accepts `d1works(env.GLOBAL)`. Keep it out of tenant-only applications.

For experimental live routing replace the entire `tenants` property with `"registry": "REGISTRY_D1_UUID"`. Use a dedicated registry database. Apply [global.sql](global.sql) there and populate `shards` and `tenants` separately. Use the tenant migration count from `check` for each verified shard's version. The registry needs no tenant data. Each request or batch adds one D1 lookup. Routing requires an active tenant and a ready shard at that version. The gateway rejects global queries even though it has a registry binding. Adding a Worker binding requires redeployment.

Static maps are snapshots. An already deployed map remains in effect after local changes. The serialized routing variable must fit 5,000 bytes. A registry removes the tenant map from this limit, while table metadata still counts. A registry pause cannot recall a query that has passed its lookup. Drain writers before a move.

## Local fleet experiments

The offline administrator maintains `DB.sqlite` and one SQLite file per shard under `.wrangler/fleet`. Select another directory with `--dir`. Run one administrator at a time. The fleet reads the project's migrations or an explicit `--migrations <directory>`. Its placements are independent of the deployment config. Nothing here updates a live database.

```sh
pnpm exec d1works migrate:global
pnpm exec d1works tenant:create a
pnpm exec d1works tenant:create b
pnpm exec d1works tenant:create c --dedicated
pnpm exec d1works migrate:all
pnpm exec d1works migrate:status
pnpm exec d1works routes
```

Tenants `a` and `b` share the first pool. New tenants use the least populated ready pool. Use `shard:create` for another pool. Each local migration commits with its SHA-256 ledger entry. The CLI verifies schema fingerprints and applied hashes. A failed shard leaves the ready set. After fixing the underlying issue, repeat `migrate:all` or run `migrate:tenant a` for the whole shard. Restore changed migration files from source control. Never edit a ledger to force a match.

Use `tenant:list`, `tenant:inspect a` and `tenant:export a` to inspect local state. Use `binding:set SHARD_001 <uuid>` for every active binding if you need `routes --wrangler` from the offline fleet. That command emits JSON referencing the locally installed Worker. Use `--registry` with a separate `binding:set DB <uuid>` for the registry. For ordinary deployments use the project config and `generate`.

### Experimental paused promotion

```sh
pnpm exec d1works tenant:pause a
pnpm exec d1works shard:create --dedicated
# Use the returned binding in place of SHARD_003.
pnpm exec d1works tenant:promote a SHARD_003
pnpm exec d1works tenant:inspect a
pnpm exec d1works tenant:resume a
```

Promotion copies plain tables in foreign-key order to an empty, unassigned dedicated shard. It verifies the rows and foreign keys, switches the paused tenant, and leaves the source intact. Local promotion uses a single transaction across attached files. Keep SQLite rollback journals on the same local filesystem. Export and verification load rows into memory. History and rollup tables require a separate data migration.

For contributors, the [private admin experiment](tenant.mjs) and its [D1 tests](../compatibility/migrations.test.mjs) demonstrate a move of at most 500 plain rows using native D1 batches, a verified migration ledger and metadata from `discover`. Stop all writers first. Copy and placement switch have separate commits on D1. A failure can leave a populated destination. Verify both copies before retrying or resuming. The release gateway exposes no remote administration endpoints.
