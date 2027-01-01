// Step 7 of 14: Instant Lead Ads Sync, Custom Audience Sync & Basic Ad Manager UI
// Explicit budget confirmation before publishing live (never auto-spends silently!).

let laCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const laState = {
  accounts: [],
  mappings: [],
  campaigns: [],
  leadEvents: [],
  segments: [],
  pipelines: [],
  stages: [],
};

async function laApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function fmtCents(c) {
  return `$${(Number(c || 0) / 100).toFixed(2)}`;
}

export async function refreshLeadAdsPanel() {
  if (!laCtx.store?.session) return;
  try {
    const data = await laApi('/api/ads/overview');
    Object.assign(laState, data);
    renderLeadAdsPanel();
  } catch (err) {
    laCtx.showToast(err, { type: 'error', context: 'loading Ad Manager' });
  }
}

function renderLeadAdsPanel() {
  const esc = laCtx.escapeHtml;
  const metaWh = document.getElementById('la-meta-webhook-url');
  if (metaWh) metaWh.textContent = `${location.origin}/api/webhooks/meta-leads`;
  const googleWh = document.getElementById('la-google-webhook-url');
  if (googleWh) googleWh.textContent = `${location.origin}/api/webhooks/google-leads`;

  // Populate account dropdowns
  const acctOpts =
    '<option value="">Select ad account...</option>' +
    laState.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.accountName)} (${esc(a.provider)})</option>`).join('');
  ['la-map-account', 'la-camp-account', 'la-aud-account'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = acctOpts;
  });

  const plSel = document.getElementById('la-map-pipeline');
  if (plSel) {
    plSel.innerHTML =
      '<option value="">Default pipeline</option>' +
      laState.pipelines.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  }
  const stSel = document.getElementById('la-map-stage');
  if (stSel) {
    stSel.innerHTML =
      '<option value="">First stage</option>' +
      laState.stages.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  }
  const segSel = document.getElementById('la-aud-segment');
  if (segSel) {
    segSel.innerHTML =
      '<option value="">Select Smart List segment...</option>' +
      laState.segments.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  }

  // Accounts list
  const acctList = document.getElementById('la-accounts-list');
  if (acctList) {
    acctList.innerHTML = laState.accounts.length
      ? laState.accounts
          .map(
            (a) => `<div class="row-inline" style="justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:0.78rem;flex-wrap:wrap;gap:6px;">
              <div><strong>${esc(a.accountName)}</strong> <span class="muted">(${esc(a.provider)} · ${esc(a.externalAccountId)})</span></div>
              <span class="pill ${a.status === 'connected' ? 'pill-green' : 'pill-amber'}">${esc(a.status)}</span>
            </div>`
          )
          .join('')
      : (window.__lpEmptyState
          ? window.__lpEmptyState({
              title: 'No ad accounts connected',
              body: 'Connect Meta or Google Lead Ads above to sync new leads into your CRM within seconds.',
            })
          : '<div class="muted" style="font-size:0.78rem;">No Meta/Google Lead Ad accounts connected yet.</div>');
  }

  // Mappings list
  const mapList = document.getElementById('la-mappings-list');
  if (mapList) {
    mapList.innerHTML = laState.mappings.length
      ? laState.mappings
          .map(
            (m) => `<div class="row-inline" style="justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:0.78rem;flex-wrap:wrap;gap:6px;">
              <div><strong>${esc(m.name)}</strong> <span class="muted">${esc(m.provider)} form <code>${esc(m.externalFormId)}</code> · tags: ${(m.tagsJson || []).map(esc).join(', ') || 'none'}</span></div>
              <button type="button" class="btn btn-secondary btn-sm" data-del-la-map="${esc(m.id)}">Remove</button>
            </div>`
          )
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No form mappings yet.</div>';
    mapList.querySelectorAll('[data-del-la-map]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await laApi(`/api/ads/mappings/${btn.dataset.delLaMap}`, { method: 'DELETE' });
          laCtx.showToast('Form mapping removed');
          await refreshLeadAdsPanel();
        } catch (err) {
          laCtx.showToast(err, { type: 'error' });
        }
      })
    );
  }

  // Campaigns table (with explicit Publish confirmation!)
  const campBody = document.getElementById('la-campaigns-tbody');
  if (campBody) {
    campBody.innerHTML = laState.campaigns.length
      ? laState.campaigns
          .map((c) => {
            const m = c.metricsSnapshotJson || {};
            const stCls = c.status === 'active' ? 'pill-green' : c.status === 'paused' ? 'pill-amber' : 'pill-slate';
            const actions =
              c.status === 'draft'
                ? `<button type="button" class="btn btn-primary btn-sm" data-pub-camp="${esc(c.id)}" data-pub-budget="${Number(c.dailyBudgetCents || 0)}" data-pub-name="${esc(c.name)}">Confirm &amp; Publish</button>`
                : c.status === 'active'
                ? `<button type="button" class="btn btn-secondary btn-sm" data-toggle-camp="${esc(c.id)}" data-next-status="paused">Pause</button>`
                : `<button type="button" class="btn btn-secondary btn-sm" data-toggle-camp="${esc(c.id)}" data-next-status="active">Resume</button>`;
            return `<tr>
              <td><strong>${esc(c.name)}</strong><div class="muted" style="font-size:0.72rem;">${esc(c.provider)} · ${esc(c.objective)}</div></td>
              <td><span class="pill ${stCls}">${esc(c.status)}</span></td>
              <td style="font-variant-numeric:tabular-nums;">${fmtCents(c.dailyBudgetCents)}/day</td>
              <td style="font-variant-numeric:tabular-nums;">${fmtCents(m.spendCents || 0)}</td>
              <td style="font-variant-numeric:tabular-nums;">${m.cplCents == null ? '—' : fmtCents(m.cplCents)}</td>
              <td style="font-variant-numeric:tabular-nums;">${m.roas == null ? '—' : `${m.roas}x`}</td>
              <td>${actions}</td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="7" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No campaigns yet',
                body: 'Draft campaigns never spend money until you explicitly confirm and publish.',
              })
            : 'No campaigns yet.'
        }</td></tr>`;

    campBody.querySelectorAll('[data-pub-camp]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const cents = Number(btn.dataset.pubBudget || 0);
        const label = btn.dataset.pubName || 'this campaign';
        const ok = window.confirm(
          `Publish "${label}" LIVE with a daily spend budget of ${fmtCents(cents)}/day?\n\nLeadPulse never auto-spends silently. Click OK to confirm this budget.`
        );
        if (!ok) return;
        try {
          await laApi(`/api/ads/campaigns/${btn.dataset.pubCamp}/publish`, {
            method: 'POST',
            body: JSON.stringify({ confirmBudget: true, confirmedDailyBudgetCents: cents }),
          });
          laCtx.showToast('Campaign published live!');
          await refreshLeadAdsPanel();
        } catch (err) {
          laCtx.showToast(err, { type: 'error' });
        }
      })
    );

    campBody.querySelectorAll('[data-toggle-camp]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await laApi(`/api/ads/campaigns/${btn.dataset.toggleCamp}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status: btn.dataset.nextStatus }),
          });
          laCtx.showToast(`Campaign ${btn.dataset.nextStatus}!`);
          await refreshLeadAdsPanel();
        } catch (err) {
          laCtx.showToast(err, { type: 'error' });
        }
      })
    );
  }

  // Recent lead events
  const evList = document.getElementById('la-lead-events-list');
  if (evList) {
    evList.innerHTML = laState.leadEvents.length
      ? laState.leadEvents
          .slice(0, 10)
          .map(
            (ev) => `<div class="muted" style="font-size:0.74rem;padding:4px 0;border-bottom:1px solid var(--border);">
              <strong>${esc(ev.provider)}</strong> · lead <code>${esc(ev.externalLeadId)}</code> · form <code>${esc(ev.externalFormId || '—')}</code> · ${new Date(ev.createdAt).toLocaleString()}
            </div>`
          )
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No instant Lead Ad events received yet.</div>';
  }
}

