let revCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const revState = {
  stats: { totalReviews: 0, avgRating: 0, negativeAlerts: 0 },
  connections: [],
  reviews: [],
  requests: [],
  widgets: [],
  templates: [],
  activePane: 'inbox',
};

async function rApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function switchRevPane(pane) {
  revState.activePane = pane;
  document.querySelectorAll('.rev-subtab').forEach((b) => b.classList.toggle('active', b.dataset.rpane === pane));
  document.querySelectorAll('.rev-subpane').forEach((p) => p.classList.toggle('hidden', p.id !== `rev-pane-${pane}`));
}

function renderReviewsModal() {
  const esc = revCtx.escapeHtml;
  const statsEl = document.getElementById('rev-stats-pill');
  if (statsEl) {
    statsEl.textContent = `${revState.stats.totalReviews} reviews · ★ ${revState.stats.avgRating || '—'}${
      revState.stats.negativeAlerts > 0 ? ` · ${revState.stats.negativeAlerts} alert(s)` : ''
    }`;
  }

  // Reviews inbox
  const listEl = document.getElementById('rev-list');
  if (listEl) {
    listEl.innerHTML = revState.reviews.length
      ? revState.reviews
          .map((r) => {
            const stars = '★'.repeat(r.rating) + '☆'.repeat(Math.max(0, 5 - r.rating));
            return `
              <div class="question-editor-box" style="margin-bottom:8px;">
                <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;">
                  <strong>${esc(r.reviewerName)} <span style="color:#f59e0b;">${stars}</span></strong>
                  <div class="row-inline" style="gap:4px;">
                    ${r.isNegativeAlert ? '<span class="pill pill-amber">≤3★ Alert</span>' : ''}
                    <span class="pill pill-blue">${esc(r.platform)}</span>
                    <span class="pill ${r.replyStatus === 'published' ? 'pill-green' : 'pill-amber'}">${esc(r.replyStatus)}</span>
                  </div>
                </div>
                <p style="margin:6px 0;font-size:0.84rem;">${esc(r.comment || '(No text)')}</p>
                ${
                  r.replyText
                    ? `<div class="muted" style="font-size:0.78rem;background:var(--surface-muted);padding:6px 8px;border-radius:6px;"><strong>Reply:</strong> ${esc(r.replyText)}</div>`
                    : `<div class="row-inline" style="gap:6px;margin-top:6px;">
                        <input type="text" data-reply-input="${esc(r.id)}" value="${esc(r.aiDraftReply || '')}" placeholder="Write or AI-draft a reply..." style="flex:1;padding:6px 8px;font-size:0.8rem;" />
                        <button type="button" class="btn btn-secondary btn-sm" data-draft-rev="${esc(r.id)}">AI Draft</button>
                        <button type="button" class="btn btn-primary btn-sm" data-publish-rev="${esc(r.id)}">Publish</button>
                      </div>`
                }
              </div>`;
          })
          .join('')
      : `<div class="muted" style="font-size:0.82rem;">No reviews synced yet. Connect Google/Meta or add a direct review link.</div>`;

    listEl.querySelectorAll('[data-draft-rev]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await rApi(`/api/reviews/${btn.getAttribute('data-draft-rev')}/draft-reply`, { method: 'POST' });
          revCtx.showToast('AI draft reply generated for approval!');
          await refreshReviewsModal();
        } catch (err) {
          revCtx.showToast(err, { type: 'error' });
        }
      });
    });

    listEl.querySelectorAll('[data-publish-rev]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-publish-rev');
        const input = listEl.querySelector(`[data-reply-input="${id}"]`);
        const replyText = input?.value?.trim() || '';
        if (!replyText) {
          revCtx.showToast('Enter or draft a reply first.');
          return;
        }
        try {
          await rApi(`/api/reviews/${id}/reply`, {
            method: 'POST',
            body: JSON.stringify({ replyText }),
          });
          revCtx.showToast('Review reply published!');
          await refreshReviewsModal();
        } catch (err) {
          revCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }

  // Connections dropdown & list
  const connSel = document.getElementById('rev-req-conn-select');
  if (connSel) {
    connSel.innerHTML =
      `<option value="">Default connection</option>` +
      revState.connections
        .map((c) => `<option value="${esc(c.id)}">${esc(c.accountName)} (${esc(c.platform)})</option>`)
        .join('');
  }
  const connList = document.getElementById('rev-connections-list');
  if (connList) {
    connList.innerHTML = revState.connections.length
      ? revState.connections
          .map(
            (c) => `
            <div class="question-editor-box" style="margin-bottom:6px;">
              <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;gap:6px;">
                <span><strong>${esc(c.accountName)}</strong> <span class="pill pill-blue">${esc(c.platform)}</span> ${c.autoReply5Star ? '<span class="pill pill-green">5★ Auto-Reply</span>' : ''}</span>
                <div class="row-inline" style="gap:6px;">
                  <a class="btn btn-secondary btn-sm" href="/r/qr/${esc(c.id)}" target="_blank" rel="noopener">Printable QR ↗</a>
                  ${(c.platform === 'google' || c.platform === 'meta') ? `<button type="button" class="btn btn-secondary btn-sm" data-sync-conn="${esc(c.id)}">Sync</button>` : ''}
                </div>
              </div>
              <div class="muted" style="font-size:0.75rem;margin-top:4px;">${esc(c.reviewUrl || 'No public review link yet')}</div>
            </div>`
          )
          .join('')
      : `<div class="muted" style="font-size:0.82rem;">No review connections added yet.</div>`;

    connList.querySelectorAll('[data-sync-conn]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const data = await rApi(`/api/reviews/connections/${btn.getAttribute('data-sync-conn')}/sync`, { method: 'POST' });
          revCtx.showToast(`Synced ${data.result?.insertedCount ?? 0} new review(s)!`);
          await refreshReviewsModal();
        } catch (err) {
          revCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }

  // Review requests history
  const reqEl = document.getElementById('rev-requests-list');
  if (reqEl) {
    reqEl.innerHTML = revState.requests.length
      ? revState.requests
          .map(
            (q) => `
            <div class="row-inline" style="justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:0.8rem;">
              <span><strong>${esc(q.recipient || 'Direct Link')}</strong> (${esc(q.channel)})</span>
              <span>
                <span class="pill ${q.status === 'clicked' ? 'pill-green' : q.status === 'private_feedback' ? 'pill-amber' : 'pill-blue'}">${esc(q.status)}</span>
                ${q.privateFeedbackRating ? ` ★${esc(q.privateFeedbackRating)}: ${esc(q.privateFeedbackText || '')}` : ''}
              </span>
            </div>`
          )
          .join('')
      : `<div class="muted" style="font-size:0.8rem;">No review requests sent yet.</div>`;
  }

  // Widgets & Templates
  const wEl = document.getElementById('rev-widgets-list');
  if (wEl) {
    wEl.innerHTML = revState.widgets.length
      ? revState.widgets
          .map((w) => {
            const snippet = `<script src="${window.location.origin}/review-widget.js" data-widget-key="${w.widgetKey}"></script>`;
            return `<div class="question-editor-box" style="margin-bottom:6px;">
              <strong>${esc(w.name)}</strong> (${esc(w.theme)}, ${esc(w.minRating)}★+)
              <input type="text" readonly value="${esc(snippet)}" style="font-family:monospace;font-size:0.72rem;padding:4px 6px;margin-top:4px;" />
            </div>`;
          })
          .join('')
      : `<div class="muted" style="font-size:0.8rem;">No review carousel widgets yet.</div>`;
  }
  const tEl = document.getElementById('rev-templates-list');
  if (tEl) {
    tEl.innerHTML = revState.templates.length
      ? revState.templates
          .map(
            (t) => `<div style="padding:5px 0;border-bottom:1px solid var(--border);font-size:0.8rem;">
              <strong>${esc(t.title)}</strong> <span class="pill pill-blue">${esc(t.ratingScope)}</span>
              <div class="muted">${esc(t.body)}</div>
            </div>`
          )
          .join('')
      : `<div class="muted" style="font-size:0.8rem;">No saved reply templates yet.</div>`;
  }
}

