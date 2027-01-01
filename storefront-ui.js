// Step 11 of 14: Multi-Product E-Commerce Storefront Admin UI
const stState = {
  subtab: 'catalog',
  collections: [],
  items: [],
  variants: [],
  shippingZones: [],
  shippingRates: [],
  orders: [],
  fulfillments: [],
  carts: [],
  sites: [],
};

let deps = { store: null, escapeHtml: (s) => String(s ?? ''), showToast: () => {} };
const esc = (s) => deps.escapeHtml(s);
const fmtMoney = (cents, cur = 'USD') => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD' }).format(Number(cents || 0) / 100);
  } catch {
    return `${cur || 'USD'} ${(Number(cents || 0) / 100).toFixed(2)}`;
  }
};

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

export function initStorefrontModule(providedDeps) {
  deps = { ...deps, ...providedDeps };
  document.getElementById('btn-store-refresh')?.addEventListener('click', () => void refreshStorefrontView());
  document.getElementById('store-collection-form')?.addEventListener('submit', (e) => void handleCreateCollection(e));
  document.getElementById('store-item-form')?.addEventListener('submit', (e) => void handleCreateItem(e));
  document.getElementById('store-variant-form')?.addEventListener('submit', (e) => void handleCreateVariant(e));
  document.getElementById('store-zone-form')?.addEventListener('submit', (e) => void handleCreateZone(e));
  document.getElementById('store-rate-form')?.addEventListener('submit', (e) => void handleCreateRate(e));
  document.getElementById('btn-store-scan-abandoned')?.addEventListener('click', () => void handleScanAbandoned());

  document.querySelectorAll('.store-subtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      stState.subtab = btn.dataset.subtab;
      document.querySelectorAll('.store-subtab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.store-subpane').forEach((p) => p.classList.toggle('hidden', p.id !== `store-pane-${stState.subtab}`));
    });
  });
}

export async function refreshStorefrontView() {
  const hint = document.getElementById('store-auth-hint');
  const body = document.getElementById('store-workspace-body');
  if (!deps.store?.session) {
    hint?.classList.remove('hidden');
    body?.classList.add('hidden');
    return;
  }
  hint?.classList.add('hidden');
  body?.classList.remove('hidden');
  try {
    const data = await api('/api/store/overview');
    Object.assign(stState, data);
    renderStorefront();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'loading storefront' });
  }
}

