# Reporting a security issue

Use the private reporting form at https://github.com/ak5/d1works/security/advisories/new to report a possible tenant isolation failure or other security issue. Include the release, a minimal schema and synthetic reproduction steps. Keep credentials, account identifiers and real tenant records out of reports. Please avoid posting sensitive reports to public issues.

## Trust boundary

Direct shard selection returns a D1 binding with access to the full database. Authorize the tenant before choosing a shard. Include a tenant filter on shared rows and use distinct series keys for reports that must stay separate. Treat the SQL migrations, compiler inputs and executable config as trusted project code.

Keep the Rust Gateway private and reachable only by trusted application Workers. Authenticate the user in the application. Use application SQL with bound values. Never forward SQL from users or AI models or expose a generic HTTP proxy to the Gateway.

A read-only Gateway gives every caller access to all rows and columns of each listed table. This includes columns you add later. Check your migrations against the live schema before deployment. The CLI checks the local migrations only. Keep raw D1 and global bindings out of reporting Workers. The binding determines the caller’s permissions. Restrict who can change deployments and bindings.

A tenant Gateway accepts any configured tenant from a trusted caller. Verify the user's access to the requested tenant before opening the binding.

Keep migration authors and administrators trusted. Only give the private gateway the bindings it needs. Give your application the tenant service binding. Reserve global access, raw shard access and the registry for separately authorized code. Verify all physical schemas before deployment. Static tenant maps remain effective until a new deployment replaces them.

The alpha has no independent security audit or production isolation guarantee. Test with synthetic data.
