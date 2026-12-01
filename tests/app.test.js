const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDatabase } = require('../src/database/database');
const { createApp } = require('../src/app');
const { createDeliveryService } = require('../src/services/delivery');
const { hashDeviceKey, sanitizePayload } = require('../src/services/gopay-payment');
const { createDynamicQris, decodeStaticQrisImage } = require('../src/services/qris-dynamic');
const qrcode = require('qrcode');

test('uploaded static QR image is decoded back to a valid payload', async () => {
  const staticPayload='00020101021126560014ID.CO.QRIS.WWW0115ID10231625260990215ID10231625260995204581253033605802ID5919BANTEN IT SOLUTIONS6006SERANG6304DA44';
  const filePath=path.join(os.tmpdir(),`vexil-static-qris-${crypto.randomUUID()}.png`);
  await qrcode.toFile(filePath,staticPayload,{width:500,margin:2});
  try { assert.equal(await decodeStaticQrisImage(filePath),staticPayload); }
  finally { fs.rmSync(filePath,{force:true}); }
});

test('local QRIS conversion creates a valid dynamic QR payload', async () => {
  const staticPayload='00020101021126560014ID.CO.QRIS.WWW0115ID10231625260990215ID10231625260995204581253033605802ID5919BANTEN IT SOLUTIONS6006SERANG6304DA44';
  const dynamic=await createDynamicQris(staticPayload,12500,'VEX-TEST-001');
  assert.match(dynamic.dynamicPayload,/010212/);
  assert.match(dynamic.dynamicPayload,/540512500/);
  assert.match(dynamic.dynamicPayload,/6304[0-9A-F]{4}$/);
  assert.match(dynamic.dataUrl,/^data:image\/png;base64,/);
  assert.equal(dynamic.identity.length,64);
});

test('notification parser only recognizes incoming payment events', () => {
  assert.equal(sanitizePayload({ text: 'Pembayaran diterima', amount: 1000 }).incomingPayment, true);
  assert.equal(sanitizePayload({ eventType: 'incoming_payment', amount: 1000 }).incomingPayment, true);
  assert.equal(sanitizePayload({ text: 'Pembayaran gagal', amount: 1000 }).incomingPayment, false);
  assert.equal(sanitizePayload({ text: 'Pembayaran diterima, tetapi pembayaran gagal', amount: 1000 }).incomingPayment, false);
  assert.equal(sanitizePayload({ eventType: 'incoming_payment', text: 'Payment failed', amount: 1000 }).incomingPayment, false);
});

async function createHarness(drive = null) {
  const db = openDatabase(':memory:');
  const adminPassword = 'correct-horse-battery-2026';
  db.prepare('INSERT INTO admins (email,password_hash) VALUES (?,?)').run('owner@vexil.test', await bcrypt.hash(adminPassword, 4));
  const productId = db.prepare(`INSERT INTO products (slug,name,description,price_cents,stock,status,delivery_type,published,stock_type)
    VALUES ('studio-kit','Studio Kit','A test product',12500,3,'active','file',1,'manual')`).run().lastInsertRowid;
  db.prepare("UPDATE payment_settings SET enabled=0,qris_image_path='/assets/payment/test-qris.png',unique_amount_enabled=1,unique_min_cents=101,unique_max_cents=999,duration_seconds=1800,gopay_package='test.gopay.merchant' WHERE id=1").run();
  const bridgeKey='VXL-test-bridge-key';
  db.prepare('INSERT INTO payment_devices (name,device_key_hash,key_prefix,active) VALUES (?,?,?,1)').run('Test Android Bridge',hashDeviceKey(bridgeKey),bridgeKey.slice(0,12));
  let customerMailCount = 0;
  let adminMailCount = 0;
  let customerMailHtml = '';
  const emailService = {
    configured: false,
    adminEmail: 'owner@vexil.test',
    send: async () => ({ sent: false }),
    sendOnce: async message => {
      if (message.template === 'payment_success_customer' || message.template === 'gopay_payment_success_customer') { customerMailCount++; customerMailHtml = message.html; }
      if (message.template === 'payment_success_admin' || message.template === 'gopay_payment_success_admin') adminMailCount++;
      return { sent: true };
    }
  };
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vexil-test-'));
  const deliveryService = createDeliveryService(db, { storageDir, baseUrl: 'http://localhost', drive });
  const app = createApp({ config: { databasePath: ':memory:', sessionSecret: 'test-secret-with-more-than-thirty-two-characters', production: false, baseUrl: 'http://localhost', corsOrigins: ['http://localhost'], smtp: {} }, db, emailService, deliveryService });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const getCookie = response => response.headers.get('set-cookie')?.split(';')[0] || '';
  const request = (path, { cookie = '', token = '', ...options } = {}) => fetch(`${base}${path}`, {
    ...options,
    headers: { ...(options.headers || {}), ...(cookie ? { Cookie: cookie } : {}), ...(token ? { 'X-CSRF-Token': token } : {}) }
  });
  return { db, server, request, getCookie, adminPassword, productId, bridgeKey, storageDir, customerMailHtml: () => customerMailHtml, mailCounts: () => ({ customerMailCount, adminMailCount }) };
}

