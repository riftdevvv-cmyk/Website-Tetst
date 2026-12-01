const money = value => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(value || 0);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
let csrfToken = '';
let selectedCategory = '';
let productCache = [];

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (!['GET', 'HEAD'].includes(options.method || 'GET') && csrfToken) headers['X-CSRF-Token'] = csrfToken;
  const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
  const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

function showToast(message) {
  const toast = document.querySelector('.toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('is-visible');
  window.setTimeout(() => toast.classList.remove('is-visible'), 2800);
}

function productCard(product, index = 0) {
  const isNew = product.created_at && Date.now() - new Date(`${product.created_at.replace(' ', 'T')}Z`).getTime() < 14 * 24 * 60 * 60 * 1000;
  const badges = `${product.stock < 1 ? '<span class="product-badge">Stok habis</span>' : ''}${isNew ? '<span class="product-badge purple">Baru</span>' : ''}${product.best_seller ? '<span class="product-badge">Terlaris</span>' : ''}`;
  const visual = product.image_path || product.thumbnail_path ? `<img loading="lazy" src="${esc(product.image_path || product.thumbnail_path)}" alt="${esc(product.name)}">` : `<div class="product-placeholder" aria-hidden="true">${esc(product.name.slice(0, 1).toUpperCase())}</div>`;
  const unlimited = product.stock_type === 'unlimited';
  const out = !unlimited && (product.stock_type === 'digital' ? Number(product.stock) <= 0 : Number(product.stock) <= 0);
  const effectivePrice = product.discount_price_cents ?? product.price_cents;
  return `<article class="product-card" data-stock="${out ? 'out' : 'available'}" style="animation-delay:${Math.min(index * 45, 270)}ms"><a class="card-link" href="/product.html?slug=${encodeURIComponent(product.slug)}"><div class="product-image">${visual}<div class="product-badges">${badges}${out ? '<span class="product-badge">Stok habis</span>' : ''}</div></div><div class="product-meta"><span class="product-category">${esc(product.category || 'Produk digital')}</span><span class="product-name">${esc(product.name)}</span><span class="product-price">${effectivePrice < product.price_cents ? `<del class="price-original" aria-label="Harga sebelum diskon">${money(product.price_cents)}</del><strong class="price-sale" aria-label="Harga diskon">${money(effectivePrice)}</strong>` : money(effectivePrice)}</span><p class="product-description">${esc(product.description || 'Produk digital dari VexilStore.')}</p></div></a><button class="inventory-buy ${out ? 'is-disabled' : ''}" type="button" ${out ? 'disabled' : ''} data-buy-slug="${esc(product.slug)}" data-product-id="${product.id}">Beli Sekarang <span>↗</span></button></article>`;
}

function emptyProducts(target, text = 'Belum ada produk yang tersedia.') {
  target.innerHTML = `<div class="empty-state"><strong>${esc(text)}</strong><span>Koleksi produk sedang disiapkan.</span><a href="/">Kembali ke beranda</a></div>`;
}

async function loadCategories() {
  const { categories = [] } = await api('/api/categories');
  for (const id of ['category-list', 'catalog-categories']) {
    const target = document.getElementById(id);
    if (!target) continue;
    target.innerHTML = `<button class="category-chip ${selectedCategory ? '' : 'is-active'}" data-category="">Semua produk</button>${categories.map(category => `<button class="category-chip ${selectedCategory === category.slug ? 'is-active' : ''}" data-category="${esc(category.slug)}">${esc(category.name)}</button>`).join('')}`;
  }
  document.querySelectorAll('[data-category]').forEach(button => button.addEventListener('click', () => {
    selectedCategory = button.dataset.category;
    document.querySelectorAll('[data-category]').forEach(item => item.classList.toggle('is-active', item.dataset.category === selectedCategory));
    loadProducts();
  }));
}

async function loadProducts() {
  const target = document.getElementById(document.body.dataset.page === 'catalog' ? 'product-list' : 'featured-products');
  if (!target) return;
  const search = document.getElementById('product-search')?.value || '';
  const sort = document.getElementById('sort-products')?.value || 'featured';
  const query = new URLSearchParams({ search, sort, category: selectedCategory });
  const { products = [] } = await api(`/api/products?${query}`);
  productCache = products;
  const shown = document.body.dataset.page === 'home' ? products.slice(0, 4) : products;
  const count = document.getElementById('result-count');
  if (count) count.textContent = `${products.length} ${products.length === 1 ? 'OBJECT' : 'OBJECTS'}`;
  if (!shown.length) return emptyProducts(target, search ? 'Produk tidak ditemukan.' : 'Belum ada produk yang tersedia.');
  target.innerHTML = shown.map(productCard).join('');
}

async function initHome() {
  const storefront = await api('/api/storefront');
  const title = document.querySelector('.hero h1');
  if (title && storefront.settings.headline && storefront.settings.headline !== 'Digital goods, considered.') {
    title.innerHTML = esc(storefront.settings.headline).replace(/\n/g, '<br>');
  }
  const subtitle = document.getElementById('hero-subtitle');
  if (subtitle && storefront.settings.subtitle && storefront.settings.subtitle !== 'A curated collection for your next great idea.') subtitle.textContent = storefront.settings.subtitle;
  await Promise.all([loadCategories(), loadProducts()]);
}

async function initProduct() {
  const slug = new URLSearchParams(location.search).get('slug');
  const target = document.getElementById('product-detail');
  if (!slug) return emptyProducts(target, 'Choose something from the collection.');
  const { product, related = [] } = await api(`/api/products/${encodeURIComponent(slug)}`);
  document.title = `${product.name} | VexilStore`;
  document.getElementById('product-breadcrumb').textContent = product.name;
  const primaryImage = product.images?.find(image => image.is_primary)?.image_path || product.thumbnail_path || product.images?.[0]?.image_path;
  const image = primaryImage ? `<img src="${esc(primaryImage)}" alt="${esc(product.name)}">` : `<div class="product-placeholder">${esc(product.name.slice(0, 1).toUpperCase())}</div>`;
  target.className = 'product-detail';
  const effectivePrice = product.discount_price_cents ?? product.price_cents;
  const available = product.stock_type === 'unlimited' || Number(product.stock) > 0;
  target.innerHTML = `<div class="detail-visual">${image}</div><div class="product-copy"><p class="eyebrow">ITEM / ${esc(product.category || 'DIGITAL GOODS').toUpperCase()}${product.best_seller ? ' · BEST SELLER' : ''}</p><h1>${esc(product.name)}</h1><p class="detail-description">${esc(product.description)}</p><p class="detail-price">${effectivePrice < product.price_cents ? `<del class="price-original" aria-label="Harga sebelum diskon">${money(product.price_cents)}</del> <strong class="price-sale" aria-label="Harga diskon">${money(effectivePrice)}</strong>` : money(effectivePrice)}</p><p class="stock-line">${available ? `${product.stock_type === 'unlimited' ? 'UNLIMITED · INSTANT DELIVERY' : `${product.stock} AVAILABLE · INSTANT DELIVERY`}` : 'SOLD OUT · UNAVAILABLE'}</p><div class="detail-features"><span>Secure checkout through the configured provider</span><span>Private delivery after verified payment</span><span>Support from the VexilStore team</span></div><button class="button button-primary ${available ? '' : 'hidden'}" type="button" data-buy-product="${product.id}">Beli Sekarang <span>↗</span></button></div>`;
  const relatedTarget = document.getElementById('related-products');
  relatedTarget.innerHTML = related.length ? related.map(productCard).join('') : '';
}

async function initCheckout() {
  const productId = Number(new URLSearchParams(location.search).get('product'));
  const { products = [] } = await api('/api/products');
  const product = products.find(item => item.id === productId);
  const message = document.getElementById('checkout-message');
  if (!product) {
    document.getElementById('checkout-product').textContent = 'This product is no longer available.';
    document.getElementById('checkout-form').querySelector('button').disabled = true;
    return;
  }
  document.title = `Checkout · ${product.name} | VexilStore`;
  const effectivePrice = product.discount_price_cents ?? product.price_cents;
  document.getElementById('checkout-product').innerHTML = `${esc(product.name)}<small>Harga per produk: ${effectivePrice < product.price_cents ? `<del class="price-original">${money(product.price_cents)}</del> <strong class="price-sale">${money(effectivePrice)}</strong>` : money(effectivePrice)}</small>`;
  const quantity = document.querySelector('[name="quantity"]');
  const total = document.getElementById('checkout-total');
  const couponEntry = document.createElement('div'); couponEntry.className = 'coupon-entry';
  couponEntry.innerHTML = '<input name="coupon" maxlength="32" placeholder="Coupon code" aria-label="Coupon code"><button class="button" type="button" id="apply-coupon">Apply</button><p class="coupon-message" id="coupon-message" role="status"></p>';
  quantity.closest('label').insertAdjacentElement('afterend', couponEntry);
  const couponInput = couponEntry.querySelector('[name="coupon"]');
  const couponMessage = couponEntry.querySelector('.coupon-message');
  let appliedDiscount = 0;
  const updateTotal = () => { total.textContent = money(Math.max(0, effectivePrice * Number(quantity.value || 1) - appliedDiscount)); };
  quantity.addEventListener('input', updateTotal); updateTotal();
  couponEntry.querySelector('#apply-coupon').addEventListener('click', async () => {
    couponMessage.textContent = '';
    try {
      const result = await api('/api/coupons/validate', { method: 'POST', body: JSON.stringify({ code: couponInput.value, productId, quantity: Number(quantity.value) }) });
      appliedDiscount = result.discountCents; updateTotal(); couponMessage.textContent = `Coupon applied · ${money(appliedDiscount)} off`;
    } catch (error) { appliedDiscount = 0; updateTotal(); couponMessage.textContent = error.message; }
  });
  document.getElementById('checkout-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"]');
    const requiredIds = ['checkout-layout', 'checkout-payment', 'checkout-meta', 'checkout-order-reference', 'checkout-header-status'];
    if (requiredIds.some(id => !document.getElementById(id))) {
      message.textContent = 'Halaman checkout belum diperbarui. Refresh atau hubungi admin sebelum membuat pesanan.';
      return;
    }
    button.disabled = true; button.textContent = 'Menyiapkan pembayaran…'; message.textContent = '';
    let order;
    try {
      const form = new FormData(event.currentTarget);
      order = await api('/api/checkout', { method: 'POST', body: JSON.stringify({ productId, name: form.get('name'), email: form.get('email'), quantity: Number(form.get('quantity')), coupon: couponInput.value.trim() }) });
      sessionStorage.setItem('vexil:lastOrder', order.orderId);
      sessionStorage.setItem(`vexil:order-access:${order.orderId}`, order.paymentStatusToken);
      renderPaymentOrder(order);
    } catch (error) {
      if (order?.orderId) {
        message.textContent = `Pesanan ${order.orderId} sudah dibuat tetapi halaman pembayaran gagal dimuat. Jangan pesan ulang; hubungi admin.`;
        button.textContent = 'Pesanan sudah dibuat';
      } else {
        message.textContent = error.message;
        button.disabled = false; button.innerHTML = 'Lanjut ke pembayaran <span aria-hidden="true">↗</span>';
      }
    }
  });
}

