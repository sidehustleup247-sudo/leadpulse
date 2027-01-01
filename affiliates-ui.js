// Step 10 of 14: Native Affiliate & Referral Manager Admin UI
const affState = { programs: [], affiliates: [], commissions: [], payouts: [] };
let deps = { store: null, escapeHtml: (s) => String(s ?? ''), showToast: () => {} };
const esc = (s) => deps.escapeHtml(s);
const fmt = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;

async function api(url, opts = {}) {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store', headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, ...opts });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

export function initAffiliatesModule(providedDeps) {
  deps = { ...deps, ...providedDeps };
  document.getElementById('btn-aff-refresh')?.addEventListener('click', () => void refreshAffiliatesView());
  document.getElementById('aff-program-form')?.addEventListener('submit', (e) => void handleCreateProgram(e));
  document.getElementById('btn-aff-mark-paid')?.addEventListener('click', () => void handleBatchMarkPaid());
}

export async function refreshAffiliatesView() {
  const hint = document.getElementById('aff-auth-hint');
  const body = document.getElementById('aff-workspace-body');
  if (!deps.store?.session) {
    hint?.classList.remove('hidden');
    body?.classList.add('hidden');
    return;
  }
  hint?.classList.add('hidden');
  body?.classList.remove('hidden');
  try {
    const data = await api('/api/affiliates/overview');
    Object.assign(affState, data);
    renderAffiliatesView();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'loading affiliates' });
  }
}

function renderAffiliatesView() {
  const progEl = document.getElementById('aff-programs-list');
  if (progEl) {
    progEl.innerHTML = affState.programs.length
      ? affState.programs.map((p) => {
          const url = `${location.origin}/affiliates/${encodeURIComponent(p.slug)}`;
          return `<div style="padding:7px 0;border-bottom:1px solid var(--border);font-size:0.8rem;">
            <strong>${esc(p.name)}</strong> · <span class="muted">${esc(p.commissionType === 'percent' ? `${(p.commissionValue / 100).toFixed(0)}%` : fmt(p.commissionValue))} · ${p.cookieWindowDays}d ${esc(p.attributionModel)} · Tier2 ${((p.tierRulesJson?.tier2Bps || 0) / 100).toFixed(0)}%</span>
            <div class="muted" style="font-size:0.74rem;">Portal: <a href="${esc(url)}" target="_blank">${esc(url)}</a></div>
          </div>`;
        }).join('')
      : (window.__lpEmptyState
          ? window.__lpEmptyState({
              title: 'No affiliate programs yet',
              body: 'Create a program to get a shareable partner portal link and automatic commission tracking.',
            })
          : '<div class="muted" style="font-size:0.8rem;">No affiliate programs yet.</div>');
  }

  const aBody = document.getElementById('aff-partners-tbody');
  if (aBody) {
    aBody.innerHTML = affState.affiliates.length
      ? affState.affiliates.map((a) => `<tr>
          <td><strong>${esc(a.name)}</strong><div class="muted" style="font-size:0.72rem;">${esc(a.email)}</div></td>
          <td><code>${esc(a.referralCode)}</code></td>
          <td><span class="pill ${a.status === 'active' ? 'pill-green' : a.status === 'suspended' ? 'pill-red' : 'pill-amber'}">${esc(a.status)}</span></td>
          <td>${esc(a.payoutMethod)}</td>
          <td>
            ${a.status !== 'active' ? `<button type="button" class="btn btn-primary btn-sm" data-aff-st="active" data-aff-id="${esc(a.id)}">Approve</button>` : ''}
            ${a.status !== 'suspended' ? `<button type="button" class="btn btn-secondary btn-sm" data-aff-st="suspended" data-aff-id="${esc(a.id)}">Suspend</button>` : ''}
          </td>
        </tr>`).join('')
      : `<tr><td colspan="5" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No partner signups yet',
                body: 'Share your partner portal link to invite affiliates to promote your offers.',
              })
            : 'No partner signups yet.'
        }</td></tr>`;
    aBody.querySelectorAll('[data-aff-st]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/affiliates/affiliates/${btn.dataset.affId}`, { method: 'PATCH', body: JSON.stringify({ status: btn.dataset.affSt }) });
          deps.showToast(`Partner marked ${btn.dataset.affSt}.`);
          await refreshAffiliatesView();
        } catch (err) { deps.showToast(err, { type: 'error' }); }
      })
    );
  }

  const cBody = document.getElementById('aff-commissions-tbody');
  if (cBody) {
    cBody.innerHTML = affState.commissions.length
      ? affState.commissions.map((c) => `<tr>
          <td>${c.status === 'approved' ? `<input type="checkbox" class="aff-pay-cb" value="${esc(c.id)}" />` : ''}</td>
          <td style="font-size:0.74rem;"><code>${esc(c.orderId.slice(0, 14))}</code> · Tier ${c.tier}${c.isRecurring ? ' (Rec)' : ''}</td>
          <td style="font-variant-numeric:tabular-nums;">${fmt(c.amountCents)} <span class="muted">${esc(c.currency)}</span></td>
          <td><span class="pill ${c.status === 'paid' || c.status === 'approved' ? 'pill-green' : c.status === 'clawed_back' ? 'pill-red' : 'pill-amber'}">${esc(c.status)}</span></td>
          <td>
            ${c.status === 'pending' ? `<button type="button" class="btn btn-secondary btn-sm" data-comm-st="approved" data-comm-id="${esc(c.id)}">Approve</button>` : ''}
            ${['pending', 'approved'].includes(c.status) ? `<button type="button" class="btn btn-secondary btn-sm" data-comm-st="clawed_back" data-comm-id="${esc(c.id)}">Claw Back</button>` : ''}
          </td>
        </tr>`).join('')
      : `<tr><td colspan="5" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No commissions recorded yet',
                body: 'Commissions appear automatically when referred customers complete a payment.',
              })
            : 'No commissions recorded yet.'
        }</td></tr>`;
    cBody.querySelectorAll('[data-comm-st]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/affiliates/commissions/${btn.dataset.commId}`, { method: 'PATCH', body: JSON.stringify({ status: btn.dataset.commSt }) });
          deps.showToast(`Commission ${btn.dataset.commSt}.`);
          await refreshAffiliatesView();
        } catch (err) { deps.showToast(err, { type: 'error' }); }
      })
    );
  }
}

