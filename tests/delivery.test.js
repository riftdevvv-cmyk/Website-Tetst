const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDatabase } = require('../src/database/database');
const { createDeliveryService } = require('../src/services/delivery');
const { loadConfig } = require('../src/config/config');
const { createDriveService } = require('../src/services/drive');

test('Drive grants access only after payment and delivers a direct private link, with retry on failure', async () => {
  const db = openDatabase(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vexil-drive-test-'));
  try {
    const customer = db.prepare("INSERT INTO customers(name,email) VALUES('Buyer','buyer@example.com')").run().lastInsertRowid;
    const product = db.prepare("INSERT INTO products(slug,name,price_cents,delivery_type) VALUES('kit','Kit',100,'file')").run().lastInsertRowid;
    const order = db.prepare("INSERT INTO orders(order_number,customer_id,subtotal_cents,total_cents,status) VALUES('test',?,100,100,'pending')").run(customer).lastInsertRowid;
    db.prepare("INSERT INTO order_items(order_id,product_id,product_name,quantity,unit_price_cents) VALUES(?,?,'Kit',1,100)").run(order,product);
    db.prepare("INSERT INTO digital_files(product_id,storage_name,original_name,mime_type,source_type) VALUES(?,'drive-private-id','kit.pdf','application/pdf','drive')").run(product);
    let calls = []; let failing = true;
    const drive = { grantReader: async (...args) => { calls.push(args); if (failing) throw new Error('Drive unavailable'); } };
    const service = createDeliveryService(db, { storageDir: dir, baseUrl: 'https://vexilstore.web.id', drive });
    assert.equal(service.issueForOrder(order)[0].type, 'drive_pending');
    await assert.rejects(service.prepareForOrder(order), /Paid order/);
    assert.equal(calls.length, 0);
    db.prepare("UPDATE orders SET status='paid' WHERE id=?").run(order);
    await assert.rejects(service.prepareForOrder(order), /Drive unavailable/);
    assert.equal(JSON.parse(db.prepare('SELECT delivery_json FROM order_fulfillments WHERE order_id=?').get(order).delivery_json)[0].type, 'drive_pending');
    failing = false;
    const delivery = await service.prepareForOrder(order);
    assert.deepEqual(calls[1], ['drive-private-id', 'buyer@example.com']);
    assert.equal(delivery[0].url, 'https://drive.google.com/uc?export=download&id=drive-private-id');
    assert.deepEqual(await service.prepareForOrder(order), delivery);
    assert.equal(calls.length, 2);
    service.issueForOrder(order, {rotate:true});
    assert.equal((await service.prepareForOrder(order))[0].url, delivery[0].url);
  } finally { db.close(); fs.rmSync(dir, {recursive:true, force:true}); }
});

test('production URL cannot be redirected to an attacker and Drive config is complete', () => {
  const env = {NODE_ENV:'production', SESSION_SECRET:'x'.repeat(32)};
  assert.equal(loadConfig(env).baseUrl, 'https://vexilstore.web.id');
  for (const url of ['https://vexilstore.web.id.evil.test', 'http://vexilstore.web.id', 'https://evil.test@vexilstore.web.id', 'https://vexilstore.web.id/path']) {
    assert.throws(() => loadConfig({...env, BASE_URL:url}));
  }
  assert.throws(() => createDriveService({clientId:'only-one'}));
  assert.equal(createDriveService({}), null);
});

test('resending an order after adding a file uses the purchased product only', async () => {
  const db = openDatabase(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vexil-resend-test-'));
  try {
    const buyer = db.prepare("INSERT INTO customers(name,email) VALUES('Buyer','buyer@example.com')").run().lastInsertRowid;
    const product = db.prepare("INSERT INTO products(slug,name,price_cents,delivery_type) VALUES('a','Product A',100,'file')").run().lastInsertRowid;
    const other = db.prepare("INSERT INTO products(slug,name,price_cents,delivery_type) VALUES('b','Product B',100,'file')").run().lastInsertRowid;
    const order = db.prepare("INSERT INTO orders(order_number,customer_id,subtotal_cents,total_cents,status) VALUES('paid-order',?,100,100,'paid')").run(buyer).lastInsertRowid;
    db.prepare("INSERT INTO order_items(order_id,product_id,product_name,quantity,unit_price_cents) VALUES(?,?,'Product A',1,100)").run(order, product);
    const service = createDeliveryService(db, { storageDir: dir, baseUrl: 'https://vexilstore.web.id' });
    assert.deepEqual(service.issueForOrder(order), []);
    db.prepare("INSERT INTO digital_files(product_id,storage_name,original_name,mime_type,source_type,download_url) VALUES(?,? ,?,'text/url','link',?)").run(product, 'x', 'A.zip', 'https://example.com/a.zip');
    db.prepare("INSERT INTO digital_files(product_id,storage_name,original_name,mime_type,source_type,download_url) VALUES(?,? ,?,'text/url','link',?)").run(other, 'y', 'B.zip', 'https://example.com/b.zip');
    const delivery = service.issueForOrder(order, { rotate: true });
    assert.deepEqual(delivery, [{type:'link',fileName:'A.zip',url:'https://example.com/a.zip'}]);
    assert.deepEqual(await service.prepareForOrder(order), delivery);
  } finally { db.close(); fs.rmSync(dir, {recursive:true,force:true}); }
});

test('Drive diagnostics classify errors without exposing credentials', () => {
  const { describeDriveError } = require('../src/services/drive');
  for (const [error, expected] of [
    [{response:{status:400,data:{error:'invalid_grant',error_description:'secret-token'}}},'INVALID_GRANT'],
    [{response:{status:401,data:{error:'invalid_client'}}},'AUTH_FAILED'],
    [{response:{status:403}},'FORBIDDEN'],
    [{response:{status:404}},'FOLDER_NOT_FOUND'],
    [{code:'DRIVE_FOLDER_NOT_WRITABLE'},'FOLDER_NOT_WRITABLE'],
    [{code:'ENOTFOUND'},'NETWORK'],
    [{message:'secret-token'},'UNKNOWN']
  ]) {
    const result = describeDriveError(error);
    assert.equal(result.code, expected);
    assert.doesNotMatch(JSON.stringify(result), /secret-token/);
  }
});
