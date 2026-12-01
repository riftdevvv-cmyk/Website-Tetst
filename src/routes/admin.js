const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const multer = require('multer');
const { requireAdmin, audit } = require('../middleware/security');
const { generateDeviceKey, hashDeviceKey } = require('../services/gopay-payment');
const { decodeStaticQrisImage } = require('../services/qris-dynamic');
const { renderOrderEmail } = require('../services/order-email');

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function logPayment(db, adminId, event, detailsText, details) {
  db.prepare('INSERT INTO payment_logs (device_id,level,event,details) VALUES (NULL,\'info\',?,?)').run(event, JSON.stringify({ adminId, detailsText, details }));
}

function createAdminRouter({ db, emailService, paymentProvider, deliveryService }) {
  const router = express.Router();
  router.use(requireAdmin);
  const allowedFiles = new Map([
    ['.pdf', 'application/pdf'], ['.zip', 'application/zip'], ['.jar', 'application/java-archive'], ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.mp3', 'audio/mpeg'],
    ['.mp4', 'video/mp4'], ['.txt', 'text/plain']
  ]);
  fs.mkdirSync(deliveryService.storageDir, { recursive: true });
  const thumbnailsDir = path.resolve(__dirname, '../../public/assets/uploads');
  fs.mkdirSync(thumbnailsDir, { recursive: true });
  const paymentDir = path.resolve(__dirname, '../../public/assets/payment');
  fs.mkdirSync(paymentDir, { recursive: true });
  const qrisUpload = multer({
    storage: multer.diskStorage({ destination: paymentDir, filename: (_req,file,callback)=>callback(null,`${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`) }),
    limits: { fileSize: 5*1024*1024, files: 1 },
    fileFilter: (_req,file,callback)=>callback(null,['.jpg','.jpeg','.png','.webp'].includes(path.extname(file.originalname).toLowerCase()) && ['image/jpeg','image/png','image/webp'].includes(file.mimetype))
  });
  const upload = multer({
    storage: multer.diskStorage({
      destination: deliveryService.storageDir,
      filename: (_req, file, callback) => callback(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`)
    }),
    limits: { fileSize: 50 * 1024 * 1024, files: 10 },
    fileFilter: (_req, file, callback) => {
      const extension = path.extname(file.originalname).toLowerCase();
      const expected = allowedFiles.get(extension);
      if (!expected) return callback(null, false);
      const generic = ['application/octet-stream', 'application/x-zip-compressed'].includes(file.mimetype);
      if (file.mimetype !== expected && !generic && !(extension === '.jar' && file.mimetype === 'application/zip')) return callback(null, false);
      file.mimetype = expected;
      callback(null, true);
    }
  });
  const thumbnailUpload = multer({
    storage: multer.diskStorage({
      destination: thumbnailsDir,
      filename: (_req, file, callback) => callback(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`)
    }),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => callback(null, new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.webp','image/webp']]).get(path.extname(file.originalname).toLowerCase()) === file.mimetype)
  });
  const galleryUpload = multer({
    storage: multer.diskStorage({
      destination: thumbnailsDir,
      filename: (_req, file, callback) => callback(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`)
    }),
    limits: { fileSize: 5 * 1024 * 1024, files: 8 },
    fileFilter: (_req, file, callback) => callback(null, new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.webp','image/webp']]).get(path.extname(file.originalname).toLowerCase()) === file.mimetype)
  });
  const slugify = value => String(value || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 140);
  const imageSignatureValid = (file, header) => file.mimetype === 'image/png' ? header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : file.mimetype === 'image/jpeg' ? header[0] === 255 && header[1] === 216 && header[2] === 255 : header.toString('ascii',0,4) === 'RIFF' && header.toString('ascii',8,12) === 'WEBP';
  router.get('/dashboard', (_req, res) => {
    const summary = {
      totalRevenue: db.prepare("SELECT COALESCE(SUM(total_cents),0) AS value FROM orders WHERE status='paid'").get().value,
      todayRevenue: db.prepare("SELECT COALESCE(SUM(total_cents),0) AS value FROM orders WHERE status='paid' AND date(paid_at)=date('now')").get().value,
      totalOrders: db.prepare('SELECT COUNT(*) AS value FROM orders').get().value,
      successfulOrders: db.prepare("SELECT COUNT(*) AS value FROM orders WHERE status='paid'").get().value,
      pendingOrders: db.prepare("SELECT COUNT(*) AS value FROM orders WHERE status='pending'").get().value,
      failedOrders: db.prepare("SELECT COUNT(*) AS value FROM orders WHERE status IN ('failed','expired')").get().value,
      totalProducts: db.prepare('SELECT COUNT(*) AS value FROM products').get().value,
      totalCustomers: db.prepare('SELECT COUNT(*) AS value FROM customers').get().value,
      grossRevenue: db.prepare("SELECT COALESCE(SUM(total_cents),0) AS value FROM orders WHERE status IN ('paid','refunded')").get().value,
      refunds: db.prepare("SELECT COALESCE(SUM(total_cents),0) AS value FROM orders WHERE status='refunded'").get().value
    };
    const revenue = db.prepare("SELECT date(paid_at) AS day, SUM(total_cents) AS amount FROM orders WHERE status='paid' AND paid_at >= date('now','-13 days') GROUP BY date(paid_at) ORDER BY day").all();
    const recentOrders = db.prepare(`SELECT o.order_number, o.status, o.total_cents, o.created_at, c.name, c.email
      FROM orders o JOIN customers c ON c.id=o.customer_id ORDER BY o.created_at DESC LIMIT 8`).all();
    const topProducts = db.prepare(`SELECT oi.product_name, SUM(oi.quantity) AS units, SUM(oi.unit_price_cents * oi.quantity) AS revenue
      FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.status='paid' GROUP BY oi.product_id ORDER BY units DESC LIMIT 5`).all();
    res.json({ summary, revenue, recentOrders, topProducts });
  });

  router.get('/products', (req, res) => {
    const search = `%${String(req.query.search || '').slice(0, 100)}%`;
    const category = String(req.query.category || '').slice(0, 80);
    const status = String(req.query.status || '').slice(0, 20);
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(10, Number(req.query.limit || 20)));
    const offset = (page - 1) * limit;
    const statusFilter = status === 'published' ? 'p.published=1 AND p.deleted_at IS NULL' : status === 'draft' ? 'p.status=\'draft\' AND p.deleted_at IS NULL' : status === 'archived' ? '(p.status=\'archived\' OR p.deleted_at IS NOT NULL)' : 'p.deleted_at IS NULL';
    const categoryFilter = category ? 'AND c.slug = ?' : '';
    const sql = `SELECT p.*, c.name AS category FROM products p LEFT JOIN categories c ON c.id=p.category_id
      WHERE p.name LIKE ? AND ${statusFilter} ${categoryFilter}
      ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`;
    const params = [search]; if (category) params.push(category); params.push(limit, offset);
    const products = db.prepare(sql).all(...params);
    const countParams = [search]; if (category) countParams.push(category);
    const total = db.prepare(`SELECT COUNT(*) AS count FROM products p LEFT JOIN categories c ON c.id=p.category_id
      WHERE p.name LIKE ? AND ${statusFilter} ${categoryFilter}`).get(...countParams).count;
    res.json({ products, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  });
  router.get('/categories', (_req, res) => res.json({ categories: db.prepare('SELECT id,name,slug FROM categories ORDER BY name').all() }));
  router.post('/categories', (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 80);
    const slug = String(req.body.slug || name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')).slice(0, 90);
    if (name.length < 2 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return res.status(400).json({ error: 'Provide a valid category name and slug' });
    try {
      const result = db.prepare('INSERT INTO categories (name,slug) VALUES (?,?)').run(name,slug);
      audit(db, req, 'category.created', 'category', result.lastInsertRowid, { name });
      res.status(201).json({ id: result.lastInsertRowid });
    } catch { res.status(409).json({ error: 'Category name or slug already exists' }); }
  });
  router.post('/products', (req, res) => {
    const body = req.body;
    const name = String(body.name || '').trim().slice(0, 120);
    const price = Number(body.priceCents);
    const discount = body.discountPriceCents === '' || body.discountPriceCents == null ? null : Number(body.discountPriceCents);
    const stockType = ['manual','digital','unlimited'].includes(body.stockType) ? body.stockType : 'manual';
    const stock = stockType === 'unlimited' ? 0 : Math.max(0, Number(body.stockQuantity ?? body.stock ?? 0));
    const tier = ['common','rare','epic','legendary'].includes(body.tier) ? body.tier : 'common';
    const status = ['draft','active','archived'].includes(body.status) ? body.status : 'draft';
    if (name.length < 2) return res.status(400).json({ error: 'Product name must contain at least 2 characters' });
    if (!Number.isSafeInteger(price) || price < 0) return res.status(400).json({ error: 'Price must be a valid non-negative integer amount' });
    if (discount !== null && (!Number.isSafeInteger(discount) || discount < 0 || discount >= price)) return res.status(400).json({ error: 'Discount price must be lower than the regular price' });
    if (!Number.isSafeInteger(stock) || stock < 0) return res.status(400).json({ error: 'Stock quantity must be a valid non-negative integer' });
    if (body.categoryId && !db.prepare('SELECT id FROM categories WHERE id=?').get(Number(body.categoryId))) return res.status(400).json({ error: 'Selected category does not exist' });
    const slug = slugify(body.slug || name);
    if (!slug) return res.status(400).json({ error: 'A valid product slug is required' });
    try {
      const published = body.published === true || status === 'active' ? 1 : 0;
      const result = db.prepare(`INSERT INTO products (slug, name, description, category_id, price_cents, discount_price_cents, compare_at_cents, stock, stock_type, tier, published, status, featured, best_seller, delivery_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(slug, name, String(body.description || '').slice(0, 10000), body.categoryId ? Number(body.categoryId) : null, price,
        discount, price, stock, stockType, tier, published,
        status === 'active' ? 'active' : status, body.featured ? 1 : 0, body.bestSeller ? 1 : 0,
        ['file','license','voucher','manual'].includes(body.deliveryType) ? body.deliveryType : 'file');
      audit(db, req, 'product.created', 'product', result.lastInsertRowid, { name });
      res.status(201).json({ id: result.lastInsertRowid });
    } catch (error) { res.status(409).json({ error: error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'Product slug already exists' : 'Could not create product' }); }
  });
  const updateProduct = (req, res) => {
    const existing = db.prepare('SELECT * FROM products WHERE id=? AND deleted_at IS NULL').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });
    const body = req.body;
    const fields = {
      slug: slugify(body.slug === undefined ? existing.slug : body.slug),
      name: String(body.name ?? existing.name).trim().slice(0, 120),
      description: String(body.description ?? existing.description).slice(0, 10000),
      price_cents: body.priceCents === undefined ? existing.price_cents : Number(body.priceCents),
      discount_price_cents: body.discountPriceCents === undefined ? existing.discount_price_cents : (body.discountPriceCents === '' || body.discountPriceCents == null ? null : Number(body.discountPriceCents)),
      stock_type: ['manual','digital','unlimited'].includes(body.stockType) ? body.stockType : existing.stock_type,
      stock: body.stockQuantity !== undefined ? Number(body.stockQuantity) : body.stock !== undefined ? Number(body.stock) : existing.stock,
      tier: ['common','rare','epic','legendary'].includes(body.tier) ? body.tier : existing.tier,
      category_id: body.categoryId === undefined ? existing.category_id : (body.categoryId ? Number(body.categoryId) : null),
      delivery_type: ['file','license','voucher','manual'].includes(body.deliveryType) ? body.deliveryType : existing.delivery_type,
      status: ['active','draft','archived'].includes(body.status) ? body.status : existing.status,
      published: body.published === undefined ? existing.published : (body.published ? 1 : 0),
      featured: body.featured === undefined ? existing.featured : (body.featured ? 1 : 0),
      best_seller: body.bestSeller === undefined ? existing.best_seller : (body.bestSeller ? 1 : 0)
    };
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fields.slug)) return res.status(400).json({ error: 'Product slug must contain lowercase letters, numbers and hyphens' });
    if (!fields.slug) return res.status(400).json({ error: 'A valid product slug is required' });
    if (!Number.isSafeInteger(fields.price_cents) || fields.price_cents < 0 || !Number.isSafeInteger(fields.stock) || fields.stock < 0) return res.status(400).json({ error: 'Invalid price or stock' });
    if (fields.category_id !== null && !db.prepare('SELECT id FROM categories WHERE id=?').get(fields.category_id)) return res.status(400).json({ error: 'Category not found' });
    if (fields.discount_price_cents !== null && (!Number.isSafeInteger(fields.discount_price_cents) || fields.discount_price_cents < 0 || fields.discount_price_cents >= fields.price_cents)) return res.status(400).json({ error: 'Discount price must be lower than the regular price' });
    try {
      const published = fields.status === 'active' ? 1 : fields.published;
      const status = fields.status === 'active' ? 'active' : fields.status;
      db.prepare(`UPDATE products SET slug=?, name=?, description=?, category_id=?, delivery_type=?, price_cents=?, discount_price_cents=?, compare_at_cents=?, stock=?, stock_type=?, tier=?, published=?, status=?, featured=?, best_seller=?, updated_at=datetime('now') WHERE id=?`)
        .run(fields.slug, fields.name, fields.description, fields.category_id, fields.delivery_type, fields.price_cents, fields.discount_price_cents, fields.price_cents, fields.stock_type === 'unlimited' ? 0 : fields.stock, fields.stock_type, fields.tier, published, status, fields.featured, fields.best_seller, req.params.id);
    } catch { return res.status(409).json({ error: 'Product slug is already in use' }); }
    audit(db, req, 'product.updated', 'product', req.params.id);
    res.json({ updated: true });
  };
  router.post('/products/:id/duplicate', (req, res) => {
    const p = db.prepare('SELECT * FROM products WHERE id=? AND deleted_at IS NULL').get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Product not found' });
    const slug = `${p.slug}-copy-${Date.now().toString(36)}`;
    const result = db.prepare(`INSERT INTO products (slug,name,description,category_id,price_cents,discount_price_cents,compare_at_cents,stock,stock_type,tier,published,status,featured,best_seller,thumbnail_path,delivery_type)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(slug, `${p.name} copy`, p.description, p.category_id, p.price_cents, p.discount_price_cents, p.price_cents, p.stock, p.stock_type, p.tier, 0, 'draft', 0, 0, p.thumbnail_path, p.delivery_type);
    audit(db, req, 'product.duplicated', 'product', result.lastInsertRowid);
    res.status(201).json({ id: result.lastInsertRowid });
  });
  router.delete('/products/:id', (req, res) => {
    const product = db.prepare('SELECT id FROM products WHERE id=? AND deleted_at IS NULL').get(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const hasOrders = db.prepare('SELECT 1 FROM order_items WHERE product_id=? LIMIT 1').get(req.params.id);
    if (hasOrders) {
      db.prepare("UPDATE products SET deleted_at=datetime('now'), published=0, status='archived', updated_at=datetime('now') WHERE id=?").run(req.params.id);
      audit(db, req, 'product.archived_after_delete', 'product', req.params.id);
      res.json({ deleted: true, softDeleted: true });
    } else {
      db.prepare('DELETE FROM products WHERE id=?').run(req.params.id);
      audit(db, req, 'product.deleted', 'product', req.params.id);
      res.json({ deleted: true, softDeleted: false });
    }
  });
  router.patch('/products/:id', updateProduct);
  router.put('/products/:id', updateProduct);
  router.patch('/products/:id/status', (req, res) => {
    const status = req.body.status;
    if (!['draft','active','archived'].includes(status) && status !== 'published') return res.status(400).json({ error: 'Status must be draft, active, published or archived' });
    const published = status === 'active' || status === 'published' ? 1 : 0;
    const normalized = status === 'published' ? 'active' : status;
    const result = db.prepare("UPDATE products SET status=?,published=?,updated_at=datetime('now') WHERE id=? AND deleted_at IS NULL").run(normalized, published, req.params.id);
    if (!result.changes) return res.status(404).json({ error: 'Product not found' });
    audit(db, req, 'product.status_updated', 'product', req.params.id, { status: normalized, published });
    res.json({ updated: true, status: normalized, published });
  });
  router.patch('/products/:id/stock', (req, res) => {
    const stockType = ['manual','digital','unlimited'].includes(req.body.stockType) ? req.body.stockType : null;
    const stock = req.body.stockQuantity === undefined ? req.body.stock : req.body.stockQuantity;
    if (!stockType || (stockType !== 'unlimited' && (!Number.isSafeInteger(Number(stock)) || Number(stock) < 0))) return res.status(400).json({ error: 'Valid stock type and stock quantity are required' });
    const quantity = stockType === 'unlimited' ? 0 : Number(stock);
    const result = db.prepare("UPDATE products SET stock_type=?,stock=?,updated_at=datetime('now') WHERE id=? AND deleted_at IS NULL").run(stockType, quantity, req.params.id);
    if (!result.changes) return res.status(404).json({ error: 'Product not found' });
    db.prepare("INSERT INTO inventory_movements (product_id,movement_type,quantity,next_status,note) VALUES (?, 'adjust', ?, ?, 'Admin stock adjustment')")
      .run(req.params.id, quantity, stockType);
    audit(db, req, 'product.stock_updated', 'product', req.params.id, { stockType, stock: quantity });
    res.json({ updated: true, stockType, stock: quantity });
  });
  router.post('/products/:id/thumbnail', (req, res) => thumbnailUpload.single('image')(req, res, error => {
    if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Image exceeds the 5 MB limit' : 'Only PNG, JPEG or WebP images are allowed' });
    if (!req.file) return res.status(400).json({ error: 'Choose a PNG, JPEG or WebP image' });
    const header = fs.readFileSync(req.file.path).subarray(0, 12);
    const valid = req.file.mimetype === 'image/png' ? header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) :
      req.file.mimetype === 'image/jpeg' ? header[0] === 255 && header[1] === 216 && header[2] === 255 :
      header.toString('ascii',0,4) === 'RIFF' && header.toString('ascii',8,12) === 'WEBP';
    if (!valid) { fs.unlinkSync(req.file.path); return res.status(400).json({ error: 'Image contents do not match the declared type' }); }
    const product = db.prepare('SELECT thumbnail_path FROM products WHERE id=?').get(req.params.id);
    if (!product) { fs.unlinkSync(req.file.path); return res.status(404).json({ error: 'Product not found' }); }
    const thumbnailPath = `/assets/uploads/${req.file.filename}`;
    db.prepare("UPDATE products SET thumbnail_path=?,updated_at=datetime('now') WHERE id=?").run(thumbnailPath, req.params.id);
    db.prepare('INSERT INTO product_images (product_id,image_path,original_name,mime_type,size_bytes,sort_order,is_primary) VALUES (?,?,?,?,?,?,1)').run(req.params.id, thumbnailPath, req.file.originalname, req.file.mimetype, req.file.size, 0);
    db.prepare('UPDATE product_images SET is_primary=0 WHERE product_id=? AND image_path!=?').run(req.params.id, thumbnailPath);
    if (product.thumbnail_path?.startsWith('/assets/uploads/')) {
      const previous = path.resolve(thumbnailsDir, path.basename(product.thumbnail_path));
      if (path.dirname(previous) === thumbnailsDir && fs.existsSync(previous)) fs.unlinkSync(previous);
    }
    audit(db, req, 'product.thumbnail_updated', 'product', req.params.id);
    res.status(201).json({ thumbnailPath });
  }));
  router.post('/products/:id/images', (req, res) => galleryUpload.array('images', 8)(req, res, error => {
    if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'An image exceeds the 5 MB limit' : error.code === 'LIMIT_UNEXPECTED_FILE' ? 'Maximum 8 gallery images allowed' : 'Invalid gallery image upload' });
    const product = db.prepare('SELECT id FROM products WHERE id=? AND deleted_at IS NULL').get(req.params.id);
    if (!product) { req.files?.forEach(file => fs.unlinkSync(file.path)); return res.status(404).json({ error: 'Product not found' }); }
    const uploaded = [];
    const insert = db.prepare('INSERT INTO product_images (product_id,image_path,original_name,mime_type,size_bytes,sort_order,is_primary) VALUES (?,?,?,?,?,?,?)');
    const nextOrder = db.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 AS next FROM product_images WHERE product_id=?').get(req.params.id).next;
    for (const [index, file] of (req.files || []).entries()) {
      const header = fs.readFileSync(file.path).subarray(0, 12);
      if (!imageSignatureValid(file, header)) { fs.unlinkSync(file.path); continue; }
      const imagePath = `/assets/uploads/${file.filename}`;
      const result = db.prepare('INSERT INTO product_images (product_id,image_path,original_name,mime_type,size_bytes,sort_order,is_primary) VALUES (?,?,?,?,?,?,0)').run(req.params.id, imagePath, file.originalname, file.mimetype, file.size, nextOrder + index);
      uploaded.push({ id: result.lastInsertRowid, imagePath, originalName: file.originalname, sizeBytes: file.size });
    }
    if (!uploaded.length) return res.status(400).json({ error: 'No valid JPG, JPEG, PNG or WebP images were uploaded' });
    if (!db.prepare('SELECT thumbnail_path FROM products WHERE id=?').get(req.params.id).thumbnail_path) {
      db.prepare("UPDATE products SET thumbnail_path=?,updated_at=datetime('now') WHERE id=?").run(uploaded[0].imagePath, req.params.id);
      db.prepare('UPDATE product_images SET is_primary=1 WHERE id=?').run(uploaded[0].id);
    }
    audit(db, req, 'product.images_uploaded', 'product', req.params.id, { count: uploaded.length });
    res.status(201).json({ uploaded });
  }));
  router.delete('/products/:id/images/:imageId', (req, res) => {
    const image = db.prepare('SELECT * FROM product_images WHERE id=? AND product_id=?').get(req.params.imageId, req.params.id);
    if (!image) return res.status(404).json({ error: 'Product image not found' });
    db.prepare('DELETE FROM product_images WHERE id=?').run(image.id);
    if (image.image_path.startsWith('/assets/uploads/')) {
      const filePath = path.resolve(thumbnailsDir, path.basename(image.image_path));
      if (path.dirname(filePath) === thumbnailsDir && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    if (image.is_primary) {
      const next = db.prepare('SELECT id,image_path FROM product_images WHERE product_id=? ORDER BY sort_order,id LIMIT 1').get(req.params.id);
      db.prepare("UPDATE products SET thumbnail_path=?,updated_at=datetime('now') WHERE id=?").run(next?.image_path || null, req.params.id);
      if (next) db.prepare('UPDATE product_images SET is_primary=1 WHERE id=?').run(next.id);
    }
    audit(db, req, 'product.image_deleted', 'product', req.params.id, { imageId: image.id });
    res.json({ deleted: true });
  });
  router.get('/products/:id/images', (req, res) => res.json({ images: db.prepare('SELECT id,image_path,original_name,mime_type,size_bytes,sort_order,is_primary,created_at FROM product_images WHERE product_id=? ORDER BY sort_order,id').all(req.params.id) }));

  router.get('/products/:id/inventory', (req, res) => {
    const items = db.prepare('SELECT id,status,reserved_order_id,sold_order_id,reserved_at,sold_at,created_at FROM inventory_items WHERE product_id=? ORDER BY id').all(req.params.id);
    const movements = db.prepare('SELECT id,movement_type,quantity,previous_status,next_status,note,created_at FROM inventory_movements WHERE product_id=? ORDER BY id DESC LIMIT 100').all(req.params.id);
    res.json({ items: items.map(item => ({ ...item, code_value: '[protected]' })), movements });
  });
  router.post('/products/:id/inventory/import', (req, res) => {
    const raw = typeof req.body.codes === 'string' ? req.body.codes : Array.isArray(req.body.codes) ? req.body.codes.join('\n') : '';
    const parts = raw.split(/\r?\n|,/).map(code => code.trim()).filter(code => code.length > 0 && code.length <= 500);
    const codes = [...new Set(parts)].filter(code => code.length > 0);
    let duplicates = parts.length - codes.length;
    if (!codes.length) return res.status(400).json({ error: 'Provide at least one digital inventory code' });
    const product = db.prepare('SELECT id FROM products WHERE id=? AND deleted_at IS NULL').get(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const insert = db.prepare('INSERT INTO inventory_items (product_id,code_value,code_hash,status) VALUES (?,?,?,\'available\')');
    const movement = db.prepare("INSERT INTO inventory_movements (product_id,inventory_item_id,movement_type,quantity,next_status,note) VALUES (?,?,'import',1,'available','Bulk inventory import')");
    let imported = 0;
    const apply = db.transaction(() => {
      for (const code of codes) {
        try {
          const hash = crypto.createHash('sha256').update(code).digest('hex');
          const result = insert.run(req.params.id, code, hash);
          movement.run(req.params.id, result.lastInsertRowid);
          imported++;
        } catch (error) { if (String(error.code || '').includes('UNIQUE') || String(error.message || '').includes('UNIQUE')) duplicates++; else throw error; }
      }
    });
    apply();
    res.status(201).json({ imported, duplicates, rejected: Math.max(0, parts.length - imported - duplicates) });
  });

  router.post('/products/bulk', (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isInteger).slice(0, 100) : [];
    if (!ids.length || !['active','draft','archived'].includes(req.body.status)) return res.status(400).json({ error: 'Product ids and valid status are required' });
    const update = db.prepare('UPDATE products SET status=?, updated_at=datetime(\'now\') WHERE id=?');
    const apply = db.transaction(() => ids.reduce((count, id) => count + update.run(req.body.status, id).changes, 0));
    const changed = apply(); audit(db, req, 'products.bulk_updated', 'product', null, { ids, status: req.body.status });
    res.json({ changed });
  });

  router.get('/orders', (req, res) => {
    const status = ['pending','paid','expired','failed','refunded'].includes(req.query.status) ? req.query.status : '';
    const search = `%${String(req.query.search || '').slice(0, 100)}%`;
    const rows = db.prepare(`SELECT o.*, c.name AS customer_name, c.email AS customer_email,
      (SELECT group_concat(product_name, ', ') FROM order_items WHERE order_id=o.id) AS products
      FROM orders o JOIN customers c ON c.id=o.customer_id
      WHERE (?='' OR o.status=?) AND (o.order_number LIKE ? OR c.email LIKE ? OR c.name LIKE ?)
      ORDER BY o.created_at DESC LIMIT 500`).all(status, status, search, search, search);
    res.json({ orders: rows });
  });
  router.get('/orders.csv', (req, res) => {
    const rows = db.prepare(`SELECT o.order_number,c.name,c.email,o.total_cents,o.status,o.payment_method,o.created_at,o.paid_at
      FROM orders o JOIN customers c ON c.id=o.customer_id ORDER BY o.created_at DESC`).all();
    const quote = value => {
      const text = String(value ?? '');
      const safe = /^[=+@-]/.test(text) ? `'${text}` : text;
      return `"${safe.replaceAll('"','""')}"`;
    };
    res.type('text/csv').attachment('vexilstore-orders.csv').send(['order_number,customer_name,email,total_cents,status,payment_method,created_at,paid_at', ...rows.map(row => Object.values(row).map(quote).join(','))].join('\n'));
  });
  router.post('/orders/:id/resend', async (req, res) => {
    const order = db.prepare(`SELECT o.*,c.email,c.name FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=? AND o.status='paid'`).get(req.params.id);
    if (!order) return res.status(404).json({ error: 'Paid order not found' });
    db.transaction(() => deliveryService.issueForOrder(order.id, { rotate: true }))();
    let delivery;
    try { delivery = await deliveryService.prepareForOrder(order.id); }
    catch { return res.status(502).json({ error: 'Drive access could not be granted. Check Drive settings and buyer email, then retry.' }); }
    if (!delivery.length) return res.status(409).json({ error: 'Belum ada file, link, atau kode untuk pesanan ini. Tambahkan pengiriman ke produk terlebih dahulu.' });
    const result = await emailService.send({ to: order.email, subject: `Terima kasih sudah order di VexilStore - ${order.order_number}`, html: renderOrderEmail({orderNumber:order.order_number,total:order.payment_total_cents ?? order.total_cents,delivery}), template: 'manual_resend', orderId: order.id });
    audit(db, req, 'order.email_resent', 'order', order.id, { sent: result.sent });
    res.json(result);
  });

  router.get('/customers', (req, res) => {
    const search = `%${String(req.query.search || '').slice(0, 100)}%`;
    const customers = db.prepare(`SELECT c.id,c.name,c.email,MIN(o.created_at) AS first_purchase,
      MAX(o.created_at) AS last_purchase,COUNT(o.id) AS total_orders,COALESCE(SUM(CASE WHEN o.status='paid' THEN o.total_cents ELSE 0 END),0) AS total_spending
      FROM customers c LEFT JOIN orders o ON o.customer_id=c.id WHERE c.name LIKE ? OR c.email LIKE ?
      GROUP BY c.id ORDER BY last_purchase DESC LIMIT 500`).all(search, search);
    res.json({ customers });
  });
  router.get('/customers/:id', (req, res) => {
    const customer = db.prepare(`SELECT c.id,c.name,c.email,c.created_at,COUNT(o.id) AS total_orders,
      COALESCE(SUM(CASE WHEN o.status='paid' THEN o.total_cents ELSE 0 END),0) AS total_spending
      FROM customers c LEFT JOIN orders o ON o.customer_id=c.id WHERE c.id=? GROUP BY c.id`).get(req.params.id);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json({ customer, orders: db.prepare('SELECT order_number,status,total_cents,created_at FROM orders WHERE customer_id=? ORDER BY created_at DESC').all(req.params.id) });
  });

  router.get('/coupons', (_req, res) => res.json({ coupons: db.prepare('SELECT * FROM coupons ORDER BY created_at DESC').all() }));
  router.post('/coupons', (req, res) => {
    const code = String(req.body.code || '').trim().toUpperCase().slice(0, 32);
    const type = req.body.discountType;
    const value = Number(req.body.discountValue);
    if (!/^[A-Z0-9_-]{3,32}$/.test(code) || !['percent','fixed'].includes(type) || !Number.isInteger(value) || value < 1 || (type === 'percent' && value > 100)) return res.status(400).json({ error: 'Invalid coupon data' });
    const result = db.prepare(`INSERT INTO coupons (code,discount_type,discount_value,min_purchase_cents,usage_limit,product_id,expires_at,active)
      VALUES (?,?,?,?,?,?,?,?)`).run(code, type, value, Math.max(0, Number(req.body.minPurchaseCents || 0)), req.body.usageLimit ? Number(req.body.usageLimit) : null,
      req.body.productId || null, req.body.expiresAt || null, req.body.active === false ? 0 : 1);
    audit(db, req, 'coupon.created', 'coupon', result.lastInsertRowid);
    res.status(201).json({ id: result.lastInsertRowid });
  });
  router.patch('/coupons/:id', (req, res) => {
    const current = db.prepare('SELECT * FROM coupons WHERE id=?').get(req.params.id);
    if (!current) return res.status(404).json({ error: 'Coupon not found' });
    const discountType = req.body.discountType === undefined ? current.discount_type : req.body.discountType;
    const discountValue = req.body.discountValue === undefined ? current.discount_value : Number(req.body.discountValue);
    const minPurchase = req.body.minPurchaseCents === undefined ? current.min_purchase_cents : Number(req.body.minPurchaseCents);
    const usageLimit = req.body.usageLimit === undefined ? current.usage_limit : (req.body.usageLimit === '' || req.body.usageLimit === null ? null : Number(req.body.usageLimit));
    const productId = req.body.productId === undefined ? current.product_id : (req.body.productId ? Number(req.body.productId) : null);
    const expiresAt = req.body.expiresAt === undefined ? current.expires_at : (req.body.expiresAt === null ? null : (String(req.body.expiresAt).trim() || null));
    const active = req.body.active === undefined ? current.active : (req.body.active ? 1 : 0);
    if (!['percent','fixed'].includes(discountType) || !Number.isInteger(discountValue) || discountValue < 1 || (discountType === 'percent' && discountValue > 100) || !Number.isSafeInteger(minPurchase) || minPurchase < 0 || (usageLimit !== null && (!Number.isInteger(usageLimit) || usageLimit < current.usage_count)) || (productId !== null && !db.prepare('SELECT id FROM products WHERE id=?').get(productId)) || (expiresAt && Number.isNaN(Date.parse(expiresAt)))) return res.status(400).json({ error: 'Invalid coupon update' });
    db.prepare('UPDATE coupons SET discount_type=?,discount_value=?,min_purchase_cents=?,usage_limit=?,product_id=?,expires_at=?,active=? WHERE id=?')
      .run(discountType,discountValue,minPurchase,usageLimit,productId,expiresAt,active,req.params.id);
    audit(db, req, 'coupon.updated', 'coupon', req.params.id);
    res.json({ updated: true });
  });
  router.delete('/coupons/:id', (req, res) => {
    db.prepare('DELETE FROM coupons WHERE id=?').run(req.params.id);
    audit(db, req, 'coupon.deleted', 'coupon', req.params.id);
    res.json({ deleted: true });
  });

  router.get('/delivery/drive-status', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!deliveryService.drive) return res.json({ configured: false, connected: false, message: 'Google Drive belum dikonfigurasi. Upload file akan disimpan lokal, bukan di Drive.' });
    try { await deliveryService.drive.check(); return res.json({ configured: true, connected: true, message: 'Google Drive terhubung dan folder dapat ditulis.' }); }
    catch { return res.json({ configured: true, connected: false, message: 'Google Drive gagal terhubung. Periksa refresh token, akses Drive API, folder ID dan izin folder.' }); }
  });
  router.get('/delivery', (_req, res) => res.json({ files: db.prepare(`SELECT f.id,f.product_id,p.name AS product_name,f.original_name,f.mime_type,f.source_type,f.created_at
    FROM digital_files f JOIN products p ON p.id=f.product_id ORDER BY f.created_at DESC`).all(),
    keys: db.prepare(`SELECT k.id,k.product_id,p.name AS product_name,k.assigned_at,k.created_at,k.order_item_id
    FROM license_keys k JOIN products p ON p.id=k.product_id ORDER BY k.created_at DESC`).all(),
    downloads: db.prepare(`SELECT d.id,d.download_count,d.max_downloads,d.expires_at,d.last_download_at,oi.product_name,c.email
    FROM downloads d JOIN order_items oi ON oi.id=d.order_item_id JOIN orders o ON o.id=oi.order_id JOIN customers c ON c.id=o.customer_id
    ORDER BY d.created_at DESC LIMIT 100`).all() }));
  router.post('/delivery/files', (req, res) => upload.any()(req, res, async error => {
    if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'A file exceeds the 50 MB limit' : error.code === 'LIMIT_UNEXPECTED_FILE' ? 'Maximum 10 digital files allowed' : 'File type is not allowed' });
    const productId = Number(req.body.productId);
    const product = db.prepare('SELECT id FROM products WHERE id=?').get(productId);
    if (!req.files?.length || !product) {
      req.files?.forEach(file => fs.unlinkSync(file.path));
      return res.status(400).json({ error: 'Choose a valid product and allowed file types' });
    }
    const inserted = [];
    const rejected = [];
    let storageError = false;
    for (const file of req.files) {
      const header = fs.readFileSync(file.path).subarray(0, 16);
      let signatureValid = false;
      if (file.mimetype === 'application/pdf') signatureValid = header.toString('ascii', 0, 5) === '%PDF-';
      if (['application/zip', 'application/java-archive'].includes(file.mimetype)) signatureValid = header[0] === 0x50 && header[1] === 0x4b && [0x03,0x05,0x07].includes(header[2]);
      if (file.mimetype === 'image/png') signatureValid = header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
      if (file.mimetype === 'image/jpeg') signatureValid = header[0] === 255 && header[1] === 216 && header[2] === 255;
      if (file.mimetype === 'audio/mpeg') signatureValid = header.toString('ascii',0,3) === 'ID3' || (header[0] === 255 && (header[1] & 0xe0) === 0xe0);
      if (file.mimetype === 'video/mp4') signatureValid = header.toString('ascii',4,8) === 'ftyp';
      if (file.mimetype === 'text/plain') signatureValid = !header.includes(0) && !header.toString('utf8').includes('\uFFFD');
      if (!signatureValid) { rejected.push(String(file.originalname)); fs.unlinkSync(file.path); continue; }
      let driveId;
      try {
        if (deliveryService.drive) driveId = await deliveryService.drive.upload(file);
        const originalName = String(file.originalname).split(/[\\/]/).pop().slice(0, 255);
        const result = db.prepare("INSERT INTO digital_files (product_id,storage_name,original_name,mime_type,source_type) VALUES (?,?,?,?, ?)")
          .run(productId, driveId || file.filename, originalName, file.mimetype, driveId ? 'drive' : 'file');
        if (driveId) fs.unlinkSync(file.path);
        inserted.push({ id: result.lastInsertRowid, originalName, storage: driveId ? 'drive' : 'local' });
        audit(db, req, 'delivery.file_uploaded', 'digital_file', result.lastInsertRowid, { productId });
      } catch {
        storageError = true; rejected.push(String(file.originalname));
        if (driveId) await deliveryService.drive.remove(driveId).catch(() => {});
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      }
    }
    if (!inserted.length) return res.status(storageError ? 502 : 400).json({ error: storageError ? 'Upload gagal. Periksa koneksi Google Drive, refresh token dan izin folder.' : 'File ditolak. Periksa tipe dan isi file.' });
    res.status(201).json({ uploaded: inserted, rejected });
  }));
  router.post('/delivery/links', (req, res) => {
    const productId = Number(req.body.productId);
    const downloadUrl = String(req.body.downloadUrl || '').trim();
    const label = String(req.body.label || '').trim().slice(0, 255);
    const product = db.prepare('SELECT id FROM products WHERE id=?').get(productId);
    let parsed;
    try { parsed = new URL(downloadUrl); } catch { parsed = null; }
    if (!product || !parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return res.status(400).json({ error: 'Choose a valid product and provide an HTTPS download URL without credentials' });
    const fileName = label || parsed.pathname.split('/').filter(Boolean).pop() || 'Digital download';
    const result = db.prepare("INSERT INTO digital_files (product_id,storage_name,original_name,mime_type,source_type,download_url) VALUES (?, ?, ?, 'text/url', 'link', ?)")
      .run(productId, parsed.toString(), fileName, parsed.toString());
    audit(db, req, 'delivery.link_added', 'digital_file', result.lastInsertRowid, { productId });
    res.status(201).json({ id: result.lastInsertRowid, downloadUrl: parsed.toString(), fileName });
  });
  router.post('/delivery/keys', (req, res) => {
    const productId = Number(req.body.productId);
    const secretValue = String(req.body.secretValue || '').trim();
    const product = db.prepare('SELECT id,delivery_type FROM products WHERE id=?').get(productId);
    if (!product || !['license','voucher'].includes(product.delivery_type) || !secretValue || secretValue.length > 500) return res.status(400).json({ error: 'Choose a license or voucher product and provide a valid key' });
    const result = db.prepare('INSERT INTO license_keys (product_id,secret_value) VALUES (?,?)').run(productId, secretValue);
    audit(db, req, 'delivery.key_added', 'license_key', result.lastInsertRowid, { productId });
    res.status(201).json({ id: result.lastInsertRowid });
  });
  router.get('/emails', (_req, res) => res.json({ configured: emailService.configured, logs: db.prepare('SELECT id,order_id,recipient,template,status,error,attempts,sent_at,created_at FROM email_logs ORDER BY created_at DESC LIMIT 100').all() }));
  router.post('/emails/test', async (req, res) => {
    const email = String(req.body.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Valid email required' });
    const result = await emailService.send({ to: email, subject: 'VexilStore SMTP test', html: '<p>SMTP connection test</p>', template: 'admin_test' });
    audit(db, req, 'email.test', 'email', null, { sent: result.sent });
    res.json(result);
  });
  router.post('/emails/:id/retry', async (req, res) => {
    const log = db.prepare("SELECT * FROM email_logs WHERE id=? AND status='failed'").get(req.params.id);
    if (!log) return res.status(404).json({ error: 'Failed email not found' });
    const result = await emailService.send({ to: log.recipient, subject: 'VexilStore order update', html: `<p>Order notification for ${log.order_id || 'your account'}.</p>`, template: `${log.template}_retry`, orderId: log.order_id });
    db.prepare('UPDATE email_logs SET attempts=attempts+1 WHERE id=?').run(log.id);
    audit(db, req, 'email.retried', 'email', log.id, { sent: result.sent });
    res.json(result);
  });
  router.get('/payment-settings', (_req, res) => {
    db.prepare('INSERT OR IGNORE INTO payment_settings (id) VALUES (1)').run();
    const settings=db.prepare('SELECT * FROM payment_settings WHERE id=1').get();
    const notifications=db.prepare(`SELECT n.id,n.event_id,n.device_id,n.payload_hash,n.package_name,n.title,n.notification_text,n.raw_amount_cents,n.raw_reference,n.raw_time,n.status,n.result_status,n.order_id,n.error,n.received_at,n.reviewed_at,n.reviewed_by,n.review_evidence,o.order_number,o.status AS order_status,o.payment_total_cents AS order_payment_total_cents,c.name AS customer_name,c.email AS customer_email
      FROM payment_notifications n LEFT JOIN orders o ON o.id=n.order_id LEFT JOIN customers c ON c.id=o.customer_id ORDER BY n.received_at DESC,n.id DESC LIMIT 200`).all().map(item=>({
        ...item,
        candidates:item.raw_amount_cents?db.prepare(`SELECT o.id,o.order_number,o.status,o.payment_status,o.expires_at,c.name AS customer_name,c.email AS customer_email
          FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.payment_total_cents=? AND o.status IN ('pending','expired') AND o.payment_status IN ('PENDING','EXPIRED') ORDER BY o.created_at DESC LIMIT 5`).all(item.raw_amount_cents):[]
      }));
    res.json({ provider:'gopay_merchant_notification', settings, devices:db.prepare('SELECT id,name,key_prefix,active,last_seen_at,last_notification_at,created_at,revoked_at FROM payment_devices ORDER BY created_at DESC').all(), notifications, transactions:db.prepare('SELECT id,order_id,device_id,notification_id,amount_cents,reference,transaction_time,source,match_status,created_at FROM payment_transactions ORDER BY created_at DESC LIMIT 200').all(), logs:db.prepare('SELECT id,device_id,level,event,details,created_at FROM payment_logs ORDER BY created_at DESC LIMIT 200').all() });
  });
  router.patch('/payment-settings', (req,res)=>{
    db.prepare('INSERT OR IGNORE INTO payment_settings (id) VALUES (1)').run();
    const current=db.prepare('SELECT * FROM payment_settings WHERE id=1').get();
    const values={
      enabled:req.body.enabled===undefined?current.enabled:(req.body.enabled?1:0),
      merchant_name:String(req.body.merchantName??current.merchant_name).trim().slice(0,120),
      instructions:String(req.body.instructions??current.instructions).trim().slice(0,1000),
      unique_amount_enabled:req.body.uniqueAmountEnabled===undefined?current.unique_amount_enabled:(req.body.uniqueAmountEnabled?1:0),
      unique_min_cents:req.body.uniqueMinCents===undefined?current.unique_min_cents:Number(req.body.uniqueMinCents),
      unique_max_cents:req.body.uniqueMaxCents===undefined?current.unique_max_cents:Number(req.body.uniqueMaxCents),
      duration_seconds:req.body.durationSeconds===undefined?current.duration_seconds:Number(req.body.durationSeconds),
      gopay_package:req.body.gopayPackage===undefined?current.gopay_package:(String(req.body.gopayPackage).trim()||null),
      qris_dynamic_enabled:req.body.qrisDynamicEnabled===undefined?current.qris_dynamic_enabled:(req.body.qrisDynamicEnabled?1:0),
      qris_static_payload:req.body.qrisStaticPayload===undefined?current.qris_static_payload:(String(req.body.qrisStaticPayload).trim().slice(0,10000)||null)
    };
    if(!Number.isSafeInteger(values.unique_min_cents)||values.unique_min_cents<1||!Number.isSafeInteger(values.unique_max_cents)||values.unique_max_cents<values.unique_min_cents||!Number.isSafeInteger(values.duration_seconds)||values.duration_seconds<60||values.duration_seconds>86400) return res.status(400).json({error:'Pengaturan nominal/durasi tidak valid'});
    db.prepare('UPDATE payment_settings SET enabled=?,merchant_name=?,instructions=?,unique_amount_enabled=?,unique_min_cents=?,unique_max_cents=?,duration_seconds=?,gopay_package=?,qris_dynamic_enabled=?,qris_static_payload=?,updated_at=datetime(\'now\') WHERE id=1').run(values.enabled,values.merchant_name,values.instructions,values.unique_amount_enabled,values.unique_min_cents,values.unique_max_cents,values.duration_seconds,values.gopay_package,values.qris_dynamic_enabled,values.qris_static_payload);
    let reprocessed=0;
    if(values.gopay_package){
      for(const notification of db.prepare("SELECT * FROM payment_notifications WHERE status='needs_review' AND order_id IS NULL AND package_name=?").all(values.gopay_package)){
        if(!notification.raw_amount_cents||!notification.raw_time)continue;
        const inWindow=db.prepare(`SELECT id,order_number FROM orders WHERE payment_status='PENDING' AND status='pending'
          AND payment_total_cents=? AND datetime(created_at)<=datetime(?) AND datetime(expires_at)>=datetime(?)
          ORDER BY created_at DESC LIMIT 2`).all(notification.raw_amount_cents,notification.raw_time,notification.raw_time);
        if(inWindow.length!==1)continue;
        db.prepare("UPDATE payment_notifications SET order_id=?,error=? WHERE id=?").run(inWindow[0].id,'Kandidat order ditemukan; verifikasi transaksi GoPay Merchant diperlukan',notification.id);
        db.prepare(`INSERT INTO payment_transactions (order_id,device_id,notification_id,amount_cents,reference,transaction_time,source,match_status,payload_hash)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(inWindow[0].id,notification.device_id,notification.id,notification.raw_amount_cents,notification.raw_reference,notification.raw_time,'gopay_notification','needs_review',notification.payload_hash);
        reprocessed++;
      }
    }
    audit(db,req,'payment_settings.updated','payment_settings',1,{enabled:values.enabled,gopayPackageConfigured:Boolean(values.gopay_package),reprocessedNotifications:reprocessed});
    res.json({updated:true,reprocessedNotifications:reprocessed});
  });
  router.post('/payment/devices',(req,res)=>{
    const name=String(req.body.name||'').trim().slice(0,100);
    if(!name)return res.status(400).json({error:'Nama perangkat wajib diisi'});
    const key=generateDeviceKey();
    const result=db.prepare('INSERT INTO payment_devices (name,device_key_hash,key_prefix,active) VALUES (?,?,?,1)').run(name,hashDeviceKey(key),key.slice(0,12));
    audit(db,req,'payment_device.created','payment_device',result.lastInsertRowid,{name});
    logPayment(db,req.session?.adminId,'payment_device.created','Device bridge registered',{deviceId:result.lastInsertRowid,name});
    res.status(201).json({id:result.lastInsertRowid,name,keyPrefix:key.slice(0,12),deviceKey:key,warning:'Simpan Device Key sekarang. Key tidak akan ditampilkan lagi.'});
  });
  router.delete('/payment/devices/:id',(req,res)=>{
    const result=db.prepare("UPDATE payment_devices SET active=0,revoked_at=datetime('now') WHERE id=? AND active=1").run(req.params.id);
    if(!result.changes)return res.status(404).json({error:'Perangkat tidak ditemukan atau sudah dicabut'});
    audit(db,req,'payment_device.revoked','payment_device',req.params.id);
    logPayment(db,req.session?.adminId,'payment_device.revoked','Device bridge revoked',{deviceId:Number(req.params.id)});
    res.json({revoked:true});
  });
  router.post('/payment/qris', (req,res)=>qrisUpload.single('qris')(req,res,async error=>{
    if(error)return res.status(400).json({error:error.code==='LIMIT_FILE_SIZE'?'QRIS melebihi 5 MB':'Format QRIS tidak valid'});
    if(!req.file)return res.status(400).json({error:'Pilih file QRIS JPG, JPEG, PNG atau WEBP'});
    const header=fs.readFileSync(req.file.path).subarray(0,12);
    const valid=req.file.mimetype==='image/png'?header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):req.file.mimetype==='image/jpeg'?header[0]===255&&header[1]===216&&header[2]===255:(header.toString('ascii',0,4)==='RIFF'&&header.toString('ascii',8,12)==='WEBP');
    if(!valid){fs.unlinkSync(req.file.path);return res.status(400).json({error:'Isi file tidak cocok dengan format gambar'});}
    let staticPayload;
    try { staticPayload=await decodeStaticQrisImage(req.file.path); }
    catch(decodeError){fs.unlinkSync(req.file.path);return res.status(decodeError.status||400).json({error:decodeError.message});}
    const current=db.prepare('SELECT qris_image_path FROM payment_settings WHERE id=1').get();
    if(current?.qris_image_path?.startsWith('/assets/payment/')){const previous=path.resolve(paymentDir,path.basename(current.qris_image_path));if(path.dirname(previous)===paymentDir&&fs.existsSync(previous))fs.unlinkSync(previous);}
    const imagePath=`/assets/payment/${req.file.filename}`;
    db.prepare("UPDATE payment_settings SET qris_image_path=?,qris_static_payload=?,qris_dynamic_enabled=1,updated_at=datetime('now') WHERE id=1").run(imagePath,staticPayload);
    audit(db,req,'payment_qris.uploaded','payment_settings',1,{staticPayloadExtracted:true});
    res.status(201).json({qrisImagePath:imagePath,staticPayloadExtracted:true,dynamicReady:true});
  }));
  router.delete('/payment/qris',(req,res)=>{
    const current=db.prepare('SELECT qris_image_path FROM payment_settings WHERE id=1').get();
    if(current?.qris_image_path?.startsWith('/assets/payment/')){const filePath=path.resolve(paymentDir,path.basename(current.qris_image_path));if(path.dirname(filePath)===paymentDir&&fs.existsSync(filePath))fs.unlinkSync(filePath);}
    db.prepare("UPDATE payment_settings SET qris_image_path=NULL,updated_at=datetime('now') WHERE id=1").run();
    audit(db,req,'payment_qris.deleted','payment_settings',1);
    res.json({deleted:true});
  });
  router.post('/payment/notifications/:id/review',async (req,res)=>{
    const notificationId=Number(req.params.id);
    const merchantTransactionId=String(req.body.merchantTransactionId||'').trim().slice(0,200);
    const verificationNote=String(req.body.verificationNote||'').trim().slice(0,500);
    if(!Number.isSafeInteger(notificationId)||notificationId<1||req.body.decision!=='confirm_paid'||req.body.merchantVerified!==true||merchantTransactionId.length<6||verificationNote.length<10){
      return res.status(400).json({error:'Konfirmasi memerlukan referensi transaksi, catatan bukti, dan attestasi verifikasi di aplikasi GoPay Merchant'});
    }
    let verified;
    try{
      verified=db.transaction(()=>{
        const notification=db.prepare("SELECT * FROM payment_notifications WHERE id=? AND status='needs_review'").get(notificationId);
        if(!notification||!notification.order_id)throw Object.assign(new Error('Notifikasi tidak memiliki kandidat order tunggal untuk diverifikasi'),{status:409});
        const currentOrder=db.prepare('SELECT * FROM orders WHERE id=?').get(notification.order_id);
        if(!currentOrder||currentOrder.status!=='pending'||currentOrder.payment_status!=='PENDING')throw Object.assign(new Error('Order bukan lagi dalam status menunggu pembayaran'),{status:409});
        const expiresAt=Date.parse(`${currentOrder.expires_at.replace(' ','T')}Z`);
        const createdAt=Date.parse(`${currentOrder.created_at.replace(' ','T')}Z`);
        const transactionTime=Date.parse(notification.raw_time||'');
        if(!Number.isFinite(expiresAt)||!Number.isFinite(createdAt)||!Number.isFinite(transactionTime)||Date.now()>=expiresAt||transactionTime<createdAt||transactionTime>expiresAt||transactionTime>Date.now()+5*60*1000||notification.raw_amount_cents!==currentOrder.payment_total_cents){
          throw Object.assign(new Error('Nominal, waktu transaksi, atau masa berlaku order tidak memenuhi verifikasi'),{status:409});
        }
        const candidates=db.prepare(`SELECT id FROM orders WHERE payment_total_cents=? AND payment_status='PENDING' AND status='pending'
          AND datetime(created_at)<=datetime(?) AND datetime(expires_at)>=datetime(?)`).all(notification.raw_amount_cents,notification.raw_time,notification.raw_time);
        if(candidates.length!==1||candidates[0].id!==currentOrder.id)throw Object.assign(new Error('Kandidat pembayaran ambigu; order tidak diubah'),{status:409});
        const payment=db.prepare("SELECT id FROM payments WHERE order_id=? AND status='pending'").get(currentOrder.id);
        if(!payment)throw Object.assign(new Error('Catatan pembayaran pending tidak ditemukan'),{status:409});
        const reusedMerchantTransaction=db.prepare("SELECT order_id FROM payments WHERE provider_transaction_id=? AND status='paid' AND order_id<>? LIMIT 1").get(merchantTransactionId,currentOrder.id);
        if(reusedMerchantTransaction)throw Object.assign(new Error('Referensi transaksi Merchant sudah digunakan untuk order lain'),{status:409});
        const changed=db.prepare("UPDATE orders SET status='paid',payment_status='PAID',paid_at=datetime('now'),payment_detected_at=?,payment_reference=?,payment_source='admin_verified_gopay_notification' WHERE id=? AND status='pending' AND payment_status='PENDING'").run(notification.raw_time,merchantTransactionId,currentOrder.id).changes;
        if(!changed)throw Object.assign(new Error('Order telah diproses oleh request lain'),{status:409});
        db.prepare("UPDATE payment_notifications SET status='matched',reviewed_at=datetime('now'),reviewed_by=?,review_evidence=?,error=NULL WHERE id=? AND status='needs_review'").run(req.session.adminId,JSON.stringify({merchantTransactionId,verificationNote,verifiedInMerchantApp:true}),notificationId);
        db.prepare("UPDATE payment_transactions SET match_status='matched' WHERE notification_id=?").run(notificationId);
        db.prepare("UPDATE payments SET status='paid',raw_status='admin_verified_gopay_merchant',verified_at=datetime('now'),provider_transaction_id=? WHERE id=? AND status='pending'").run(merchantTransactionId,payment.id);
        for(const reservation of db.prepare("SELECT * FROM stock_reservations WHERE order_id=? AND status='reserved'").all(currentOrder.id)){
          const product=db.prepare('SELECT stock_type FROM products WHERE id=?').get(reservation.product_id);
          if(product?.stock_type==='manual')db.prepare("UPDATE products SET stock=MAX(0,stock-?),updated_at=datetime('now') WHERE id=?").run(reservation.quantity,reservation.product_id);
          db.prepare("UPDATE stock_reservations SET status='sold',sold_at=datetime('now') WHERE id=? AND status='reserved'").run(reservation.id);
        }
        db.prepare('INSERT INTO notifications (type,title,message) VALUES (?,?,?)').run('payment_success','Payment manually verified',`Order ${currentOrder.order_number} was verified against GoPay Merchant transaction ${merchantTransactionId}.`);
        audit(db,req,'payment_notification.manually_verified','payment_notification',notificationId,{orderId:currentOrder.order_number,merchantTransactionId,verificationNote});
        return {order:currentOrder,delivery:deliveryService.issueForOrder(currentOrder.id)};
      })();
    }catch(error){return res.status(error.status||500).json({error:error.status?error.message:'Pembayaran tidak dapat diverifikasi'});}
    const {order}=verified;
    let delivery;
    try { delivery=await deliveryService.prepareForOrder(order.id); }
    catch {
      const customer=db.prepare("SELECT c.email FROM customers c JOIN orders o ON o.customer_id=c.id WHERE o.id=?").get(order.id);
      db.prepare("INSERT INTO email_logs (order_id,recipient,template,status,error) VALUES (?,?,?,'failed',?)").run(order.id,customer.email,'gopay_payment_success_customer','Drive delivery preparation failed; admin should check Drive access and resend');
      return res.status(200).json({verified:true,status:'PAID',orderId:order.order_number,deliveryIssued:false,error:'Drive access could not be granted; check settings and resend email'});
    }
    const customer=db.prepare('SELECT c.* FROM customers c JOIN orders o ON o.customer_id=c.id WHERE o.id=?').get(order.id);
    if (!delivery.length) db.prepare("INSERT INTO notifications (type,title,message) VALUES ('delivery_missing','Pengiriman perlu diperiksa',?)").run(`Pesanan ${order.order_number} belum memiliki file, link, atau kode pengiriman. Periksa produk dan kirim ulang.`);
    void emailService.sendOnce({to:customer.email,subject:`Terima kasih sudah order di VexilStore - ${order.order_number}`,html:renderOrderEmail({orderNumber:order.order_number,total:order.payment_total_cents,delivery}),template:'gopay_payment_success_customer',orderId:order.id});
    if(emailService.adminEmail)void emailService.sendOnce({to:emailService.adminEmail,subject:`GoPay payment verified ${order.order_number}`,html:`<p>Order ${escapeHtml(order.order_number)} was manually verified against GoPay Merchant.</p>`,template:'gopay_payment_success_admin',orderId:order.id});
    res.json({verified:true,status:'PAID',orderId:order.order_number,deliveryIssued:delivery.length>0});
  });
  router.post('/payment/transactions/:id/recheck',(req,res)=>{
    const transaction=db.prepare('SELECT * FROM payment_transactions WHERE id=?').get(req.params.id);
    if(!transaction)return res.status(404).json({error:'Transaksi tidak ditemukan'});
    const order=db.prepare('SELECT * FROM orders WHERE id=?').get(transaction.order_id);
    if(!order)return res.status(404).json({error:'Order tidak ditemukan'});
    const complete=Boolean(transaction.amount_cents===order.payment_total_cents && transaction.reference && transaction.transaction_time);
    if(!complete)return res.status(200).json({status:'NEEDS_REVIEW',reason:'Referensi atau waktu transaksi belum lengkap'});
    audit(db,req,'payment_transaction.rechecked','payment_transaction',transaction.id,{complete});
    res.json({status:transaction.match_status==='matched'?'PAID':'NEEDS_REVIEW',complete});
  });
  router.get('/settings', (_req, res) => res.json({ settings: Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map(row => [row.key,row.value])) }));
  router.patch('/settings', (req, res) => {
    const allowed = ['store_name','store_description','headline','subtitle','contact_email','whatsapp','announcement','maintenance_mode'];
    const update = db.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')");
    for (const [key, value] of Object.entries(req.body)) if (allowed.includes(key)) update.run(key, String(value).slice(0, 2000));
    audit(db, req, 'settings.updated', 'settings');
    res.json({ updated: true });
  });
  router.get('/notifications', (_req, res) => res.json({ notifications: db.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 100').all(), unread: db.prepare('SELECT COUNT(*) AS count FROM notifications WHERE read_at IS NULL').get().count }));
  router.post('/notifications/:id/read', (req, res) => res.json({ updated: db.prepare("UPDATE notifications SET read_at=datetime('now') WHERE id=?").run(req.params.id).changes > 0 }));
  router.post('/notifications/read-all', (_req, res) => res.json({ updated: db.prepare("UPDATE notifications SET read_at=datetime('now') WHERE read_at IS NULL").run().changes }));
  router.get('/logs', (_req, res) => res.json({ logs: db.prepare(`SELECT l.*,a.email AS admin_email FROM audit_logs l LEFT JOIN admins a ON a.id=l.admin_id ORDER BY l.created_at DESC LIMIT 500`).all() }));
  router.get('/analytics', (_req, res) => {
    const totals = db.prepare(`SELECT COALESCE(SUM(CASE WHEN status IN ('paid','refunded') THEN total_cents ELSE 0 END),0) gross,
      COALESCE(SUM(CASE WHEN status='refunded' THEN total_cents ELSE 0 END),0) refunds,
      COALESCE(SUM(CASE WHEN status='paid' THEN total_cents ELSE 0 END),0) net,
      COUNT(CASE WHEN status IN ('paid','refunded') THEN 1 END) transactions,
      COALESCE(AVG(CASE WHEN status='paid' THEN total_cents END),0) average_order_value FROM orders`).get();
    res.json({ totals, revenue: db.prepare("SELECT date(paid_at) day,SUM(total_cents) amount,COUNT(*) orders FROM orders WHERE status='paid' AND paid_at >= date('now','-365 days') GROUP BY date(paid_at) ORDER BY day").all(), statuses: db.prepare('SELECT status,COUNT(*) count FROM orders GROUP BY status').all() });
  });
  router.get('/security', (req, res) => res.json({ sessions: db.prepare('SELECT sid,expired FROM admin_sessions ORDER BY expired DESC').all(), attempts: db.prepare('SELECT email,ip_address,attempted_at,succeeded FROM login_attempts ORDER BY attempted_at DESC LIMIT 100').all(), admin: db.prepare('SELECT email,created_at,last_login_at FROM admins WHERE id=?').get(req.session.adminId) }));
  router.post('/security/password', async (req, res) => {
    const currentPassword = String(req.body.currentPassword || '');
    const nextPassword = String(req.body.newPassword || '');
    if (nextPassword.length < 12 || nextPassword.length > 200) return res.status(400).json({ error: 'New password must be 12-200 characters' });
    const admin = db.prepare('SELECT password_hash FROM admins WHERE id=?').get(req.session.adminId);
    if (!await bcrypt.compare(currentPassword, admin.password_hash)) return res.status(403).json({ error: 'Current password is incorrect' });
    db.prepare('UPDATE admins SET password_hash=? WHERE id=?').run(await bcrypt.hash(nextPassword, 12), req.session.adminId);
    audit(db, req, 'security.password_changed', 'admin', req.session.adminId);
    req.sessionStore.clear(error => { if (error) return res.status(500).json({ error: 'Could not rotate sessions' }); res.json({ changed: true }); });
  });
  router.get('/profile', (req, res) => res.json({ admin: db.prepare('SELECT id,email,created_at,last_login_at FROM admins WHERE id=?').get(req.session.adminId) }));
  router.post('/logout-all', (req, res) => {
    req.sessionStore.clear(error => { if (error) return res.status(500).json({ error: 'Could not clear sessions' }); audit(db, req, 'security.sessions_revoked', 'admin', req.session.adminId); res.json({ cleared: true }); });
  });

  return router;
}

module.exports = { createAdminRouter };
