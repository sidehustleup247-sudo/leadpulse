// Step 13 of 14: Webinars, Helpdesk Ticketing & Public Knowledge Base Admin UI
const retState = { webinars: [], registrations: [], tickets: [], collections: [], articles: [] };
let deps = { store: null, escapeHtml: (s) => String(s ?? ''), showToast: () => {} };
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

export function initRetentionModule(providedDeps) {
  deps = { ...deps, ...providedDeps };
  document.getElementById('btn-webinars-refresh')?.addEventListener('click', () => void refreshWebinarsView());
  document.getElementById('webinar-create-form')?.addEventListener('submit', (e) => void handleCreateWebinar(e));
  document.getElementById('webinar-offer-form')?.addEventListener('submit', (e) => void handleAddOffer(e));

  document.getElementById('btn-helpdesk-refresh')?.addEventListener('click', () => void refreshHelpdeskView());
  document.getElementById('ticket-create-form')?.addEventListener('submit', (e) => void handleCreateTicket(e));
  document.getElementById('ticket-from-conv-form')?.addEventListener('submit', (e) => void handleConvertConversation(e));

  document.getElementById('btn-kb-refresh')?.addEventListener('click', () => void refreshKbView());
  document.getElementById('kb-collection-form')?.addEventListener('submit', (e) => void handleCreateKbCol(e));
  document.getElementById('kb-article-form')?.addEventListener('submit', (e) => void handleCreateKbArticle(e));
}

