# D1Works

D1Works is a TypeScript library for Cloudflare D1. Use it to keep earlier versions of rows, calculate hourly totals or limit queries to one workspace.

**[GitHub alpha](https://github.com/ak5/d1works/releases/tag/v0.1.0-alpha.1) · [MIT](LICENSE)** · Use test data only. The alpha has not had an independent [security audit](SECURITY.md).

[Try the example locally](cli/README.md#try-the-documents-example) · [Install](#install) · [Supported SQL and limits](compatibility/README.md)

## What can I do with D1Works?

Suppose your app uses an AI model to summarize documents for several teams. Each team has a workspace. You can use any of the following features on its own.

### Find the prompt a model used

On Monday, your app asked the model for a one-sentence summary. On Friday, you learn that the team wanted three bullet points starting Monday. You correct the start date of the new prompt.

You can now run two reports for Monday.

| Prompt in effect on (`validAt`) | Include changes recorded through (`asOf`) | Prompt |
| --- | --- | --- |
| Monday | Thursday | Summarize in one sentence. |
| Monday | Friday | Summarize in three bullet points. |

Your app supplies the dates when each prompt applies. D1 records when you change the prompt. A [bitemporal query](integrations/drizzle/temporal.md#two-clocks-for-prompts-and-embeddings) uses both dates.

Use [`temporalDDL`](integrations/drizzle/temporal.md) to generate SQL for a history table and triggers. The triggers save a copy of each row on insert, update or delete.

**What did the model actually use?** The [prompt example](examples/prompts/README.md) records the exact prompt revision and embedding ID for each run. Monday’s run still points to the one-sentence prompt.

### Show token use by hour

You run the model 500 times in one hour. A dashboard that calculates token use from the individual runs reads all 500 results each time it loads.

With [hourly reports](integrations/drizzle/timeseries.md), D1 can update the total each time you save a result. The dashboard can then read one summary for that hour. This feature is experimental.

### Share one database and keep each team’s documents separate

If 100 small teams share one D1 database, you maintain one set of tables. To add a column for all 100 teams, you run one migration. Each team must still see only its own documents.

Atlas and Birch both have a document with ID `42`. A lookup by ID alone can return the wrong team’s document. D1Works adds a workspace filter to each query.

| Workspace (`tenant_id`) | Document ID (`id`) | Title (`title`) |
| --- | ---: | --- |
| `atlas` | 42 | Budget |
| `birch` | 42 | Roadmap |

## How the workspace filter works

D1Works calls a workspace a **tenant**. During setup, D1Works reads your SQL migrations and checks the table keys. In [`d1works.json`](cli/README.md#try-the-documents-example), you specify which database holds each workspace.

For each request, check that the signed-in user can access the workspace. Open a client with the verified `workspaceId`. Every query through this client uses that workspace.

`env.GATEWAY` connects your app to a private Cloudflare Worker called the **gateway**.

```ts
import { d1works } from 'd1works'

const db = d1works(env.GATEWAY, { tenant: workspaceId })
const title = await db.prepare('SELECT title FROM documents WHERE id = ?')
  .bind(42)
  .first<string>('title')
```

The same code returns `Budget` for Atlas and `Roadmap` for Birch.

1. The [client](src/index.ts) sends the workspace ID, SQL and values to the gateway.
2. The [gateway](rust/src/routing.rs) uses your configuration to find the workspace’s D1 database.
3. The gateway adds the workspace filter to the SQL. For Atlas, the query has the same effect as this statement.

```sql
SELECT title FROM documents WHERE tenant_id = 'atlas' AND id = 42
```

D1 runs the query and returns the result through the gateway. The gateway adds `tenant_id` to inserts. It limits updates and deletes to the selected workspace. It rejects [unsupported SQL](compatibility/README.md#sql-and-isolation) before it reaches D1.

**Keep the gateway private.** Any Worker with access to the gateway can select any configured workspace. Use SQL from your app. Pass user input as bound values. Never forward SQL from a user.

### Use Drizzle for the same query

Pass the D1Works client to the standard Drizzle driver. Use this table definition for queries only. The gateway supplies `tenant_id`.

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
const db = drizzle(d1works(env.GATEWAY, { tenant: workspaceId }))
const row = await db.select({ title: documents.title }).from(documents)
  .where(eq(documents.id, 42)).get()
const title = row?.title
```

### What changes in D1?

The [SQL migration](cli/schema.sql) uses `PRIMARY KEY (tenant_id, id)`. This lets both teams use ID `42`. Include `tenant_id` in unique keys and foreign keys too. Supply IDs in your app. D1 cannot generate a separate sequence of numbers for each workspace.

Each D1 database that holds workspace data is a **shard**. You can give a busy team its own shard without changing the app’s queries. Apply the same migrations to every shard. Changing the configuration does **not** move existing rows. Follow the [instructions for moving a workspace](cli/README.md#moving-or-adding-tenants).

## Install

Use Node.js 22.18 or later and pnpm 10. Run this command in your app directory.

```sh
pnpm add https://github.com/ak5/d1works/releases/download/v0.1.0-alpha.1/d1works-0.1.0-alpha.1.tgz
```

- **For history or hourly reports**, install Drizzle with `pnpm add drizzle-orm@0.45.4`. The [history](integrations/drizzle/temporal.md) and [report](integrations/drizzle/timeseries.md) helpers work directly with D1. You can skip the gateway.
- **For workspace filters**, [try the local example](cli/README.md#try-the-documents-example) or [connect your app](cli/README.md#from-application-migrations-to-a-gateway). The package includes the compiled Rust Worker. You can use it with or without Drizzle. You do not need Rust tools.

## What does it cost?

- **History** stores a full copy of each changed row. A query for an earlier date can read many versions.
- **Hourly totals** reduced one [local report](results/extensions.json) from 2,880 rows read to 49. Updating the totals immediately added 1,440 writes for 1,440 samples.
- **Workspace filters** add one Worker call per query or batch. We [tested a Drizzle query for one row](compatibility/performance.md) on three Cloudflare deployments. The gateway added 1.65 to 13.19 ms to the median response time compared with adding the filter in the app.

See the [Free and Paid plan estimates](compatibility/platform.md).

[Contributing](CONTRIBUTING.md) · [Benchmark method](compatibility/benchmarks.md) · [Worker experiments](compatibility/transport.md) · [Prior work](compatibility/prior-art.md)
