CREATE TABLE subscriptions (
  account_id TEXT PRIMARY KEY NOT NULL,
  plan TEXT NOT NULL
);

CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES subscriptions(account_id),
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'paid')),
  paid_at INTEGER
);
CREATE INDEX invoices_by_account ON invoices(account_id, status);

CREATE TABLE payments (
  invoice_id INTEGER PRIMARY KEY REFERENCES invoices(id),
  provider_ref TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

-- An imported payment awaits reconciliation. The second invoice belongs to another account.
INSERT INTO subscriptions VALUES ('atlas', 'annual'), ('cedar', 'monthly');
INSERT INTO invoices VALUES (1042, 'atlas', 12500, 'open', NULL), (1043, 'cedar', 2800, 'open', NULL);
INSERT INTO payments VALUES (1042, 'test-payment-1042', 1796126400);
