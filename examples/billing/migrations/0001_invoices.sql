CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'paid')),
  paid_at INTEGER
);

CREATE TABLE payments (
  invoice_id INTEGER PRIMARY KEY REFERENCES invoices(id),
  provider_ref TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

-- An imported payment awaits reconciliation. Invoice 1043 has no payment.
INSERT INTO invoices VALUES (1042, 12500, 'open', NULL), (1043, 2800, 'open', NULL);
INSERT INTO payments VALUES (1042, 'test-payment-1042', 1796126400);
