const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function createDeliveryService(db, options = {}) {
  const storageDir = options.storageDir || path.resolve(process.cwd(), 'private', 'products');
  const baseUrl = options.baseUrl || 'https://VexilStore.web.id';
  const drive = options.drive || null;
  fs.mkdirSync(storageDir, { recursive: true });

  function issueForOrder(orderId, options = {}) {
    const existing = db.prepare('SELECT delivery_json FROM order_fulfillments WHERE order_id=?').get(orderId);
    const previousDelivery = existing ? JSON.parse(existing.delivery_json) : [];
    if (existing && !options.rotate) return previousDelivery;
    const items = db.prepare(`SELECT oi.id AS order_item_id, oi.product_id, oi.quantity, p.delivery_type, p.stock_type
      FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ?`).all(orderId);
    const issued = [];
    for (const item of items) {
      if (item.delivery_type === 'file') {
        const files = db.prepare('SELECT id, original_name, source_type, download_url FROM digital_files WHERE product_id = ? ORDER BY id').all(item.product_id);
        for (const file of files) {
          if (file.source_type === 'link' && file.download_url) {
            issued.push({ type: 'link', fileName: file.original_name, url: file.download_url });
            continue;
          }
          if (file.source_type === 'drive') {
            issued.push({ type: 'drive_pending', fileId: file.id, fileName: file.original_name });
            continue;
          }
          if (options.rotate) db.prepare("UPDATE downloads SET expires_at=datetime('now') WHERE order_item_id=? AND digital_file_id=?").run(item.order_item_id, file.id);
          const token = crypto.randomBytes(32).toString('base64url');
          const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
          db.prepare(`INSERT INTO downloads (order_item_id, digital_file_id, token_hash, expires_at, max_downloads)
            VALUES (?, ?, ?, datetime('now', '+7 days'), 3)`).run(item.order_item_id, file.id, tokenHash);
          issued.push({ type: 'file', fileName: file.original_name, url: `${baseUrl}/download.html?token=${token}` });
        }
      } else if (item.delivery_type === 'license' || item.delivery_type === 'voucher' || item.stock_type === 'digital') {
        const inventoryKeys = db.prepare("SELECT id, code_value FROM inventory_items WHERE product_id=? AND status='reserved' AND reserved_order_id=? ORDER BY id LIMIT ?").all(item.product_id, orderId, item.quantity);
        if (inventoryKeys.length) {
          for (const key of inventoryKeys) {
            db.prepare("UPDATE inventory_items SET status='sold',sold_order_id=?,sold_at=datetime('now') WHERE id=?").run(orderId, key.id);
            db.prepare("INSERT INTO inventory_movements (product_id,inventory_item_id,order_id,movement_type,quantity,previous_status,next_status,note) VALUES (?, ?, ?, 'sell', 1, 'reserved', 'sold', 'Delivered after verified payment')").run(item.product_id, key.id, orderId);
            issued.push({ type: item.delivery_type || 'license', value: key.code_value });
          }
        } else {
          const key = db.prepare(`SELECT id, secret_value FROM license_keys
            WHERE product_id = ? AND (order_item_id IS NULL OR order_item_id = ?) ORDER BY order_item_id DESC LIMIT 1`).get(item.product_id, item.order_item_id);
          if (key) {
            db.prepare('UPDATE license_keys SET order_item_id = ?, assigned_at = datetime(\'now\') WHERE id = ? AND (order_item_id IS NULL OR order_item_id = ?)').run(item.order_item_id, key.id, item.order_item_id);
            issued.push({ type: item.delivery_type, value: key.secret_value });
          } else {
            issued.push(...previousDelivery.filter(delivery => delivery.type === item.delivery_type));
          }
        }
      }
    }
    db.prepare(`INSERT INTO order_fulfillments (order_id,delivery_json) VALUES (?,?)
      ON CONFLICT(order_id) DO UPDATE SET delivery_json=excluded.delivery_json,updated_at=datetime('now')`).run(orderId, JSON.stringify(issued));
    return issued;
  }

  // Permission grants happen after the paid transaction commits, never inside SQLite's synchronous transaction.
  async function prepareForOrder(orderId) {
    const order = db.prepare("SELECT c.email FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=? AND o.status='paid'").get(orderId);
    if (!order) throw new Error('Paid order not found');
    let row = db.prepare('SELECT delivery_json FROM order_fulfillments WHERE order_id=?').get(orderId);
    if (!row) throw new Error('Fulfillment not found');
    let delivery = JSON.parse(row.delivery_json);
    for (const item of delivery.filter(item => item.type === 'drive_pending')) {
      if (!drive) throw new Error('Google Drive not configured');
      const file = db.prepare("SELECT storage_name FROM digital_files WHERE id=? AND source_type='drive'").get(item.fileId);
      if (!file || !/^[A-Za-z0-9_-]+$/.test(file.storage_name)) throw new Error('Drive file unavailable');
      await drive.grantReader(file.storage_name, order.email);
      // Reload after the await so a concurrent resend cannot overwrite unrelated fulfillment changes.
      row = db.prepare('SELECT delivery_json FROM order_fulfillments WHERE order_id=?').get(orderId);
      delivery = JSON.parse(row.delivery_json);
      delivery = delivery.map(entry => entry.type === 'drive_pending' && entry.fileId === item.fileId
        ? { type: 'link', fileName: entry.fileName, url: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(file.storage_name)}` } : entry);
      db.prepare("UPDATE order_fulfillments SET delivery_json=?,updated_at=datetime('now') WHERE order_id=?").run(JSON.stringify(delivery), orderId);
    }
    return delivery;
  }

  function download(token, customerEmail) {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const record = db.prepare(`SELECT d.id, d.order_item_id, d.expires_at, d.max_downloads, d.download_count,
      df.storage_name, df.original_name, df.source_type, c.email FROM downloads d
      JOIN order_items oi ON oi.id = d.order_item_id JOIN orders o ON o.id = oi.order_id
      JOIN customers c ON c.id = o.customer_id JOIN digital_files df ON df.id = d.digital_file_id
      WHERE d.token_hash = ? AND o.status = 'paid' AND d.expires_at > datetime('now') AND d.download_count < d.max_downloads`).get(hash);
    if (!record || record.email.toLowerCase() !== String(customerEmail || '').toLowerCase()) return null;
    if (record.source_type === 'drive') {
      if (!drive) return null;
      db.prepare("UPDATE downloads SET download_count = download_count + 1, last_download_at = datetime('now') WHERE id = ?").run(record.id);
      return { driveId: record.storage_name, fileName: record.original_name, downloadId: record.id };
    }
    const filePath = path.resolve(storageDir, record.storage_name);
    if (path.dirname(filePath) !== path.resolve(storageDir) || !fs.existsSync(filePath)) return null;
    db.prepare('UPDATE downloads SET download_count = download_count + 1, last_download_at = datetime(\'now\') WHERE id = ?').run(record.id);
    return { filePath, fileName: record.original_name };
  }

  function refundDownload(id) { db.prepare('UPDATE downloads SET download_count = MAX(0, download_count - 1) WHERE id = ?').run(id); }
  return { issueForOrder, prepareForOrder, download, refundDownload, storageDir, drive };
}

module.exports = { createDeliveryService };
