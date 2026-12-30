let lmsCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const lmsState = {
  videoProvider: 'mux',
  videoProviderConfigured: false,
  playbackTtlSeconds: 300,
  products: [],
  offers: [],
  enrollments: [],
  certificates: [],
  refreshSeq: 0,
};

async function lApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function renderCoursesView() {
  const esc = lmsCtx.escapeHtml;
  const authNote = document.getElementById('courses-auth-notice');
  const body = document.getElementById('courses-workspace-content');
  if (!authNote || !body) return;

  if (!lmsCtx.store?.session) {
    authNote.classList.remove('hidden');
    body.classList.add('hidden');
    return;
  }
  authNote.classList.add('hidden');
  body.classList.remove('hidden');

  const pill = document.getElementById('lms-video-status-pill');
  if (pill) {
    pill.textContent = lmsState.videoProviderConfigured
      ? `Video: ${lmsState.videoProvider} (signed TTL ${lmsState.playbackTtlSeconds}s)`
      : `Video (${lmsState.videoProvider}): Set API Keys (HMAC signed gate active)`;
    pill.className = lmsState.videoProviderConfigured ? 'pill pill-green' : 'pill pill-amber';
  }

  // Dropdown sync
  const prodSelects = document.querySelectorAll('.lms-product-select');
  const optsHtml = lmsState.products.length
    ? lmsState.products.map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join('')
    : `<option value="">Create a product first</option>`;
  prodSelects.forEach((sel) => {
    const prev = sel.value;
    sel.innerHTML = optsHtml;
    if (prev) sel.value = prev;
  });

  // Products & Modules outline
  const pList = document.getElementById('lms-products-list');
  if (pList) {
    pList.innerHTML = lmsState.products.length
      ? lmsState.products
          .map(
            (p) => `
          <div class="card" style="padding:14px;margin-bottom:10px;background:var(--surface-muted);">
            <div class="row-inline" style="justify-content:space-between;">
              <div>
                <strong>${esc(p.title)}</strong>
                <span class="pill pill-blue" style="margin-left:6px;">${esc(p.productType)}</span>
              </div>
              <span class="muted" style="font-size:0.75rem;">${(p.modules || []).length} module(s)</span>
            </div>
            ${(p.modules || [])
              .map(
                (m) => `
              <div style="margin-top:8px;padding:8px 10px;background:var(--surface);border:1px solid var(--border);border-radius:8px;">
                <div style="font-weight:600;font-size:0.84rem;">${esc(m.title)} <span class="muted" style="font-weight:400;">(${esc(m.dripMode)}${m.dripDays ? ` +${m.dripDays}d` : ''})</span></div>
                ${(m.lessons || [])
                  .map(
                    (l) =>
                      `<div class="muted" style="font-size:0.76rem;margin-top:3px;">• ${esc(l.title)} [${esc(l.lessonType)}]${l.videoPlaybackId ? ' 🔒 signed video' : ''}${l.quiz ? ' · Quiz attached' : ''}</div>`
                  )
                  .join('')}
              </div>`
              )
              .join('')}
          </div>`
          )
          .join('')
      : window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No courses yet',
            body: 'Create your first course or digital product, then attach modules, lessons, and offers.',
          })
        : `<div class="muted">No courses or digital products yet.</div>`;
  }

  // Offers list
  const oBody = document.getElementById('lms-offers-tbody');
  if (oBody) {
    oBody.innerHTML = lmsState.offers.length
      ? lmsState.offers
          .map(
            (o) => `
          <tr>
            <td><strong>${esc(o.title)}</strong><div class="muted" style="font-size:0.72rem;">${(o.lmsProductIds || []).length} bundled course(s)</div></td>
            <td><span class="pill pill-blue">${esc(o.billingType)}</span></td>
            <td>$${(o.priceCents / 100).toFixed(2)} ${esc(o.currency)}</td>
            <td>
              <button type="button" class="btn btn-secondary btn-sm" data-grant-offer="${esc(o.id)}">Grant Email</button>
            </td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="4" class="muted">No decoupled offers yet.</td></tr>`;

    oBody.querySelectorAll('[data-grant-offer]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const email = window.prompt('Student email to grant access:');
        if (!email) return;
        try {
          await lApi(`/api/lms/offers/${btn.getAttribute('data-grant-offer')}/grant`, {
            method: 'POST',
            body: JSON.stringify({ email }),
          });
          lmsCtx.showToast(`Granted offer access to ${email}!`);
          await refreshCoursesView();
        } catch (err) {
          lmsCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }

  // Certificates & Enrollments count
  const statsEl = document.getElementById('lms-stats-line');
  if (statsEl) {
    const activeEnr = lmsState.enrollments.filter((e) => e.status === 'active').length;
    statsEl.textContent = `${lmsState.products.length} products · ${lmsState.offers.length} offers · ${activeEnr} active enrollments · ${lmsState.certificates.length} certificates issued`;
  }
}

export async function refreshCoursesView() {
  if (!lmsCtx.store?.session) {
    lmsState.products = [];
    lmsState.offers = [];
    renderCoursesView();
    return;
  }
  const seq = ++lmsState.refreshSeq;
  const prodBox = document.getElementById('lms-products-list');
  if (prodBox && !lmsState.products.length && window.__lpFeedback) {
    prodBox.innerHTML = window.__lpFeedback.skeletonHtml('cards', 3);
  }
  try {
    const data = await lApi('/api/lms/overview');
    if (seq !== lmsState.refreshSeq) return;
    Object.assign(lmsState, data);
    renderCoursesView();
  } catch (err) {
    if (seq === lmsState.refreshSeq) {
      lmsCtx.showToast(err, { type: 'error', context: 'loading courses', retry: () => refreshCoursesView() });
    }
  }
}

export function initCoursesModule(ctx) {
  lmsCtx = ctx;

  document.getElementById('lms-create-product-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await lApi('/api/lms/products', {
        method: 'POST',
        body: JSON.stringify({
          title: f.title.value.trim(),
          description: f.description.value.trim(),
          productType: f.productType.value,
        }),
      });
      f.reset();
      lmsCtx.showToast('Course / Product created!');
      await refreshCoursesView();
    } catch (err) {
      lmsCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('lms-create-module-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const pid = f.productId.value;
    if (!pid) return;
    try {
      const mRes = await lApi(`/api/lms/products/${pid}/modules`, {
        method: 'POST',
        body: JSON.stringify({
          title: f.title.value.trim(),
          dripMode: f.dripMode.value,
          dripDays: Number(f.dripDays.value || 0),
        }),
      });
      if (f.firstLessonTitle.value.trim()) {
        await lApi(`/api/lms/products/${pid}/lessons`, {
          method: 'POST',
          body: JSON.stringify({
            moduleId: mRes.module.id,
            title: f.firstLessonTitle.value.trim(),
            lessonType: f.lessonType.value,
            contentText: f.contentText.value.trim(),
            videoPlaybackId: f.videoPlaybackId.value.trim() || null,
            videoProvider: f.videoPlaybackId.value.trim() ? lmsState.videoProvider : null,
          }),
        });
      }
      f.reset();
      lmsCtx.showToast('Module & lesson added!');
      await refreshCoursesView();
    } catch (err) {
      lmsCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('lms-create-offer-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const pid = f.productId.value;
    if (!pid) { lmsCtx.showToast('Create a course first.'); return; }
    try {
      await lApi('/api/lms/offers', {
        method: 'POST',
        body: JSON.stringify({
          title: f.title.value.trim(),
          billingType: f.billingType.value,
          priceCents: Math.round(Number(f.priceDollars.value || 0) * 100),
          billingInterval: f.billingType.value === 'subscription' ? 'month' : null,
          installmentCount: f.billingType.value === 'payment_plan' ? Number(f.installments.value || 3) : 1,
          lmsProductIds: [pid],
          crossSellHeadline: f.crossSellHeadline.value.trim(),
        }),
      });
      f.reset();
      lmsCtx.showToast('Decoupled Offer created & linked to Step 4 Stripe product!');
      await refreshCoursesView();
    } catch (err) {
      lmsCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-courses-refresh')?.addEventListener('click', () => {
    void refreshCoursesView();
  });

  renderCoursesView();
}