export function initLeadAdsUi(ctx) {
  laCtx = ctx;

  document.getElementById('la-account-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await laApi('/api/ads/accounts', {
        method: 'POST',
        body: JSON.stringify({
          provider: f.provider.value,
          accountName: f.accountName.value.trim(),
          externalAccountId: f.externalAccountId.value.trim(),
          accessToken: f.accessToken.value.trim() || undefined,
          appSecret: f.appSecret.value.trim() || undefined,
          googleWebhookKey: f.googleWebhookKey.value.trim() || undefined,
        }),
      });
      f.reset();
      laCtx.showToast('Ad account saved (tokens encrypted).');
      await refreshLeadAdsPanel();
    } catch (err) {
      laCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('la-mapping-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const tags = String(f.tags.value || '').split(',').map((s) => s.trim()).filter(Boolean);
    try {
      await laApi('/api/ads/mappings', {
        method: 'POST',
        body: JSON.stringify({
          adAccountId: f.adAccountId.value || null,
          provider: f.provider.value,
          externalFormId: f.externalFormId.value.trim(),
          name: f.name.value.trim() || 'Lead Ad Mapping',
          pipelineId: f.pipelineId.value || null,
          stageId: f.stageId.value || null,
          tags,
        }),
      });
      f.reset();
      laCtx.showToast('Lead Ad form mapping saved!');
      await refreshLeadAdsPanel();
    } catch (err) {
      laCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('la-campaign-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await laApi('/api/ads/campaigns', {
        method: 'POST',
        body: JSON.stringify({
          adAccountId: f.adAccountId.value || null,
          provider: f.provider.value,
          name: f.name.value.trim(),
          objective: f.objective.value,
          dailyBudgetCents: Math.max(100, Math.round(Number(f.dailyBudgetDollars.value || 20) * 100)),
        }),
      });
      f.reset();
      laCtx.showToast('Draft campaign created (0 spend until confirmed & published).');
      await refreshLeadAdsPanel();
    } catch (err) {
      laCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('la-audience-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const out = document.getElementById('la-audience-result');
    try {
      const r = await laApi('/api/ads/audiences/sync', {
        method: 'POST',
        body: JSON.stringify({
          adAccountId: f.adAccountId.value,
          segmentId: f.segmentId.value,
          externalAudienceId: f.externalAudienceId.value.trim(),
        }),
      });
      if (out) {
        out.textContent = `Synced ${r.exportedCount} hashed contacts (${r.hashedEmailCount} emails, ${r.hashedPhoneCount} phones). Excluded ${r.skippedDndCount} DND/opt-out contacts.`;
        out.className = 'status-banner ok';
        out.classList.remove('hidden');
      }
      laCtx.showToast('Custom Audience SHA-256 sync complete!');
    } catch (err) {
      laCtx.showToast(err, { type: 'error' });
    }
  });
}