function renderStorefront() {
  const linkEl = document.getElementById('store-public-link');
  if (linkEl) {
    const firstSite = stState.sites[0];
    if (firstSite) {
      linkEl.href = `/store/${encodeURIComponent(firstSite.slug)}`;
      linkEl.classList.remove('hidden');
    } else {
      linkEl.classList.add('hidden');
    }
  }

  // Populate selects
  const colSel = document.getElementById('store-item-collection-select');
  if (colSel) {
    colSel.innerHTML =
      '<option value="">No Collection</option>' +
      stState.collections.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  }
  const itemSel = document.getElementById('store-variant-item-select');
  if (itemSel) {
    itemSel.innerHTML = stState.items.length
      ? stState.items.map((i) => `<option value="${esc(i.id)}">${esc(i.title)}</option>`).join('')
      : '<option value="">Create a product first</option>';
  }
  const zoneSel = document.getElementById('store-rate-zone-select');
  if (zoneSel) {
    zoneSel.innerHTML = stState.shippingZones.length
      ? stState.shippingZones.map((z) => `<option value="${esc(z.id)}">${esc(z.name)}</option>`).join('')
      : '<option value="">Create a zone first</option>';
  }

  // Collections list
  const colsEl = document.getElementById('store-collections-list');
  if (colsEl) {
    colsEl.innerHTML = stState.collections.length
      ? stState.collections.map((c) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);font-size:0.8rem;">
          <span><strong>${esc(c.name)}</strong> <span class="muted">/${esc(c.slug)}</span></span>
          <button type="button" class="btn btn-secondary btn-sm" data-del-col="${esc(c.id)}">Remove</button>
        </div>`).join('')
      : '<div class="muted" style="font-size:0.8rem;">No collections yet.</div>';
    colsEl.querySelectorAll('[data-del-col]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/store/collections/${btn.dataset.delCol}`, { method: 'DELETE' });
          deps.showToast('Collection removed.');
          await refreshStorefrontView();
        } catch (err) { deps.showToast(err, { type: 'error' }); }
      })
    );
  }

  // Products table
  const prodBody = document.getElementById('store-items-tbody');
  if (prodBody) {
    prodBody.innerHTML = stState.items.length
      ? stState.items.map((i) => {
          const vs = stState.variants.filter((v) => v.storeItemId === i.id);
          return `<tr>
            <td><strong>${esc(i.title)}</strong><div class="muted" style="font-size:0.72rem;">${esc(i.sku || i.slug)} · ${esc(i.itemType)}${vs.length ? ` · ${vs.length} variants` : ''}</div></td>
            <td style="font-variant-numeric:tabular-nums;">${esc(fmtMoney(i.priceCents, i.currency))}</td>
            <td style="font-variant-numeric:tabular-nums;">${i.trackInventory ? `${i.stockQty}` : 'Unlimited'}</td>
            <td><span class="pill ${i.status === 'active' ? 'pill-green' : 'pill-amber'}">${esc(i.status)}</span></td>
            <td>${i.weightGrams}g</td>
          </tr>`;
        }).join('')
      : `<tr><td colspan="5" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No products in your store yet',
                body: 'Add your first physical or digital product above to publish your storefront catalog.',
              })
            : 'No products created yet.'
        }</td></tr>`;
  }

  // Orders table
  const ordBody = document.getElementById('store-orders-tbody');
  if (ordBody) {
    ordBody.innerHTML = stState.orders.length
      ? stState.orders.map((o) => {
          const meta = o.hiddenFieldsJson || {};
          const num = meta.storeOrderNumber || o.id.slice(0, 8);
          const ful = stState.fulfillments.find((f) => f.orderId === o.id);
          return `<tr>
            <td><strong>${esc(num)}</strong><div class="muted" style="font-size:0.72rem;">${esc(meta.customerEmail || '')}</div></td>
            <td style="font-variant-numeric:tabular-nums;">${esc(fmtMoney(o.totalCents, o.currency))}</td>
            <td><span class="pill ${o.status === 'paid' ? 'pill-green' : o.status === 'refunded' ? 'pill-red' : 'pill-amber'}">${esc(o.status)}</span></td>
            <td>${ful ? `<span class="pill pill-green">${esc(ful.status)}</span> <span class="muted" style="font-size:0.72rem;">${esc(ful.carrier)} ${esc(ful.trackingNumber)}</span>` : '<span class="muted">Unfulfilled</span>'}</td>
            <td style="white-space:nowrap;">
              <a class="btn btn-secondary btn-sm" href="/api/store/orders/${encodeURIComponent(o.id)}/packing-slip.pdf" target="_blank">Packing Slip</a>
              <button type="button" class="btn btn-primary btn-sm" data-fulfill-id="${esc(o.id)}">Fulfill</button>
              ${o.status !== 'refunded' ? `<button type="button" class="btn btn-secondary btn-sm" data-refund-id="${esc(o.id)}">Refund</button>` : ''}
            </td>
          </tr>`;
        }).join('')
      : `<tr><td colspan="5" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No storefront orders yet',
                body: 'Customer orders, packing slips, and tracking numbers will appear here as sales come in.',
              })
            : 'No storefront orders yet.'
        }</td></tr>`;
    ordBody.querySelectorAll('[data-fulfill-id]').forEach((btn) =>
      btn.addEventListener('click', () => void handleFulfillOrder(btn.dataset.fulfillId))
    );
    ordBody.querySelectorAll('[data-refund-id]').forEach((btn) =>
      btn.addEventListener('click', () => void handleRefundOrder(btn.dataset.refundId))
    );
  }

  // Shipping zones & rates
  const zEl = document.getElementById('store-zones-list');
  if (zEl) {
    zEl.innerHTML = stState.shippingZones.length
      ? stState.shippingZones.map((z) => {
          const rs = stState.shippingRates.filter((r) => r.zoneId === z.id);
          return `<div style="padding:8px 0;border-bottom:1px solid var(--border);font-size:0.8rem;">
            <strong>${esc(z.name)}</strong> <span class="muted">(${esc((z.countriesJson || ['*']).join(', '))})</span>
            <div class="muted" style="font-size:0.74rem;margin-top:3px;">${rs.length ? rs.map((r) => `${esc(r.name)}: ${esc(r.rateType)} ${esc(fmtMoney(r.flatAmountCents))}${r.freeOverCents != null ? ` (free >= ${esc(fmtMoney(r.freeOverCents))})` : ''}`).join(' · ') : 'No rates added yet.'}</div>
          </div>`;
        }).join('')
      : (window.__lpEmptyState
          ? window.__lpEmptyState({
              title: 'No shipping zones configured',
              body: 'Create a shipping zone and add flat, free-over, or weight-based rates.',
            })
          : '<div class="muted" style="font-size:0.8rem;">No shipping zones configured yet.</div>');
  }

  // Carts & Abandoned
  const cBody = document.getElementById('store-carts-tbody');
  if (cBody) {
    cBody.innerHTML = stState.carts.length
      ? stState.carts.map((c) => `<tr>
          <td>${esc(c.customerEmail || 'Anonymous')}</td>
          <td><span class="pill ${c.status === 'abandoned' ? 'pill-amber' : 'pill-green'}">${esc(c.status)}</span></td>
          <td>${esc(c.couponCode || '-')}</td>
          <td style="font-size:0.74rem;">${esc(String(c.lastActivityAt || '').slice(0, 16).replace('T', ' '))}</td>
        </tr>`).join('')
      : '<tr><td colspan="4" class="muted">No open or abandoned carts.</td></tr>';
  }
}

