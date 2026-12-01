const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('static and Node checkout templates expose the payment UI', () => {
  const root = path.join(__dirname, '..');
  const staticPage = fs.readFileSync(path.join(root, 'public/checkout.html'), 'utf8');
  const view = fs.readFileSync(path.join(root, 'views/checkout.html'), 'utf8');
  assert.equal(staticPage, view);
  for (const id of ['checkout-layout', 'checkout-payment', 'checkout-meta', 'checkout-order-reference', 'checkout-header-status']) {
    assert.ok(staticPage.includes(`id="${id}"`), `Missing ${id}`);
  }
  assert.ok(staticPage.includes('/css/checkout-redesign.css'));
});