export async function refreshWebinarsView() {
  if (!deps.store?.session) {
    renderWebinars();
    return;
  }
  try {
    const data = await api('/api/webinars');
    retState.webinars = data.webinars || [];
    retState.registrations = data.registrations || [];
    renderWebinars();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

function renderWebinars() {
  const sel = document.getElementById('webinar-offer-select');
  if (sel) {
    sel.innerHTML = retState.webinars.length
      ? retState.webinars.map((w) => `<option value="${esc(w.id)}">${esc(w.title)}</option>`).join('')
      : '<option value="">Create a webinar first</option>';
  }
  const tbody = document.getElementById('webinars-tbody');
  if (tbody) {
    tbody.innerHTML = retState.webinars.length
      ? retState.webinars.map((w) => `<tr>
          <td><strong>${esc(w.title)}</strong><div class="muted" style="font-size:0.72rem;">${esc(w.mode)} · ${esc(w.roomProvider)} · ${w.registrationCount} registered</div></td>
          <td><span class="pill ${w.roomStatus?.ready ? 'pill-green' : 'pill-amber'}">${w.roomStatus?.ready ? 'Ready' : 'Pending Keys / Embed'}</span></td>
          <td style="white-space:nowrap;">
            <a class="btn btn-secondary btn-sm" href="/w/${encodeURIComponent(w.slug)}" target="_blank">Open Room</a>
            <a class="btn btn-secondary btn-sm" href="/w/${encodeURIComponent(w.slug)}/replay" target="_blank">Replay</a>
          </td>
        </tr>`).join('')
      : `<tr><td colspan="3" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No webinars created yet',
                body: 'Create a live or evergreen webinar above to get a registration page, reminders, and replay link.',
              })
            : 'No webinars yet.'
        }</td></tr>`;
  }
}

async function handleCreateWebinar(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/webinars', {
      method: 'POST',
      body: JSON.stringify({
        title: fd.get('title'),
        mode: fd.get('mode'),
        roomProvider: fd.get('roomProvider'),
        embedUrl: fd.get('embedUrl') || '',
        replayUrl: fd.get('replayUrl') || '',
        hostName: fd.get('hostName') || '',
        scheduledAt: fd.get('scheduledAt') ? new Date(String(fd.get('scheduledAt'))).toISOString() : null,
      }),
    });
    e.currentTarget.reset();
    deps.showToast('Webinar created.');
    await refreshWebinarsView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleAddOffer(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const id = String(fd.get('webinarId') || '');
  if (!id) return;
  try {
    await api(`/api/webinars/${encodeURIComponent(id)}/offers`, {
      method: 'POST',
      body: JSON.stringify({
        title: fd.get('title'),
        ctaLabel: fd.get('ctaLabel') || 'Claim Offer',
        ctaUrl: fd.get('ctaUrl') || '#',
        showAtSeconds: Number(fd.get('showAtSeconds') || 0),
        durationSeconds: Number(fd.get('durationSeconds') || 300),
      }),
    });
    e.currentTarget.reset();
    deps.showToast('Timed webinar offer added.');
    await refreshWebinarsView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

export async function refreshHelpdeskView() {
  if (!deps.store?.session) {
    renderTickets();
    return;
  }
  try {
    const data = await api('/api/tickets');
    retState.tickets = data.tickets || [];
    renderTickets();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

function renderTickets() {
  const tbody = document.getElementById('helpdesk-tickets-tbody');
  if (!tbody) return;
  tbody.innerHTML = retState.tickets.length
    ? retState.tickets.map((t) => {
        const sla = t.sla || {};
        return `<tr>
          <td><strong>${esc(t.ticketNumber)}</strong> · ${esc(t.subject)}${t.csatScore ? `<div class="muted" style="font-size:0.72rem;">CSAT: ${t.csatScore}/5</div>` : ''}</td>
          <td><span class="pill ${t.priority === 'urgent' ? 'pill-red' : t.priority === 'high' ? 'pill-amber' : 'pill-slate'}">${esc(t.priority)}</span></td>
          <td><span class="pill ${sla.status === 'breached' ? 'pill-red' : sla.status === 'at_risk' ? 'pill-amber' : 'pill-green'}">${esc(sla.status || 'ok')}</span></td>
          <td><span class="pill">${esc(t.status)}</span></td>
          <td style="white-space:nowrap;">
            ${t.status !== 'resolved' && t.status !== 'closed' ? `<button type="button" class="btn btn-primary btn-sm" data-tkt-res="${esc(t.id)}">Resolve</button>` : ''}
            ${t.csatToken ? `<a class="btn btn-secondary btn-sm" href="/csat/${encodeURIComponent(t.csatToken)}" target="_blank">CSAT</a>` : ''}
          </td>
        </tr>`;
      }).join('')
    : `<tr><td colspan="5" style="padding:12px;">${
        window.__lpEmptyState
          ? window.__lpEmptyState({
              title: 'No support tickets yet',
              body: 'Create a ticket or convert an Inbox conversation to track response targets and ratings.',
            })
          : 'No support tickets yet.'
      }</td></tr>`;
  tbody.querySelectorAll('[data-tkt-res]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/tickets/${encodeURIComponent(btn.dataset.tktRes)}`, { method: 'PATCH', body: JSON.stringify({ status: 'resolved' }) });
        deps.showToast('Ticket resolved — CSAT link ready.');
        await refreshHelpdeskView();
      } catch (err) { deps.showToast(err, { type: 'error' }); }
    })
  );
}

async function handleCreateTicket(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: fd.get('subject'), priority: fd.get('priority') }) });
    e.currentTarget.reset();
    deps.showToast('Ticket created with SLA timers.');
    await refreshHelpdeskView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleConvertConversation(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const convId = String(fd.get('conversationId') || '').trim();
  try {
    await api(`/api/tickets/from-conversation/${encodeURIComponent(convId)}`, { method: 'POST', body: JSON.stringify({ priority: fd.get('priority') }) });
    e.currentTarget.reset();
    deps.showToast('Inbox conversation converted into tracked Ticket.');
    await refreshHelpdeskView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

export async function refreshKbView() {
  if (!deps.store?.session) {
    renderKb();
    return;
  }
  try {
    const data = await api('/api/kb/overview');
    retState.collections = data.collections || [];
    retState.articles = data.articles || [];
    renderKb();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

function renderKb() {
  const sel = document.getElementById('kb-article-col-select');
  if (sel) {
    sel.innerHTML = '<option value="">No Category</option>' + retState.collections.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  }
  const tbody = document.getElementById('kb-articles-tbody');
  if (tbody) {
    tbody.innerHTML = retState.articles.length
      ? retState.articles.map((a) => `<tr>
          <td><strong>${esc(a.title)}</strong><div class="muted" style="font-size:0.72rem;">${esc(a.slug)}${a.aiSourceId ? ' · Indexed into AI Bot' : ''}</div></td>
          <td><span class="pill ${a.status === 'published' ? 'pill-green' : 'pill-amber'}">${esc(a.status)}</span></td>
          <td style="font-variant-numeric:tabular-nums;">Yes: ${a.helpfulYes || 0} / No: ${a.helpfulNo || 0}</td>
          <td><a class="btn btn-secondary btn-sm" href="/help/article/${encodeURIComponent(a.slug)}" target="_blank">View</a></td>
        </tr>`).join('')
      : `<tr><td colspan="4" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No help articles yet',
                body: 'Publish your first guide above to power your public /help portal and AI assistant answers.',
              })
            : 'No help center articles yet.'
        }</td></tr>`;
  }
}

async function handleCreateKbCol(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/kb/collections', { method: 'POST', body: JSON.stringify({ name: fd.get('name') }) });
    e.currentTarget.reset();
    deps.showToast('Help Center category added.');
    await refreshKbView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCreateKbArticle(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const res = await api('/api/kb/articles', {
      method: 'POST',
      body: JSON.stringify({
        title: fd.get('title'),
        collectionId: fd.get('collectionId') || null,
        bodyMarkdown: fd.get('bodyMarkdown'),
        status: fd.get('status'),
      }),
    });
    e.currentTarget.reset();
    deps.showToast(res.aiIndex ? `Published & auto-indexed (${res.aiIndex.chunkCount} chunks) into AI Agent.` : 'Draft article saved.');
    await refreshKbView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}
