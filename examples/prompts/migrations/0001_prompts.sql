CREATE TABLE prompt_versions (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  content TEXT NOT NULL,
  embedding_id TEXT NOT NULL,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER CHECK (valid_to IS NULL OR valid_from < valid_to),
  PRIMARY KEY (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX prompt_intervals ON prompt_versions (tenant_id, prompt, valid_from);
--> statement-breakpoint
CREATE TABLE inference_runs (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  effective_at INTEGER NOT NULL,
  input TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
--> statement-breakpoint
CREATE TABLE "prompt_versions__history" (
      _revision INTEGER PRIMARY KEY,
      _recorded_at INTEGER NOT NULL DEFAULT (CAST(round(unixepoch('subsec') * 1000) AS INTEGER)),
      _operation TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      "id" text NOT NULL, "prompt" text NOT NULL, "content" text NOT NULL, "embedding_id" text NOT NULL, "valid_from" integer NOT NULL, "valid_to" integer
    );
--> statement-breakpoint
CREATE INDEX "prompt_versions__history_lookup" ON "prompt_versions__history" ("tenant_id", "id", _revision DESC);
--> statement-breakpoint
INSERT INTO "prompt_versions__history" ("tenant_id", "id", "prompt", "content", "embedding_id", "valid_from", "valid_to", _operation) SELECT "tenant_id", "id", "prompt", "content", "embedding_id", "valid_from", "valid_to", 'insert' FROM "prompt_versions";
--> statement-breakpoint
CREATE TRIGGER "prompt_versions__history_insert" AFTER insert ON "prompt_versions"
      BEGIN
        INSERT INTO "prompt_versions__history" ("tenant_id", "id", "prompt", "content", "embedding_id", "valid_from", "valid_to", _operation) VALUES (NEW."tenant_id", NEW."id", NEW."prompt", NEW."content", NEW."embedding_id", NEW."valid_from", NEW."valid_to", 'insert');
      END;
--> statement-breakpoint
CREATE TRIGGER "prompt_versions__history_update" AFTER update ON "prompt_versions"
      BEGIN SELECT RAISE(ABORT, 'temporal key is immutable') WHERE OLD."tenant_id" IS NOT NEW."tenant_id" OR OLD."id" IS NOT NEW."id";
        INSERT INTO "prompt_versions__history" ("tenant_id", "id", "prompt", "content", "embedding_id", "valid_from", "valid_to", _operation) VALUES (NEW."tenant_id", NEW."id", NEW."prompt", NEW."content", NEW."embedding_id", NEW."valid_from", NEW."valid_to", 'update');
      END;
--> statement-breakpoint
CREATE TRIGGER "prompt_versions__history_delete" AFTER delete ON "prompt_versions"
      BEGIN
        INSERT INTO "prompt_versions__history" ("tenant_id", "id", "prompt", "content", "embedding_id", "valid_from", "valid_to", _operation) VALUES (OLD."tenant_id", OLD."id", OLD."prompt", OLD."content", OLD."embedding_id", OLD."valid_from", OLD."valid_to", 'delete');
      END;