export async function refreshReviewsModal() {
  const authNote = document.getElementById('reviews-auth-notice');
  const content = document.getElementById('reviews-workspace-content');
  if (!revCtx.store?.session) {
    authNote?.classList.remove('hidden');
    content?.classList.add('hidden');
    renderReviewsModal();
    return;
  }
  authNote?.classList.add('hidden');
  content?.classList.remove('hidden');
  try {
    const plat = document.getElementById('rev-filter-platform')?.value || '';
    const rStat = document.getElementById('rev-filter-status')?.value || '';
    const qs = new URLSearchParams();
    if (plat) qs.set('platform', plat);
    if (rStat) qs.set('replyStatus', rStat);
    const data = await rApi(`/api/reviews/overview?${qs.toString()}`);
    revState.stats = data.stats || revState.stats;
    revState.connections = data.connections || [];
    revState.reviews = data.reviews || [];
    revState.requests = data.requests || [];
    revState.widgets = data.widgets || [];
    revState.templates = data.templates || [];
    renderReviewsModal();
  } catch (err) {
    revCtx.showToast(err, { type: 'error' });
  }
}

export function openReviewsModal() {
  if (typeof window.__lpSwitchTab === 'function') {
    window.__lpSwitchTab('reviews');
    return;
  }
  void refreshReviewsModal();
}