async function handleCreateProgram(e) {
  e.preventDefault();
  const f = e.currentTarget;
  const type = f.commissionType.value;
  const rawVal = Number(f.commissionVal.value || 20);
  const commissionValue = type === 'percent' ? Math.round(rawVal * 100) : Math.round(rawVal * 100);
  try {
    await api('/api/affiliates/programs', {
      method: 'POST',
      body: JSON.stringify({
        name: f.name.value.trim(),
        cookieWindowDays: Number(f.cookieWindowDays.value || 30),
        attributionModel: f.attributionModel.value,
        commissionType: type,
        commissionValue,
        tier1Bps: type === 'percent' ? commissionValue : 0,
        tier2Bps: Math.round(Number(f.tier2Pct.value || 5) * 100),
        payoutThresholdCents: Math.round(Number(f.thresholdDollars.value || 50) * 100),
        recurringEnabled: f.recurringEnabled.checked,
        autoApprove: f.autoApprove.checked,
      }),
    });
    f.reset();
    deps.showToast('Affiliate program created!');
    await refreshAffiliatesView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleBatchMarkPaid() {
  const ids = Array.from(document.querySelectorAll('.aff-pay-cb:checked')).map((el) => el.value);
  if (!ids.length) return deps.showToast('Select at least one approved commission first.', { type: 'warning' });
  try {
    const r = await api('/api/affiliates/payouts/mark-paid', { method: 'POST', body: JSON.stringify({ commissionIds: ids }) });
    deps.showToast(`Marked paid (${r.payoutsCreated} payouts recorded)!`);
    await refreshAffiliatesView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}
