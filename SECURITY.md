# Reporting a security issue

Use the private reporting form at https://github.com/ak5/d1works/security/advisories/new to report a possible tenant isolation failure or other security issue. Include the release, a minimal schema and synthetic reproduction steps. Keep credentials, account identifiers and real tenant records out of reports. Please avoid posting sensitive reports to public issues.

## Trust boundary

Direct shard selection returns a D1 binding with access to the full database. Authorize the tenant before choosing a shard. Include a tenant filter on shared rows and use distinct series keys for reports that must stay separate. Treat the SQL migrations, compiler inputs and executable config as trusted project code.

Keep the Rust Gateway private and reachable only by trusted application Workers. Authenticate the user in the application. Use application SQL with bound values. Never forward SQL from users or AI models or expose a generic HTTP proxy to the Gateway.

Read access covers all columns, including columns you add later. A read-only Gateway gives the same permissions to every caller. A [service role](gateway/README.md#service-roles) gives a Worker its own permissions through the `Access` service binding. Treat everyone who can change the Gateway, the caller or their bindings as a trusted administrator. Keep raw D1, global and more privileged bindings out of restricted Workers.

By default, a read grant includes all rows. A [scoped role](gateway/README.md#limit-reads-to-one-account) filters reads by the account ID the calling Worker supplies. The Worker can select any account. Verify membership before creating the client and keep the client local to that request. The Gateway does not verify user identity or membership. D1 metadata can reflect activity across the database. Keep the scope column out of update grants unless that service may transfer data between accounts.

An update grant permits changes to the named columns on **any matching rows**. A `WHERE` clause can match every row. Validate business rules and user access in the application. The Gateway checks the SQL against the deployed permissions. The CLI checks your local migrations. Verify the live schema, triggers, conflict policies and foreign keys before granting access and after every schema change. A different live schema can allow indirect writes.

A tenant Gateway accepts any configured tenant from a trusted caller. Verify the user's access to the requested tenant before opening the binding.

Keep migration authors and administrators trusted. Only give the private gateway the bindings it needs. Give your application the tenant service binding. Reserve global access, raw shard access and the registry for separately authorized code. Verify all physical schemas before deployment. Static tenant maps remain effective until a new deployment replaces them.

The alpha has no independent security audit or production isolation guarantee. Test with synthetic data.
