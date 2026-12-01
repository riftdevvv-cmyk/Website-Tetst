ALTER TABLE payment_notifications ADD COLUMN result_status TEXT NOT NULL DEFAULT 'UNMATCHED';

UPDATE payment_notifications
SET result_status = CASE status
  WHEN 'matched' THEN 'MATCHED_PAID'
  WHEN 'duplicate' THEN 'DUPLICATE'
  WHEN 'rejected' THEN 'REJECTED'
  ELSE 'UNMATCHED'
END;

CREATE TABLE order_fulfillments (
  order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  delivery_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);