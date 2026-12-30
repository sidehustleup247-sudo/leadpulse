let platCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

async function pApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export async function refreshPlatformModal() {
  const box = document.getElementById('platform-modal-body');
  if (!box) return;
  if (!platCtx.store?.session) {
    box.innerHTML = `<div class="status-banner warn">Sign in to manage Snapshots, SaaS Rebilling, GDPR/DPDP Exports, Audit Logs &amp; DLQ.</div>`;
    return;
  }
  try {
    const esc = platCtx.escapeHtml;
    const [ov, dlq] = await Promise.all([
      pApi('/api/platform/overview'),
      pApi('/api/platform/webhooks/dlq'),
    ]);
    box.innerHTML = `
      <div class="muted" style="font-size:0.78rem;margin-bottom:10px;">
        Sentry: <strong>${ov.observability?.sentryConfigured ? 'Configured' : 'Unset'}</strong> ·
        OpenTelemetry: <strong>${ov.observability?.otelConfigured ? 'Configured' : 'Unset'}</strong>
      </div>
      <div class="grid-2" style="gap:12px;">
        <div class="card" style="padding:12px;">
          <strong>Sub-Account Snapshots (${(ov.snaps || []).length})</strong>
          <div class="row-inline" style="margin-top:8px;gap:6px;">
            <button type="button" class="btn btn-primary btn-sm" id="plat-export-snap">Export Blueprint</button>
          </div>
          <div class="muted" style="font-size:0.74rem;margin-top:6px;">
            ${(ov.snaps || []).map((s) => `<div>${esc(s.name)} (${esc(s.niche)}) · <code>${esc(s.sha256Hash.slice(0, 10))}…</code></div>`).join('') || 'No snapshots yet.'}
          </div>
        </div>
        <div class="card" style="padding:12px;">
          <strong>SaaS Plans &amp; Rebilling (${(ov.plans || []).length})</strong>
          <div class="row-inline" style="margin-top:8px;gap:6px;">
            <button type="button" class="btn btn-secondary btn-sm" id="plat-seed-plans">Seed $97/$297/$497</button>
          </div>
          <div class="muted" style="font-size:0.74rem;margin-top:6px;">
            ${(ov.plans || []).map((p) => `<div>${esc(p.name)} — $${(p.monthlyPriceCents / 100).toFixed(0)}/mo</div>`).join('') || 'No plans seeded.'}
          </div>
        </div>
        <div class="card" style="padding:12px;">
          <strong>GDPR / CCPA / DPDP Privacy</strong>
          <div class="row-inline" style="margin-top:8px;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-sm" id="plat-gdpr-export">Export ZIP</button>
            <a class="btn btn-secondary btn-sm" href="/api/platform/audit-logs/export?format=csv" target="_blank">Audit CSV</a>
          </div>
          <div class="muted" style="font-size:0.74rem;margin-top:6px;">
            ${(ov.exports || []).slice(0, 3).map((e) => `<div><a href="/api/platform/privacy/exports/${esc(e.id)}/zip" target="_blank">${esc(e.regulation)} ZIP (${e.byteSize}B)</a></div>`).join('') || 'No exports yet.'}
          </div>
        </div>
        <div class="card" style="padding:12px;">
          <strong>Webhook &amp; Job DLQ</strong>
          <div class="muted" style="font-size:0.76rem;margin-top:6px;">
            Failed Jobs: ${(dlq.failedJobs || []).length} · Failed Form Hooks: ${(dlq.failedFormHooks || []).length} · Failed Workflows: ${(dlq.failedWorkflows || []).length}
          </div>
        </div>
      </div>`;

    document.getElementById('plat-export-snap')?.addEventListener('click', async (e) => {
      const run = async () => {
        try {
          await pApi('/api/platform/snapshots/export', { method: 'POST', body: JSON.stringify({ name: 'Agency Blueprint', niche: 'General' }) });
          platCtx.showToast('Snapshot exported!', { type: 'success' });
          await refreshPlatformModal();
        } catch (err) { platCtx.showToast(err, { type: 'error', context: 'exporting snapshot', retry: run }); }
      };
      await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(e.currentTarget, 'Exporting...', run) : run());
    });
    document.getElementById('plat-seed-plans')?.addEventListener('click', async (e) => {
      const run = async () => {
        try {
          await pApi('/api/platform/plans/seed-defaults', { method: 'POST' });
          platCtx.showToast('Seeded $97 / $297 / $497 SaaS plans!', { type: 'success' });
          await refreshPlatformModal();
        } catch (err) { platCtx.showToast(err, { type: 'error', context: 'seeding SaaS plans', retry: run }); }
      };
      await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(e.currentTarget, 'Seeding...', run) : run());
    });
    document.getElementById('plat-gdpr-export')?.addEventListener('click', async (e) => {
      const run = async () => {
        try {
          await pApi('/api/platform/privacy/export', { method: 'POST', body: JSON.stringify({ regulation: 'DPDP' }) });
          platCtx.showToast('Privacy ZIP export ready!', { type: 'success' });
          await refreshPlatformModal();
        } catch (err) { platCtx.showToast(err, { type: 'error', context: 'generating privacy export', retry: run }); }
      };
      await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(e.currentTarget, 'Generating...', run) : run());
    });
  } catch (err) {
    box.innerHTML = `<div class="status-banner warn">${platCtx.escapeHtml(err.message)}</div>`;
  }
}

export function initPlatformUi(ctx) {
  platCtx = ctx;
  // Sidebar item #btn-open-platform-modal uses data-tab="platform" via switchTab (calls refreshPlatformModal)
  void refreshPlatformModal();
}