test('storefront, checkout, admin auth and payment notification review workflow', async t => {
  const h = await createHarness();
  let uploadedThumbnailPath = '';
  t.after(() => {
    h.server.close(); h.db.close(); fs.rmSync(h.storageDir,{recursive:true,force:true});
    if (uploadedThumbnailPath.startsWith('/assets/uploads/')) fs.rmSync(path.resolve(__dirname,'../public',uploadedThumbnailPath.slice(1)),{force:true});
  });

  const home = await h.request('/');
  assert.equal(home.status, 200);
  const checkoutPage=await h.request('/checkout.html');
  assert.equal(checkoutPage.status,200);
  assert.match(await checkoutPage.text(),/checkout-redesign\.css/);
  assert.equal(checkoutPage.headers.get('cache-control'),'no-store');
  assert.equal(home.headers.get('content-security-policy'), null);
  assert.equal((await h.request('/api/products')).status, 200);
  const contract=await (await h.request('/api/payment/bridge-contract')).json();
  assert.equal(contract.notification.path,'/api/payment/notification');
  assert.equal(contract.testHandshake.method,'POST');
  assert.equal(contract.testHandshake.path,contract.notification.path);
  assert.ok(contract.requiredForAutomaticMatch.includes('packageName'));
  assert.equal((await h.request('/api/admin/dashboard')).status, 401);
  assert.equal((await h.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

  const csrfResponse = await h.request('/api/csrf');
  const anonymousCookie = h.getCookie(csrfResponse);
  const csrfToken = (await csrfResponse.json()).token;
  const bridgePreflight=await h.request('/api/payment/notification',{method:'OPTIONS',headers:{Origin:'http://192.168.10.20','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type,x-device-key'}});
  assert.equal(bridgePreflight.status,204);
  assert.match(bridgePreflight.headers.get('access-control-allow-headers'),/X-Device-Key/i);
  const blockedCheckout = await h.request('/api/checkout', { method: 'POST', cookie: anonymousCookie, token: csrfToken, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: h.productId, name: 'Test Buyer', email: 'buyer@example.test', quantity: 1 }) });
  assert.equal(blockedCheckout.status, 503);

  const loginResponse = await h.request('/api/auth/login', { method: 'POST', cookie: anonymousCookie, token: csrfToken, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@vexil.test', password: h.adminPassword }) });
  assert.equal(loginResponse.status, 200);
  const adminCookie = h.getCookie(loginResponse);
  const adminCsrf = (await loginResponse.json()).csrfToken;
  assert.equal((await h.request('/api/admin/dashboard', { cookie: adminCookie })).status, 200);

  h.db.prepare('DELETE FROM payment_settings WHERE id=1').run();
  const recoveredPaymentSettings=await h.request('/api/admin/payment-settings',{cookie:adminCookie});
  assert.equal(recoveredPaymentSettings.status,200);
  assert.equal((await recoveredPaymentSettings.json()).settings.id,1);
  const savedPaymentSettings=await h.request('/api/admin/payment-settings',{method:'PATCH',cookie:adminCookie,token:adminCsrf,headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:true,uniqueAmountEnabled:true,qrisDynamicEnabled:false,merchantName:'VexilStore Test',uniqueMinCents:101,uniqueMaxCents:999,durationSeconds:1800,gopayPackage:'test.gopay.merchant',qrisStaticPayload:'',instructions:'Bayar sesuai nominal.'})});
  assert.equal(savedPaymentSettings.status,200);
  assert.equal(h.db.prepare('SELECT merchant_name FROM payment_settings WHERE id=1').get().merchant_name,'VexilStore Test');
  h.db.prepare("UPDATE payment_settings SET qris_image_path='/assets/payment/test-qris.png' WHERE id=1").run();

  const createdProduct = await h.request('/api/admin/products', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Minecraft Premium', slug: 'Minecraft Premium!', categoryId: null, description: 'Complete gaming item', priceCents: 150000, discountPriceCents: 125000, stockType: 'digital', stockQuantity: 2, status: 'active', tier: 'epic', featured: true, deliveryType: 'license' }) });
  const createdProductBody = await createdProduct.json();
  assert.equal(createdProduct.status, 201);
  const systemProductId = createdProductBody.id;
  assert.equal(h.db.prepare('SELECT slug FROM products WHERE id=?').get(systemProductId).slug, 'minecraft-premium');
  assert.equal(h.db.prepare('SELECT published FROM products WHERE id=?').get(systemProductId).published, 1);

  const duplicateSlug = await h.request('/api/admin/products', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Duplicate item', slug: 'minecraft-premium', priceCents: 10000, stockType: 'manual', stockQuantity: 1, status: 'draft' }) });
  assert.equal(duplicateSlug.status, 409);

  const productPut = await h.request(`/api/admin/products/${systemProductId}`, { method: 'PUT', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Minecraft Premium Edition', slug: 'minecraft-premium-edition', description: 'Updated item', priceCents: 160000, discountPriceCents: 140000, stockType: 'digital', stockQuantity: 3, status: 'active', tier: 'legendary', featured: true }) });
  assert.equal(productPut.status, 200);
  const storeDetail = await h.request('/api/products/minecraft-premium-edition');
  assert.equal(storeDetail.status, 200);
  const detailBody = await storeDetail.json();
  assert.equal(detailBody.product.discount_price_cents, 140000);
  assert.equal(detailBody.product.effective_price_cents, 140000);

  const stockPatch = await h.request(`/api/admin/products/${systemProductId}/stock`, { method: 'PATCH', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stockType: 'manual', stockQuantity: 5 }) });
  assert.equal(stockPatch.status, 200);
  assert.equal(h.db.prepare('SELECT stock FROM products WHERE id=?').get(systemProductId).stock, 5);
  const statusPatch = await h.request(`/api/admin/products/${systemProductId}/status`, { method: 'PATCH', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'archived' }) });
  assert.equal(statusPatch.status, 200);
  assert.equal((await h.request('/api/products/minecraft-premium-edition')).status, 404);

  const categoryResponse = await h.request('/api/admin/categories', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Creative tools', slug: 'creative-tools' }) });
  assert.equal(categoryResponse.status, 201);
  const categoryId = (await categoryResponse.json()).id;
  const productEdit = await h.request(`/api/admin/products/${h.productId}`, { method: 'PATCH', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ categoryId, featured: true, description: 'Updated test product' }) });
  assert.equal(productEdit.status, 200);
  assert.equal(h.db.prepare('SELECT category_id FROM products WHERE id=?').get(h.productId).category_id, categoryId);

  const thumbnailForm = new FormData();
  thumbnailForm.append('image', new Blob([Buffer.from([137,80,78,71,13,10,26,10])], { type: 'image/png' }), 'cover.png');
  const thumbnail = await h.request(`/api/admin/products/${h.productId}/thumbnail`, { method: 'POST', cookie: adminCookie, token: adminCsrf, body: thumbnailForm });
  assert.equal(thumbnail.status, 201);
  uploadedThumbnailPath = (await thumbnail.json()).thumbnailPath;
  assert.ok(uploadedThumbnailPath.startsWith('/assets/uploads/'));
  const invalidThumbnailForm = new FormData();
  invalidThumbnailForm.append('image', new Blob(['not an image'], { type: 'image/png' }), 'wrong.png');
  const invalidThumbnail = await h.request(`/api/admin/products/${h.productId}/thumbnail`, { method: 'POST', cookie: adminCookie, token: adminCsrf, body: invalidThumbnailForm });
  assert.equal(invalidThumbnail.status, 400);

  const galleryForm = new FormData();
  galleryForm.append('images', new Blob([Buffer.from([137,80,78,71,13,10,26,10])], { type: 'image/png' }), 'gallery-one.png');
  galleryForm.append('images', new Blob([Buffer.from([137,80,78,71,13,10,26,10])], { type: 'image/png' }), 'gallery-two.png');
  const galleryUpload = await h.request(`/api/admin/products/${systemProductId}/images`, { method: 'POST', cookie: adminCookie, token: adminCsrf, body: galleryForm });
  assert.equal(galleryUpload.status, 201);
  const galleryBody = await galleryUpload.json();
  assert.equal(galleryBody.uploaded.length, 2);
  const firstImageId = galleryBody.uploaded[0].id;
  const deletedImage = await h.request(`/api/admin/products/${systemProductId}/images/${firstImageId}`, { method: 'DELETE', cookie: adminCookie, token: adminCsrf });
  assert.equal(deletedImage.status, 200);

  const inventoryImport = await h.request(`/api/admin/products/${h.productId}/inventory/import`, { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ codes: 'KEY-A\nKEY-B\nKEY-A' }) });
  assert.equal(inventoryImport.status, 201);
  const inventoryBody = await inventoryImport.json();
  assert.equal(inventoryBody.imported, 2);
  assert.equal(inventoryBody.duplicates, 1);

  h.db.prepare("UPDATE payment_settings SET enabled=1 WHERE id=1").run();
  const missingFileCheckout = await h.request('/api/checkout', { method:'POST', cookie:adminCookie, token:adminCsrf, headers:{'Content-Type':'application/json'}, body:JSON.stringify({productId:h.productId,name:'Test Buyer',email:'buyer@example.test',quantity:1}) });
  assert.equal(missingFileCheckout.status, 409);
  assert.match((await missingFileCheckout.json()).error, /File produk belum tersedia/);
  const fileForm = new FormData();
  fileForm.append('productId', String(h.productId));
  fileForm.append('file', new Blob([Buffer.from([0x50,0x4b,0x03,0x04,0,0,0,0])], { type: 'application/zip' }), 'studio.zip');
  const uploadedFile = await h.request('/api/admin/delivery/files', { method: 'POST', cookie: adminCookie, token: adminCsrf, body: fileForm });
  assert.equal(uploadedFile.status, 201);

  h.db.prepare("UPDATE payment_settings SET enabled=1 WHERE id=1").run();
  const checkoutResponse = await h.request('/api/checkout', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: h.productId, name: 'Test Buyer', email: 'buyer@example.test', quantity: 1 }) });
  assert.equal(checkoutResponse.status, 201);
  const created = await checkoutResponse.json();
  assert.equal(created.paymentTotalCents, created.totalCents + created.paymentSuffixCents);
  assert.equal(created.totalCents, 12500);
  assert.ok(created.paymentStatusToken);
  assert.ok(created.qrisImagePath.startsWith('/assets/payment/'));
  const waitingStatus=await h.request(`/api/payment/status/${created.orderId}`,{headers:{'X-Order-Access-Key':created.paymentStatusToken}});
  assert.equal((await waitingStatus.json()).status,'WAITING');
  assert.equal((await h.request(`/api/payment/status/${created.orderId}`)).status, 404);
  assert.equal((await h.request(`/api/payment/status/${created.orderId}`, { headers: { 'X-Order-Access-Key': 'wrong-token' } })).status, 404);
  assert.equal(h.db.prepare('SELECT stock FROM products WHERE id=?').get(h.productId).stock, 3);

  const lookupWrongEmail = await h.request('/api/orders/lookup', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderNumber: created.orderId, email: 'someone@example.test' }) });
  assert.equal(lookupWrongEmail.status, 404);
  const wrongDevice = await h.request('/api/payment/notification', { method: 'POST', headers: { 'Content-Type': 'application/json','X-Device-Key': 'wrong-key' }, body: JSON.stringify({ amount: created.paymentTotalCents, timestamp: new Date().toISOString(), transactionId: 'tx-1' }) });
  assert.equal(wrongDevice.status, 401);
  assert.equal((await wrongDevice.json()).status,'REJECTED');
  const notificationsBeforeBridgeTest=h.db.prepare('SELECT COUNT(*) AS count FROM payment_notifications').get().count;
  const wrongBridgeTest=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':'wrong-key'},body:JSON.stringify({bridgeTestId:'bridge-test-invalid',appVersion:'1.0'})});
  assert.equal(wrongBridgeTest.status,401);
  const wrongBridgeTestBody=await wrongBridgeTest.json();
  assert.equal(wrongBridgeTestBody.authenticated,false);
  assert.equal(wrongBridgeTestBody.status,'REJECTED');
  const bridgeTest=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify({bridgeTestId:'bridge-test-001',appVersion:'1.0'})});
  assert.equal(bridgeTest.status,200);
  const bridgeTestBody=await bridgeTest.json();
  assert.equal(bridgeTestBody.status,'TEST_OK');
  assert.equal(bridgeTestBody.authenticated,true);
  assert.equal(bridgeTestBody.authentication.deviceName,'Test Android Bridge');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM payment_notifications').get().count,notificationsBeforeBridgeTest);
  assert.ok(h.db.prepare("SELECT 1 FROM payment_logs WHERE event='BRIDGE_TEST_OK'").get());
  const oversizedEvent=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify({text:'x'.repeat(17000)})});
  assert.equal(oversizedEvent.status,413);

  const mismatch = await h.request('/api/payment/notification', { method: 'POST', headers: { 'Content-Type': 'application/json','X-Device-Key': h.bridgeKey }, body: JSON.stringify({ amount: 1, timestamp: new Date().toISOString(), transactionId: 'tx-mismatch', packageName:'test.gopay.merchant', text:'Pembayaran diterima' }) });
  assert.equal(mismatch.status, 200);
  const mismatchBody=await mismatch.json();
  assert.equal(mismatchBody.status, 'UNMATCHED');
  assert.equal(mismatchBody.orderId,created.orderId);
  const mismatchStatus=await h.request(`/api/payment/status/${created.orderId}`,{headers:{'X-Order-Access-Key':created.paymentStatusToken}});
  assert.equal((await mismatchStatus.json()).status,'UNMATCHED');

  const wrongPackage = await h.request('/api/payment/notification', { method: 'POST', headers: { 'Content-Type': 'application/json','X-Device-Key': h.bridgeKey }, body: JSON.stringify({ amount: created.paymentTotalCents, timestamp:new Date().toISOString(), transactionId: 'tx-wrong-package',packageName:'not.gopay' }) });
  assert.equal((await wrongPackage.json()).status,'REJECTED');
  const incomplete = await h.request('/api/payment/notification', { method: 'POST', headers: { 'Content-Type': 'application/json','X-Device-Key': h.bridgeKey }, body: JSON.stringify({ amount: created.paymentTotalCents, transactionId: 'tx-incomplete', packageName:'test.gopay.merchant', text:'Pembayaran diterima' }) });
  assert.equal(incomplete.status, 200);
  assert.equal((await incomplete.json()).status, 'UNMATCHED');

  const event = { amount: created.paymentTotalCents, timestamp: new Date().toISOString(), transactionId: 'tx-1', packageName: 'test.gopay.merchant', text:'Pembayaran diterima' };
  const paid = await h.request('/api/payment/notification', { method: 'POST', headers: { 'Content-Type': 'application/json','X-Device-Key': h.bridgeKey }, body: JSON.stringify(event) });
  assert.equal(paid.status, 200);
  const acceptedEvent = await paid.json();
  assert.equal(acceptedEvent.status, 'MATCHED_PAID');
  assert.equal(acceptedEvent.paymentStatus, 'PAID');
  assert.equal(acceptedEvent.deliveryStatus, 'SENT');
  assert.ok(acceptedEvent.eventId);
  const duplicate = await h.request('/api/payment/notification', { method: 'POST', headers: { 'Content-Type': 'application/json','X-Device-Key': h.bridgeKey }, body: JSON.stringify(event) });
  const duplicateBody = await duplicate.json();
  assert.equal(duplicateBody.duplicate, true);
  assert.equal(duplicateBody.status, 'DUPLICATE');
  assert.equal(duplicateBody.eventId, acceptedEvent.eventId);
  const duplicateReference=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify({...event,title:'GoPay Merchant'})});
  assert.equal((await duplicateReference.json()).status,'DUPLICATE');
  assert.equal(h.db.prepare('SELECT status FROM orders WHERE order_number=?').get(created.orderId).status, 'paid');
  assert.equal(h.db.prepare('SELECT stock FROM products WHERE id=?').get(h.productId).stock, 2);
  assert.deepEqual(h.mailCounts(), { customerMailCount: 1, adminMailCount: 1 });
  assert.equal(h.db.prepare('SELECT result_status FROM payment_notifications WHERE event_id=?').get(acceptedEvent.eventId).result_status, 'MATCHED_PAID');
  const paymentSettingsResponse=await h.request('/api/admin/payment-settings',{cookie:adminCookie});
  assert.equal(paymentSettingsResponse.status,200);
  const paymentSettings=await paymentSettingsResponse.json();
  assert.equal(paymentSettings.settings.gopay_package,'test.gopay.merchant');
  assert.ok(Array.isArray(paymentSettings.notifications));
  assert.ok(paymentSettings.notifications.every(item=>Object.prototype.hasOwnProperty.call(item,'candidates')));
  assert.equal(paymentSettings.notifications.find(item=>item.event_id===acceptedEvent.eventId).result_status,'MATCHED_PAID');
  const reviewStatus = await h.request(`/api/payment/status/${created.orderId}`, { headers: { 'X-Order-Access-Key': created.paymentStatusToken } });
  assert.equal(reviewStatus.status, 200);
  assert.equal((await reviewStatus.json()).status, 'PAID');
  const insufficientReview = await h.request(`/api/admin/payment/notifications/${acceptedEvent.notificationId}/review`, { method:'POST',cookie:adminCookie,token:adminCsrf,headers:{'Content-Type':'application/json'},body:JSON.stringify({decision:'confirm_paid',merchantTransactionId:'tx-1',verificationNote:'',merchantVerified:true}) });
  assert.equal(insufficientReview.status,400);
  const manualReview = await h.request(`/api/admin/payment/notifications/${acceptedEvent.notificationId}/review`, { method:'POST',cookie:adminCookie,token:adminCsrf,headers:{'Content-Type':'application/json'},body:JSON.stringify({decision:'confirm_paid',merchantTransactionId:'merchant-tx-1',verificationNote:'Matched in merchant transaction history',merchantVerified:true}) });
  assert.equal(manualReview.status,409);
  assert.ok((await manualReview.json()).error);
  const paidStatus=await h.request(`/api/payment/status/${created.orderId}`,{headers:{'X-Order-Access-Key':created.paymentStatusToken}});
  assert.equal(paidStatus.headers.get('cache-control'),'no-store');
  assert.equal((await paidStatus.json()).status,'PAID');
  const repeatedReview = await h.request(`/api/admin/payment/notifications/${acceptedEvent.notificationId}/review`, { method:'POST',cookie:adminCookie,token:adminCsrf,headers:{'Content-Type':'application/json'},body:JSON.stringify({decision:'confirm_paid',merchantTransactionId:'merchant-tx-1',verificationNote:'Matched in merchant transaction history',merchantVerified:true}) });
  assert.equal(repeatedReview.status,409);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM downloads d JOIN order_items oi ON oi.id=d.order_item_id WHERE oi.order_id=(SELECT id FROM orders WHERE order_number=?)').get(created.orderId).count,1);
  assert.equal(h.db.prepare('SELECT status FROM orders WHERE order_number=?').get(created.orderId).status,'paid');
  assert.equal(h.db.prepare('SELECT stock FROM products WHERE id=?').get(h.productId).stock,2);
  assert.deepEqual(h.mailCounts(), { customerMailCount: 1, adminMailCount: 1 });
  assert.ok(h.db.prepare('SELECT 1 FROM audit_logs WHERE action=?').get('payment_notification.auto_paid'));
  assert.match(h.customerMailHtml(), /download\.html\?token=/);
  const downloadToken=h.customerMailHtml().match(/download\.html\?token=([A-Za-z0-9_-]+)/)[1];
  const deniedDownload=await h.request(`/api/downloads/${downloadToken}`,{method:'POST',cookie:adminCookie,token:adminCsrf,headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'someone@example.test'})});
  assert.equal(deniedDownload.status,404);
  const download=await h.request(`/api/downloads/${downloadToken}`,{method:'POST',cookie:adminCookie,token:adminCsrf,headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'buyer@example.test'})});
  assert.equal(download.status,200);
  assert.equal((await download.arrayBuffer()).byteLength,8);

  const lookup = await h.request('/api/orders/lookup', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderNumber: created.orderId, email: 'buyer@example.test' }) });
  assert.equal((await lookup.json()).order.status, 'paid');
  const dashboard = await (await h.request('/api/admin/dashboard', { cookie: adminCookie })).json();
  assert.equal(dashboard.summary.totalRevenue, created.paymentTotalCents);
  assert.equal(dashboard.summary.totalOrders, 1);

  const couponResponse = await h.request('/api/admin/coupons', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'TENOFF', discountType: 'percent', discountValue: 10, usageLimit: 1, active: true, productId: h.productId }) });
  assert.equal(couponResponse.status, 201);
  const couponId = (await couponResponse.json()).id;
  const couponEdit = await h.request(`/api/admin/coupons/${couponId}`, { method: 'PATCH', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ discountValue: 10, minPurchaseCents: 100, usageLimit: 1, productId: h.productId, expiresAt: null }) });
  assert.equal(couponEdit.status, 200);
  const couponPreview = await h.request('/api/coupons/validate', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'tenoff', productId: h.productId, quantity: 2 }) });
  assert.deepEqual(await couponPreview.json(), { valid: true, discountCents: 2500, totalCents: 22500 });
  const couponCheckout = await h.request('/api/checkout', { method: 'POST', cookie: adminCookie, token: adminCsrf, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: h.productId, name: 'Test Buyer', email: 'buyer@example.test', quantity: 2, coupon: 'TENOFF' }) });
  assert.equal(couponCheckout.status, 201);
  const expiringOrder = await couponCheckout.json();
  assert.equal(expiringOrder.paymentTotalCents - expiringOrder.paymentSuffixCents, 22500);
  assert.equal(h.db.prepare('SELECT usage_count FROM coupons WHERE id=?').get(couponId).usage_count, 1);
  const secondEventResponse=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify({amount:expiringOrder.paymentTotalCents,timestamp:new Date().toISOString(),transactionId:'bridge-second-order',packageName:'test.gopay.merchant'})});
  const secondEvent=await secondEventResponse.json();
  assert.equal(secondEvent.status,'UNMATCHED');
  const reusedMerchantRef=await h.request(`/api/admin/payment/notifications/${secondEvent.notificationId}/review`,{method:'POST',cookie:adminCookie,token:adminCsrf,headers:{'Content-Type':'application/json'},body:JSON.stringify({decision:'confirm_paid',merchantTransactionId:'merchant-tx-1',verificationNote:'Attempted reuse from previous order',merchantVerified:true})});
  assert.equal(reusedMerchantRef.status,409);
  assert.equal(h.db.prepare('SELECT status FROM orders WHERE order_number=?').get(expiringOrder.orderId).status,'pending');
  h.db.prepare("UPDATE orders SET expires_at=datetime('now','-1 minute') WHERE order_number=?").run(expiringOrder.orderId);
  const expiry = await h.request(`/api/payment/status/${expiringOrder.orderId}`, { headers: { 'X-Order-Access-Key': expiringOrder.paymentStatusToken } });
  assert.equal(expiry.status, 200);
  assert.equal((await expiry.json()).status, 'EXPIRED');
  assert.equal(h.db.prepare('SELECT stock FROM products WHERE id=?').get(h.productId).stock, 2);
  assert.equal(h.db.prepare('SELECT usage_count FROM coupons WHERE id=?').get(couponId).usage_count, 0);
  assert.equal((await h.request('/api/auth/logout', { method: 'POST', cookie: adminCookie, token: adminCsrf })).status, 200);
  assert.equal((await h.request('/api/admin/dashboard', { cookie: adminCookie })).status, 401);
});

