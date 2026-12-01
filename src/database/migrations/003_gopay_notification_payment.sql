ALTER TABLE orders ADD COLUMN payment_suffix_cents INTEGER;
ALTER TABLE orders ADD COLUMN payment_total_cents INTEGER;
ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE orders ADD COLUMN payment_reference TEXT;
ALTER TABLE orders ADD COLUMN payment_source TEXT;
ALTER TABLE orders ADD COLUMN payment_detected_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS orders_payment_suffix_active_idx ON orders(payment_suffix_cents) WHERE payment_status='PENDING' AND payment_suffix_cents IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_payment_status_idx ON orders(payment_status, expires_at);

CREATE TABLE IF NOT EXISTS payment_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  merchant_name TEXT NOT NULL DEFAULT 'VexilStore',
  instructions TEXT NOT NULL DEFAULT 'Bayar sesuai total unik yang tertera. Jangan ubah nominal.',
  qris_image_path TEXT,
  unique_amount_enabled INTEGER NOT NULL DEFAULT 1 CHECK (unique_amount_enabled IN (0,1)),
  unique_min_cents INTEGER NOT NULL DEFAULT 101 CHECK (unique_min_cents >= 1),
  unique_max_cents INTEGER NOT NULL DEFAULT 999 CHECK (unique_max_cents >= unique_min_cents),
  duration_seconds INTEGER NOT NULL DEFAULT 1800,
  gopay_package TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO payment_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS payment_devices (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  device_key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  last_seen_at TEXT,
  last_notification_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS payment_devices_active_idx ON payment_devices(active, revoked_at);

CREATE TABLE IF NOT EXISTS payment_notifications (
  id INTEGER PRIMARY KEY,
  device_id INTEGER REFERENCES payment_devices(id) ON DELETE SET NULL,
  payload_hash TEXT NOT NULL UNIQUE,
  package_name TEXT,
  title TEXT,
  raw_amount_cents INTEGER,
  raw_reference TEXT,
  raw_time TEXT,
  sanitized_payload TEXT NOT NULL DEFAULT '{}',
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','matched','duplicate','needs_review','rejected','failed')),
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS payment_notifications_status_idx ON payment_notifications(status, received_at);
CREATE INDEX IF NOT EXISTS payment_notifications_order_idx ON payment_notifications(order_id);

CREATE TABLE IF NOT EXISTS payment_transactions (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  device_id INTEGER REFERENCES payment_devices(id) ON DELETE SET NULL,
  notification_id INTEGER REFERENCES payment_notifications(id) ON DELETE SET NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  reference TEXT,
  transaction_time TEXT,
  source TEXT NOT NULL DEFAULT 'gopay_notification',
  match_status TEXT NOT NULL DEFAULT 'needs_review' CHECK (match_status IN ('matched','needs_review','failed','duplicate','expired','mismatch')),
  payload_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(order_id, payload_hash)
);
CREATE INDEX IF NOT EXISTS payment_transactions_order_idx ON payment_transactions(order_id, match_status);
CREATE INDEX IF NOT EXISTS payment_transactions_reference_idx ON payment_transactions(reference);

CREATE TABLE IF NOT EXISTS payment_logs (
  id INTEGER PRIMARY KEY,
  device_id INTEGER REFERENCES payment_devices(id) ON DELETE SET NULL,
  level TEXT NOT NULL CHECK (level IN ('info','warning','error')),
  event TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS payment_logs_created_idx ON payment_logs(created_at);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','sold','released','expired')),
  reserved_at TEXT NOT NULL DEFAULT (datetime('now')),
  released_at TEXT,
  sold_at TEXT,
  UNIQUE(order_id, product_id)
);
CREATE INDEX IF NOT EXISTS stock_reservations_status_idx ON stock_reservations(status, order_id);
