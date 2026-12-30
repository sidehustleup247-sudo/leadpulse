// Step 4 Multi-Step Sales Funnels, Template Library, Stripe Connect, Products/Coupons, A/B Split Testing & Orders UI

const state = {
  funnels: [],
  templates: [],
  products: [],
  coupons: [],
  experiments: [],
  orders: [],
  activeFunnelId: null,
  stripeStatus: { connected: false, platformConfigured: false, account: null },
};

let deps = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const esc = (s) => deps.escapeHtml(s);
const money = (cents, cur = 'USD') =>
  `${cur === 'USD' ? '$' : cur + ' '}${(Number(cents || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'include',
    cache: 'no-store',
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

let templateReqSeq = 0;
let templateTimer = null;

export function initFunnelsUi(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.getElementById('btn-refresh-funnels-suite')?.addEventListener('click', () => void refreshFunnelsSuite());
  document.getElementById('btn-stripe-connect')?.addEventListener('click', () => void handleStripeConnect());
  document.getElementById('funnel-template-search')?.addEventListener('input', (e) => {
    const q = e.target.value;
    clearTimeout(templateTimer);
    templateTimer = setTimeout(() => void loadTemplates(q), 150);
  });
  document.getElementById('new-multistep-funnel-form')?.addEventListener('submit', (e) => void handleCreateFunnel(e));
  document.getElementById('new-product-form')?.addEventListener('submit', (e) => void handleCreateProduct(e));
  document.getElementById('new-coupon-form')?.addEventListener('submit', (e) => void handleCreateCoupon(e));
  document.getElementById('new-ab-exp-form')?.addEventListener('submit', (e) => void handleCreateExperiment(e));
  document.getElementById('btn-publish-multistep-funnel')?.addEventListener('click', () => void handlePublishFunnel());
  document.getElementById('multistep-funnel-select')?.addEventListener('change', (e) => {
    state.activeFunnelId = e.target.value;
    renderStepsAndExperiments();
  });
}

export async function refreshFunnelsSuite() {
  const wrap = document.getElementById('step4-funnels-suite');
  if (!wrap) return;
  if (!deps.store.session) {
    state.activeFunnelId = null;
    document.getElementById('step4-auth-hint')?.classList.remove('hidden');
    document.getElementById('step4-workspace-body')?.classList.add('hidden');
    return;
  }
  document.getElementById('step4-auth-hint')?.classList.add('hidden');
  document.getElementById('step4-workspace-body')?.classList.remove('hidden');

  try {
    const [stRes, fnRes, tplRes, prRes, cpRes, abRes, ordRes] = await Promise.all([
      api('/api/stripe/status'),
      api('/api/funnels'),
      api('/api/funnel-templates'),
      api('/api/products'),
      api('/api/coupons'),
      api('/api/ab-experiments'),
      api('/api/orders'),
    ]);
    state.stripeStatus = stRes;
    state.funnels = fnRes.funnels || [];
    state.templates = tplRes.templates || [];
    state.products = prRes.products || [];
    state.coupons = cpRes.coupons || [];
    state.experiments = abRes.experiments || [];
    state.orders = ordRes.orders || [];
    if (!state.activeFunnelId || !state.funnels.some((f) => f.id === state.activeFunnelId)) {
      state.activeFunnelId = state.funnels[0]?.id || null;
    }
    renderAll();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function loadTemplates(q) {
  if (!deps.store.session) return;
  const seq = ++templateReqSeq;
  const res = await api(`/api/funnel-templates?q=${encodeURIComponent(q || '')}`);
  if (seq !== templateReqSeq) return;
  state.templates = res.templates || [];
  renderTemplates();
}

function renderAll() {
  const stPill = document.getElementById('stripe-status-pill');
  if (stPill) {
    stPill.textContent = state.stripeStatus.connected
      ? `Stripe Connected (${state.stripeStatus.account?.stripeAccountId || 'acct'})`
      : state.stripeStatus.platformConfigured
      ? 'Stripe Ready (Not Connected)'
      : 'Stripe Keys Not Set (.env)';
    stPill.className = `pill ${state.stripeStatus.connected ? 'pill-green' : 'pill-amber'}`;
  }

  const fSel = document.getElementById('multistep-funnel-select');
  if (fSel) {
    fSel.innerHTML = state.funnels.length
      ? state.funnels.map((f) => `<option value="${esc(f.id)}" ${f.id === state.activeFunnelId ? 'selected' : ''}>${esc(f.name)} (${esc(f.status)})</option>`).join('')
      : '<option value="">No funnels yet — create or clone a template</option>';
  }

  renderTemplates();
  renderProductsAndCoupons();
  renderStepsAndExperiments();
  renderOrders();
}

function renderTemplates() {
  const box = document.getElementById('funnel-templates-list');
  if (!box) return;
  box.innerHTML =
    state.templates
      .map(
        (t) => `<div class="task-item">
          <div><strong>${esc(t.name)}</strong><div class="muted" style="font-size:0.75rem;">${esc(t.category)}</div></div>
          <button type="button" class="btn btn-secondary btn-sm btn-clone-tpl" data-id="${esc(t.id)}" data-cat="${esc(t.category)}" data-name="${esc(t.name)}">Use Template</button>
        </div>`
      )
      .join('') || '<div class="muted">No templates match.</div>';
  box.querySelectorAll('.btn-clone-tpl').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        const res = await api('/api/funnels', {
          method: 'POST',
          body: JSON.stringify({ name: btn.dataset.name.replace(/ Template$/, ''), category: btn.dataset.cat, templateId: btn.dataset.id }),
        });
        state.activeFunnelId = res.funnel.id;
        deps.showToast(`Created funnel "${res.funnel.name}"`);
        await refreshFunnelsSuite();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

function renderProductsAndCoupons() {
  const pBox = document.getElementById('step4-products-list');
  if (pBox) {
    pBox.innerHTML =
      state.products
        .map((p) => {
          const pr = p.prices?.[0];
          return `<div class="task-item"><span><strong>${esc(p.name)}</strong> <span class="pill pill-slate">${esc(p.productType)}</span></span><strong>${pr ? `${money(pr.unitAmountCents, pr.currency)}${pr.billingInterval !== 'one_time' ? `/${pr.billingInterval}` : ''}` : '—'}</strong></div>`;
        })
        .join('') || '<div class="muted" style="font-size:0.8rem;">No products yet.</div>';
  }
  const cBox = document.getElementById('step4-coupons-list');
  if (cBox) {
    cBox.innerHTML =
      state.coupons
        .map((c) => `<span class="pill pill-blue" style="margin:2px;">${esc(c.code)} (${c.discountType === 'percent' ? `${c.percentOff}%` : money(c.amountOffCents)})</span>`)
        .join('') || '<span class="muted" style="font-size:0.8rem;">No coupons yet.</span>';
  }
}

function renderStepsAndExperiments() {
  const funnel = state.funnels.find((f) => f.id === state.activeFunnelId);
  const stepsBox = document.getElementById('multistep-steps-list');
  const openLink = document.getElementById('btn-open-public-funnel');
  const abStepSel = document.getElementById('ab-step-select');

  if (openLink) {
    if (funnel && funnel.status === 'published') {
      openLink.href = `/p/${encodeURIComponent(funnel.slug)}`;
      openLink.classList.remove('hidden');
    } else {
      openLink.classList.add('hidden');
    }
  }

  if (!funnel || !stepsBox) {
    if (stepsBox) stepsBox.innerHTML = '<div class="muted">Create a multi-step funnel or clone a template above.</div>';
    return;
  }

  stepsBox.innerHTML = (funnel.steps || [])
    .map(
      (s, i) => `<div class="task-item">
        <div><strong>${i + 1}. ${esc(s.name)}</strong> <span class="pill pill-slate">${esc(s.stepType)}</span>
          <div class="muted" style="font-size:0.74rem;">${s.viewsCount} views • ${s.conversionsCount} conv • ${money(s.revenueCents)}</div>
        </div>
        ${funnel.status === 'published' ? `<a class="btn btn-secondary btn-sm" href="/p/${encodeURIComponent(funnel.slug)}/${encodeURIComponent(s.slug)}" target="_blank" rel="noopener noreferrer">Open ↗</a>` : '<span class="muted">Draft</span>'}
      </div>`
    )
    .join('');

  if (abStepSel) {
    abStepSel.innerHTML = (funnel.steps || [])
      .map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`)
      .join('');
  }

  const abBox = document.getElementById('step4-ab-list');
  if (abBox) {
    const fExps = state.experiments.filter((e) => e.funnelId === funnel.id);
    abBox.innerHTML =
      fExps
        .map(
          (exp) => `<div class="question-editor-box" style="padding:10px;">
            <div class="row-inline" style="justify-content:space-between;margin-bottom:6px;">
              <strong>${esc(exp.name)}</strong>
              <span class="pill ${exp.status === 'completed' ? 'pill-green' : 'pill-blue'}">${esc(exp.status)}</span>
            </div>
            ${(exp.variants || [])
              .map(
                (v) => `<div class="task-item" style="font-size:0.78rem;">
                  <span><strong>${esc(v.name)}</strong> (${v.weight}%) — ${v.impressionsCount} imp • ${v.conversionRatePct}% CR • RPV ${money(v.revenuePerVisitorCents)}</span>
                  ${exp.status !== 'completed' ? `<button type="button" class="btn btn-secondary btn-sm btn-promote-var" data-exp="${esc(exp.id)}" data-var="${esc(v.id)}">Promote Winner</button>` : exp.winnerVariantId === v.id ? '<span class="pill pill-green">Winner ✓</span>' : ''}
                </div>`
              )
              .join('')}
          </div>`
        )
        .join('') || '<div class="muted" style="font-size:0.8rem;">No A/B experiments on this funnel yet.</div>';
    abBox.querySelectorAll('.btn-promote-var').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/ab-experiments/${btn.dataset.exp}/promote/${btn.dataset.var}`, { method: 'POST' });
          deps.showToast('Winner variant promoted to live step!');
          await refreshFunnelsSuite();
        } catch (err) {
          deps.showToast(err, { type: 'error' });
        }
      })
    );
  }
}

function renderOrders() {
  const box = document.getElementById('step4-orders-list');
  if (!box) return;
  box.innerHTML =
    state.orders
      .slice(0, 10)
      .map(
        (o) => `<div class="task-item" style="font-size:0.8rem;">
          <span><strong>${esc(o.orderKind)}</strong> — ${money(o.totalCents, o.currency)} (${(o.items || []).map((i) => i.description).join(' + ')})</span>
          <span class="pill ${o.status === 'paid' ? 'pill-green' : o.status === 'refunded' ? 'pill-red' : 'pill-amber'}">${esc(o.status)}</span>
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.8rem;">No orders yet.</div>';
}