export function initReviewsUi(ctx) {
  revCtx = ctx;

  // Sidebar item #btn-open-reviews-modal uses data-tab="reviews" via switchTab; keep Inbox shortcut wired
  document.getElementById('btn-inbox-open-reviews')?.addEventListener('click', openReviewsModal);

  document.querySelectorAll('.rev-subtab').forEach((btn) => {
    btn.addEventListener('click', () => switchRevPane(btn.dataset.rpane));
  });

  document.getElementById('rev-filter-platform')?.addEventListener('change', () => void refreshReviewsModal());
  document.getElementById('rev-filter-status')?.addEventListener('change', () => void refreshReviewsModal());

  document.getElementById('rev-conn-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await rApi('/api/reviews/connections', {
        method: 'POST',
        body: JSON.stringify({
          platform: f.platform.value,
          accountName: f.accountName.value.trim(),
          locationId: f.locationId.value.trim(),
          reviewUrl: f.reviewUrl.value.trim(),
          autoReply5Star: f.autoReply5Star.checked,
        }),
      });
      f.reset();
      revCtx.showToast('Review connection added!');
      await refreshReviewsModal();
    } catch (err) {
      revCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('rev-req-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      const data = await rApi('/api/reviews/requests', {
        method: 'POST',
        body: JSON.stringify({
          channel: f.channel.value,
          recipient: f.recipient.value.trim(),
          connectionId: f.connectionId.value || null,
          businessName: f.businessName.value.trim(),
        }),
      });
      f.reset();
      const box = document.getElementById('rev-req-link-box');
      if (box) {
        box.textContent = `Tracked Link (always shows public review link): ${data.trackingUrl}`;
        box.classList.remove('hidden');
      }
      revCtx.showToast('Review request created!');
      await refreshReviewsModal();
    } catch (err) {
      revCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('rev-widget-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await rApi('/api/reviews/widgets', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          theme: f.theme.value,
          minRating: Number(f.minRating.value || 4),
          showAggregateSchema: f.showAggregateSchema.checked,
        }),
      });
      f.reset();
      revCtx.showToast('Review widget created!');
      await refreshReviewsModal();
    } catch (err) {
      revCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('rev-template-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await rApi('/api/reviews/templates', {
        method: 'POST',
        body: JSON.stringify({
          title: f.title.value.trim(),
          ratingScope: f.ratingScope.value,
          body: f.body.value.trim(),
        }),
      });
      f.reset();
      revCtx.showToast('Reply template saved!');
      await refreshReviewsModal();
    } catch (err) {
      revCtx.showToast(err, { type: 'error' });
    }
  });
}
