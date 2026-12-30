// Standalone Public Multi-Step Sales Funnel Runner (ZERO admin code!)
// Renders shared JSON AST (Opt-in -> Sales/VSL -> Quiz/Form -> Order Form + Bump -> 1-Click OTO -> Downsell -> Thank You)

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const money = (cents, cur = 'USD') =>
  `${cur === 'USD' ? '$' : cur + ' '}${(Number(cents || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function loadFunnelStep(mount, funnelSlug, stepSlug) {
  const qs = stepSlug ? `/${encodeURIComponent(stepSlug)}` : '';
  const res = await fetch(`/api/public/funnels/${encodeURIComponent(funnelSlug)}${qs}`, {
    credentials: 'include',
    cache: 'no-store',
  });
  if (!res.ok) {
    mount.innerHTML = `<div class="lp-form-card"><p class="lp-error">Funnel step not found or not published yet.</p></div>`;
    return;
  }
  const data = await res.json();
  const { funnel, steps, step, abVariant, offer } = data;
  const accent = funnel.accentColor || '#2563eb';
  const ast = step.pageAstJson || { version: 1, nodes: [] };
  const params = new URLSearchParams(window.location.search);
  const parentOrderId = params.get('orderId') || sessionStorage.getItem(`lp_last_order_${funnel.slug}`) || '';

  const findStepSlug = (id) => steps.find((s) => s.id === id)?.slug || '';
  const nextSlug = findStepSlug(step.nextStepId) || steps[step.position + 1]?.slug || '';
  const acceptSlug = findStepSlug(step.acceptStepId) || steps.find((s) => s.stepType === 'thank_you')?.slug || '';
  const declineSlug = findStepSlug(step.declineStepId) || steps.find((s) => s.stepType === 'downsell')?.slug || nextSlug;

  const goTo = (slug, extra = '') => {
    if (!slug) return;
    window.location.href = `/p/${encodeURIComponent(funnel.slug)}/${encodeURIComponent(slug)}${extra}`;
  };

  let bodyHtml = '';
  for (const node of ast.nodes || []) {
    const p = node.props || {};
    if (node.type === 'heading') {
      bodyHtml += `<h1 class="lp-h1">${esc(p.text || step.name)}</h1>`;
    } else if (node.type === 'text') {
      bodyHtml += `<p class="lp-sub">${esc(p.text || '')}</p>`;
    } else if (node.type === 'video') {
      const url = String(p.url || '').trim();
      bodyHtml += url && /^https:\/\//.test(url)
        ? `<div style="margin-bottom:16px;"><iframe src="${esc(url)}" style="width:100%;height:320px;border:0;border-radius:12px;" allowfullscreen></iframe></div>`
        : `<div style="margin-bottom:16px;padding:34px;border-radius:12px;background:#0f172a;color:#e2e8f0;text-align:center;">${esc(p.caption || 'VSL Video Block')}</div>`;
    } else if (node.type === 'button') {
      bodyHtml += `<button type="button" class="lp-btn lp-btn-primary lp-step-next" style="background:${esc(accent)};width:100%;margin-top:8px;">${esc(p.label || 'Continue →')}</button>`;
    } else if (node.type === 'form_embed') {
      bodyHtml += `<div class="lp-hint" style="margin-bottom:12px;">${esc(p.title || 'Embedded Qualification Form')}</div><button type="button" class="lp-btn lp-btn-primary lp-step-next" style="background:${esc(accent)};width:100%;">Complete Quiz &amp; Continue →</button>`;
    } else if (node.type === 'order_form') {
      const main = offer.mainProduct && offer.mainPrice ? `${esc(offer.mainProduct.name)} — ${money(offer.mainPrice.unitAmountCents, offer.mainPrice.currency)}` : 'Configure a Main Product & Price in Builder';
      const bumpHtml = offer.bumpProduct && offer.bumpPrice
        ? `<label style="display:flex;gap:10px;align-items:center;padding:12px;border:2px dashed ${esc(accent)};border-radius:10px;margin:12px 0;background:rgba(37,99,235,0.04);cursor:pointer;">
            <input type="checkbox" id="lp-bump-chk" />
            <span><strong>One-Time Order Bump:</strong> ${esc(offer.bumpProduct.name)} (+${money(offer.bumpPrice.unitAmountCents, offer.bumpPrice.currency)})</span>
          </label>`
        : '';
      bodyHtml += `<form id="lp-checkout-form">
        <div class="lp-badge" style="background:${esc(accent)}18;color:${esc(accent)};">${main}</div>
        <div class="lp-field"><label class="lp-label">Full Name *</label><input class="lp-input" name="name" required /></div>
        <div class="lp-field"><label class="lp-label">Email *</label><input class="lp-input" type="email" name="email" required /></div>
        <div class="lp-field"><label class="lp-label">Phone</label><input class="lp-input" type="tel" name="phone" /></div>
        <div class="lp-field"><label class="lp-label">Coupon Code (optional)</label><input class="lp-input" name="couponCode" placeholder="SAVE20" /></div>
        ${bumpHtml}
        <div id="lp-checkout-err" class="lp-error" style="display:none;"></div>
        <button type="submit" class="lp-btn lp-btn-primary" style="background:${esc(accent)};width:100%;margin-top:8px;">Complete Secure Checkout →</button>
        <div class="lp-trust-note" style="justify-content:center;width:100%;">Encrypted checkout · Instant access after confirmation</div>
      </form>`;
    } else if (node.type === 'upsell_offer') {
      const offerText = offer.mainProduct && offer.mainPrice
        ? `${esc(offer.mainProduct.name)} — ${money(offer.mainPrice.unitAmountCents, offer.mainPrice.currency)}`
        : 'Special One-Time Offer';
      bodyHtml += `<div style="text-align:center;margin-top:12px;">
        <div class="lp-badge" style="background:${esc(accent)}18;color:${esc(accent)};">${offerText}</div>
        <div id="lp-oto-err" class="lp-error" style="display:none;margin-bottom:10px;"></div>
        <button type="button" id="lp-oto-accept" class="lp-btn lp-btn-primary" style="background:${esc(accent)};width:100%;margin-bottom:10px;">${esc(p.acceptLabel || 'Yes! Add to My Order (1 Click)')}</button>
        <button type="button" id="lp-oto-decline" class="lp-btn lp-btn-secondary" style="width:100%;">${esc(p.declineLabel || 'No thanks, continue')}</button>
        <div class="lp-trust-note" style="justify-content:center;width:100%;">One-click add — no need to re-enter payment details</div>
      </div>`;
    }
  }

  mount.innerHTML = `<div class="lp-form-card" style="--lp-accent:${esc(accent)};">
    <div class="lp-form-top">
      <span>${esc(funnel.name)}</span>
      <span>${esc(step.name)}${abVariant ? ` • ${esc(abVariant.name)}` : ''}</span>
    </div>
    ${bodyHtml}
  </div>`;

  mount.querySelectorAll('.lp-step-next').forEach((btn) => btn.addEventListener('click', () => goTo(nextSlug)));

  mount.querySelector('#lp-checkout-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = mount.querySelector('#lp-checkout-err');
    errEl.style.display = 'none';
    const fd = new FormData(e.target);
    try {
      const r = await fetch(`/api/public/funnels/${encodeURIComponent(funnel.slug)}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          funnelStepId: step.id,
          abVariantId: abVariant?.id || null,
          includeBump: Boolean(mount.querySelector('#lp-bump-chk')?.checked),
          couponCode: String(fd.get('couponCode') || '').trim(),
          customerName: String(fd.get('name') || '').trim(),
          customerEmail: String(fd.get('email') || '').trim(),
          customerPhone: String(fd.get('phone') || '').trim(),
        }),
      });
      const out = await r.json();
      if (!r.ok) throw new Error(out.error || 'Checkout error');
      sessionStorage.setItem(`lp_last_order_${funnel.slug}`, out.orderId);
      goTo(nextSlug, `?orderId=${encodeURIComponent(out.orderId)}`);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    }
  });

  mount.querySelector('#lp-oto-accept')?.addEventListener('click', async () => {
    const errEl = mount.querySelector('#lp-oto-err');
    errEl.style.display = 'none';
    try {
      const r = await fetch(`/api/public/funnels/${encodeURIComponent(funnel.slug)}/upsell`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentOrderId, funnelStepId: step.id, abVariantId: abVariant?.id || null }),
      });
      const out = await r.json();
      if (!r.ok) throw new Error(out.error || '1-click upsell failed');
      goTo(acceptSlug, `?orderId=${encodeURIComponent(parentOrderId)}`);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    }
  });

  mount.querySelector('#lp-oto-decline')?.addEventListener('click', () => goTo(declineSlug, `?orderId=${encodeURIComponent(parentOrderId)}`));
}

const el = document.getElementById('lp-funnel-page-mount');
if (el && el.dataset.funnelSlug) {
  void loadFunnelStep(el, el.dataset.funnelSlug, el.dataset.stepSlug || '');
}
