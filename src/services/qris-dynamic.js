const crypto = require('node:crypto');
const jsQR = require('jsqr');
const { Jimp } = require('jimp');
const { convertQris, validateQris, parseQris } = require('bits-qris');
const { renderQrDataUrl } = require('bits-qris/image/qr-renderer');

async function decodeStaticQrisImage(filePath) {
  const image = await Jimp.read(filePath);
  const decoded = jsQR(new Uint8ClampedArray(image.bitmap.data), image.bitmap.width, image.bitmap.height);
  if (!decoded?.data) throw Object.assign(new Error('Gambar tidak berisi QR yang dapat dibaca'), { status: 400 });
  const payload = String(decoded.data).trim();
  const validation = validateQris(payload);
  if (!validation.valid) throw Object.assign(new Error(`Payload QR bukan QRIS statis yang valid: ${validation.errors.join('; ')}`), { status: 400 });
  const parsed = parseQris(payload);
  if (parsed.method !== 'static') throw Object.assign(new Error('QR yang diunggah bukan QRIS statis'), { status: 400 });
  return payload;
}

function qrisIdentity(orderNumber, dynamicPayload) {
  return crypto.createHash('sha256').update(`qris:${orderNumber}:${dynamicPayload}`).digest('hex');
}

async function createDynamicQris(staticPayload, amountCents, orderNumber) {
  if (!staticPayload || typeof staticPayload !== 'string') {
    throw Object.assign(new Error('QRIS statis belum dikonfigurasi'), { status: 503 });
  }
  const validation = validateQris(staticPayload);
  if (!validation.valid) {
    throw Object.assign(new Error(`Payload QRIS statis tidak valid: ${validation.errors.join('; ')}`), { status: 503 });
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw Object.assign(new Error('Nominal QRIS tidak valid'), { status: 400 });
  }
  const dynamicPayload = convertQris(staticPayload, { amount: amountCents });
  const dynamicValidation = validateQris(dynamicPayload);
  if (!dynamicValidation.valid) {
    throw Object.assign(new Error('Konversi QRIS dinamis gagal validasi'), { status: 502 });
  }
  const dataUrl = await renderQrDataUrl(dynamicPayload, { width: 260, margin: 2 });
  return {
    dataUrl,
    dynamicPayload,
    identity: qrisIdentity(orderNumber, dynamicPayload)
  };
}

module.exports = { createDynamicQris, decodeStaticQrisImage, qrisIdentity };