test('ambiguous and late notification matches remain unpaid', async t => {
  const h=await createHarness();
  t.after(()=>{h.server.close();h.db.close();fs.rmSync(h.storageDir,{recursive:true,force:true});});
  h.db.prepare('UPDATE payment_settings SET enabled=1,unique_amount_enabled=1 WHERE id=1').run();
  h.db.prepare("INSERT INTO digital_files(product_id,storage_name,original_name,mime_type,source_type,download_url) VALUES(?,'x','kit.zip','text/url','link','https://example.com/kit.zip')").run(h.productId);
  const csrfResponse=await h.request('/api/csrf');
  const cookie=h.getCookie(csrfResponse);
  const token=(await csrfResponse.json()).token;
  const makeOrder=async({productId,name,email})=>{
    const response=await h.request('/api/checkout',{method:'POST',cookie,token,headers:{'Content-Type':'application/json'},body:JSON.stringify({productId,name,email,quantity:1})});
    assert.equal(response.status,201);
    return response.json();
  };
  const first=await makeOrder({productId:h.productId,name:'First Buyer',email:'first@example.test'});
  const second=await makeOrder({productId:h.productId,name:'Second Buyer',email:'second@example.test'});
  h.db.prepare('UPDATE orders SET payment_total_cents=? WHERE order_number=?').run(first.paymentTotalCents,second.orderId);
  h.db.prepare('UPDATE payments SET amount_cents=? WHERE order_id=(SELECT id FROM orders WHERE order_number=?)').run(first.paymentTotalCents,second.orderId);
  assert.equal(h.db.prepare('SELECT payment_total_cents FROM orders WHERE order_number=?').get(second.orderId).payment_total_cents,first.paymentTotalCents);
  const ambiguousEvent={amount:first.paymentTotalCents,timestamp:new Date().toISOString(),transactionId:'ambiguous-transaction',packageName:'test.gopay.merchant',text:'Pembayaran diterima'};
  const ambiguousResponse=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify(ambiguousEvent)});
  const ambiguous=await ambiguousResponse.json();
  assert.equal(ambiguous.status,'AMBIGUOUS');
  assert.equal(ambiguous.orderId,null);
  assert.match(ambiguous.reason,/lebih dari satu pesanan aktif cocok/i);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS count FROM orders WHERE payment_status='PAID'").get().count,0);
  const repeatedReference=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify({...ambiguousEvent,title:'Different title'})});
  assert.equal((await repeatedReference.json()).status,'DUPLICATE');
  assert.equal(h.db.prepare('SELECT notification_text FROM payment_notifications WHERE event_id=?').get(ambiguous.eventId).notification_text,'Pembayaran diterima');

  const lateProductId=h.db.prepare(`INSERT INTO products (slug,name,description,price_cents,stock,status,delivery_type,published,stock_type)
    VALUES ('late-test','Late Test','Isolated late notification test',9900,2,'active','manual',1,'manual')`).run().lastInsertRowid;
  const lateOrder=await makeOrder({productId:lateProductId,name:'Late Buyer',email:'late@example.test'});
  h.db.prepare("UPDATE orders SET status='expired',payment_status='EXPIRED',created_at=datetime('now','-20 minutes'),expires_at=datetime('now','-10 minutes') WHERE order_number=?").run(lateOrder.orderId);
  const lateEvent={amount:lateOrder.paymentTotalCents,timestamp:new Date(Date.now()-15*60*1000).toISOString(),transactionId:'late-transaction',packageName:'test.gopay.merchant',text:'Pembayaran diterima'};
  const lateResponse=await h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify(lateEvent)});
  const late=await lateResponse.json();
  assert.equal(late.status,'UNMATCHED');
  assert.equal(late.orderId,lateOrder.orderId);
  assert.match(late.reason,/kedaluwarsa/);
  assert.equal(h.db.prepare('SELECT payment_status FROM orders WHERE order_number=?').get(lateOrder.orderId).payment_status,'EXPIRED');
});

