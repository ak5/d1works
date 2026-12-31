CREATE TABLE owners (
  tenant_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
--> statement-breakpoint
CREATE TABLE documents (
  tenant_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  title TEXT NOT NULL,
  owner_id INTEGER,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES owners (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX documents_owner ON documents (tenant_id, owner_id);
