const test = require('node:test');
const assert = require('node:assert/strict');
const { renderOrderEmail } = require('../src/services/order-email');

test('purchase email contains real links and escapes untrusted content', () => {
  const html = renderOrderEmail({ orderNumber: '<test>', total: 1091, delivery: [{ type: 'link', url: 'https://drive.google.com/uc?x=1&y=2', fileName: 'Produk <baru>' }] });
  assert.match(html, /Terima kasih sudah order di VexilStore/);
  assert.match(html, /Link Download/);
  assert.match(html, /https:\/\/drive\.google\.com\/uc\?x=1&amp;y=2/);
  assert.match(html, /Produk &lt;baru&gt;/);
  assert.match(html, /Kontak &amp; Komunitas/);
  assert.doesNotMatch(html, /<test>/);
});

test('missing or unsafe links do not produce fake downloads', () => {
  const empty = renderOrderEmail({ orderNumber: 'VEX-1', delivery: [] });
  assert.match(empty, /belum tersedia/);
  assert.doesNotMatch(empty, /href=/);
  const bad = renderOrderEmail({ orderNumber: 'VEX-1', delivery: [{ type: 'link', url: 'javascript:alert(1)' }] });
  assert.doesNotMatch(bad, /javascript:/);
});
