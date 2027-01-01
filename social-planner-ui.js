// Step 9 of 14: Social Media Planner & Scheduler UI
// Visual Month/Week/List calendar with drag-to-reschedule, live previews, CSV import & client approval links.

const spState = {
  viewMode: 'month', // 'month' | 'week' | 'list'
  cursorDate: new Date(),
  dragPostId: null,
  accounts: [],
  posts: [],
  queues: [],
  media: [],
  limits: {
    x: { charLimit: 280, maxHashtagsWarn: 3 },
    instagram: { charLimit: 2200, maxHashtagsWarn: 30, requiresMedia: true },
    facebook: { charLimit: 63206, maxHashtagsWarn: 5 },
    linkedin: { charLimit: 3000, maxHashtagsWarn: 5 },
    youtube: { charLimit: 5000, maxHashtagsWarn: 15, requiresVideo: true },
    tiktok: { charLimit: 2200, maxHashtagsWarn: 10, requiresVideo: true },
  },
};

let deps = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};
const esc = (s) => deps.escapeHtml(s);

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

export function initSocialPlannerModule(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.getElementById('btn-sp-refresh')?.addEventListener('click', () => void refreshSocialPlannerView());
  document.querySelectorAll('.sp-cal-mode').forEach((btn) =>
    btn.addEventListener('click', () => {
      spState.viewMode = btn.dataset.mode;
      document.querySelectorAll('.sp-cal-mode').forEach((b) => b.classList.toggle('active', b === btn));
      renderCalendar();
    })
  );
  document.getElementById('btn-sp-prev')?.addEventListener('click', () => {
    const d = new Date(spState.cursorDate);
    if (spState.viewMode === 'week') d.setDate(d.getDate() - 7);
    else d.setMonth(d.getMonth() - 1);
    spState.cursorDate = d;
    renderCalendar();
  });
  document.getElementById('btn-sp-next')?.addEventListener('click', () => {
    const d = new Date(spState.cursorDate);
    if (spState.viewMode === 'week') d.setDate(d.getDate() + 7);
    else d.setMonth(d.getMonth() + 1);
    spState.cursorDate = d;
    renderCalendar();
  });

  document.getElementById('sp-caption-input')?.addEventListener('input', () => renderLivePreviews());
  document.querySelectorAll('input[name="spPlatform"]').forEach((cb) =>
    cb.addEventListener('change', () => renderLivePreviews())
  );
  document.getElementById('sp-x-override')?.addEventListener('input', () => renderLivePreviews());
  document.getElementById('sp-post-form')?.addEventListener('submit', (e) => void handleCreatePost(e));
  document.getElementById('sp-account-form')?.addEventListener('submit', (e) => void handleAddAccount(e));
  document.getElementById('sp-csv-form')?.addEventListener('submit', (e) => void handleCsvImport(e));
  document.getElementById('sp-queue-form')?.addEventListener('submit', (e) => void handleAddQueue(e));
}

export async function refreshSocialPlannerView() {
  const hint = document.getElementById('sp-auth-hint');
  const body = document.getElementById('sp-workspace-body');
  if (!deps.store?.session) {
    hint?.classList.remove('hidden');
    body?.classList.add('hidden');
    return;
  }
  hint?.classList.add('hidden');
  body?.classList.remove('hidden');
  try {
    const data = await api('/api/social-planner/overview');
    spState.accounts = data.accounts || [];
    spState.posts = data.posts || [];
    spState.queues = data.queues || [];
    spState.media = data.media || [];
    if (data.limits) spState.limits = data.limits;
    renderAccounts();
    renderMediaPicker();
    renderQueues();
    renderLivePreviews();
    renderCalendar();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'loading Social Planner' });
  }
}

