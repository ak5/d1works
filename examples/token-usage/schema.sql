CREATE TABLE prompts (
  id TEXT PRIMARY KEY NOT NULL,
  instructions TEXT NOT NULL,
  embedding_id TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE model_calls (
  id TEXT PRIMARY KEY NOT NULL,
  prompt_id TEXT NOT NULL,
  prompt_revision INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0)
);
--> statement-breakpoint
CREATE INDEX calls_by_prompt_time ON model_calls (prompt_id, started_at);