function renderOrderDetails(order) {
  const items = (order.items || []).map(item => `<div class="order-detail-item"><div>${esc(item.name)}<small>${item.quantity} × ${money(item.unitPriceCents)}</small></div><strong>${money(item.quantity * item.unitPriceCents)}</strong></div>`).join('');
  const discount = Number(order.discountCents || 0);
  const hasSuffix = order.paymentSuffixCents !== null && order.paymentSuffixCents !== undefined;
  const suffix = hasSuffix ? money(Number(order.paymentSuffixCents)) : '—';
  return `<section class="order-details" aria-labelledby="order-details-title"><div><p class="checkout-eyebrow">DETAIL PESANAN</p><h2 id="order-details-title">${esc(order.customer?.name || '')}</h2><p class="summary-foot">Email pengiriman · ${esc(order.customer?.email || '')}</p><div class="order-detail-items">${items}</div></div><div class="order-detail-totals"><div class="order-detail-total"><span>Subtotal produk</span><strong>${money(order.subtotalCents)}</strong></div>${discount?`<div class="order-detail-total"><span>Diskon kupon</span><strong>−${money(discount)}</strong></div>`:''}<div class="order-detail-total"><span>Kode unik pembayaran</span><strong>${hasSuffix ? `+${suffix}` : suffix}</strong></div><div class="order-detail-total final"><span>Total yang dibayar</span><strong>${money(order.paymentTotalCents)}</strong></div><p class="payment-unique-note">Kode unik ditambahkan untuk mencocokkan pembayaran; bukan biaya admin. Bayar sesuai total yang tertera.</p></div></section>`;
}

