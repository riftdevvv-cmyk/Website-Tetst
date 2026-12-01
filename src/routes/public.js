const crypto = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { findUniqueSuffix, sha256 } = require('../services/gopay-payment');
const { createDynamicQris } = require('../services/qris-dynamic');

function createPublicRouter({ db, qrisDynamicConfig, deliveryService, emailService }) {
  const router = express.Router();
  const checkoutLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
  router.get('/csrf', (req, res) => res.json({ token: req.session.csrfToken }));
  router.get('/products', (req, res) => {
    const search = String(req.query.search || '').slice(0, 100);
    const category = String(req.query.category || '').slice(0, 80);
    const sort = ['price_asc', 'price_desc', 'newest'].includes(req.query.sort) ? req.query.sort : 'featured';
    const order = { price_asc: 'price_cents ASC', price_desc: 'price_cents DESC', newest: 'created_at DESC', featured: 'featured DESC, best_seller DESC, created_at DESC' }[sort];
    const rows = db.prepare(`SELECT p.id, p.slug, p.name, p.description, p.price_cents, p.discount_price_cents, p.compare_at_cents, p.stock, p.stock_type, p.tier,
      p.featured, p.best_seller, p.thumbnail_path, p.created_at, p.deleted_at, c.name AS category,
      (SELECT image_path FROM product_images pi WHERE pi.product_id=p.id ORDER BY pi.is_primary DESC,pi.sort_order,pi.id LIMIT 1) AS image_path
      FROM products p LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.published=1 AND p.deleted_at IS NULL AND p.status IN ('active','published') AND p.name LIKE ? AND (? = '' OR c.slug = ?) ORDER BY ${order} LIMIT 100`).all(`%${search}%`, category, category);
    res.json({ products: rows });
  });
  router.get('/categories', (_req, res) => res.json({ categories: db.prepare('SELECT id, name, slug FROM categories ORDER BY name').all() }));
  router.get('/products/:slug', (req, res) => {
    const product = db.prepare(`SELECT p.id, p.slug, p.name, p.description, p.price_cents, p.discount_price_cents, p.compare_at_cents,
      p.stock, p.stock_type, p.tier, p.featured, p.best_seller, p.thumbnail_path, p.created_at, p.delivery_type, c.name AS category
      FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.slug = ? AND p.published=1 AND p.deleted_at IS NULL AND p.status IN ('active','published')`).get(req.params.slug);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const images = db.prepare('SELECT id,image_path,original_name,mime_type,size_bytes,sort_order,is_primary FROM product_images WHERE product_id=? ORDER BY is_primary DESC,sort_order,id').all(product.id);
    res.json({ product: { ...product, effective_price_cents: product.discount_price_cents ?? product.price_cents, images }, related: db.prepare(`SELECT id, slug, name, price_cents,discount_price_cents,thumbnail_path FROM products
      WHERE published=1 AND deleted_at IS NULL AND status IN ('active','published') AND category_id = (SELECT category_id FROM products WHERE id = ?) AND id != ? LIMIT 4`).all(product.id, product.id) });
  });
  router.post('/coupons/validate', (req, res) => {
    const code = String(req.body.code || '').trim().toUpperCase().slice(0, 32);
    const productId = Number(req.body.productId);
    const quantity = Number(req.body.quantity || 1);
    const product = db.prepare("SELECT id,price_cents,discount_price_cents FROM products WHERE id=? AND published=1 AND deleted_at IS NULL AND status IN ('active','published')").get(productId);
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 10) return res.status(400).json({ error: 'Product or quantity is invalid' });
    const coupon = db.prepare(`SELECT * FROM coupons WHERE code=? AND active=1
      AND (expires_at IS NULL OR datetime(expires_at)>datetime('now'))
      AND (usage_limit IS NULL OR usage_count<usage_limit)`).get(code);
    const subtotal = (product.discount_price_cents ?? product.price_cents) * quantity;
    if (!coupon || (coupon.product_id && coupon.product_id !== product.id) || subtotal < coupon.min_purchase_cents) return res.status(400).json({ error: 'Coupon is invalid or does not apply to this order' });
    const discount = coupon.discount_type === 'percent' ? Math.floor(subtotal * coupon.discount_value / 100) : Math.min(subtotal, coupon.discount_value);
    res.json({ valid: true, discountCents: discount, totalCents: subtotal - discount });
  });
  router.post('/checkout', checkoutLimit, async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 120);
    const email = String(req.body.email || '').trim().toLowerCase();
    const productId = Number(req.body.productId);
    const quantity = Number(req.body.quantity || 1);
    const couponCode = String(req.body.coupon || '').trim().toUpperCase().slice(0, 32);
    if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !Number.isInteger(productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      return res.status(400).json({ error: 'Valid name, email, product and quantity are required' });
    }
    const paymentSettings=db.prepare('SELECT * FROM payment_settings WHERE id=1').get();
    if (!paymentSettings?.enabled || !paymentSettings.qris_image_path) return res.status(503).json({ error: 'Pembayaran QRIS GoPay Merchant belum dikonfigurasi atau belum aktif' });
    const product = db.prepare("SELECT * FROM products WHERE id=? AND published=1 AND deleted_at IS NULL AND status IN ('active','published')").get(productId);
    if (!product) return res.status(409).json({ error: 'Product is unavailable or out of stock' });
    if (product.delivery_type === 'file' && !db.prepare('SELECT 1 FROM digital_files WHERE product_id=? LIMIT 1').get(productId)) return res.status(409).json({ error: 'File produk belum tersedia. Silakan hubungi admin sebelum membeli.' });
    if (product.stock_type === 'manual' && product.stock < quantity) return res.status(409).json({ error: 'Product is unavailable or out of stock' });
    if (product.stock_type === 'digital') {
      const available = db.prepare("SELECT COUNT(*) AS count FROM inventory_items WHERE product_id=? AND status='available'").get(productId).count;
      if (available < quantity) return res.status(409).json({ error: 'Not enough digital inventory is available' });
    }
    const paymentStatusToken=crypto.randomBytes(32).toString('base64url');
    const createOrder = db.transaction(() => {
      const currentProduct = db.prepare("SELECT * FROM products WHERE id=? AND published=1 AND deleted_at IS NULL AND status IN ('active','published')").get(productId);
      if (!currentProduct) throw Object.assign(new Error('Product is unavailable or out of stock'), { status: 409 });
      if (currentProduct.delivery_type === 'file' && !db.prepare('SELECT 1 FROM digital_files WHERE product_id=? LIMIT 1').get(productId)) throw Object.assign(new Error('File produk belum tersedia. Silakan hubungi admin sebelum membeli.'), { status: 409 });
      if (currentProduct.stock_type === 'manual' && currentProduct.stock < quantity) {
        throw Object.assign(new Error('Product is unavailable or out of stock'), { status: 409 });
      }
      if (currentProduct.stock_type === 'digital') {
        const availableCodes = db.prepare("SELECT id FROM inventory_items WHERE product_id=? AND status='available' ORDER BY id LIMIT ?").all(productId, quantity);
        if (availableCodes.length !== quantity) throw Object.assign(new Error('Not enough digital inventory is available'), { status: 409 });
        for (const item of availableCodes) db.prepare("UPDATE inventory_items SET status='reserved',reserved_at=datetime('now') WHERE id=? AND status='available'").run(item.id);
      }
      const existingCustomer = db.prepare('SELECT id FROM customers WHERE email=?').get(email);
      const customer = db.prepare(`INSERT INTO customers (name, email) VALUES (?, ?)
        ON CONFLICT(email) DO UPDATE SET name = excluded.name RETURNING id, name, email`).get(name, email);
      if (!existingCustomer) db.prepare('INSERT INTO notifications (type,title,message) VALUES (?,?,?)').run('new_customer','New customer',`${customer.name} placed their first order.`);
      if (currentProduct.stock - quantity <= 2) db.prepare('INSERT INTO notifications (type,title,message) VALUES (?,?,?)').run('low_stock','Low product stock',`${currentProduct.name} has ${currentProduct.stock - quantity} units remaining.`);
      const orderNumber = `VEX-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const unitPrice = currentProduct.discount_price_cents ?? currentProduct.price_cents;
      const total = unitPrice * quantity;
      let coupon = null;
      let discount = 0;
      if (couponCode) {
        coupon = db.prepare(`SELECT * FROM coupons WHERE code=? AND active=1
          AND (expires_at IS NULL OR datetime(expires_at)>datetime('now'))
          AND (usage_limit IS NULL OR usage_count<usage_limit)`).get(couponCode);
        if (!coupon || (coupon.product_id && coupon.product_id !== currentProduct.id) || total < coupon.min_purchase_cents) {
          throw Object.assign(new Error('Coupon is invalid or no longer available'), { status: 400 });
        }
        discount = coupon.discount_type === 'percent' ? Math.floor(total * coupon.discount_value / 100) : Math.min(total, coupon.discount_value);
      }
      const suffix=paymentSettings.unique_amount_enabled?findUniqueSuffix(db,total-paymentSettings.unique_min_cents,paymentSettings.unique_min_cents,paymentSettings.unique_max_cents):0;
      const paymentTotal=total-discount+suffix;
      const expiresSeconds=paymentSettings.duration_seconds||1800;
      const expiresAt=new Date(Date.now()+expiresSeconds*1000).toISOString().replace('T',' ').slice(0,19);
      const orderId = db.prepare(`INSERT INTO orders (order_number, customer_id, subtotal_cents, discount_cents, total_cents, expires_at, payment_suffix_cents, payment_total_cents, payment_status, payment_source, payment_status_token_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'gopay_notification', ?)`).run(orderNumber, customer.id, total, discount, paymentTotal, expiresAt, suffix, paymentTotal, sha256(paymentStatusToken)).lastInsertRowid;
      db.prepare('INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price_cents) VALUES (?, ?, ?, ?, ?)')
        .run(orderId, currentProduct.id, currentProduct.name, quantity, unitPrice);
      if (currentProduct.stock_type === 'digital') {
        const reserved = db.prepare("SELECT id FROM inventory_items WHERE product_id=? AND status='reserved' AND reserved_order_id IS NULL ORDER BY id LIMIT ?").all(productId, quantity);
        for (const item of reserved) {
          db.prepare("UPDATE inventory_items SET reserved_order_id=?,reserved_at=COALESCE(reserved_at,datetime('now')) WHERE id=?").run(orderId, item.id);
          db.prepare("INSERT INTO inventory_movements (product_id,inventory_item_id,order_id,movement_type,quantity,previous_status,next_status,note) VALUES (?, ?, ?, 'reserve', 1, 'available', 'reserved', 'Reserved during checkout')").run(productId, item.id, orderId);
        }
        const remaining = db.prepare("SELECT COUNT(*) AS count FROM inventory_items WHERE product_id=? AND status='available'").get(productId).count;
        db.prepare('UPDATE products SET stock=?,updated_at=datetime(\'now\') WHERE id=?').run(remaining, productId);
      }
      if (coupon) {
        if (!db.prepare('UPDATE coupons SET usage_count=usage_count+1 WHERE id=? AND (usage_limit IS NULL OR usage_count<usage_limit)').run(coupon.id).changes) {
          throw Object.assign(new Error('Coupon is no longer available'), { status: 400 });
        }
        db.prepare('INSERT INTO coupon_usage (coupon_id,order_id,customer_id) VALUES (?,?,?)').run(coupon.id, orderId, customer.id);
      }
      if (currentProduct.stock_type==='manual'||currentProduct.stock_type==='digital'||currentProduct.stock_type==='unlimited') {
        db.prepare('INSERT INTO stock_reservations (order_id,product_id,quantity,status) VALUES (?,?,?,\'reserved\')').run(orderId,currentProduct.id,quantity);
      }
      return { id: orderId, order_number: orderNumber, subtotal_cents: total, discount_cents: discount, total_cents: total - discount, payment_total_cents: paymentTotal, payment_suffix_cents: suffix, expires_at: db.prepare('SELECT expires_at FROM orders WHERE id=?').get(orderId).expires_at, customer, product: currentProduct, quantity, unit_price_cents: unitPrice };
    });
    let order;
    try { order = createOrder(); }
    catch (error) { return res.status(error.status || 409).json({ error: error.status ? error.message : 'Product is unavailable or out of stock' }); }
    try {
      const dynamicEnabled=Boolean(paymentSettings.qris_dynamic_enabled&&paymentSettings.qris_static_payload);
      let qrisImagePath=paymentSettings.qris_image_path;
      let provider='gopay_notification';
      let providerReference=null;
      let qrisPayloadHash=null;
      if(dynamicEnabled){
        const dynamic=await createDynamicQris(paymentSettings.qris_static_payload,order.payment_total_cents,order.order_number);
        qrisImagePath=dynamic.dataUrl;
        provider='qris_local_dynamic';
        providerReference=dynamic.identity;
        qrisPayloadHash=dynamic.identity;
      }
      db.prepare("UPDATE orders SET payment_method='QRIS_GO-PAY_MERCHANT',provider_reference=?,payment_url=?,qris_payload_hash=?,payment_source=? WHERE id=?").run(providerReference,qrisImagePath,qrisPayloadHash,dynamicEnabled?'qris_local_dynamic':'gopay_notification',order.id);
      db.prepare("INSERT INTO payments (order_id,provider,provider_transaction_id,amount_cents,status,raw_status) VALUES (?,?,?,?,?,?)").run(order.id,provider,providerReference,order.payment_total_cents,'pending',dynamicEnabled?'dynamic_qris_pending':'notification_pending');
      res.setHeader('Cache-Control','no-store');
      res.status(201).json({ orderId: order.order_number, status: 'pending', totalCents: order.total_cents, subtotalCents: order.subtotal_cents, discountCents: order.discount_cents, paymentSuffixCents: order.payment_suffix_cents, paymentTotalCents: order.payment_total_cents, qrisImagePath, qrisMode:dynamicEnabled?'dynamic_local':'legacy_static', qrisIdentity:providerReference, merchantName: paymentSettings.merchant_name, instructions: paymentSettings.instructions, expiresAt: order.expires_at, paymentStatusUrl: `/api/payment/status/${encodeURIComponent(order.order_number)}`, paymentStatusToken, customer:{name:order.customer.name,email:order.customer.email}, items:[{name:order.product.name,quantity:order.quantity,unitPriceCents:order.unit_price_cents}] });
    } catch (error) {
      const failed = db.transaction(() => {
        const stillPending = db.prepare("UPDATE orders SET status = 'failed' WHERE id = ? AND status = 'pending'").run(order.id).changes;
        if (stillPending) {
          db.prepare("UPDATE stock_reservations SET status='released',released_at=datetime('now') WHERE order_id=?").run(order.id);
          if (order.product.stock_type === 'digital') {
            const reserved = db.prepare("SELECT id FROM inventory_items WHERE product_id=? AND reserved_order_id=? AND status='reserved'").all(order.product.id, order.id);
            for (const item of reserved) {
              db.prepare("UPDATE inventory_items SET status='available',reserved_order_id=NULL,reserved_at=NULL WHERE id=?").run(item.id);
              db.prepare("INSERT INTO inventory_movements (product_id,inventory_item_id,order_id,movement_type,quantity,previous_status,next_status,note) VALUES (?, ?, ?, 'release', 1, 'reserved', 'available', 'Invoice creation failed')").run(order.product.id, item.id, order.id);
            }
            const remaining = db.prepare("SELECT COUNT(*) AS count FROM inventory_items WHERE product_id=? AND status='available'").get(order.product.id).count;
            db.prepare('UPDATE products SET stock=?,updated_at=datetime(\'now\') WHERE id=?').run(remaining, order.product.id);
          }
          const couponUse = db.prepare('SELECT coupon_id FROM coupon_usage WHERE order_id=?').get(order.id);
          if (couponUse) {
            db.prepare('DELETE FROM coupon_usage WHERE order_id=?').run(order.id);
            db.prepare('UPDATE coupons SET usage_count=MAX(0,usage_count-1) WHERE id=?').run(couponUse.coupon_id);
          }
        }
      });
      failed();
      console.error('Invoice creation failed:', error.message);
      res.status(error.status || 502).json({ error: error.status ? error.message : 'Could not create secure payment invoice' });
    }
  });
  router.post('/orders/lookup', (req, res) => {
    const orderNumber = String(req.body.orderNumber || '').slice(0, 64);
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!orderNumber || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Order reference and valid email are required' });
    const order = db.prepare(`SELECT o.order_number, o.status, o.total_cents, o.currency, o.payment_method, o.payment_url, o.expires_at, o.created_at, o.paid_at
      FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.order_number = ? AND c.email = ?`).get(orderNumber, email);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json({ order, items: db.prepare('SELECT product_name, quantity, unit_price_cents FROM order_items WHERE order_id = (SELECT id FROM orders WHERE order_number = ?)').all(orderNumber) });
  });
  router.post('/downloads/:token', async (req, res) => {
    const email = String(req.body.email || '');
    if (!email) return res.status(400).json({ error: 'Customer email is required' });
    const file = deliveryService.download(req.params.token, email);
    if (!file) return res.status(404).json({ error: 'Download unavailable' });
    res.setHeader('Cache-Control', 'no-store');
    if (file.driveId) {
      try {
        const stream = await deliveryService.drive.download(file.driveId);
        res.attachment(file.fileName);
        stream.on('error', () => res.destroy());
        return stream.pipe(res);
      } catch { deliveryService.refundDownload(file.downloadId); return res.status(502).json({ error: 'File storage unavailable; contact support' }); }
    }
    res.download(file.filePath, file.fileName);
  });
  router.get('/storefront', (_req, res) => {
    const settings = Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(row => [row.key, row.value]));
    res.json({ settings: { store_name: settings.store_name || 'VexilStore', headline: settings.headline || 'Digital goods, considered.', subtitle: settings.subtitle || 'A curated collection for your next great idea.' } });
  });
  return router;
}

module.exports = { createPublicRouter };
