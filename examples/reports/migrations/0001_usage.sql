-- Synthetic data for a reporting Worker. The application owns the source rows.
CREATE TABLE model_calls (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt TEXT NOT NULL,
  input_tokens INTEGER NOT NULL
);
INSERT INTO model_calls VALUES
  (1, '2026-12-01', 'small', 'Summarize ticket 1042', 900),
  (2, '2026-12-01', 'small', 'Summarize ticket 1043', 1100),
  (3, '2026-12-01', 'large', 'Draft a reply to ticket 1043', 3200);

-- This demo takes one snapshot. The reporting Worker can only read this table.
CREATE TABLE daily_usage (
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  PRIMARY KEY (day, model)
) WITHOUT ROWID;
INSERT INTO daily_usage
SELECT day, model, count(*), sum(input_tokens) FROM model_calls GROUP BY day, model;
