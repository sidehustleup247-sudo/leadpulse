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
    const [ov, dlq, tokensRes, vapidRes] = await Promise.all([
      pApi('/api/platform/overview'),
      pApi('/api/platform/webhooks/dlq'),
      pApi('/api/mobile/push/tokens').catch(() => ({ tokens: [] })),
      fetch('/api/mobile/vapid-public-key').then((r) => r.json()).catch(() => ({ configured: false })),
    ]);
    const allTokens = tokensRes.tokens || [];
    const activeTokens = allTokens.filter((t) => t.isActive !== false);
    const inactiveTokens = allTokens.length - activeTokens.length;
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
        <div class="card" style="padding:12px;grid-column:1 / -1;">
          <strong>Mobile &amp; Push Notifications (FCM v1 · APNs HTTP/2 · VAPID Web Push)</strong>
          <div class="muted" style="font-size:0.76rem;margin-top:4px;">
            VAPID: <strong>${vapidRes?.configured ? 'Configured' : 'Unset'}</strong> ·
            Active tokens: <strong>${activeTokens.length}</strong>${inactiveTokens > 0 ? ` · Deactivated: <strong>${inactiveTokens}</strong>` : ''}
          </div>
          <div class="row-inline" style="margin-top:8px;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-secondary btn-sm" id="plat-enable-web-push">Enable Browser Push</button>
            <button type="button" class="btn btn-primary btn-sm" id="plat-send-test-push">Send Test Push</button>
          </div>
          <div id="plat-push-status" class="muted" style="font-size:0.76rem;margin-top:8px;"></div>
        </div>
      </div>`;

    document.getElementById('plat-enable-web-push')?.addEventListener('click', async (e) => {
      const statusEl = document.getElementById('plat-push-status');
      const run = async () => {
        if (!window.__lpWebPush) {
          if (statusEl) statusEl.textContent = 'Web Push helper is not loaded.';
          return;
        }
        const res = await window.__lpWebPush.subscribeBrowserPush();
        if (!res.ok) {
          if (statusEl) statusEl.innerHTML = `<span style="color:var(--danger-text);">${esc(res.error)}</span>`;
          platCtx.showToast(res.error, { type: 'error' });
          return;
        }
        if (statusEl) statusEl.innerHTML = `<span style="color:var(--success-text);">Browser push subscription registered.</span>`;
        platCtx.showToast('Browser push enabled!', { type: 'success' });
        await refreshPlatformModal();
      };
      await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(e.currentTarget, 'Enabling...', run) : run());
    });

    document.getElementById('plat-send-test-push')?.addEventListener('click', async (e) => {
      const statusEl = document.getElementById('plat-push-status');
      const run = async () => {
        try {
          const r = await pApi('/api/mobile/push/test', {
            method: 'POST',
            body: JSON.stringify({
              eventType: 'message.received',
              payload: { preview: 'Test push notification from LeadPulse Settings.' },
            }),
          });
          const summary = `Targeted: ${r.targeted} · Delivered: ${r.delivered} · Failed: ${r.failed ?? 0} · Deactivated: ${r.deactivated ?? 0}`;
          const errs = Array.isArray(r.errors) && r.errors.length ? `<div role="alert" style="color:var(--danger-text);margin-top:4px;">${r.errors.map(esc).join('<br/>')}</div>` : '';
          if (statusEl) {
            const color = r.delivered > 0 ? 'var(--success-text)' : r.targeted === 0 ? 'var(--warning-text)' : 'var(--danger-text)';
            statusEl.innerHTML = `<span style="color:${color};font-weight:600;">${esc(summary)}</span>${errs}`;
          }
          platCtx.showToast(
            r.delivered > 0 ? `Delivered ${r.delivered} of ${r.targeted} test push notifications.` : r.targeted === 0 ? 'No active push tokens registered for this workspace.' : `Push failed (${r.failed ?? 0} failed, ${r.deactivated ?? 0} deactivated).`,
            { type: r.delivered > 0 ? 'success' : 'warning' }
          );
        } catch (err) {
          if (statusEl) statusEl.innerHTML = `<span style="color:var(--danger-text);">${esc(err.message)}</span>`;
          platCtx.showToast(err, { type: 'error', context: 'sending test push' });
        }
      };
      await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(e.currentTarget, 'Sending...', run) : run());
    });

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
