ALTER TABLE orders ADD COLUMN payment_status_token_hash TEXT;
ALTER TABLE payment_notifications ADD COLUMN event_id TEXT;
ALTER TABLE payment_notifications ADD COLUMN notification_text TEXT;
ALTER TABLE payment_notifications ADD COLUMN reviewed_at TEXT;
ALTER TABLE payment_notifications ADD COLUMN reviewed_by INTEGER REFERENCES admins(id);
ALTER TABLE payment_notifications ADD COLUMN review_evidence TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS payment_notifications_event_id_idx ON payment_notifications(event_id) WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_payment_match_idx ON orders(payment_total_cents,payment_status,expires_at);