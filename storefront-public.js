// Isolated public storefront client script (strict CSP-compliant, zero inline JS, zero admin cookies)
(function () {
  const body = document.body;
  const slug = body?.getAttribute('data-store-slug') || '';
  const prefix = body?.getAttribute('data-asset-prefix') || '';
  if (!slug) return;

  const TOKEN_KEY = 'lp_store_cart_' + slug;
  const getToken = () => {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
  };
  const setToken = (tok) => {
    try { if (tok) localStorage.setItem(TOKEN_KEY, tok); } catch {}
  };

  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmt(cents, cur) {
    try {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD' }).format((Number(cents || 0)) / 100);
    } catch {
      return (cur || 'USD') + ' ' + (Number(cents || 0) / 100).toFixed(2);
    }
  }

  async function api(path, opts) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts && opts.headers);
    const tok = getToken();
    if (tok) headers['x-cart-token'] = tok;
    const res = await fetch('/api/public/store/' + encodeURIComponent(slug) + path, Object.assign({ cache: 'no-store' }, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (data.cartToken) setToken(data.cartToken);
    if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
    return data;
  }

  const drawer = document.getElementById('st-drawer');
  const bg = document.getElementById('st-drawer-bg');
  const openDrawer = () => {
    drawer?.classList.remove('st-hidden');
    bg?.classList.remove('st-hidden');
    void loadCart();
  };
  const closeDrawer = () => {
    drawer?.classList.add('st-hidden');
    bg?.classList.add('st-hidden');
  };

  document.getElementById('st-open-cart')?.addEventListener('click', openDrawer);
  document.getElementById('st-close-cart')?.addEventListener('click', closeDrawer);
  bg?.addEventListener('click', closeDrawer);

  function renderCart(data) {
    const totals = data.totals || { lines: [], subtotalCents: 0, discountCents: 0, shippingCents: 0, taxCents: 0, totalCents: 0, currency: 'USD' };
    const count = (totals.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
    const countEl = document.getElementById('st-cart-count');
    if (countEl) countEl.textContent = String(count);

    const itemsEl = document.getElementById('st-cart-items');
    if (itemsEl) {
      if (!totals.lines || !totals.lines.length) {
        itemsEl.innerHTML = '<p class="lps-text">Your cart is empty.</p>';
      } else {
        itemsEl.innerHTML = totals.lines.map((l) => (
          '<div class="st-line">' +
            '<div><strong>' + esc(l.title) + '</strong>' + (l.variantTitle ? '<div style="font-size:0.78rem;color:#57534E;">' + esc(l.variantTitle) + '</div>' : '') +
            '<div style="font-size:0.78rem;color:#57534E;">Qty: ' + esc(l.quantity) + ' × ' + esc(fmt(l.unitPriceCents, totals.currency)) + '</div></div>' +
            '<div style="text-align:right;font-variant-numeric:tabular-nums;"><strong>' + esc(fmt(l.lineTotalCents, totals.currency)) + '</strong>' +
            '<div><button type="button" class="lps-btn lps-btn-outline lps-btn-sm st-rm-line" data-line-id="' + esc(l.lineId) + '" style="padding:2px 8px;margin-top:4px;">Remove</button></div></div>' +
          '</div>'
        )).join('');
        itemsEl.querySelectorAll('.st-rm-line').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              const updated = await api('/cart/items/' + encodeURIComponent(btn.dataset.lineId), { method: 'PATCH', body: JSON.stringify({ quantity: 0 }) });
              renderCart(updated);
            } catch {}
          });
        });
      }
    }

    const totEl = document.getElementById('st-cart-totals');
    if (totEl) {
      totEl.innerHTML =
        '<div style="display:flex;justify-content:space-between;"><span>Subtotal</span><span>' + esc(fmt(totals.subtotalCents, totals.currency)) + '</span></div>' +
        (totals.discountCents > 0 ? '<div style="display:flex;justify-content:space-between;color:#2D6A4F;"><span>Discount</span><span>-' + esc(fmt(totals.discountCents, totals.currency)) + '</span></div>' : '') +
        '<div style="display:flex;justify-content:space-between;"><span>Shipping (' + esc(totals.shippingRateName || 'Standard') + ')</span><span>' + esc(fmt(totals.shippingCents, totals.currency)) + '</span></div>' +
        (totals.taxCents > 0 ? '<div style="display:flex;justify-content:space-between;"><span>Tax</span><span>' + esc(fmt(totals.taxCents, totals.currency)) + '</span></div>' : '') +
        '<div style="display:flex;justify-content:space-between;font-weight:800;font-size:1rem;margin-top:4px;"><span>Total</span><span>' + esc(fmt(totals.totalCents, totals.currency)) + '</span></div>';
    }
  }

  async function loadCart() {
    try {
      const data = await api('/cart', { method: 'GET' });
      renderCart(data);
    } catch {}
  }

  document.getElementById('st-add-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const itemId = form.getAttribute('data-item-id');
    const variantId = document.getElementById('st-variant-select')?.value || undefined;
    const quantity = Number(document.getElementById('st-qty-input')?.value || 1);
    const msg = document.getElementById('st-add-msg');
    if (msg) msg.textContent = 'Adding...';
    try {
      const data = await api('/cart/items', { method: 'POST', body: JSON.stringify({ storeItemId: itemId, variantId, quantity }) });
      renderCart(data);
      if (msg) msg.textContent = 'Added to cart.';
      openDrawer();
    } catch (err) {
      if (msg) msg.textContent = err.message || 'Could not add item.';
    }
  });

  document.getElementById('st-coupon-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = document.getElementById('st-coupon-input')?.value || '';
    const msg = document.getElementById('st-checkout-msg');
    try {
      const data = await api('/cart/coupon', { method: 'POST', body: JSON.stringify({ couponCode: code }) });
      renderCart(data);
      if (msg) msg.textContent = data.totals?.couponApplied ? 'Coupon applied.' : 'Coupon not active or not found.';
    } catch (err) {
      if (msg) msg.textContent = err.message;
    }
  });

  document.getElementById('st-checkout-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const msg = document.getElementById('st-checkout-msg');
    if (msg) msg.textContent = 'Placing order...';
    try {
      const res = await api('/checkout', {
        method: 'POST',
        body: JSON.stringify({
          customerName: fd.get('customerName'),
          customerEmail: fd.get('customerEmail'),
          provider: fd.get('provider'),
          shippingAddress: {
            line1: String(fd.get('line1') || ''),
            city: String(fd.get('city') || ''),
            postalCode: String(fd.get('postalCode') || ''),
            country: String(fd.get('country') || 'US'),
          },
        }),
      });
      if (res.checkout?.checkoutUrl && /^https?:\/\//i.test(res.checkout.checkoutUrl)) {
        window.location.href = res.checkout.checkoutUrl;
        return;
      }
      if (res.trackingUrl) {
        try { localStorage.removeItem(TOKEN_KEY); } catch {}
        window.location.href = res.trackingUrl.startsWith('/') ? (prefix + res.trackingUrl).replace(/^\/\//, '/') : res.trackingUrl;
        return;
      }
      if (msg) msg.textContent = 'Order created: ' + (res.orderNumber || '');
    } catch (err) {
      if (msg) msg.textContent = err.message || 'Checkout failed.';
    }
  });

  void loadCart();
})();
