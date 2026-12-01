const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/store.js'), 'utf8').split('(async function boot()')[0];
function run(expression) { return vm.runInNewContext(`${source}\n${expression}`, { Intl, URL, URLSearchParams, Date }); }

test('discounted product marks original price as struck through', () => {
  const html = run(`productCard({name:'Test',slug:'test',price_cents:18000,discount_price_cents:100,stock:1,stock_type:'manual'})`);
  assert.match(html, /<del class="price-original"[^>]*>Rp\s?18\.000<\/del>/);
  assert.match(html, /class="price-sale"[^>]*>Rp\s?100/);
  const regular = run(`productCard({name:'Test',slug:'test',price_cents:100,discount_price_cents:null,stock:1,stock_type:'manual'})`);
  assert.doesNotMatch(regular, /<del/);
});

test('order breakdown displays coupon, unique amount and actual payment total', () => {
  const html = run(`renderOrderDetails({customer:{name:'A',email:'a@example.test'},items:[{name:'Test',quantity:1,unitPriceCents:100}],subtotalCents:100,discountCents:0,paymentSuffixCents:607,paymentTotalCents:707})`);
  assert.match(html, /Kode unik pembayaran/);
  assert.match(html, /\+Rp\s?607/);
  assert.match(html, /Total yang dibayar<\/span><strong>Rp\s?707/);
  assert.doesNotMatch(html, /Biaya tambahan/);
  const coupon = run(`renderOrderDetails({items:[],subtotalCents:1000,discountCents:100,paymentSuffixCents:5,paymentTotalCents:905})`);
  assert.match(coupon, /Diskon kupon/);
  assert.match(coupon, /−Rp\s?100/);
});
