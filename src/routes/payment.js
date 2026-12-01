const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const multer = require('multer');
const { rateLimit } = require('express-rate-limit');
const { hashDeviceKey, generateDeviceKey, sanitizePayload, sha256 } = require('../services/gopay-payment');
const { audit } = require('../middleware/security');

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function createPaymentRouter({ db, deliveryService, emailService }) {
  const router = express.Router();
  const notificationLimit = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
  const statusLimit = rateLimit({ windowMs: 60 * 1000, limit: 90, standardHeaders: true, legacyHeaders: false });
  const settingsDir = path.resolve(process.cwd(), 'public', 'assets', 'payment');
  fs.mkdirSync(settingsDir, { recursive: true });
  const qrisUpload = multer({
    storage: multer.diskStorage({ destination: settingsDir, filename: (_req, file, callback) => callback(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`) }),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => callback(null, ['.jpg','.jpeg','.png','.webp'].includes(path.extname(file.originalname).toLowerCase()) && ['image/jpeg','image/png','image/webp'].includes(file.mimetype))
  });

  router.get('/bridge-contract', (_req,res)=>{
    res.json({
      contractVersion:'1.0',
      backend:'VexilStore GoPay Merchant Notification Bridge',
      notification:{method:'POST',path:'/api/payment/notification',contentType:'application/json',authentication:{header:'X-Device-Key',value:'Device Key generated in VexilStore Admin > Payment Settings'},maxBodyBytes:16384},
      packageFilter:{required:true,sourceField:'packageName',note:'Configure the exact package observed from the GoPay Merchant app. This project intentionally does not assume or invent its package name.'},
      fieldAliases:{packageName:['packageName','package','appPackage','package_name'],title:['title'],text:['text','message','content','description','notificationText'],eventType:['eventType','event_type','notificationType','notification_type','type'],direction:['direction','transactionDirection','transaction_direction'],amount:['amount','nominal','gross_amount','total','transactionAmount','paymentAmount','receivedAmount'],timestamp:['timestamp','time','transactionTime','transaction_time','notificationTime','date','receivedAt'],reference:['reference','referenceId','transactionId','transaction_id','trxId','trx_id','ref']},
      requiredForAutomaticMatch:['packageName','amount','timestamp','recognizedIncomingPayment'],
      optional:['reference','title','text'],
        responseStatuses:['MATCHED_PAID','UNMATCHED','AMBIGUOUS','DUPLICATE','REJECTED','TEST_OK'],
        responseFields:['received','deliveryStatus','status','paymentStatus','notificationId','eventId','orderId','reason','bridgeTestId','authenticated','authentication'],
      testHandshake:{method:'POST',path:'/api/payment/notification',requestField:'bridgeTestId',requiresValidDeviceKey:true,response:{received:true,deliveryStatus:'SENT',transportStatus:'SENT',status:'TEST_OK',paymentStatus:'NOT_PROCESSED',authenticated:true,authentication:{verified:true}},paymentProcessing:false},
      duplicateProtection:'Payload SHA-256, event ID, and transaction reference are deduplicated in a database transaction.',
      incomingPaymentRecognition:'Automatic matching requires an explicit incoming-payment event type/direction or recognized positive payment wording in title/text.',
      transport:{production:'https://vexilstore.web.id'},
      trustNotice:'Android notification content is not a cryptographic GoPay webhook or independent settlement proof. Automatic fulfillment trusts notifications received from an authorized registered Bridge device.'
    });
  });

  router.get('/status/:orderId',statusLimit,(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    const orderId=String(req.params.orderId||'').slice(0,64);
    const accessToken=String(req.get('x-order-access-key')||'');
    const access=db.prepare('SELECT id,payment_status_token_hash FROM orders WHERE order_number=?').get(orderId);
    const suppliedHash=Buffer.from(sha256(accessToken),'hex');
    const expectedHash=Buffer.from(access?.payment_status_token_hash||'','hex');
    if(!/^VEX-\d{13}-[A-F0-9]{8}$/.test(orderId)||!accessToken||expectedHash.length!==suppliedHash.length||!crypto.timingSafeEqual(expectedHash,suppliedHash))return res.status(404).json({error:'Order tidak ditemukan'});
    const order=db.prepare('SELECT id,order_number,status,payment_status,payment_total_cents,payment_suffix_cents,payment_reference,payment_detected_at,expires_at,payment_url,payment_source,qris_payload_hash FROM orders WHERE id=?').get(access.id);
    if(order.status==='pending'&&order.payment_status==='PENDING'&&order.expires_at&&new Date(order.expires_at.replace(' ','T')+'Z').getTime()<=Date.now()){
      db.transaction(()=>{
        db.prepare("UPDATE orders SET status='expired',payment_status='EXPIRED' WHERE id=? AND payment_status='PENDING'").run(order.id);
        for(const reservation of db.prepare("SELECT * FROM stock_reservations WHERE order_id=? AND status='reserved'").all(order.id)){
          const product=db.prepare('SELECT stock_type FROM products WHERE id=?').get(reservation.product_id);
          if(product?.stock_type==='digital')for(const key of db.prepare("SELECT id FROM inventory_items WHERE product_id=? AND reserved_order_id=? AND status='reserved'").all(reservation.product_id,order.id))db.prepare("UPDATE inventory_items SET status='available',reserved_order_id=NULL,reserved_at=NULL WHERE id=?").run(key.id);
          db.prepare("UPDATE stock_reservations SET status='expired',released_at=datetime('now') WHERE id=?").run(reservation.id);
        }
        const coupon=db.prepare('SELECT coupon_id FROM coupon_usage WHERE order_id=?').get(order.id);
        if(coupon){db.prepare('DELETE FROM coupon_usage WHERE order_id=?').run(order.id);db.prepare('UPDATE coupons SET usage_count=MAX(0,usage_count-1) WHERE id=?').run(coupon.coupon_id);}
      })();
      db.prepare('INSERT INTO notifications (type,title,message) VALUES (?,?,?)').run('payment_expired','Payment expired',`Order ${order.order_number} payment expired.`);
    }
    const refreshedOrder=db.prepare('SELECT id,order_number,status,payment_status,payment_total_cents,payment_suffix_cents,payment_reference,payment_detected_at,expires_at,payment_url,payment_source,qris_payload_hash FROM orders WHERE id=?').get(order.id);
    const event=db.prepare(`SELECT event_id,result_status,raw_amount_cents,raw_reference,raw_time,received_at,error FROM payment_notifications
      WHERE order_id=? ORDER BY received_at DESC,id DESC LIMIT 1`).get(refreshedOrder.id);
    const orderPaymentStatus=refreshedOrder.payment_status==='PAID'?'PAID':refreshedOrder.payment_status==='EXPIRED'||refreshedOrder.status==='expired'?'EXPIRED':refreshedOrder.payment_status==='FAILED'||refreshedOrder.status==='failed'?'FAILED':'WAITING';
    const normalized=orderPaymentStatus==='WAITING'&&['UNMATCHED','AMBIGUOUS','PROCESSING'].includes(event?.result_status)?event.result_status:orderPaymentStatus;
      const customer=db.prepare('SELECT c.email FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=?').get(refreshedOrder.id);
      const delivery=db.prepare("SELECT status FROM email_logs WHERE order_id=? AND template='gopay_payment_success_customer' ORDER BY id DESC LIMIT 1").get(refreshedOrder.id);
      const fulfillmentRow=db.prepare('SELECT delivery_json FROM order_fulfillments WHERE order_id=?').get(refreshedOrder.id);
      const fulfillment=orderPaymentStatus==='PAID'?JSON.parse(fulfillmentRow?.delivery_json||'[]').filter(item=>item.type!=='drive_pending'):[];
      res.json({orderId:refreshedOrder.order_number,status:normalized,paymentStatus:orderPaymentStatus,eventStatus:event?.result_status||null,eventReason:event?.error||null,eventId:event?.event_id||null,totalCents:refreshedOrder.payment_total_cents,paymentSuffixCents:refreshedOrder.payment_suffix_cents,paymentReference:refreshedOrder.payment_reference,detectedAt:refreshedOrder.payment_detected_at,expiresAt:refreshedOrder.expires_at,qrisImagePath:refreshedOrder.payment_url,providerMode:refreshedOrder.payment_source==='qris_local_dynamic'?'dynamic_local':'legacy_qris',dynamicProviderAvailable:false,qrisPayloadHash:refreshedOrder.qris_payload_hash,customerEmail:customer?.email||null,deliveryStatus:delivery?.status||null,fulfillment});
  });

  function log(level, event, details = {}, deviceId = null) {
    db.prepare('INSERT INTO payment_logs (device_id,level,event,details) VALUES (?,?,?,?)').run(deviceId, level, event, JSON.stringify(details));
  }
  function bridgeConsole(level, event, details = {}) {
    console[level](`[bridge] ${JSON.stringify({ event, ...details })}`);
  }

  async function sendPaymentEmails(orderId) {
    const order=db.prepare(`SELECT o.order_number,o.payment_total_cents,c.name,c.email FROM orders o
      JOIN customers c ON c.id=o.customer_id WHERE o.id=? AND o.payment_status='PAID'`).get(orderId);
    if(!order)return;
    const delivery=await deliveryService.prepareForOrder(orderId);
    const deliveryText=delivery.map(item=>item.type==='file'||item.type==='link'?`<a href="${escapeHtml(item.url)}">${item.type==='link'?'Open':'Download'} ${escapeHtml(item.fileName)}</a>`:`${escapeHtml(item.type)}: ${escapeHtml(item.value)}`).join('<br>')||'Delivery is being prepared.';
    const messages=[emailService.sendOnce({to:order.email,subject:`Pembayaran VexilStore ${order.order_number} dikonfirmasi`,html:`<h1>Pembayaran dikonfirmasi</h1><p>Order: ${escapeHtml(order.order_number)}</p><p>Total: Rp${order.payment_total_cents.toLocaleString('id-ID')}</p><p>${deliveryText}</p><p>Untuk file Google Drive, login dengan akun Google yang memakai email pembelian.</p>`,template:'gopay_payment_success_customer',orderId})];
    if(emailService.adminEmail)messages.push(emailService.sendOnce({to:emailService.adminEmail,subject:`GoPay payment matched ${order.order_number}`,html:`<p>Order ${escapeHtml(order.order_number)} was automatically matched using the registered Android notification Bridge.</p>`,template:'gopay_payment_success_admin',orderId}));
    await Promise.all(messages);
  }

  router.post('/notification', notificationLimit, async (req, res) => {
    const startedAt=Date.now();
    const suppliedKey = String(req.get('x-device-key') || req.get('authorization')?.replace(/^Bearer\s+/i, '') || '').trim();
    if (!suppliedKey || suppliedKey.length > 300) {
      bridgeConsole('warn','rejected',{reason:'device_key_missing_or_invalid_length',ip:req.ip});
      log('warning','notification_rejected',{reason:'device_key_missing_or_invalid_length',ip:req.ip});
      return res.status(401).json({ received:false,deliveryStatus:'FAILED',status:'REJECTED',paymentStatus:'REJECTED',authenticated:false,error:'Device Key required' });
    }
    const device = db.prepare('SELECT * FROM payment_devices WHERE device_key_hash=? AND active=1 AND revoked_at IS NULL').get(hashDeviceKey(suppliedKey));
    if (!device) {
      log('warning', 'notification_rejected', { reason: 'invalid_device_key', ip: req.ip });
      bridgeConsole('warn','rejected',{reason:'invalid_device_key',ip:req.ip});
      return res.status(401).json({ received:false,deliveryStatus:'FAILED',status:'REJECTED',paymentStatus:'REJECTED',authenticated:false,error:'Device Key tidak valid' });
    }

    const payload = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!payload) {
      bridgeConsole('warn','rejected',{device:device.name,reason:'payload_not_json_object',ip:req.ip});
      log('warning','notification_rejected',{deviceId:device.id,reason:'payload_not_json_object'},device.id);
      return res.status(400).json({ received:false,deliveryStatus:'FAILED',status:'REJECTED',paymentStatus:'REJECTED',error:'Payload harus berupa object JSON' });
    }
    bridgeConsole('info','received',{device:device.name,ip:req.ip,payloadFields:Object.keys(payload).slice(0,20)});
    const bridgeTestId=String(payload.bridgeTestId??'').trim().slice(0,120);
    if(bridgeTestId){
      const now=new Date().toISOString();
      const authenticated=db.transaction(()=>{
        const activeDevice=db.prepare('SELECT id,name FROM payment_devices WHERE id=? AND active=1 AND revoked_at IS NULL').get(device.id);
        if(!activeDevice)return null;
        db.prepare('UPDATE payment_devices SET last_seen_at=? WHERE id=?').run(now,device.id);
        log('info','BRIDGE_TEST_OK',{bridgeTestId,deviceId:device.id,authenticated:true},device.id);
        return activeDevice;
      })();
      if(!authenticated)return res.status(401).json({received:false,deliveryStatus:'FAILED',status:'REJECTED',paymentStatus:'REJECTED',bridgeTestId,authenticated:false,error:'Perangkat Bridge tidak lagi diotorisasi'});
      return res.json({received:true,deliveryStatus:'SENT',transportStatus:'SENT',status:'TEST_OK',paymentStatus:'NOT_PROCESSED',bridgeTestId,authenticated:true,authentication:{verified:true,deviceId:authenticated.id,deviceName:authenticated.name},contractVersion:'1.0'});
    }
    const sanitized = sanitizePayload(payload);
    const payloadHash = sha256(JSON.stringify(payload));
    const now = new Date().toISOString();
    const eventId = crypto.randomUUID();
    let outcome;
    try {
      outcome=db.transaction(()=>{
        const authorizedDevice=db.prepare('SELECT id,name FROM payment_devices WHERE id=? AND active=1 AND revoked_at IS NULL').get(device.id);
        if(!authorizedDevice)return {resultStatus:'REJECTED',reason:'Perangkat Bridge sudah tidak diotorisasi'};
        const existing=db.prepare('SELECT id,event_id,result_status,order_id FROM payment_notifications WHERE payload_hash=?').get(payloadHash);
        if(existing){
          db.prepare('UPDATE payment_devices SET last_seen_at=?,last_notification_at=? WHERE id=?').run(now,now,device.id);
          log('info','DUPLICATE',{notificationId:existing.id,originalStatus:existing.result_status},device.id);
          const paid=db.prepare("SELECT id FROM orders WHERE id=? AND status='paid' AND payment_status='PAID' AND payment_source='android_bridge_notification'").get(existing.order_id);
          return {resultStatus:'DUPLICATE',duplicate:true,notificationId:existing.id,eventId:existing.event_id,orderId:existing.order_id,sendOrderId:paid?.id||null,reason:'Event payload sudah pernah diproses'};
        }
        if(sanitized.reference){
          const reusedReference=db.prepare("SELECT id,event_id,result_status,order_id FROM payment_notifications WHERE raw_reference=? AND result_status!='REJECTED' LIMIT 1").get(sanitized.reference);
          if(reusedReference){
            const insert=db.prepare(`INSERT INTO payment_notifications (event_id,device_id,payload_hash,package_name,title,notification_text,raw_amount_cents,raw_reference,raw_time,sanitized_payload,status,result_status,order_id,error)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(eventId,device.id,payloadHash,sanitized.packageName||null,sanitized.title||null,sanitized.text||null,sanitized.amountCents,sanitized.reference,sanitized.timestamp,JSON.stringify(sanitized),'duplicate','DUPLICATE',reusedReference.order_id,'Referensi transaksi sudah pernah diterima');
            db.prepare('UPDATE payment_devices SET last_seen_at=?,last_notification_at=? WHERE id=?').run(now,now,device.id);
            log('info','DUPLICATE',{notificationId:insert.lastInsertRowid,originalEventId:reusedReference.event_id,referenceLast4:sanitized.reference.slice(-4)},device.id);
            const paid=db.prepare("SELECT id FROM orders WHERE id=? AND status='paid' AND payment_status='PAID' AND payment_source='android_bridge_notification'").get(reusedReference.order_id);
            return {resultStatus:'DUPLICATE',duplicate:true,notificationId:insert.lastInsertRowid,eventId,orderId:reusedReference.order_id,sendOrderId:paid?.id||null,reason:'Referensi transaksi sudah pernah diterima'};
          }
          const reusedPayment=db.prepare("SELECT order_id FROM payments WHERE provider_transaction_id=? AND status='paid' LIMIT 1").get(sanitized.reference);
          if(reusedPayment){
            const insert=db.prepare(`INSERT INTO payment_notifications (event_id,device_id,payload_hash,package_name,title,notification_text,raw_amount_cents,raw_reference,raw_time,sanitized_payload,status,result_status,order_id,error)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(eventId,device.id,payloadHash,sanitized.packageName||null,sanitized.title||null,sanitized.text||null,sanitized.amountCents,sanitized.reference,sanitized.timestamp,JSON.stringify(sanitized),'duplicate','DUPLICATE',reusedPayment.order_id,'Referensi transaksi sudah dibayar');
            db.prepare('UPDATE payment_devices SET last_seen_at=?,last_notification_at=? WHERE id=?').run(now,now,device.id);
            log('info','DUPLICATE',{notificationId:insert.lastInsertRowid,orderId:reusedPayment.order_id,referenceLast4:sanitized.reference.slice(-4)},device.id);
            return {resultStatus:'DUPLICATE',duplicate:true,notificationId:insert.lastInsertRowid,eventId,orderId:reusedPayment.order_id,reason:'Referensi transaksi sudah pernah dibayar'};
          }
        }

        const configuredPackage=db.prepare('SELECT gopay_package FROM payment_settings WHERE id=1').get()?.gopay_package;
        const transactionTime=sanitized.timestamp?Date.parse(sanitized.timestamp):NaN;
        let resultStatus='UNMATCHED';
        let legacyStatus='failed';
        let reason='Tidak ada pesanan aktif yang cocok';
        let orderId=null;
        let sendOrderId=null;
        const packageValid=Boolean(configuredPackage&&sanitized.packageName===configuredPackage);
        if(!configuredPackage) { resultStatus='REJECTED';reason='Package GoPay Merchant belum dikonfigurasi'; }
        else if(!sanitized.packageName||!packageValid) { resultStatus='REJECTED';reason='Package aplikasi tidak sesuai konfigurasi GoPay Merchant'; }
        else if(!sanitized.incomingPayment) reason='Parser tidak mengenali notifikasi sebagai pembayaran masuk';
        else if(!Number.isSafeInteger(sanitized.amountCents)||sanitized.amountCents<1) reason='Nominal transaksi tidak tersedia atau tidak valid';
        else if(!Number.isFinite(transactionTime)) reason='Waktu transaksi tidak tersedia atau tidak valid';
        else if(transactionTime>Date.now()+5*60*1000) reason='Waktu transaksi berada terlalu jauh di masa depan';
        else {
          const candidates=db.prepare(`SELECT o.id,o.order_number,o.status,o.payment_status,o.created_at,o.expires_at,o.payment_total_cents,p.id AS payment_id
            FROM orders o JOIN payments p ON p.order_id=o.id AND p.status='pending' AND p.amount_cents=o.payment_total_cents
            WHERE o.payment_status='PENDING' AND o.status='pending' AND o.expires_at>datetime('now')
            AND o.payment_total_cents=? AND datetime(o.created_at)<=datetime(?) AND datetime(o.expires_at)>=datetime(?)
            ORDER BY o.created_at LIMIT 2`).all(sanitized.amountCents,sanitized.timestamp,sanitized.timestamp);
          if(candidates.length>1){resultStatus='AMBIGUOUS';reason='Lebih dari satu pesanan aktif cocok dengan nominal dan waktu transaksi';}
          else if(candidates.length===1){
            const order=candidates[0];
            const changed=db.prepare(`UPDATE orders SET status='paid',payment_status='PAID',paid_at=datetime('now'),payment_detected_at=?,payment_reference=?,payment_source='android_bridge_notification'
              WHERE id=? AND status='pending' AND payment_status='PENDING' AND expires_at>datetime('now')`).run(sanitized.timestamp,sanitized.reference,order.id).changes;
            if(!changed){resultStatus='UNMATCHED';reason='Pesanan telah diproses atau kedaluwarsa';}
            else {
              const paymentChanged=db.prepare(`UPDATE payments SET status='paid',raw_status='matched_registered_android_bridge',verified_at=datetime('now'),provider_transaction_id=?
                WHERE id=? AND status='pending' AND amount_cents=?`).run(sanitized.reference,order.payment_id,sanitized.amountCents).changes;
              if(!paymentChanged)throw new Error('Pending payment changed during auto confirmation');
              for(const reservation of db.prepare("SELECT * FROM stock_reservations WHERE order_id=? AND status='reserved'").all(order.id)){
                const product=db.prepare('SELECT stock_type FROM products WHERE id=?').get(reservation.product_id);
                if(product?.stock_type==='manual')db.prepare("UPDATE products SET stock=MAX(0,stock-?),updated_at=datetime('now') WHERE id=?").run(reservation.quantity,reservation.product_id);
                db.prepare("UPDATE stock_reservations SET status='sold',sold_at=datetime('now') WHERE id=? AND status='reserved'").run(reservation.id);
              }
              deliveryService.issueForOrder(order.id);
              db.prepare('INSERT INTO notifications (type,title,message) VALUES (?,?,?)').run('payment_success','Payment automatically matched',`Order ${order.order_number} was matched by the registered Android notification Bridge.`);
              resultStatus='MATCHED_PAID';legacyStatus='matched';reason=null;orderId=order.id;sendOrderId=order.id;
            }
          } else {
            const timeMatches=db.prepare(`SELECT id,order_number,status,payment_status,payment_total_cents FROM orders
              WHERE status='pending' AND payment_status='PENDING' AND expires_at>datetime('now')
              AND datetime(created_at)<=datetime(?) AND datetime(expires_at)>=datetime(?) ORDER BY created_at LIMIT 2`).all(sanitized.timestamp,sanitized.timestamp);
            const expiredMatch=db.prepare(`SELECT id,order_number FROM orders WHERE payment_total_cents=? AND payment_status='EXPIRED' AND status='expired'
              AND datetime(created_at)<=datetime(?) AND datetime(expires_at)>=datetime(?) ORDER BY created_at LIMIT 2`).all(sanitized.amountCents,sanitized.timestamp,sanitized.timestamp);
            if(timeMatches.length===1)orderId=timeMatches[0].id;
            if(expiredMatch.length===1){orderId=expiredMatch[0].id;reason='Pesanan cocok secara historis tetapi sudah kedaluwarsa';}
            else if(timeMatches.length===0)reason='Tidak ada pesanan aktif yang cocok dengan nominal dan waktu transaksi';
            else reason='Nominal notifikasi tidak cocok dengan total pesanan';
          }
        }

        const eventStatus=legacyStatus==='matched'?'matched':resultStatus==='DUPLICATE'?'duplicate':resultStatus==='REJECTED'?'rejected':'failed';
        const insert=db.prepare(`INSERT INTO payment_notifications (event_id,device_id,payload_hash,package_name,title,notification_text,raw_amount_cents,raw_reference,raw_time,sanitized_payload,status,result_status,order_id,error)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(eventId,device.id,payloadHash,sanitized.packageName||null,sanitized.title||null,sanitized.text||null,sanitized.amountCents,sanitized.reference,sanitized.timestamp,JSON.stringify(sanitized),eventStatus,resultStatus,orderId,reason);
        if(orderId&&sanitized.amountCents)db.prepare(`INSERT INTO payment_transactions (order_id,device_id,notification_id,amount_cents,reference,transaction_time,source,match_status,payload_hash)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(orderId,device.id,insert.lastInsertRowid,sanitized.amountCents,sanitized.reference,sanitized.timestamp,'android_bridge_notification',resultStatus==='MATCHED_PAID'?'matched':resultStatus==='AMBIGUOUS'?'mismatch':'failed',payloadHash);
        db.prepare('UPDATE payment_devices SET last_seen_at=?,last_notification_at=? WHERE id=?').run(now,now,device.id);
        log(resultStatus==='REJECTED'?'warning':'info',resultStatus,{notificationId:insert.lastInsertRowid,eventId,orderId,reason,amountCents:sanitized.amountCents,referenceLast4:sanitized.reference?sanitized.reference.slice(-4):null},device.id);
        audit(db,req,'payment_notification.processed','payment_notification',insert.lastInsertRowid,{eventId,resultStatus,orderId,amountCents:sanitized.amountCents,deviceId:device.id});
        if(resultStatus==='MATCHED_PAID')audit(db,req,'payment_notification.auto_paid','order',orderId,{eventId,deviceId:device.id,amountCents:sanitized.amountCents,trustModel:'registered_android_notification_bridge'});
        return {resultStatus,notificationId:insert.lastInsertRowid,eventId,orderId,sendOrderId,reason};
      })();
    }catch(error){
      bridgeConsole('error','failed',{device:device.name,eventId,reason:String(error.message).slice(0,160),durationMs:Date.now()-startedAt});
      return res.status(503).json({received:false,deliveryStatus:'FAILED',status:'FAILED',paymentStatus:'FAILED',eventId,error:'Event belum diproses; Bridge dapat mencoba lagi'});
    }
    if(outcome.resultStatus==='REJECTED'&&!outcome.notificationId){
      log('warning','REJECTED',{deviceId:device.id,eventId,reason:outcome.reason},device.id);
      return res.status(401).json({received:false,deliveryStatus:'FAILED',status:'REJECTED',paymentStatus:'REJECTED',eventId,reason:outcome.reason});
    }
    if(outcome.resultStatus==='MATCHED_PAID'&&outcome.sendOrderId) {
      try { await sendPaymentEmails(outcome.sendOrderId); }
      catch (error) {
        const customer=db.prepare('SELECT c.email FROM customers c JOIN orders o ON o.customer_id=c.id WHERE o.id=?').get(outcome.sendOrderId);
        db.prepare("INSERT INTO email_logs (order_id,recipient,template,status,error) VALUES (?,?,?,'failed',?)").run(outcome.sendOrderId,customer.email,'gopay_payment_success_customer','Drive delivery preparation failed; admin should check Drive access and resend');
        db.prepare("INSERT INTO notifications(type,title,message) VALUES ('delivery_failed','Delivery failed',?)").run(`Delivery preparation failed for order ${outcome.sendOrderId}; check Drive access and resend.`);
        console.error('Drive delivery preparation failed:', error.message);
      }
    }
    const paymentStatus=outcome.resultStatus==='MATCHED_PAID'?'PAID':outcome.resultStatus;
    bridgeConsole(outcome.resultStatus==='REJECTED'?'warn':'info','processed',{device:device.name,eventId:outcome.eventId,notificationId:outcome.notificationId,status:outcome.resultStatus,paymentStatus,duplicate:Boolean(outcome.duplicate),amount:sanitized.amountCents,packageName:sanitized.packageName||null,transactionTime:sanitized.timestamp,referenceLast4:sanitized.reference?sanitized.reference.slice(-4):null,titlePresent:Boolean(sanitized.title),textLength:sanitized.text.length,orderId:outcome.orderId?db.prepare('SELECT order_number FROM orders WHERE id=?').get(outcome.orderId)?.order_number||null:null,reason:outcome.reason,durationMs:Date.now()-startedAt});
    res.json({received:true,deliveryStatus:'SENT',transportStatus:'SENT',duplicate:Boolean(outcome.duplicate),status:outcome.resultStatus,paymentStatus,orderId:outcome.orderId?db.prepare('SELECT order_number FROM orders WHERE id=?').get(outcome.orderId)?.order_number||null:null,notificationId:outcome.notificationId,eventId:outcome.eventId,reason:outcome.reason});
  });

  return router;
}

module.exports = { createPaymentRouter, hashDeviceKey, generateDeviceKey };
