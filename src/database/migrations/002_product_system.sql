ALTER TABLE products ADD COLUMN discount_price_cents INTEGER;
ALTER TABLE products ADD COLUMN stock_type TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE products ADD COLUMN tier TEXT NOT NULL DEFAULT 'common';
ALTER TABLE products ADD COLUMN published INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN deleted_at TEXT;

UPDATE products SET published = CASE WHEN status = 'active' THEN 1 ELSE 0 END;
UPDATE products SET discount_price_cents = NULL;
UPDATE products SET compare_at_cents = CASE WHEN compare_at_cents IS NOT NULL AND compare_at_cents >= price_cents THEN compare_at_cents ELSE NULL END;
CREATE INDEX IF NOT EXISTS products_published_idx ON products(published, deleted_at, featured);
CREATE UNIQUE INDEX IF NOT EXISTS products_slug_unique_live ON products(slug) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS product_images (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  image_path TEXT NOT NULL,
  original_name TEXT,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS product_images_product_idx ON product_images(product_id, sort_order);

CREATE TABLE IF NOT EXISTS product_files (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  original_name TEXT,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS product_files_product_idx ON product_files(product_id);

CREATE TABLE IF NOT EXISTS inventory_items (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  code_value TEXT NOT NULL,
  code_hash TEXT,
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','reserved','sold')),
  reserved_order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  sold_order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  reserved_at TEXT,
  sold_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(product_id, code_value)
);
CREATE INDEX IF NOT EXISTS inventory_items_product_status_idx ON inventory_items(product_id, status);

CREATE TABLE IF NOT EXISTS inventory_movements (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  inventory_item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('import','reserve','release','sell','adjust','delete')),
  quantity INTEGER NOT NULL DEFAULT 1,
  previous_status TEXT,
  next_status TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS inventory_movements_product_idx ON inventory_movements(product_id, created_at);
