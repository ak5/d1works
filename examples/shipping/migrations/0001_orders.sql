CREATE TABLE orders (
  tenant_id TEXT NOT NULL,
  order_no INTEGER NOT NULL,
  paid_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  claimed_by TEXT,
  PRIMARY KEY (tenant_id, order_no)
);
CREATE INDEX shipping_queue ON orders (tenant_id, status, paid_at, order_no);
