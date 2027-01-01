import { initLeadAdsUi, refreshLeadAdsPanel } from './lead-ads-ui.js';

let anCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const anState = {
  overview: null,
  rollup: [],
  dragWidgetId: null,
  refreshSeq: 0,
};

async function aApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function formatMetricValue(key, s) {
  if (!s) return '0';
  if (key === 'revenueCents') return `$${(s.revenueCents / 100).toFixed(2)}`;
  if (key === 'spendCents') return `$${(s.spendCents / 100).toFixed(2)}`;
  if (key === 'roas') return s.roas == null ? '—' : `${s.roas}x`;
  return String(s[key] ?? 0);
}

function renderAnalyticsView() {
  const esc = anCtx.escapeHtml;
  const authNote = document.getElementById('analytics-auth-notice');
  const body = document.getElementById('analytics-workspace-content');
  if (!authNote || !body) return;

  if (!anCtx.store?.session) {
    authNote.classList.remove('hidden');
    body.classList.add('hidden');
    return;
  }
  authNote.classList.add('hidden');
  body.classList.remove('hidden');

  const ov = anState.overview;
  if (!ov) return;

  // Pixel snippet
  const snip = document.getElementById('an-pixel-snippet');
  if (snip) {
    snip.textContent = `<script async src="${location.origin}/lp-track.js" data-workspace-id="${ov.workspaceId}" data-endpoint="${location.origin}" data-require-consent="true"></script>`;
  }

  // Draggable Widgets Grid
  const dash = ov.dashboards?.[0];
  const grid = document.getElementById('an-widgets-grid');
  if (grid && dash) {
    grid.innerHTML = (dash.widgets || [])
      .map((w) => {
        const delta =
          w.metricKey === 'leadsCount' && ov.summary.leadsDeltaPct != null
            ? `${ov.summary.leadsDeltaPct >= 0 ? '+' : ''}${ov.summary.leadsDeltaPct}% vs prior`
            : w.metricKey === 'revenueCents' && ov.summary.revenueDeltaPct != null
            ? `${ov.summary.revenueDeltaPct >= 0 ? '+' : ''}${ov.summary.revenueDeltaPct}% vs prior`
            : '';
        return `
          <div class="stat-card" draggable="true" data-widget-id="${esc(w.id)}" data-dash-id="${esc(dash.id)}" style="cursor:grab;">
            <div class="stat-label">⋮⋮ ${esc(w.title)}</div>
            <div class="stat-value">${esc(formatMetricValue(w.metricKey, ov.summary))}</div>
            ${delta ? `<div style="font-size:var(--text-xs);color:var(--success-text);margin-top:4px;font-variant-numeric:tabular-nums;">${esc(delta)}</div>` : ''}
          </div>`;
      })
      .join('');

    grid.querySelectorAll('[data-widget-id]').forEach((el) => {
      el.addEventListener('dragstart', () => {
        anState.dragWidgetId = el.getAttribute('data-widget-id');
      });
      el.addEventListener('dragover', (e) => e.preventDefault());
      el.addEventListener('drop', async (e) => {
        e.preventDefault();
        const targetId = el.getAttribute('data-widget-id');
        if (!anState.dragWidgetId || anState.dragWidgetId === targetId) return;
        const ids = (dash.widgets || []).map((w) => w.id);
        const fromIdx = ids.indexOf(anState.dragWidgetId);
        const toIdx = ids.indexOf(targetId);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = ids.splice(fromIdx, 1);
        ids.splice(toIdx, 0, moved);
        await aApi(`/api/analytics/dashboards/${dash.id}/widgets/reorder`, {
          method: 'PATCH',
          body: JSON.stringify({ widgetIds: ids }),
        });
        anCtx.showToast('Dashboard widget layout saved.');
        await refreshAnalyticsView();
      });
    });
  }

  // Attribution Table
  const attrBody = document.getElementById('an-attribution-tbody');
  if (attrBody) {
    attrBody.innerHTML = (ov.attribution || []).length
      ? ov.attribution
          .map(
            (r) => `
          <tr>
            <td><strong>${esc(r.campaign)}</strong></td>
            <td>${esc(r.source)}</td>
            <td>$${(r.revenueCents / 100).toFixed(2)}</td>
            <td>$${(r.spendCents / 100).toFixed(2)}</td>
            <td>${r.roas == null ? '—' : `${r.roas}x`}</td>
            <td>${r.cplCents == null ? '—' : `$${(r.cplCents / 100).toFixed(2)}`}</td>
            <td>${r.cacCents == null ? '—' : `$${(r.cacCents / 100).toFixed(2)}`}</td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="7" class="muted">No attributed revenue or synced ad spend in this window yet.</td></tr>`;
  }

  // Native metrics
  const natEl = document.getElementById('an-native-metrics');
  if (natEl && ov.nativeMetrics) {
    const nm = ov.nativeMetrics;
    natEl.textContent =
      `Orders: ${nm.paidOrders} · Open Deals: ${nm.openOpportunities} · Won: ${nm.wonOpportunities} · ` +
      `Pipeline: $${(ov.summary.pipelineValueCents / 100).toFixed(2)} · Calls: ${nm.callsCount} · ` +
      `Bookings: ${nm.bookingsCount} · Reviews: ${nm.reviewsCount} (${nm.avgReviewRating}★)`;
  }

  // Connectors list (shows real sync status, last synced timestamp & persisted last_error)
  const connBox = document.getElementById('an-connections-tbody');
  if (connBox) {
    connBox.innerHTML = (ov.connections || []).length
      ? ov.connections
          .map((c) => {
            const st = String(c.status || 'connected').toLowerCase();
            const pillCls = st === 'error' ? 'pill-red' : st === 'connected' ? 'pill-green' : 'pill-amber';
            const syncedLabel = c.lastSyncedAt
              ? `Synced ${new Date(c.lastSyncedAt).toLocaleString()}`
              : 'Never synced';
            const errHtml = c.lastError
              ? `<div role="alert" style="margin-top:4px;font-size:0.74rem;line-height:1.35;color:var(--danger-text);background:var(--danger-soft);border:1px solid var(--danger);border-radius:6px;padding:4px 7px;word-break:break-word;">${esc(c.lastError)}</div>`
              : '';
            return `
          <tr>
            <td>
              <strong>${esc(c.provider)}</strong>
              <div class="muted" style="font-size:0.72rem;">${esc(c.accountName)} · ${esc(c.externalAccountId || '')}</div>
              <div class="muted" style="font-size:0.71rem;">${esc(syncedLabel)}</div>
              ${errHtml}
            </td>
            <td><span class="pill ${pillCls}">${esc(c.status)}</span></td>
            <td><button type="button" class="btn btn-secondary btn-sm" data-sync-conn="${esc(c.id)}">Sync Now</button></td>
          </tr>`;
          })
          .join('')
      : `<tr><td colspan="3" class="muted">No ad connectors linked yet.</td></tr>`;
    connBox.querySelectorAll('[data-sync-conn]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Syncing...';
        try {
          const r = await aApi(`/api/analytics/connections/${btn.getAttribute('data-sync-conn')}/sync`, { method: 'POST' });
          const note = r.tokenRefreshed ? ' (token auto-refreshed)' : '';
          anCtx.showToast(`Synced ${r.syncedRows} metric rows${note}!`, { type: 'success' });
        } catch (err) {
          anCtx.showToast(err, { type: 'error', context: 'syncing analytics connector' });
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
          await refreshAnalyticsView();
        }
      });
    });
  }

  // Schedules & Runs
  const runBody = document.getElementById('an-runs-tbody');
  if (runBody) {
    runBody.innerHTML = (ov.runs || []).length
      ? ov.runs
          .map(
            (r) => `
          <tr>
            <td><span class="pill pill-green">${esc(r.status)}</span></td>
            <td class="muted" style="font-size:0.74rem;">${esc(new Date(r.createdAt).toLocaleString())}</td>
            <td><a class="btn btn-secondary btn-sm" href="/api/analytics/runs/${esc(r.id)}/pdf" target="_blank">PDF</a></td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="3" class="muted">No generated PDF reports yet.</td></tr>`;
  }

  // Agency Rollup
  const rollBody = document.getElementById('an-rollup-tbody');
  if (rollBody) {
    rollBody.innerHTML = anState.rollup.length
      ? anState.rollup
          .map(
            (w) => `
          <tr>
            <td><strong>${esc(w.workspaceName)}</strong></td>
            <td>${w.leadsCount}</td>
            <td>$${(w.revenueCents / 100).toFixed(2)}</td>
            <td>$${(w.spendCents / 100).toFixed(2)}</td>
            <td>${w.roas == null ? '—' : `${w.roas}x`}</td>
            <td>$${(w.pipelineValueCents / 100).toFixed(2)}</td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="6" class="muted">No sibling agency workspaces.</td></tr>`;
  }
}

export async function refreshAnalyticsView() {
  if (!anCtx.store?.session) {
    anState.overview = null;
    renderAnalyticsView();
    return;
  }
  const days = document.getElementById('an-days-select')?.value || '30';
  const model = document.getElementById('an-model-select')?.value || 'position_based';
  const seq = ++anState.refreshSeq;
  const grid = document.getElementById('an-widgets-grid');
  if (grid && !anState.overview && window.__lpFeedback) {
    grid.innerHTML = window.__lpFeedback.skeletonHtml('cards', 4);
  }
  try {
    const [ov, roll] = await Promise.all([
      aApi(`/api/analytics/overview?days=${encodeURIComponent(days)}&model=${encodeURIComponent(model)}`),
      aApi('/api/analytics/agency-rollup'),
    ]);
    if (seq !== anState.refreshSeq) return;
    anState.overview = ov;
    anState.rollup = roll.workspaces || [];
    renderAnalyticsView();
    void refreshLeadAdsPanel();
  } catch (err) {
    if (seq === anState.refreshSeq) {
      anCtx.showToast(err, { type: 'error', context: 'loading analytics', retry: () => refreshAnalyticsView() });
    }
  }
}

export function initAnalyticsModule(ctx) {
  anCtx = ctx;

  document.getElementById('an-days-select')?.addEventListener('change', () => void refreshAnalyticsView());
  document.getElementById('an-model-select')?.addEventListener('change', () => void refreshAnalyticsView());
  document.getElementById('btn-analytics-refresh')?.addEventListener('click', () => void refreshAnalyticsView());

  document.getElementById('an-conn-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await aApi('/api/analytics/connections', {
        method: 'POST',
        body: JSON.stringify({
          provider: f.provider.value,
          accountName: f.accountName.value.trim(),
          externalAccountId: f.externalAccountId.value.trim(),
          accessToken: f.accessToken.value.trim() || undefined,
          refreshToken: f.refreshToken?.value.trim() || undefined,
        }),
      });
      f.reset();
      anCtx.showToast('Connector saved with encrypted token.');
      await refreshAnalyticsView();
    } catch (err) {
      anCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('an-share-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const dashId = anState.overview?.dashboards?.[0]?.id;
    if (!dashId) return;
    try {
      const r = await aApi(`/api/analytics/dashboards/${dashId}/share`, {
        method: 'POST',
        body: JSON.stringify({ password: e.currentTarget.password.value }),
      });
      const out = document.getElementById('an-share-out');
      if (out) {
        out.innerHTML = `Share URL: <a href="${anCtx.escapeHtml(r.shareUrl)}" target="_blank">${anCtx.escapeHtml(location.origin + r.shareUrl)}</a>`;
        out.classList.remove('hidden');
      }
      e.currentTarget.reset();
    } catch (err) {
      anCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('an-pdf-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      const sched = await aApi('/api/analytics/schedules', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim() || 'Executive Summary',
          cadence: f.cadence.value,
          recipients: f.recipient.value.trim() ? [f.recipient.value.trim()] : [],
        }),
      });
      await aApi(`/api/analytics/schedules/${sched.schedule.id}/run`, { method: 'POST' });
      f.reset();
      anCtx.showToast('White-label executive PDF report generated!');
      await refreshAnalyticsView();
    } catch (err) {
      anCtx.showToast(err, { type: 'error' });
    }
  });

  initLeadAdsUi(ctx);
  renderAnalyticsView();
}