test('auto confirmation delivers reserved digital inventory once for concurrent events',async t=>{
  const h=await createHarness();
  t.after(()=>{h.server.close();h.db.close();fs.rmSync(h.storageDir,{recursive:true,force:true});});
  h.db.prepare('UPDATE payment_settings SET enabled=1 WHERE id=1').run();
  const productId=h.db.prepare(`INSERT INTO products (slug,name,description,price_cents,stock,status,delivery_type,published,stock_type)
    VALUES ('license-test','License Test','Digital key review test',5000,1,'active','license',1,'digital')`).run().lastInsertRowid;
  h.db.prepare("INSERT INTO inventory_items (product_id,code_value,code_hash,status) VALUES (?,?,'test-hash','available')").run(productId,'KEY-ONE-TIME-ISSUE');
  const csrfResponse=await h.request('/api/csrf');
  const anonymousCookie=h.getCookie(csrfResponse);
  const csrfToken=(await csrfResponse.json()).token;
  const checkout=await h.request('/api/checkout',{method:'POST',cookie:anonymousCookie,token:csrfToken,headers:{'Content-Type':'application/json'},body:JSON.stringify({productId,name:'License Buyer',email:'license@example.test',quantity:1})});
  assert.equal(checkout.status,201);
  const order=await checkout.json();
  const eventPayload={amount:order.paymentTotalCents,timestamp:new Date().toISOString(),transactionId:'license-bridge-tx',packageName:'test.gopay.merchant',text:'Pembayaran diterima'};
  const responses=await Promise.all([eventPayload,{...eventPayload,title:'GoPay Merchant'}].map(payload=>h.request('/api/payment/notification',{method:'POST',headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify(payload)})));
  const events=await Promise.all(responses.map(response=>response.json()));
  assert.deepEqual(events.map(event=>event.status).sort(),['DUPLICATE','MATCHED_PAID']);
  assert.equal(events.find(event=>event.status==='MATCHED_PAID').orderId,order.orderId);
  assert.equal(h.db.prepare('SELECT payment_status FROM orders WHERE order_number=?').get(order.orderId).payment_status,'PAID');
  assert.equal(h.db.prepare('SELECT status FROM inventory_items WHERE product_id=?').get(productId).status,'sold');
  assert.match(h.customerMailHtml(),/KEY-ONE-TIME-ISSUE/);
  assert.deepEqual(h.mailCounts(),{customerMailCount:1,adminMailCount:1});
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM order_fulfillments WHERE order_id=(SELECT id FROM orders WHERE order_number=?)').get(order.orderId).count,1);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM inventory_movements WHERE order_id=(SELECT id FROM orders WHERE order_number=?) AND movement_type=\'sell\'').get(order.orderId).count,1);
  const checkoutStatus=await h.request(`/api/payment/status/${order.orderId}`,{headers:{'X-Order-Access-Key':order.paymentStatusToken}});
  assert.equal((await checkoutStatus.json()).status,'PAID');
});