function renderPaymentOrder(order) {
  const layout=document.getElementById('checkout-layout');
  const payment=document.getElementById('checkout-payment');
  const headerMeta=document.getElementById('checkout-meta');
  const headerReference=document.getElementById('checkout-order-reference');
  const headerStatus=document.getElementById('checkout-header-status');
  const item=order.items?.[0]||{};
  let seconds=Math.max(0,Math.floor((new Date(order.expiresAt.replace(' ','T')+'Z').getTime()-Date.now())/1000));
  let pollTimer=null;
  let countdownTimer=null;
  let pollDelay=2000;
  let requestInFlight=false;
  let terminal=false;

  layout.hidden=true;
  payment.hidden=false;
  headerMeta.hidden=false;
  headerReference.textContent=order.orderId;
  payment.innerHTML=`<section class="payment-grid" aria-labelledby="payment-title"><div class="qris-column"><div class="qris-frame"><img src="${esc(order.qrisImagePath)}" alt="QRIS ${esc(order.merchantName||'VexilStore')} untuk order ${esc(order.orderId)}"></div><div class="qris-caption"><strong>${esc(order.merchantName||'VexilStore')}</strong><span>Scan dari aplikasi pembayaran</span></div></div><div class="payment-information"><p class="checkout-eyebrow">PEMBAYARAN QRIS</p><h1 id="payment-title">Scan untuk membayar</h1><p class="payment-lead">Bayar sesuai total yang tertera, termasuk kode unik. Rinciannya ada di bawah. Status berubah setelah pembayaran diverifikasi.</p><div class="payment-status" id="payment-status" data-state="WAITING"><span class="payment-status-dot" aria-hidden="true"></span><strong id="payment-status-label">MENUNGGU PEMBAYARAN</strong><p id="payment-status-description">Silakan scan QRIS dan selesaikan pembayaran.</p></div><div class="payment-amount"><span>Total pembayaran</span><strong id="payment-total">${money(order.paymentTotalCents)}</strong><button type="button" class="copy-amount-button" id="copy-payment-total">Salin nominal</button></div><dl class="payment-metadata"><div><dt>Nomor pesanan</dt><dd>${esc(order.orderId)}</dd></div><div><dt>Merchant</dt><dd>${esc(order.merchantName||'VexilStore')}</dd></div></dl><p class="payment-countdown" id="payment-countdown" role="timer">Menghitung waktu…</p><div class="payment-actions"><button type="button" id="check-payment-status" class="payment-check-button"><span class="check-button-label">Periksa status</span></button><a class="payment-store-link" href="/products.html">Kembali ke toko</a></div><p class="status-error" id="payment-status-error" role="status" aria-live="polite"></p></div></section>${renderOrderDetails(order)}`;

  const statusBox=document.getElementById('payment-status');
  const statusLabel=document.getElementById('payment-status-label');
  const statusDescription=document.getElementById('payment-status-description');
  const statusError=document.getElementById('payment-status-error');
  const checkButton=document.getElementById('check-payment-status');
  const buttonLabel=checkButton.querySelector('.check-button-label');
  const countdown=document.getElementById('payment-countdown');
  const statusUrl=order.paymentStatusUrl;
  const statusToken=order.paymentStatusToken;

  const stopPolling=()=>{terminal=true;clearTimeout(pollTimer);clearInterval(countdownTimer);};
  const updateHeader=(state,label)=>{headerStatus.dataset.state=state;headerStatus.textContent=label;};
  const showTerminal=(state,description,status)=>{
    stopPolling();
    updateHeader(state,state);
    payment.innerHTML=`<section class="payment-terminal-message"><p class="checkout-eyebrow">${state==='EXPIRED'?'WAKTU PEMBAYARAN':'STATUS PEMBAYARAN'}</p><h1>${state==='EXPIRED'?'Pembayaran kedaluwarsa':state==='FAILED'?'Pembayaran gagal':'Pembayaran dibatalkan'}</h1><p>${esc(description)}</p><p>Order ${esc(order.orderId)} · ${money(status.totalCents??order.paymentTotalCents)}</p><a class="payment-store-link" href="/products.html">Kembali ke toko</a></section>${renderOrderDetails(order)}`;
  };
  const showSuccess=(status)=>{
    stopPolling();
    updateHeader('PAID','PAID');
    const deliveryLabel={sent:'Email pengiriman terkirim',queued:'Email pengiriman sedang diproses',failed:'Pembayaran terverifikasi; pengiriman perlu bantuan admin'}[status.deliveryStatus]||'Status pengiriman sedang diperiksa';
    const fulfillment=Array.isArray(status.fulfillment)?status.fulfillment:[];
    const deliveryItems=fulfillment.map(item=>{
      if(item.type==='file'||item.type==='link')return `<a class="checkout-primary-button" href="${esc(item.url)}" ${item.type==='link'?`target="_blank" rel="noopener"`:''}>${item.type==='link'?'Buka':'Download'} ${esc(item.fileName)}</a>`;
      return `<div class="delivery-state"><b>${esc(item.type)}</b><small>${esc(item.value)}</small></div>`;
    }).join('');
    payment.innerHTML=`<section class="payment-success-view"><div class="success-mark" aria-hidden="true">✓</div><p class="checkout-eyebrow">STATUS PAID</p><h1>Pembayaran berhasil.</h1><p>Order ${esc(order.orderId)} dicocokkan otomatis dari notifikasi perangkat Android Bridge terdaftar.</p><div class="delivery-state">${deliveryLabel}<small>Detail pengiriman juga dikirim ke ${esc(status.customerEmail||order.customer?.email||'email pesanan')}.</small></div>${deliveryItems?`<div class="success-actions">${deliveryItems}</div>`:''}<div class="payment-metadata"><div><dt>Total pembayaran</dt><dd>${money(status.totalCents??order.paymentTotalCents)}</dd></div><div><dt>Status pembayaran</dt><dd>PAID</dd></div></div><div class="success-actions"><a class="checkout-primary-button" href="/products.html">Kembali ke toko</a></div></section>${renderOrderDetails(order)}`;
  };
  const applyStatus=(status)=>{
    statusError.textContent='';
    const state=String(status.status||'PENDING').toUpperCase();
    if(state==='PAID'){showSuccess(status);return;}
    if(state==='EXPIRED'||state==='FAILED'||state==='CANCELLED'){showTerminal(state,state==='EXPIRED'?'Waktu pembayaran telah habis. Buat order baru untuk mencoba kembali.':'Pembayaran tidak dapat diproses. Silakan hubungi VexilStore.',status);return;}
    statusBox.dataset.state=state;
    if(state==='UNMATCHED'){
      statusLabel.textContent='NOTIFIKASI BELUM COCOK';
      statusDescription.textContent=status.eventReason||'Notifikasi belum cocok dengan satu pesanan aktif. Status akan diperiksa kembali otomatis.';
      updateHeader(state,'UNMATCHED');
    }else if(state==='AMBIGUOUS'){
      statusLabel.textContent='PESANAN TIDAK UNIK';
      statusDescription.textContent=status.eventReason||'Lebih dari satu pesanan cocok. Tidak ada pesanan yang ditandai PAID.';
      updateHeader(state,'AMBIGUOUS');
    }else if(state==='PROCESSING'){
      statusLabel.textContent='PEMBAYARAN DIPROSES';
      statusDescription.textContent='Pembayaran diterima dan sedang diperiksa.';
      updateHeader(state,'PROCESSING');
    }else{
      statusLabel.textContent='MENUNGGU PEMBAYARAN';
      statusDescription.textContent='Silakan scan QRIS dan selesaikan pembayaran.';
      updateHeader('WAITING','WAITING');
    }
  };
  const schedulePoll=(delay)=>{
    clearTimeout(pollTimer);
    if(terminal)return;
    pollTimer=setTimeout(()=>{if(document.hidden){schedulePoll(Math.max(delay,10000));return;}checkStatus(false);},delay);
  };
  async function checkStatus(manual){
    if(requestInFlight||terminal)return;
    if(!statusUrl?.startsWith('/api/payment/status/')||!statusToken){statusError.textContent='Kunci akses status order tidak tersedia. Muat ulang checkout dari tautan order yang sama.';return;}
    requestInFlight=true;
    checkButton.disabled=true;buttonLabel.textContent='Memeriksa…';checkButton.setAttribute('aria-busy','true');
    try{
      const status=await api(statusUrl,{headers:{'X-Order-Access-Key':statusToken},cache:'no-store'});
      applyStatus(status);
      pollDelay=2000;
    }catch(error){
      statusError.textContent='Status belum dapat diperbarui. Coba lagi sebentar.';
      pollDelay=Math.min(Math.max(pollDelay*2,2000),30000);
      if(manual)showToast(error.message);
    }finally{
      requestInFlight=false;
      checkButton.disabled=false;buttonLabel.textContent='Periksa status';checkButton.removeAttribute('aria-busy');
      if(!terminal)schedulePoll(pollDelay);
    }
  }

  document.getElementById('copy-payment-total').addEventListener('click',async event=>{
    try{await navigator.clipboard.writeText(String(order.paymentTotalCents));event.currentTarget.textContent='Tersalin';showToast('Nominal pembayaran disalin');}
    catch{statusError.textContent=`Nominal pembayaran: ${order.paymentTotalCents}`;}
  });
  checkButton.addEventListener('click',()=>checkStatus(true));
  countdownTimer=setInterval(()=>{
    seconds=Math.max(0,seconds-1);
    const minutes=String(Math.floor(seconds/60)).padStart(2,'0');
    const remaining=String(seconds%60).padStart(2,'0');
    countdown.textContent=seconds?`Sisa waktu ${minutes}:${remaining}`:'Waktu habis · memeriksa status';
    if(seconds===0)clearInterval(countdownTimer);
  },1000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!terminal){clearTimeout(pollTimer);checkStatus(false);}});
  checkStatus(false);
}

