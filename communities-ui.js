let commCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const commState = {
  communities: [],
  members: [],
  reports: [],
  offers: [],
  courses: [],
  refreshSeq: 0,
};

async function cApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function renderCommunitiesView() {
  const esc = commCtx.escapeHtml;
  const authNote = document.getElementById('communities-auth-notice');
  const body = document.getElementById('communities-workspace-content');
  if (!authNote || !body) return;

  if (!commCtx.store?.session) {
    authNote.classList.remove('hidden');
    body.classList.add('hidden');
    return;
  }
  authNote.classList.add('hidden');
  body.classList.remove('hidden');

  // Sync selects
  const cSel = document.getElementById('comm-space-community-select');
  if (cSel) {
    cSel.innerHTML = commState.communities.length
      ? commState.communities.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')
      : `<option value="">Create community first</option>`;
  }
  const oSel = document.getElementById('comm-space-offer-select');
  if (oSel) {
    oSel.innerHTML = `<option value="">No offer gate</option>` +
      commState.offers.map((o) => `<option value="${esc(o.id)}">${esc(o.title)}</option>`).join('');
  }
  const courseSel = document.getElementById('comm-level-course-select');
  if (courseSel) {
    courseSel.innerHTML = commState.courses.length
      ? commState.courses.map((p) => `<option value="${esc(p.id)}">${esc(p.title)} (Lvl ${p.minCommunityLevel || 0})</option>`).join('')
      : `<option value="">No courses yet</option>`;
  }

  // Communities list
  const listEl = document.getElementById('comm-list-box');
  if (listEl) {
    listEl.innerHTML = commState.communities.length
      ? commState.communities
          .map(
            (c) => `
          <div class="card" style="padding:12px;margin-bottom:10px;background:var(--surface-muted);">
            <div class="row-inline" style="justify-content:space-between;">
              <strong>${esc(c.name)}</strong>
              <span class="muted" style="font-size:0.74rem;">${c.memberCount} member(s) · XP: +${c.xpPerLike}/like</span>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;">
              ${(c.spaces || [])
                .map((s) => `<span class="pill ${s.visibility === 'offer_gated' ? 'pill-amber' : 'pill-blue'}" style="font-size:0.7rem;">${esc(s.icon)} ${esc(s.name)} (${esc(s.visibility)})</span>`)
                .join('')}
            </div>
          </div>`
          )
          .join('')
      : window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No communities yet',
            body: 'Create a community with spaces, XP levels, events, and moderation rules.',
          })
        : `<div class="muted">No communities yet.</div>`;
  }

  // Members table
  const mBody = document.getElementById('comm-members-tbody');
  if (mBody) {
    mBody.innerHTML = commState.members.length
      ? commState.members
          .map(
            (m) => `
          <tr>
            <td><strong>${esc(m.displayName || 'Member')}</strong><div class="muted" style="font-size:0.7rem;">${esc(m.role)}</div></td>
            <td>Lvl ${m.level} · ${m.xpTotal} XP</td>
            <td><span class="pill ${m.status === 'active' ? 'pill-green' : 'pill-amber'}">${esc(m.status)}</span></td>
            <td>
              <div class="row-inline" style="gap:4px;">
                ${m.status === 'active'
                  ? `<button type="button" class="btn btn-secondary btn-sm" data-mod-mem="${esc(m.id)}" data-status="muted">Mute</button>
                     <button type="button" class="btn btn-danger btn-sm" data-mod-mem="${esc(m.id)}" data-status="banned">Ban</button>`
                  : `<button type="button" class="btn btn-primary btn-sm" data-mod-mem="${esc(m.id)}" data-status="active">Restore</button>`}
              </div>
            </td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="4" class="muted">No community members yet.</td></tr>`;

    mBody.querySelectorAll('[data-mod-mem]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await cApi(`/api/communities/members/${btn.getAttribute('data-mod-mem')}/moderate`, {
            method: 'PATCH',
            body: JSON.stringify({ status: btn.getAttribute('data-status') }),
          });
          commCtx.showToast(`Member status updated to ${btn.getAttribute('data-status')}.`);
          await refreshCommunitiesView();
        } catch (err) {
          commCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }

  // Reports queue
  const rBody = document.getElementById('comm-reports-tbody');
  if (rBody) {
    rBody.innerHTML = commState.reports.length
      ? commState.reports
          .map(
            (r) => `
          <tr>
            <td><strong>${esc(r.targetType)}</strong><div class="muted" style="font-size:0.72rem;">${esc(r.reason)}</div></td>
            <td><span class="pill ${r.status === 'open' ? 'pill-amber' : 'pill-green'}">${esc(r.status)}</span></td>
            <td>
              ${r.status === 'open'
                ? `<div class="row-inline" style="gap:4px;">
                     <button type="button" class="btn btn-secondary btn-sm" data-rep-id="${esc(r.id)}" data-rep-act="hide_post">Hide</button>
                     <button type="button" class="btn btn-danger btn-sm" data-rep-id="${esc(r.id)}" data-rep-act="delete_post">Delete</button>
                     <button type="button" class="btn btn-secondary btn-sm" data-rep-id="${esc(r.id)}" data-rep-act="dismiss">Dismiss</button>
                   </div>`
                : `<span class="muted" style="font-size:0.72rem;">${esc(r.actionTaken)}</span>`}
            </td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="3" class="muted">No moderation reports.</td></tr>`;

    rBody.querySelectorAll('[data-rep-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await cApi(`/api/communities/reports/${btn.getAttribute('data-rep-id')}/resolve`, {
            method: 'POST',
            body: JSON.stringify({ action: btn.getAttribute('data-rep-act') }),
          });
          commCtx.showToast('Moderation action applied.');
          await refreshCommunitiesView();
        } catch (err) {
          commCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }
}

export async function refreshCommunitiesView() {
  if (!commCtx.store?.session) {
    commState.communities = [];
    renderCommunitiesView();
    return;
  }
  const seq = ++commState.refreshSeq;
  try {
    const data = await cApi('/api/communities/overview');
    if (seq !== commState.refreshSeq) return;
    Object.assign(commState, data);
    renderCommunitiesView();
  } catch (err) {
    if (seq === commState.refreshSeq) commCtx.showToast(err, { type: 'error' });
  }
}

export function initCommunitiesModule(ctx) {
  commCtx = ctx;

  document.getElementById('comm-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await cApi('/api/communities', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          description: f.description.value.trim(),
          xpPerLike: Number(f.xpPerLike.value || 5),
        }),
      });
      f.reset();
      commCtx.showToast('Community created with default spaces!');
      await refreshCommunitiesView();
    } catch (err) {
      commCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('comm-space-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const cid = f.communityId.value;
    if (!cid) return;
    try {
      await cApi(`/api/communities/${cid}/spaces`, {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          icon: f.icon.value.trim() || '💬',
          visibility: f.visibility.value,
          requiredOfferId: f.requiredOfferId.value || null,
        }),
      });
      f.reset();
      commCtx.showToast('Space created!');
      await refreshCommunitiesView();
    } catch (err) {
      commCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('comm-level-gate-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const pid = f.productId.value;
    if (!pid) return;
    try {
      await cApi(`/api/lms/products/${pid}/level-gate`, {
        method: 'PATCH',
        body: JSON.stringify({ minCommunityLevel: Number(f.minLevel.value || 0) }),
      });
      commCtx.showToast('Updated course community-level unlock gate!');
      await refreshCommunitiesView();
    } catch (err) {
      commCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-communities-refresh')?.addEventListener('click', () => {
    void refreshCommunitiesView();
  });

  renderCommunitiesView();
}
