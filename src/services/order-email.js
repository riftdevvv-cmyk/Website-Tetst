const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function renderOrderEmail({ orderNumber, total, delivery }) {
  const links = delivery.filter(item => {
    if (!['file', 'link'].includes(item.type) || !item.url) return false;
    try { const url = new URL(item.url); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
  });
  const values = delivery.filter(item => item.type !== 'file' && item.type !== 'link' && item.value);
  const linksHtml = links.map(item => `<li><a href="${escapeHtml(item.url)}">${escapeHtml(item.fileName || 'Download produk')}</a></li>`).join('');
  const valuesHtml = values.map(item => `<li>${escapeHtml(item.type)}: ${escapeHtml(item.value)}</li>`).join('');
  const content = linksHtml || valuesHtml
    ? `<ul>${linksHtml}${valuesHtml}</ul><p>Untuk file Google Drive, masuk dengan akun Google yang memakai email pembelian. Ketentuan akses mengikuti jenis produk.</p>`
    : '<p>Link atau detail produk belum tersedia. Silakan hubungi support dengan nomor pesanan Anda; tim kami akan membantu pengiriman.</p>';
  return `<!doctype html><html lang="id"><body><h1>Terima kasih sudah order di VexilStore!</h1><p>Pembayaran Anda telah dikonfirmasi. Berikut detail pesanan dan pengiriman produk Anda.</p><p>Nomor pesanan: <strong>${escapeHtml(orderNumber)}</strong><br>Total pembayaran: Rp${Number(total || 0).toLocaleString('id-ID')}</p><h2>Link Download</h2>${content}<h2>Kontak &amp; Komunitas</h2><p>Support: 620895426958595<br>Link grup: hubungi support untuk mendapatkan tautan komunitas.</p><p>Terima kasih telah mempercayai VexilStore.</p></body></html>`;
}
module.exports = { renderOrderEmail };