test('verified payment grants the buyer Drive access before emailing the direct link', async t => {
  const granted = [];
  const h = await createHarness({grantReader: async (id, email) => granted.push({id,email})});
  t.after(() => { h.server.close(); h.db.close(); fs.rmSync(h.storageDir,{recursive:true,force:true}); });
  h.db.prepare("INSERT INTO digital_files(product_id,storage_name,original_name,mime_type,source_type) VALUES(?,'private-drive-id','kit.pdf','application/pdf','drive')").run(h.productId);
  h.db.prepare("UPDATE payment_settings SET enabled=1 WHERE id=1").run();
  const csrf = await h.request('/api/csrf');
  const cookie = h.getCookie(csrf), token = (await csrf.json()).token;
  const checkout = await h.request('/api/checkout', {method:'POST', cookie, token, headers:{'Content-Type':'application/json'}, body:JSON.stringify({productId:h.productId,name:'Buyer Test',email:'buyer@example.test',quantity:1})});
  assert.equal(checkout.status, 201);
  const order = await checkout.json();
  assert.deepEqual(granted, []);
  const paid = await h.request('/api/payment/notification', {method:'POST', headers:{'Content-Type':'application/json','X-Device-Key':h.bridgeKey},body:JSON.stringify({amount:order.paymentTotalCents,timestamp:new Date().toISOString(),transactionId:'drive-tx-123',packageName:'test.gopay.merchant',text:'Pembayaran diterima'})});
  assert.equal((await paid.json()).status, 'MATCHED_PAID');
  assert.deepEqual(granted, [{id:'private-drive-id',email:'buyer@example.test'}]);
  assert.match(h.customerMailHtml(), /https:\/\/drive\.google\.com\/uc\?export=download&amp;id=private-drive-id/);
  assert.equal(h.mailCounts().customerMailCount, 1);
});