async function handleCreateCollection(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/store/collections', {
      method: 'POST',
      body: JSON.stringify({ name: fd.get('name'), description: fd.get('description') || '' }),
    });
    e.currentTarget.reset();
    deps.showToast('Collection created.');
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCreateItem(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const priceCents = Math.round(Number(fd.get('priceDollars') || 0) * 100);
  const itemType = String(fd.get('itemType') || 'physical');
  try {
    await api('/api/store/items', {
      method: 'POST',
      body: JSON.stringify({
        title: fd.get('title'),
        sku: fd.get('sku') || '',
        collectionId: fd.get('collectionId') || null,
        itemType,
        priceCents,
        currency: fd.get('currency') || 'USD',
        weightGrams: Number(fd.get('weightGrams') || 0),
        stockQty: Number(fd.get('stockQty') || 0),
        taxable: fd.get('taxable') === 'on',
        requiresShipping: itemType === 'physical' && fd.get('requiresShipping') === 'on',
        trackInventory: fd.get('trackInventory') === 'on',
        description: fd.get('description') || '',
        images: fd.get('imageUrl') ? [String(fd.get('imageUrl'))] : [],
      }),
    });
    e.currentTarget.reset();
    deps.showToast('Product added to catalog.');
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCreateVariant(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const itemId = String(fd.get('storeItemId') || '');
  if (!itemId) return;
  const rawPrice = String(fd.get('priceDollars') || '').trim();
  try {
    await api(`/api/store/items/${encodeURIComponent(itemId)}/variants`, {
      method: 'POST',
      body: JSON.stringify({
        title: fd.get('title'),
        sku: fd.get('sku') || '',
        priceOverrideCents: rawPrice ? Math.round(Number(rawPrice) * 100) : null,
        stockQty: Number(fd.get('stockQty') || 0),
        trackInventory: true,
      }),
    });
    e.currentTarget.reset();
    deps.showToast('Variant added.');
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCreateZone(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const countries = String(fd.get('countries') || '*').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  try {
    await api('/api/store/shipping-zones', {
      method: 'POST',
      body: JSON.stringify({ name: fd.get('name'), countries, isDefault: fd.get('isDefault') === 'on' }),
    });
    e.currentTarget.reset();
    deps.showToast('Shipping zone created.');
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCreateRate(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const zoneId = String(fd.get('zoneId') || '');
  if (!zoneId) return;
  const rawFreeOver = String(fd.get('freeOverDollars') || '').trim();
  try {
    await api(`/api/store/shipping-zones/${encodeURIComponent(zoneId)}/rates`, {
      method: 'POST',
      body: JSON.stringify({
        name: fd.get('name'),
        rateType: fd.get('rateType'),
        flatAmountCents: Math.round(Number(fd.get('flatDollars') || 0) * 100),
        freeOverCents: rawFreeOver ? Math.round(Number(rawFreeOver) * 100) : null,
        perKgAmountCents: Math.round(Number(fd.get('perKgDollars') || 0) * 100),
      }),
    });
    e.currentTarget.reset();
    deps.showToast('Shipping rate added.');
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleFulfillOrder(orderId) {
  const carrier = window.prompt('Carrier (e.g., UPS, FedEx, DHL, USPS):', 'UPS');
  if (carrier === null) return;
  const trackingNumber = window.prompt('Tracking number (leave blank to mark Packed only):', '') || '';
  try {
    const res = await api(`/api/store/orders/${encodeURIComponent(orderId)}/fulfill`, {
      method: 'POST',
      body: JSON.stringify({ carrier, trackingNumber, sendEmail: true }),
    });
    deps.showToast(`Order marked ${res.fulfillment?.status || 'fulfilled'}${res.emailSent ? ' · email sent' : ''}.`);
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleRefundOrder(orderId) {
  if (!window.confirm('Issue a full refund and restock tracked inventory for this order?')) return;
  try {
    const res = await api(`/api/store/orders/${encodeURIComponent(orderId)}/refund`, {
      method: 'POST',
      body: JSON.stringify({ restock: true }),
    });
    deps.showToast(`Refund processed (${res.refundFormatted})${res.restock?.restocked ? ` · restocked ${res.restock.units} unit(s)` : ''}.`);
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleScanAbandoned() {
  try {
    const res = await api('/api/store/carts/scan-abandoned', {
      method: 'POST',
      body: JSON.stringify({ idleMinutes: 60 }),
    });
    deps.showToast(`Scanned carts · ${res.abandonedCount} cart(s) flagged & emitted cart.abandoned.`);
    await refreshStorefrontView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}