async function initOrderStatus() {
  const form = document.getElementById('status-form');
  const lastOrder = sessionStorage.getItem('vexil:lastOrder');
  if (lastOrder) form.elements.orderNumber.value = new URLSearchParams(location.search).get('order') || lastOrder;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const output = document.getElementById('order-result');
    output.textContent = 'Checking your order…';
    try {
      const result = await api('/api/orders/lookup', { method: 'POST', body: JSON.stringify({ orderNumber: form.elements.orderNumber.value.trim(), email: form.elements.email.value.trim() }) });
      const order = result.order;
      const status = esc(order.status);
      output.innerHTML = `<div><span class="status-pill ${order.status === 'pending' ? 'pending' : ''}">${status}</span><h2>${esc(order.order_number)}</h2><p>Total: ${money(order.total_cents)}</p><p>Payment method: ${esc(order.payment_method || 'QRIS')}</p>${order.payment_url && order.status === 'pending' ? `<p><a class="text-link" href="${esc(order.payment_url)}" target="_blank" rel="noopener">Open payment instructions ↗</a></p>` : ''}<p>${order.status === 'paid' ? 'Payment verified. Your delivery details have been sent to your checkout email.' : order.status === 'pending' ? 'Waiting for verified payment confirmation from the provider.' : `Payment status: ${status}.`}</p><p>${result.items.map(item => `${esc(item.product_name)} × ${item.quantity}`).join('<br>')}</p></div>`;
    } catch (error) { output.textContent = error.message; }
  });
}