async function handleStripeConnect() {
  try {
    const res = await api('/api/stripe/connect/authorize', { method: 'POST' });
    if (res.authorizeUrl) window.location.href = res.authorizeUrl;
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCreateFunnel(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await api('/api/funnels', {
      method: 'POST',
      body: JSON.stringify({
        name: String(fd.get('name') || '').trim(),
        category: String(fd.get('category') || 'General').trim(),
        stripeTaxEnabled: fd.get('stripeTaxEnabled') === 'on',
        autoGenerateCategory: true,
      }),
    });
    e.target.reset();
    state.activeFunnelId = res.funnel.id;
    deps.showToast(`Created funnel "${res.funnel.name}"`);
    await refreshFunnelsSuite();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handlePublishFunnel() {
  if (!state.activeFunnelId) return;
  try {
    const res = await api(`/api/funnels/${state.activeFunnelId}/publish`, { method: 'POST' });
    deps.showToast(`Published /p/${res.funnel.slug}`);
    await refreshFunnelsSuite();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCreateProduct(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/products', {
      method: 'POST',
      body: JSON.stringify({
        name: String(fd.get('name') || '').trim(),
        productType: String(fd.get('productType') || 'main'),
        unitAmountCents: Math.round(Number(fd.get('priceDollars') || 97) * 100),
        billingInterval: String(fd.get('billingInterval') || 'one_time'),
      }),
    });
    e.target.reset();
    deps.showToast('Product & price created');
    await refreshFunnelsSuite();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCreateCoupon(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/coupons', {
      method: 'POST',
      body: JSON.stringify({
        code: String(fd.get('code') || '').trim(),
        discountType: 'percent',
        percentOff: Number(fd.get('percentOff') || 20),
      }),
    });
    e.target.reset();
    deps.showToast('Coupon created');
    await refreshFunnelsSuite();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCreateExperiment(e) {
  e.preventDefault();
  if (!state.activeFunnelId) return;
  const fd = new FormData(e.target);
  try {
    await api('/api/ab-experiments', {
      method: 'POST',
      body: JSON.stringify({
        funnelId: state.activeFunnelId,
        funnelStepId: String(fd.get('funnelStepId') || ''),
        name: String(fd.get('name') || '').trim(),
        variantBHeadline: String(fd.get('variantBHeadline') || '').trim() || undefined,
      }),
    });
    e.target.reset();
    deps.showToast('A/B split test started (50/50)');
    await refreshFunnelsSuite();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}
