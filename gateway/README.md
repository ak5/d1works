# D1Works Gateway

**Control how your Workers access Cloudflare D1.**

[![Build and tests](https://github.com/ak5/d1works/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/ak5/d1works/actions/workflows/check.yml) [![MIT license](https://img.shields.io/badge/license-MIT-5960ba)](../LICENSE)

[Install](#install) · [Read-only reports](#read-only-reports-on-one-database) · [Tenant routing](#try-the-shipping-queue) · [Roadmap](#roadmap)

Your billing dashboard needs token totals. The same database contains the full text of customer requests. How do you give the dashboard access to the totals alone?

Give the dashboard a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) to a private Gateway. Give the Gateway the D1 binding. The Gateway checks each statement against the permissions you deploy.

```ts
import { d1works } from 'd1works-gateway'

const reports = d1works(env.REPORTS)
const totals = await reports.prepare(
  'SELECT model, calls, input_tokens FROM daily_usage WHERE day = ? ORDER BY model',
).bind('2026-12-01').all()
```

Use plain SQL or the standard Drizzle D1 driver. Choose one of these configurations for each Gateway.

| Configuration | What the application can do | Example |
| --- | --- | --- |
| [Read-only](#read-only-reports-on-one-database) | Read selected tables in one database. No tenant keys are required. | Finance can see daily token totals. It cannot read the prompt text or change the totals. |
| [Tenant routing](#try-the-shipping-queue) | Select a tenant once. The Gateway chooses its database and adds tenant filters to [supported queries](../compatibility/README.md#gateway-sql-and-isolation). | A warehouse claims order 1042 for one store. Another store can have the same order number. |

Both configurations work independently of [D1Works](../README.md). D1Works can maintain the summary tables. The Gateway controls access to them.

> [!IMPORTANT]
> **Alpha.** Use synthetic data and trusted application code. Keep the Gateway private. Authenticate users in your app and check their access. Never forward SQL from users or AI models. Read the [trust boundary](../SECURITY.md#trust-boundary).

## Install

The `d1works-gateway` archive contains the client, CLI and prebuilt Rust Worker. Gateway runs without [D1Works](../README.md) or Drizzle. Install both products if you also want [row history in tenant queries](../examples/prompts/README.md).

For this checkout, [build the Gateway archive](../CONTRIBUTING.md#gateway-checks) once. Install the printed archive path in your application. You need Node.js 22.18 or later for the CLI. Consumers of the archive do not need Rust.

```sh
pnpm add /path/to/d1works-gateway-0.1.0-alpha.3.tgz
```

## Roadmap

These examples show what we want to build and what you can try in this checkout.

| Use case | Status | How it works |
| --- | --- | --- |
| Read-only reporting | Alpha | Allow a service to read specific tables. Reject writes and queries that refer to other tables. |
| Shared and dedicated databases | Alpha | Map several stores to one shard and give a busy store its own shard. An [experimental registry](#global-and-registry-services) can look up the placement at request time. |
| Reports across databases | Experimental | [Combine counts, sums and averages](../compatibility/README.md#explicit-reads-across-tenants) for an explicit list of authorized tenants. Each tenant gets a separate read. |
| Permissions by service | Planned | Let billing update invoices and let support read them. Give each service its own rights on the same database. |
| Row-level access policies | Planned | Use a verified identity to restrict which accounts a support agent can see. Today your app authorizes the tenant. |
| Usage attribution and quotas | Planned | Show how many rows each customer reads and writes. Refuse subsequent queries when a customer reaches a budget. A query can exceed the remaining budget before D1 reports its cost. |
| Query caching | Planned | Reuse frequent reports within a freshness limit. Keep results separate by tenant and permissions. Today an app can publish [KV snapshots](../integrations/drizzle/timeseries.md#publish-a-disposable-snapshot) itself. |

## Read-only reports on one database

The [reporting example](../examples/reports) has one D1 database and two Workers. The [dashboard](../examples/reports/index.ts) receives only `env.REPORTS`. The Gateway receives `env.DB`.

The [migration](../examples/reports/migrations/0001_usage.sql) creates three sample calls in `model_calls`. It stores a one-time summary in `daily_usage`. The [Gateway configuration](../examples/reports/d1works.json) gives the dashboard access to that summary.

```json
{
  "name": "usage-reports",
  "database": "00000000-0000-4000-8000-000000000001",
  "migrations": "migrations",
  "permissions": { "read": ["daily_usage"] }
}
```

### Run the dashboard locally

Copy [examples/reports](../examples/reports) into an empty directory outside this repository. The database ID is for local use only. Run these commands in the copy.

```sh
pnpm init
pnpm add /path/to/d1works-gateway-0.1.0-alpha.3.tgz
pnpm add -D wrangler@4.166.0
pnpm exec d1works-gateway check
pnpm exec d1works-gateway generate
pnpm exec wrangler d1 migrations apply DB --local --config .d1works/read-only.json --persist-to .wrangler/state
pnpm exec wrangler dev --local --config wrangler.json --config .d1works/read-only.json --persist-to .wrangler/state --port 0 --inspector-port 0
```

Open the local URL that Wrangler prints. The dashboard returns two rows.

| Model | Calls | Input tokens |
| --- | ---: | ---: |
| large | 1 | 3,200 |
| small | 2 | 2,000 |

The Gateway rejects `SELECT prompt FROM model_calls` and `DELETE FROM daily_usage` with `PERMISSION_DENIED`. It checks every statement in a batch before the first one runs. Press Ctrl+C to stop the demo.

### Use Drizzle for the same report

Install `drizzle-orm@0.45.4`. Pass the service client to the standard D1 driver.

```ts
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { d1works } from 'd1works-gateway'

const db = drizzle(d1works(env.REPORTS))
const day = '2026-12-01'
const totals = await db.all(sql`
  SELECT model, calls, input_tokens FROM daily_usage WHERE day = ${day} ORDER BY model
`)
```

### Choose which tables to expose

- Each listed table grants access to **every row and column**. Use a separate summary table if the source contains private data.
- The CLI replays your migrations locally. It rejects unknown tables, SQL views, virtual tables and tables with a `tenant_id` column. Check the deployed schema separately.
- Each caller with this service binding has the same permissions. Keep raw D1 and [global bindings](#global-and-registry-services) out of the dashboard.
- Use the [supported SELECT statements](../compatibility/README.md#gateway-sql-and-isolation). Joins and subqueries can only read listed tables. Writes, schema changes and `exec` are disabled.
- To change access, edit `permissions.read`, run `check` and `generate`, then redeploy the private Worker with `.d1works/read-only.json`. The reporting app cannot choose a role at runtime.

## Try the shipping queue

A warehouse packs orders for three stores. Atlas and Birch share a D1 database. Cedar has a separate database. Each store assigns its own order numbers.

Two employees scan order `1042` for Atlas. Only one can claim it. The order with the same number at each other store must stay in its queue.

The local demo uses two databases on your computer. You do not need a Cloudflare account.

### 1. Create a test project

Copy the [shipping example](../examples/shipping) into an empty directory outside the repository. Keep `orders.ts` and the `migrations` directory together. The [migration](../examples/shipping/migrations/0001_orders.sql) creates the orders table and an index for the shipping queue.

In that directory, [install Gateway](#install). Install Wrangler and specify the migration directory.

```sh
pnpm add -D wrangler@4.166.0
pnpm exec d1works-gateway init --migrations ./migrations
```

Replace the contents of `d1works.json` with this configuration. The two database IDs are for local use only.

```json
{
  "name": "shipping-gateway",
  "migrations": "migrations",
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

Check the keys in the migration. Generate the private Worker configuration. Apply the same migration to both databases. Use `--persist-to .wrangler/state` so the migrations and the app use the same local data.

```sh
pnpm exec d1works-gateway check
pnpm exec d1works-gateway generate
pnpm exec wrangler d1 migrations apply SHARD_001 --local --config .d1works/wrangler.json --persist-to .wrangler/state
pnpm exec wrangler d1 migrations apply SHARD_002 --local --config .d1works/wrangler.json --persist-to .wrangler/state
```

### 3. Connect the shipping app

Create `wrangler.json` next to `orders.ts`. The service binding gives the app a private connection to the gateway through `env.GATEWAY`.

```json
{
  "name": "shipping-demo",
  "main": "index.ts",
  "compatibility_date": "2026-10-23",
  "services": [{ "binding": "GATEWAY", "service": "shipping-gateway" }]
}
```

Create `index.ts` in the same directory. **Run this demo locally only.** It uses fixed employee IDs and accesses all three stores without authentication.

```ts
import { d1works } from 'd1works-gateway'
import { claimOrder, shippingQueue } from './orders'

export default {
  async fetch(request: Request, env: { GATEWAY: Fetcher }) {
    const atlas = d1works(env.GATEWAY, { tenant: 'atlas' })
    const birch = d1works(env.GATEWAY, { tenant: 'birch' })
    const cedar = d1works(env.GATEWAY, { tenant: 'cedar' })

    if (request.method === 'POST') {
      for (const store of [atlas, birch, cedar]) {
        await store.prepare(`
          INSERT INTO orders (order_no, paid_at, status) VALUES (?, unixepoch(), 'paid')
          ON CONFLICT (order_no) DO NOTHING
        `).bind(1042).run()
      }
      const first = await claimOrder(atlas, 1042, 'maya')
      const second = await claimOrder(atlas, 1042, 'sam')
      return Response.json({ first, second })
    }

    return Response.json({
      atlas: await shippingQueue(atlas),
      birch: await shippingQueue(birch),
      cedar: await shippingQueue(cedar),
    })
  },
}
```

### 4. Claim an order and check the queues

Start both Workers locally.

```sh
pnpm exec wrangler dev --local --config wrangler.json --config .d1works/wrangler.json
```

In another terminal, use the local URL that Wrangler prints. The first request creates the three paid orders and tries to claim the Atlas order twice.

```sh
curl -X POST http://localhost:8787/
```

```json
{"first":{"order_no":1042,"claimed_by":"maya"},"second":null}
```

Maya changed the order status from `paid` to `packing`. Sam’s update matched no rows. Repeating the request returns `null` for both claims because the insert preserves existing orders.

Read the three queues.

```sh
curl http://localhost:8787/
```

```json
{"atlas":[],"birch":[1042],"cedar":[1042]}
```

Only Atlas lost an item from its queue. Press Ctrl+C to stop both Workers. The [concurrency test](../compatibility/sharding.test.mjs) also checks two employees who claim an order at the same time.

## How the gateway routes a query

The [client](client.ts) sends the tenant ID, SQL and bound values to the [gateway](rust/src/routing.rs). The gateway selects the database and limits each statement to the tenant’s rows.

For Atlas, the [claim query](../examples/shipping/orders.ts) has the same effect as this SQL on `SHARD_001`.

```sql
UPDATE orders SET status = 'packing', claimed_by = 'maya'
WHERE tenant_id = 'atlas' AND order_no = 1042 AND status = 'paid'
RETURNING order_no, claimed_by
```

The tenant filter keeps Birch’s orders separate. D1 checks the order status and updates it in one statement. The gateway routes Cedar to `SHARD_002`. It rejects [unsupported SQL](../compatibility/README.md#gateway-sql-and-isolation) before it reaches D1.

**Keep the gateway private.** Any Worker with access to the gateway can select any configured tenant. Verify the employee’s access to the store before you open a client. Get the employee ID from the authenticated session. Pass user input as bound values. Never forward SQL from a user.

### Query the same table with Drizzle

Install `drizzle-orm@0.45.4`. Pass the Gateway client to the standard Drizzle driver. Omit `tenant_id` from the table definition for queries. Use the [SQL migration](../examples/shipping/migrations/0001_orders.sql) to create the actual table.

```ts
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { d1works } from 'd1works-gateway'

const orders = sqliteTable('orders', {
  orderNo: integer('order_no').primaryKey(),
  paidAt: integer('paid_at').notNull(),
  status: text().notNull(),
  claimedBy: text('claimed_by'),
})
const db = drizzle(d1works(env.GATEWAY, { tenant: storeId }))
const claimed = await db.update(orders)
  .set({ status: 'packing', claimedBy: employeeId })
  .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'paid')))
  .returning({ orderNo: orders.orderNo, claimedBy: orders.claimedBy })
  .get()
```

Drizzle’s `get()` returns `undefined` if the update matches no rows. The plain D1 `first()` call returns `null`.

The database uses `PRIMARY KEY (tenant_id, order_no)`. Each store supplies its own order numbers. The composite key cannot generate a separate sequence of numbers for each store.

## From application migrations to a gateway

For a tenant Gateway, [install Gateway](#install) in your Worker project. Install Wrangler with `pnpm add -D wrangler@4.166.0`. Choose one starting point.

- For a new project, run `pnpm exec d1works-gateway init` to start with the documents migration.
- If you already have [SQL migrations with tenant keys](#keys-and-visibility), run `pnpm exec d1works-gateway init --migrations ./drizzle`. Replace `./drizzle` with your migration directory.

Edit `d1works.json`. Set the Worker name, database IDs and tenant IDs. Then check the migrations and prepare the gateway.

```sh
pnpm exec d1works-gateway check
pnpm exec d1works-gateway generate
pnpm exec wrangler deploy --dry-run --config .d1works/wrangler.json
```

- `init` writes a new config and refuses to replace an existing one. Without `--migrations`, it creates [example SQL](cli/schema.sql) only if the default directory does not exist.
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

The CLI reads either top-level `*.sql` files or `*/migration.sql` folders in [Wrangler migration order](https://developers.cloudflare.com/d1/reference/migrations/). Pick one layout per directory. Gateway supports multiple statements, semicolons in strings and triggers, and Drizzle statement breakpoints. Each file is a migration. Omit explicit transaction commands. Keep each statement within D1's 100 KB limit. Migrations must be able to build the schema from an empty database.

### Keys and visibility

Keep global migrations for users, subscriptions and membership in a separate directory. Apply tenant migrations to **every** shard before routing requests to it. Use the schema from a shared shard even for dedicated tenants.

- Define `tenant_id TEXT NOT NULL` with binary comparison on every tenant table. Use lowercase ASCII identifiers with letters, digits and underscores. Start with a letter or underscore. Reserve `tenant_id`, row ID aliases and internal table names.
- Use a composite primary key starting with `tenant_id` and one or more non-null application keys. Include the binary tenant key in every unique constraint. Index the tenant and frequently filtered fields together.
- Pair `tenant_id` on both sides of every foreign key. List referenced fields explicitly. Avoid cycles and actions that set the tenant key to null or a default.
- Omit the physical tenant field from application SQL and logical Drizzle models. Keep a separate physical migration definition if you use Drizzle Kit. A logical model alone would generate keys without the tenant.
- If you also use D1Works, include SQL emitted by `temporalDDL(table, { tenant: true })` or `materializedView(...).migration` in the migration source. The CLI verifies matching generated tables and triggers before exposing them as read-only. The history table alone may have a shard-wide integer revision key. Views, arbitrary triggers, virtual tables and generated columns are outside this alpha.

A schema with only `PRIMARY KEY(id)` requires an application migration before pooling. Gateway never guesses tenant ownership or alters your live schema. Use explicit row IDs. For identifiers independent of placement, a text key with an application-generated UUID is a simple choice.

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

Keep the gateway private. In your app, verify the user’s access to the tenant before you [create the Gateway client](#try-the-shipping-queue). Use the client and Worker from the same Gateway archive.

### Moving or adding tenants

To add a tenant to an existing shard, update the tenant map. Run `d1works-gateway generate` and deploy the gateway again. The new tenant uses the existing tables. For a new shard, apply all migrations before adding tenants.

To move a tenant to another shard, follow these steps.

1. Remove the tenant’s route and deploy the gateway.
2. Wait for all active operations to finish.
3. Copy only that tenant’s rows to the destination.
4. Verify each table and its foreign keys.
5. Discard session bookmarks from the old shard.
6. Publish the new route. Keep the old copy for recovery.

Never route requests to both copies at once.

### Global and registry services

The tenant Worker binds only the configured shards. To use a separate unrestricted service, add a distinct `"global": "GLOBAL_D1_UUID"`, then run `pnpm exec d1works-gateway generate --global`. This emits `.d1works/global.json` for `<name>-global`. Keep this binding out of reporting and tenant applications. The deployed service determines permissions. Both read-only and global clients use `d1works(binding)`.

For experimental live routing replace the entire `tenants` property with `"registry": "REGISTRY_D1_UUID"`. Use a dedicated registry database. Apply [global.sql](cli/global.sql) there and populate `shards` and `tenants` separately. Use the tenant migration count from `check` for each verified shard's version. The registry needs no tenant data. Each request or batch adds one D1 lookup. Routing requires an active tenant and a ready shard at that version. The gateway rejects global queries even though it has a registry binding. Adding a Worker binding requires redeployment.

Static maps are snapshots. An already deployed map remains in effect after local changes. The serialized routing variable must fit 5,000 bytes. A registry removes the tenant map from this limit, while table metadata still counts. A registry pause cannot recall a query that has passed its lookup. Drain writers before a move.

## Local fleet experiments

The offline administrator maintains `DB.sqlite` and one SQLite file per shard under `.wrangler/fleet`. Select another directory with `--dir`. Run one administrator at a time. The fleet reads the project's migrations or an explicit `--migrations <directory>`. Its placements are independent of the deployment config. Nothing here updates a live database.

```sh
pnpm exec d1works-gateway migrate:global
pnpm exec d1works-gateway tenant:create a
pnpm exec d1works-gateway tenant:create b
pnpm exec d1works-gateway tenant:create c --dedicated
pnpm exec d1works-gateway migrate:all
pnpm exec d1works-gateway migrate:status
pnpm exec d1works-gateway routes
```

Tenants `a` and `b` share the first pool. New tenants use the least populated ready pool. Use `shard:create` for another pool. Each local migration commits with its SHA-256 ledger entry. The CLI verifies schema fingerprints and applied hashes. A failed shard leaves the ready set. After fixing the underlying issue, repeat `migrate:all` or run `migrate:tenant a` for the whole shard. Restore changed migration files from source control. Never edit a ledger to force a match.

Use `tenant:list`, `tenant:inspect a` and `tenant:export a` to inspect local state. Use `binding:set SHARD_001 <uuid>` for every active binding if you need `routes --wrangler` from the offline fleet. That command emits JSON referencing the locally installed Worker. Use `--registry` with a separate `binding:set DB <uuid>` for the registry. For ordinary deployments use the project config and `generate`.

### Experimental paused promotion

```sh
pnpm exec d1works-gateway tenant:pause a
pnpm exec d1works-gateway shard:create --dedicated
# Use the returned binding in place of SHARD_003.
pnpm exec d1works-gateway tenant:promote a SHARD_003
pnpm exec d1works-gateway tenant:inspect a
pnpm exec d1works-gateway tenant:resume a
```

Promotion copies plain tables in foreign-key order to an empty, unassigned dedicated shard. It verifies the rows and foreign keys, switches the paused tenant, and leaves the source intact. Local promotion uses a single transaction across attached files. Keep SQLite rollback journals on the same local filesystem. Export and verification load rows into memory. History and rollup tables require a separate data migration.

For contributors, the [private admin experiment](cli/tenant.mjs) and its [D1 tests](../compatibility/migrations.test.mjs) demonstrate a move of at most 500 plain rows using native D1 batches, a verified migration ledger and metadata from `discover`. Stop all writers first. Copy and placement switch have separate commits on D1. A failure can leave a populated destination. Verify both copies before retrying or resuming. The release gateway exposes no remote administration endpoints.