test('admin Drive check and JAR upload report storage and never hide Drive failures', async t => {
  let fail = false;
  const drive = { check: async () => { if (fail) throw new Error('sensitive raw error'); }, upload: async () => { if (fail) throw new Error('sensitive raw error'); return 'drive-file-id'; }, remove: async () => {} };
  const h = await createHarness(drive);
  t.after(() => { h.server.close(); h.db.close(); fs.rmSync(h.storageDir, {recursive:true,force:true}); });
  assert.equal((await h.request('/api/admin/delivery/drive-status')).status, 401);
  const csrf = await h.request('/api/csrf');
  const login = await h.request('/api/auth/login', {method:'POST', cookie:h.getCookie(csrf), token:(await csrf.json()).token, headers:{'Content-Type':'application/json'}, body:JSON.stringify({email:'owner@vexil.test',password:h.adminPassword})});
  const cookie=h.getCookie(login), token=(await login.json()).csrfToken;
  assert.equal((await (await h.request('/api/admin/delivery/drive-status',{cookie})).json()).connected,true);
  const form = () => { const data = new FormData(); data.append('productId',String(h.productId)); data.append('file',new Blob([Buffer.from([0x50,0x4b,0x03,0x04,0,0,0,0])],{type:'application/octet-stream'}),'plugin.jar'); return data; };
  const uploaded=await h.request('/api/admin/delivery/files',{method:'POST',cookie,token,body:form()});
  assert.equal(uploaded.status,201);
  assert.equal((await uploaded.json()).uploaded[0].storage,'drive');
  assert.equal(h.db.prepare('SELECT source_type FROM digital_files WHERE product_id=?').get(h.productId).source_type,'drive');
  fail=true;
  const status=await (await h.request('/api/admin/delivery/drive-status',{cookie})).json();
  assert.equal(status.connected,false);
  assert.doesNotMatch(JSON.stringify(status),/sensitive raw error/);
  const failed=await h.request('/api/admin/delivery/files',{method:'POST',cookie,token,body:form()});
  assert.equal(failed.status,502);
  assert.doesNotMatch(JSON.stringify(await failed.json()),/sensitive raw error/);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM digital_files WHERE product_id=?').get(h.productId).count,1);
});