function bindLogoTrigger() {
  document.querySelectorAll('.brand').forEach(brand => brand.addEventListener('click', event => {
    let state;
    try { state = JSON.parse(sessionStorage.getItem('vexil:logo') || '{}'); } catch { state = {}; }
    const now = Date.now();
    const count = state.started && now - state.started <= 3000 ? state.count + 1 : 1;
    const started = count === 1 ? now : state.started;
    if (count >= 5 && now - started <= 3000) {
      event.preventDefault(); sessionStorage.removeItem('vexil:logo'); brand.classList.add('secret-success');
      window.setTimeout(() => location.assign('/control-center/login'), 180);
      return;
    }
    sessionStorage.setItem('vexil:logo', JSON.stringify({ count, started }));
    if (location.pathname === '/') event.preventDefault();
  }));
}

function bindCommon() {
  document.getElementById('year')?.replaceChildren(String(new Date().getFullYear()));
  document.querySelector('.menu-toggle')?.addEventListener('click', () => document.querySelector('.main-nav')?.classList.toggle('is-open'));
  const search = document.getElementById('product-search');
  let searchTimer;
  search?.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => loadProducts().catch(error => showToast(error.message)), 200); });
  document.getElementById('sort-products')?.addEventListener('change', () => loadProducts().catch(error => showToast(error.message)));
  document.addEventListener('click', async event => {
    const cardButton = event.target.closest('[data-buy-slug]');
    const detailButton = event.target.closest('[data-buy-product]');
    if (!cardButton && !detailButton) return;
    event.preventDefault();
    try {
      if (cardButton) {
        const { product } = await api(`/api/products/${encodeURIComponent(cardButton.dataset.buySlug)}`);
        if (product.stock_type !== 'unlimited' && Number(product.stock) <= 0) throw new Error('Produk sudah Sold Out');
        location.href = `/checkout.html?product=${product.id}`;
      } else {
        const slug = new URLSearchParams(location.search).get('slug');
        const { product } = await api(`/api/products/${encodeURIComponent(slug)}`);
        if (product.stock_type !== 'unlimited' && Number(product.stock) <= 0) throw new Error('Produk sudah Sold Out');
        location.href = `/checkout.html?product=${product.id}`;
      }
    } catch (error) { showToast(error.message); }
  });
  bindLogoTrigger();
}

(async function boot() {
  bindCommon();
  try { csrfToken = (await api('/api/csrf')).token || ''; } catch { /* Read-only browsing remains available. */ }
  try {
    const page = document.body.dataset.page;
    if (page === 'home') await initHome();
    if (page === 'catalog') { await loadCategories(); await loadProducts(); }
    if (page === 'product') await initProduct();
    if (page === 'checkout') await initCheckout();
    if (page === 'order-status') await initOrderStatus();
  } catch (error) { showToast(error.message); }
})();
