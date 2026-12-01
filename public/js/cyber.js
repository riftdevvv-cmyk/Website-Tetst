(() => {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const atmosphere = document.createElement('div'); atmosphere.className = 'digital-particles'; document.body.prepend(atmosphere);
  const noise = document.createElement('div'); noise.className = 'store-noise'; document.body.prepend(noise);

  if (!reduced && window.matchMedia('(pointer:fine)').matches) {
    const light = document.createElement('div'); light.className = 'cyber-cursor-light'; document.body.append(light);
    window.addEventListener('pointermove', event => { light.style.left = `${event.clientX}px`; light.style.top = `${event.clientY}px`; }, { passive: true });
  }

  if (document.body.dataset.page === 'home') {
    const hero = document.querySelector('.hero');
    if (hero) {
      const profile = document.createElement('section');
      profile.className = 'store-profile wrap';
      profile.innerHTML = '<div class="store-avatar" aria-label="VexilStore avatar">V</div><div class="store-profile-copy"><strong>@vexilstore</strong><small><span class="profile-status"></span> Digital goods store · online</small></div><div class="store-profile-social" aria-label="Store links"><a href="#featured" aria-label="Collection">◈</a><a href="mailto:support@vexilstore.example" aria-label="Support">✉</a></div>';
      hero.before(profile);
    }
  }

  document.addEventListener('pointerdown', event => {
    const target = event.target.closest('.button, .category-chip, .inventory-action');
    if (!target || reduced) return;
    const rect = target.getBoundingClientRect();
    const ring = document.createElement('span'); ring.className = 'ripple-ring';
    ring.style.left = `${event.clientX - rect.left}px`; ring.style.top = `${event.clientY - rect.top}px`; ring.style.width = ring.style.height = '18px';
    target.append(ring); setTimeout(() => ring.remove(), 600);
  });

  if (!reduced && window.matchMedia('(pointer:fine)').matches) {
    const portal = document.querySelector('.hero-art');
    window.addEventListener('pointermove', event => {
      if (!portal) return;
      const x = (event.clientX / innerWidth - .5) * 7;
      const y = (event.clientY / innerHeight - .5) * 7;
      portal.style.transform = `translate3d(${x}px,${y}px,0)`;
    }, { passive: true });
  }

  const tierForCategory = category => {
    const value = String(category || '').toLowerCase();
    if (/legend|account|premium/.test(value)) return 'legendary';
    if (/software|service|epic/.test(value)) return 'epic';
    if (/gaming|game|tool/.test(value)) return 'rare';
    return 'common';
  };

  document.addEventListener('click', event => {
    const card = event.target.closest('.product-card');
    if (!card) return;
    card.animate([{ transform: 'translateY(-6px) scale(.985)' }, { transform: 'translateY(-6px) scale(1)' }], { duration: 280, easing: 'ease-out' });
  });

  const enhanceCards = () => {
    document.querySelectorAll('.product-card').forEach(card => {
      const category = card.querySelector('.product-category')?.textContent || '';
      card.dataset.tier = tierForCategory(category);
      if (card.querySelector('.inventory-action')) return;
      const stock = card.dataset.stock === 'out' || card.textContent.includes('Sold out') ? 'OUT OF STOCK' : 'AVAILABLE';
      const meta = card.querySelector('.product-meta');
      if (meta) {
        const availability = document.createElement('span'); availability.className = `product-stock ${stock === 'OUT OF STOCK' ? 'out' : ''}`; availability.textContent = stock;
        const rail = document.createElement('span'); rail.className = 'tier-rail';
        const action = document.createElement('span'); action.className = 'inventory-action'; action.innerHTML = '<span>VIEW DIGITAL ITEM</span><span>↗</span>';
        meta.append(availability, rail, action);
      }
    });
  };

  const observer = new MutationObserver(enhanceCards);
  observer.observe(document.body, { childList: true, subtree: true });
  enhanceCards();

  const icons = { gaming: '⌁', software: '▦', accounts: '◉', services: '✦', 'premium services': '✦', 'digital tools': '⌘', tools: '⌘', others: '◇', all: '◇' };
  document.querySelectorAll('[data-category]').forEach(button => {
    const key = String(button.dataset.category || 'all').toLower();
    if (button.textContent.includes('All')) button.setAttribute('data-category-label', 'all');
  });
})();
