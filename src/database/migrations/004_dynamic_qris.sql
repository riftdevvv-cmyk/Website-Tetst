ALTER TABLE payment_settings ADD COLUMN qris_static_payload TEXT;
ALTER TABLE payment_settings ADD COLUMN qris_dynamic_enabled INTEGER NOT NULL DEFAULT 0 CHECK (qris_dynamic_enabled IN (0,1));
ALTER TABLE orders ADD COLUMN qris_payload_hash TEXT;
