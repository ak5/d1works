CREATE TABLE shards (
  binding TEXT PRIMARY KEY NOT NULL,
  dedicated INTEGER NOT NULL CHECK(dedicated IN (0,1)),
  status TEXT NOT NULL CHECK(status IN ('pending','ready','failed')),
  version INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
--> statement-breakpoint
CREATE TABLE tenants (
  tenant_id TEXT PRIMARY KEY NOT NULL,
  binding TEXT NOT NULL REFERENCES shards(binding),
  status TEXT NOT NULL CHECK(status IN ('active','paused'))
);
--> statement-breakpoint
CREATE TABLE bindings (
  binding TEXT PRIMARY KEY NOT NULL,
  database_id TEXT NOT NULL UNIQUE
);