function renderAccounts() {
  const box = document.getElementById('sp-accounts-list');
  if (!box) return;
  box.innerHTML = spState.accounts.length
    ? spState.accounts
        .map(
          (a) => `<div class="row-inline" style="justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:0.78rem;gap:6px;flex-wrap:wrap;">
            <div><strong>${esc(a.accountName)}</strong> <span class="muted">(${esc(a.platform)})</span></div>
            <div class="row-inline" style="gap:4px;">
              <span class="pill ${a.status === 'connected' ? 'pill-green' : 'pill-amber'}">${esc(a.status.replace('_', ' '))}</span>
              <button type="button" class="btn btn-secondary btn-sm" data-del-sp-acct="${esc(a.id)}">Remove</button>
            </div>
          </div>`
        )
        .join('')
    : (window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No social accounts connected',
            body: 'Add a Facebook, Instagram, LinkedIn, or X account above to schedule and publish posts.',
          })
        : '<div class="muted" style="font-size:0.78rem;">No social accounts connected yet.</div>');
  box.querySelectorAll('[data-del-sp-acct]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/social-planner/accounts/${btn.dataset.delSpAcct}`, { method: 'DELETE' });
        await refreshSocialPlannerView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

function renderMediaPicker() {
  const box = document.getElementById('sp-media-picker');
  if (!box) return;
  box.innerHTML = spState.media.length
    ? spState.media.slice(0, 10).map((m) => `<label style="font-size:0.74rem;display:inline-flex;align-items:center;gap:4px;margin-right:8px;"><input type="checkbox" name="spMedia" value="${esc(m.id)}" /> ${esc(m.originalFilename)}</label>`).join('')
    : '<span class="muted" style="font-size:0.74rem;">No workspace media assets uploaded yet.</span>';
}

function renderQueues() {
  const box = document.getElementById('sp-queues-list');
  if (!box) return;
  box.innerHTML = spState.queues.length
    ? spState.queues
        .map(
          (q) => `<div class="row-inline" style="justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:0.78rem;">
            <div><strong>${esc(q.name)}</strong> <span class="muted">(${esc(q.category)} · ${(q.timesOfDayJson || []).map(esc).join(', ')} ${esc(q.timezone)})</span></div>
            <button type="button" class="btn btn-secondary btn-sm" data-del-sp-q="${esc(q.id)}">Remove</button>
          </div>`
        )
        .join('')
    : '<div class="muted" style="font-size:0.78rem;">No recurring queues configured yet.</div>';
  box.querySelectorAll('[data-del-sp-q]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/social-planner/queues/${btn.dataset.delSpQ}`, { method: 'DELETE' });
        await refreshSocialPlannerView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

function renderLivePreviews() {
  const box = document.getElementById('sp-previews');
  if (!box) return;
  const caption = document.getElementById('sp-caption-input')?.value || '';
  const xOverride = document.getElementById('sp-x-override')?.value || '';
  const selected = Array.from(document.querySelectorAll('input[name="spPlatform"]:checked')).map((el) => el.value);
  if (!selected.length) {
    box.innerHTML = '<div class="muted" style="font-size:0.78rem;">Select at least one platform to preview character limits and warnings.</div>';
    return;
  }
  box.innerHTML = selected
    .map((p) => {
      const lim = spState.limits[p] || { charLimit: 2200, maxHashtagsWarn: 10 };
      const txt = p === 'x' && xOverride.trim() ? xOverride.trim() : caption;
      const len = [...txt].length;
      const tags = (txt.match(/#[a-zA-Z0-9_]+/g) || []).length;
      const over = len > lim.charLimit;
      const warns = [];
      if (over) warns.push(`Over ${lim.charLimit} limit`);
      if (tags > lim.maxHashtagsWarn) warns.push(`${tags} hashtags (high)`);
      if (lim.requiresMedia) warns.push('Needs media');
      if (lim.requiresVideo) warns.push('Needs video');
      return `<div style="border:1px solid ${over ? 'var(--danger)' : 'var(--border)'};border-radius:8px;padding:8px;background:var(--surface-sidebar);font-size:0.76rem;">
        <div class="row-inline" style="justify-content:space-between;margin-bottom:4px;">
          <strong style="text-transform:capitalize;">${esc(p)}</strong>
          <span style="font-variant-numeric:tabular-nums;color:${over ? 'var(--danger-text)' : 'var(--text-muted)'};">${len} / ${lim.charLimit}</span>
        </div>
        <div class="muted" style="white-space:pre-wrap;max-height:70px;overflow:hidden;">${esc(txt || 'Start typing caption...')}</div>
        ${warns.length ? `<div style="margin-top:4px;color:var(--warning-text);font-size:0.7rem;">${warns.map(esc).join(' · ')}</div>` : ''}
      </div>`;
    })
    .join('');
}

function postPillHtml(p) {
  const cls = p.status === 'published' ? 'pill-green' : p.status === 'failed' ? 'pill-red' : p.status === 'needs_approval' ? 'pill-amber' : 'pill-slate';
  return `<div class="question-editor-box sp-post-card" draggable="true" data-post-id="${esc(p.id)}" style="padding:6px 8px;margin-top:4px;cursor:grab;font-size:0.72rem;">
    <div class="row-inline" style="justify-content:space-between;gap:4px;">
      <span class="pill ${cls}" style="font-size:0.66rem;">${esc(p.status.replace('_', ' '))}</span>
      <span class="muted">${(p.targetPlatformsJson || []).map(esc).join(', ')}</span>
    </div>
    <div style="margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(p.caption)}</div>
    <div class="row-inline" style="gap:4px;margin-top:4px;flex-wrap:wrap;">
      ${p.status === 'failed' ? `<button type="button" class="btn btn-secondary btn-sm sp-btn-retry" data-id="${esc(p.id)}" style="padding:1px 6px;font-size:0.66rem;">Retry</button>` : ''}
      ${['draft', 'needs_approval'].includes(p.status) ? `<button type="button" class="btn btn-secondary btn-sm sp-btn-approve" data-id="${esc(p.id)}" style="padding:1px 6px;font-size:0.66rem;">Approval Link</button>` : ''}
      ${['draft', 'scheduled'].includes(p.status) ? `<button type="button" class="btn btn-secondary btn-sm sp-btn-pubnow" data-id="${esc(p.id)}" style="padding:1px 6px;font-size:0.66rem;">Publish</button>` : ''}
    </div>
    ${p.errorLog ? `<div style="color:var(--danger-text);font-size:0.66rem;margin-top:3px;">${esc(p.errorLog.slice(0, 90))}</div>` : ''}
  </div>`;
}

function renderCalendar() {
  const container = document.getElementById('sp-calendar-mount');
  const label = document.getElementById('sp-cal-label');
  if (!container) return;

  const d = spState.cursorDate;
  if (spState.viewMode === 'list') {
    if (label) label.textContent = `All Posts (${spState.posts.length})`;
    container.innerHTML = spState.posts.length
      ? spState.posts.map((p) => `<div>${postPillHtml(p)}<div class="muted" style="font-size:0.68rem;padding-left:4px;">${p.scheduledAt ? new Date(p.scheduledAt).toLocaleString() : 'Unscheduled'} (${esc(p.timezone)})</div></div>`).join('')
      : (window.__lpEmptyState
          ? window.__lpEmptyState({
              title: 'No social posts scheduled yet',
              body: 'Compose your first post above or import a CSV to fill your content calendar.',
            })
          : '<div class="muted" style="padding:20px;text-align:center;">No social posts yet. Create one above or import a CSV.</div>');
  } else {
    const days = [];
    if (spState.viewMode === 'week') {
      const start = new Date(d);
      start.setDate(d.getDate() - d.getDay());
      for (let i = 0; i < 7; i++) {
        const cur = new Date(start);
        cur.setDate(start.getDate() + i);
        days.push(cur);
      }
      if (label) label.textContent = `Week of ${days[0].toLocaleDateString()}`;
    } else {
      const y = d.getFullYear();
      const m = d.getMonth();
      const last = new Date(y, m + 1, 0).getDate();
      for (let i = 1; i <= last; i++) days.push(new Date(y, m, i));
      if (label) label.textContent = d.toLocaleString(undefined, { month: 'long', year: 'numeric' });
    }
    container.innerHTML = `<div style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px;">
      ${days
        .map((day) => {
          const isoDate = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
          const hits = spState.posts.filter((p) => p.scheduledAt && String(p.scheduledAt).slice(0, 10) === isoDate);
          return `<div class="sp-drop-day" data-date="${isoDate}" style="border:1px solid var(--border);border-radius:8px;padding:6px;min-height:86px;background:var(--surface);">
            <div class="muted" style="font-size:0.7rem;font-weight:700;font-variant-numeric:tabular-nums;">${day.getDate()}</div>
            ${hits.map(postPillHtml).join('')}
          </div>`;
        })
        .join('')}
    </div>`;
  }

  // Bind drag-to-reschedule
  container.querySelectorAll('.sp-post-card').forEach((card) =>
    card.addEventListener('dragstart', () => { spState.dragPostId = card.dataset.postId; })
  );
  container.querySelectorAll('.sp-drop-day').forEach((cell) => {
    cell.addEventListener('dragover', (e) => { e.preventDefault(); cell.style.borderColor = 'var(--accent)'; });
    cell.addEventListener('dragleave', () => { cell.style.borderColor = 'var(--border)'; });
    cell.addEventListener('drop', async (e) => {
      e.preventDefault();
      cell.style.borderColor = 'var(--border)';
      if (!spState.dragPostId) return;
      const newIso = new Date(`${cell.dataset.date}T09:00:00Z`).toISOString();
      try {
        await api(`/api/social-planner/posts/${spState.dragPostId}`, { method: 'PATCH', body: JSON.stringify({ scheduledAt: newIso }) });
        deps.showToast(`Rescheduled post to ${cell.dataset.date}`);
        await refreshSocialPlannerView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
      spState.dragPostId = null;
    });
  });

  container.querySelectorAll('.sp-btn-retry').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/social-planner/posts/${btn.dataset.id}/retry`, { method: 'POST', body: '{}' });
        deps.showToast('Post published on retry!');
        await refreshSocialPlannerView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
        await refreshSocialPlannerView();
      }
    })
  );
  container.querySelectorAll('.sp-btn-pubnow').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/social-planner/posts/${btn.dataset.id}/publish-now`, { method: 'POST', body: '{}' });
        deps.showToast('Post published!');
        await refreshSocialPlannerView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
        await refreshSocialPlannerView();
      }
    })
  );
  container.querySelectorAll('.sp-btn-approve').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/social-planner/posts/${btn.dataset.id}/request-approval`, { method: 'POST', body: '{}' });
        const fullUrl = `${location.origin}${res.approvalUrl}`;
        const out = document.getElementById('sp-approval-link-out');
        if (out) {
          out.innerHTML = `Client Approval Link: <a href="${esc(fullUrl)}" target="_blank">${esc(fullUrl)}</a>`;
          out.classList.remove('hidden');
        }
        deps.showToast('Shareable client approval link created!');
        await refreshSocialPlannerView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

async function handleCreatePost(e) {
  e.preventDefault();
  const f = e.currentTarget;
  const platforms = Array.from(f.querySelectorAll('input[name="spPlatform"]:checked')).map((el) => el.value);
  const mediaIds = Array.from(f.querySelectorAll('input[name="spMedia"]:checked')).map((el) => el.value);
  const xOver = f.xOverride.value.trim();
  const status = e.submitter?.dataset?.spStatus || 'draft';
  try {
    await api('/api/social-planner/posts', {
      method: 'POST',
      body: JSON.stringify({
        caption: f.caption.value.trim(),
        targetPlatforms: platforms,
        networkOverrides: xOver ? { x: { caption: xOver } } : {},
        mediaAssetIds: mediaIds,
        status,
        scheduledDate: f.scheduledDate.value || undefined,
        scheduledTime: f.scheduledTime.value || undefined,
        timezone: f.timezone.value.trim() || 'UTC',
      }),
    });
    f.reset();
    renderLivePreviews();
    deps.showToast(status === 'scheduled' ? 'Post scheduled via BullMQ!' : status === 'needs_approval' ? 'Post saved for client approval!' : 'Draft saved!');
    await refreshSocialPlannerView();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleAddAccount(e) {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    await api('/api/social-planner/accounts', {
      method: 'POST',
      body: JSON.stringify({
        platform: f.platform.value,
        accountName: f.accountName.value.trim(),
        externalAccountId: f.externalAccountId.value.trim(),
        accessToken: f.accessToken.value.trim() || undefined,
      }),
    });
    f.reset();
    deps.showToast('Social account saved (encrypted token).');
    await refreshSocialPlannerView();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCsvImport(e) {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    const res = await api('/api/social-planner/posts/import-csv', {
      method: 'POST',
      body: JSON.stringify({ csvText: f.csvText.value }),
    });
    f.reset();
    deps.showToast(`Imported ${res.importedCount} draft posts from CSV!`);
    await refreshSocialPlannerView();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleAddQueue(e) {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    await api('/api/social-planner/queues', {
      method: 'POST',
      body: JSON.stringify({
        name: f.name.value.trim(),
        category: f.category.value.trim() || 'General',
        timesOfDay: [f.time.value || '09:00'],
        timezone: f.timezone.value.trim() || 'UTC',
      }),
    });
    f.reset();
    deps.showToast('Recurring queue created!');
    await refreshSocialPlannerView();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}
