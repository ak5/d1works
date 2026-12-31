# Configure D1Works

The [quickstart](../README.md) uses a static map and an existing D1 database. The CLI runs locally and never creates, migrates or deploys remote resources. Use your authorized Cloudflare account and your normal migration process for live changes.

## From application migrations to a gateway

```sh
pnpm exec d1works init --migrations ./drizzle
# Fill in d1works.json with your own Worker name, shard UUIDs and tenant IDs.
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
    "workspace-a": "SHARD_001",
    "workspace-b": "SHARD_001",
    "workspace-c": "SHARD_002"
  }
}
```

In this example, two workspaces share a database. The third has exclusive placement by configuration. Keep that binding reserved for the third workspace. The same physical schema and gateway rules apply to all three. Bindings use `SHARD_` and digits. Tenant IDs accept 1–128 ASCII letters, digits, underscores or hyphens.

The CLI reads either top-level `*.sql` files or `*/migration.sql` folders in [Wrangler migration order](https://developers.cloudflare.com/d1/reference/migrations/). Pick one layout per directory. D1Works supports multiple statements, semicolons in strings and triggers, and Drizzle statement breakpoints. Each file is a migration. Omit explicit transaction commands. Keep each statement within D1's 100 KB limit. Migrations must be able to build the schema from an empty database.

### Keys and visibility

Keep global migrations for users, subscriptions and membership in a separate directory. Apply tenant migrations to **every** shard before routing requests to it. Use the schema from a shared shard even for dedicated tenants.

- Define `tenant_id TEXT NOT NULL` with binary comparison on every tenant table. Use lowercase ASCII identifiers with letters, digits and underscores. Start with a letter or underscore. Reserve `tenant_id`, row ID aliases and internal table names.
- Use a composite primary key starting with `tenant_id` and one or more non-null application keys. Include the binary tenant key in every unique constraint. Index the tenant and frequently filtered fields together.
- Pair `tenant_id` on both sides of every foreign key. List referenced fields explicitly. Avoid cycles and actions that set the tenant key to null or a default.
- Omit the physical tenant field from application SQL and logical Drizzle models. Keep a separate physical migration definition if you use Drizzle Kit. A logical model alone would generate keys without the tenant.
- Include SQL emitted by `temporalDDL(table, { tenant: true })` or `materializedView(...).migration` in the migration source. The CLI verifies matching generated tables and triggers before exposing them as read-only. The history table alone may have a shard-wide integer revision key. Views, arbitrary triggers, virtual tables and generated columns are outside this alpha.

A schema with only `PRIMARY KEY(id)` requires an application migration before pooling. D1Works never guesses tenant ownership or alters your live schema. Use explicit row IDs. For identifiers independent of placement, a text key with an application-generated UUID is a simple choice.

### Moving or adding tenants

For a new workspace, add a mapping to a ready pool, regenerate and deploy. No new tables or row copies are needed. For a new shard, apply the complete migration set before adding tenants. To move a workspace, withdraw its route, deploy and drain all in-flight operations. Copy only its rows, verify every table and foreign key, then publish the new route. Keep the old copy for recovery and discard session bookmarks from the old shard. Avoid routing to both copies at once.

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
