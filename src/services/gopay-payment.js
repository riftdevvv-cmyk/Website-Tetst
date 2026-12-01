const crypto = require('node:crypto');

function sha256(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function hashDeviceKey(key) { return sha256(`vexil-device:${key}`); }
function generateDeviceKey() { return `VXL-${crypto.randomBytes(24).toString('base64url')}`; }

function parseIdrAmount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  const text = String(value || '').replace(/[^0-9]/g, '');
  if (!text) return null;
  const amount = Number(text);
  return Number.isSafeInteger(amount) ? amount : null;
}

function parseTransactionTime(value) {
  if (value === undefined || value === null || value === '') return null;
  let millis;
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
    const numeric = Number(value);
    millis = String(Math.trunc(numeric)).length <= 10 ? numeric * 1000 : numeric;
  } else millis = Date.parse(String(value));
  if (!Number.isFinite(millis)) return null;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function isIncomingPaymentNotification({ title = '', text = '', eventType = '', direction = '' }) {
  const explicitType = String(eventType).trim().toLowerCase().replace(/[.\s-]+/g, '_');
  const message = `${title} ${text}`;
  if (/\b(gagal|failure|failed|ditolak|rejected|cancelled|dibatalkan|refund|pengembalian)\b/i.test(message)) return false;
  if (['payment_received','incoming_payment','incoming_payment_success','payment_incoming'].includes(explicitType)) return true;
  if (String(direction).trim().toLowerCase() === 'incoming' && /\b(payment|transaction|credit|pembayaran|transaksi)\b/i.test(explicitType)) return true;
  return /\b(pembayaran|payment|transaksi|transaction)\b.{0,100}\b(diterima|berhasil|sukses|masuk|received|successful|success|paid)\b|\b(diterima|berhasil|sukses|masuk|received|successful|success|paid)\b.{0,100}\b(pembayaran|payment|transaksi|transaction)\b/i.test(message);
}

function nestedValue(payload, keys) {
  for (const key of keys) {
    if (payload?.[key] !== undefined && payload?.[key] !== null && payload?.[key] !== '') return payload[key];
  }
  for (const key of Object.keys(payload || {})) {
    const value = payload[key];
    if (value && typeof value === 'object') {
      const found = nestedValue(value, keys);
      if (found !== undefined && found !== null && found !== '') return found;
    }
  }
  return undefined;
}

function sanitizePayload(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const title = String(nestedValue(source, ['title']) || '').slice(0, 300);
  const text = String(nestedValue(source, ['text','message','content','description','notificationText']) || '').slice(0, 1000);
  const packageName = String(nestedValue(source, ['packageName','package','appPackage','package_name']) || '').slice(0, 200);
  const amountValue = nestedValue(source, ['amount','nominal','gross_amount','total','transactionAmount','paymentAmount','receivedAmount']);
  const reference = nestedValue(source, ['reference','referenceId','transactionId','transaction_id','trxId','trx_id','ref']) ?? null;
  const timestampRaw = nestedValue(source, ['timestamp','time','transactionTime','transaction_time','notificationTime','date','receivedAt']) ?? null;
  const eventType = String(nestedValue(source, ['eventType','event_type','notificationType','notification_type','type']) || '').slice(0,100);
  const direction = String(nestedValue(source, ['direction','transactionDirection','transaction_direction']) || '').slice(0,40);
  return {
    packageName,
    title,
    text,
    eventType,
    direction,
    incomingPayment: isIncomingPaymentNotification({ title, text, eventType, direction }),
    amountCents: parseIdrAmount(amountValue),
    reference: reference == null ? null : String(reference).slice(0, 200),
    timestamp: parseTransactionTime(timestampRaw),
    sentAt: nestedValue(source, ['sentAt','postedAt','receivedAt']) ?? null
  };
}

function findUniqueSuffix(db, baseCents, min, max) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const suffix = crypto.randomInt(min, max + 1);
    const existing = db.prepare("SELECT id FROM orders WHERE payment_status='PENDING' AND payment_suffix_cents=? AND expires_at>datetime('now')").get(suffix);
    if (!existing) return suffix;
  }
  throw Object.assign(new Error('Tidak ada nominal unik yang tersedia'), { status: 503 });
}

module.exports = { sha256, hashDeviceKey, generateDeviceKey, sanitizePayload, findUniqueSuffix, parseIdrAmount, parseTransactionTime, isIncomingPaymentNotification };
