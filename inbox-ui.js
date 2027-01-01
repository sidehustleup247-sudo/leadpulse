// Step 6: Unified Conversations Inbox (Live WebSocket, Internal Notes + @mentions, '/' Snippets, Attachments, SLA & Contact 360° Deal Move)
import { updateSmsSegmentBar } from './sms-ui.js';

const state = {
  conversations: [],
  activeId: null,
  activeDetail: null,
  filter: 'all',
  channel: '',
  search: '',
  composerMode: 'reply', // 'reply' | 'internal_note'
  snippets: [],
  widgets: [],
  waAccounts: [],
  waTemplates: [],
  waConsentLogs: [],
  workspaceName: 'LeadPulse',
  pendingAttachments: [],
  ws: null,
  viewers: [],
  visitorTyping: false,
  agentTypingName: '',
  typingTimer: null,
};

let deps = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};
const esc = (s) => deps.escapeHtml(s);

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'include',
    cache: 'no-store',
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

function interpolate(body, contact) {
  const vars = {
    first_name: contact?.firstName || (contact?.fullName || '').split(' ')[0] || 'there',
    full_name: contact?.fullName || 'there',
    email: contact?.email || '',
    'workspace.name': state.workspaceName || 'LeadPulse',
  };
  return String(body || '').replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, k) => vars[k] ?? '');
}

function formatSla(sla) {
  if (!sla || sla.state === 'none') return '';
  if (sla.state === 'responded') return '<span class="pill pill-green" style="font-size:0.68rem;">Replied</span>';
  const mins = Math.max(0, Math.round(Math.abs(sla.remainingMs) / 60000));
  if (sla.state === 'overdue') return `<span class="pill pill-red" style="font-size:0.68rem;">SLA -${mins}m</span>`;
  if (sla.state === 'warning') return `<span class="pill pill-amber" style="font-size:0.68rem;">SLA ${mins}m</span>`;
  return `<span class="pill pill-slate" style="font-size:0.68rem;">SLA ${mins}m</span>`;
}

export function initInboxModule(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.getElementById('btn-inbox-refresh')?.addEventListener('click', () => void refreshInboxView());
  document.getElementById('inbox-search')?.addEventListener('input', (e) => {
    state.search = e.target.value;
    void loadConversations();
  });
  document.getElementById('inbox-channel-filter')?.addEventListener('change', (e) => {
    state.channel = e.target.value;
    void loadConversations();
  });
  document.querySelectorAll('.inbox-filter-pill').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      document.querySelectorAll('.inbox-filter-pill').forEach((b) => b.classList.toggle('active', b === btn));
      void loadConversations();
    })
  );

  // Composer mode toggle (Reply vs Internal Note)
  document.querySelectorAll('.inbox-mode-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.composerMode = btn.dataset.mode;
      document.querySelectorAll('.inbox-mode-btn').forEach((b) => b.classList.toggle('active', b === btn));
      const wrap = document.getElementById('inbox-composer-wrap');
      const sendBtn = document.getElementById('btn-inbox-send');
      const isNote = state.composerMode === 'internal_note';
      wrap?.classList.toggle('note-mode', isNote);
      if (sendBtn) sendBtn.textContent = isNote ? 'Add Internal Note' : 'Send Reply';
    })
  );

  const textarea = document.getElementById('inbox-composer-input');
  document.getElementById('inbox-reply-channel')?.addEventListener('change', () => {
    updateSmsSegmentBar();
    renderWhatsAppComposerState();
  });
  textarea?.addEventListener('input', () => {
    const val = textarea.value;
    renderSnippetPopup(val);
    updateSmsSegmentBar();
    if (state.ws && state.ws.readyState === 1 && state.activeId && state.composerMode !== 'internal_note') {
      state.ws.send(JSON.stringify({ type: 'typing', conversationId: state.activeId, isTyping: val.length > 0 }));
      clearTimeout(state.typingTimer);
      state.typingTimer = setTimeout(() => {
        if (state.ws && state.ws.readyState === 1 && state.activeId) {
          state.ws.send(JSON.stringify({ type: 'typing', conversationId: state.activeId, isTyping: false }));
        }
      }, 2500);
    }
  });

  document.getElementById('inbox-composer-form')?.addEventListener('submit', (e) => void handleSendMessage(e));
  document.getElementById('inbox-attach-input')?.addEventListener('change', (e) => void handleAttachFile(e));
  document.getElementById('btn-inbox-star')?.addEventListener('click', () => void handleToggleStar());
  document.getElementById('btn-inbox-snooze')?.addEventListener('click', () => void handleSnooze());
  document.getElementById('btn-inbox-close')?.addEventListener('click', () => void handleToggleClose());
  document.getElementById('btn-inbox-assign-me')?.addEventListener('click', () => void handleAssignMe());

  document.getElementById('btn-inbox-open-widget')?.addEventListener('click', () => {
    document.getElementById('inbox-widget-modal')?.classList.remove('hidden');
    renderWidgetModal();
  });
  document.getElementById('btn-close-widget-modal')?.addEventListener('click', () => {
    document.getElementById('inbox-widget-modal')?.classList.add('hidden');
  });
  document.getElementById('inbox-widget-create-form')?.addEventListener('submit', (e) => void handleCreateWidget(e));

  document.getElementById('btn-inbox-open-snippets')?.addEventListener('click', () => {
    document.getElementById('inbox-snippets-modal')?.classList.remove('hidden');
    renderSnippetsModal();
  });
  document.getElementById('btn-close-snippets-modal')?.addEventListener('click', () => {
    document.getElementById('inbox-snippets-modal')?.classList.add('hidden');
  });
  document.getElementById('inbox-snippet-form')?.addEventListener('submit', (e) => void handleCreateSnippet(e));

  document.getElementById('btn-inbox-open-whatsapp')?.addEventListener('click', () => {
    const wh = document.getElementById('wa-webhook-url');
    if (wh) wh.textContent = `${window.location.origin}/api/webhooks/whatsapp`;
    document.getElementById('inbox-whatsapp-modal')?.classList.remove('hidden');
    void loadWhatsAppMeta();
  });
  document.getElementById('btn-close-whatsapp-modal')?.addEventListener('click', () => {
    document.getElementById('inbox-whatsapp-modal')?.classList.add('hidden');
  });
  document.getElementById('wa-account-form')?.addEventListener('submit', (e) => void handleSaveWaAccount(e));
  document.getElementById('inbox-wa-template-select')?.addEventListener('change', () => updateWaTemplatePreview());
  document.getElementById('inbox-wa-template-vars')?.addEventListener('input', () => updateWaTemplatePreview());
  document.getElementById('btn-inbox-wa-send-template')?.addEventListener('click', () => void handleSendWaTemplate());
}

export function disconnectInboxWs() {
  if (state.ws) {
    try { state.ws.close(); } catch {}
    state.ws = null;
  }
}

function connectWs() {
  if (!deps.store?.session) return;
  if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/ws/inbox`);
  state.ws = ws;
  ws.onopen = () => {
    if (state.activeId) ws.send(JSON.stringify({ type: 'presence.view', conversationId: state.activeId }));
  };
  ws.onmessage = (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.type === 'message.created') {
        if (data.conversationId === state.activeId && state.activeDetail) {
          const exists = state.activeDetail.messages.some((m) => m.id === data.message.id);
          if (!exists) {
            state.activeDetail.messages.push(data.message);
            renderTimeline();
          }
        }
        void loadConversations();
      } else if (data.type === 'message.status' && data.conversationId === state.activeId && state.activeDetail) {
        const hit = state.activeDetail.messages.find((m) => m.id === data.messageId || (data.providerMsgId && m.providerMsgId === data.providerMsgId));
        if (hit) {
          hit.status = data.status;
          renderTimeline();
        }
      } else if (data.type === 'conversation.updated') {
        void loadConversations();
      } else if (data.type === 'presence.update' && data.conversationId === state.activeId) {
        state.viewers = data.viewers || [];
        renderPresenceBar();
      } else if (data.type === 'typing' && data.conversationId === state.activeId) {
        if (data.actor === 'visitor') state.visitorTyping = Boolean(data.isTyping);
        else if (data.userId !== deps.store?.session?.user?.id) state.agentTypingName = data.isTyping ? data.name || 'Teammate' : '';
        renderPresenceBar();
      }
    } catch {}
  };
  ws.onclose = () => {
    if (state.ws === ws) state.ws = null;
  };
}

export async function refreshInboxView() {
  const hint = document.getElementById('inbox-auth-hint');
  const body = document.getElementById('inbox-workspace-body');
  if (!deps.store?.session) {
    disconnectInboxWs();
    state.activeId = null;
    state.activeDetail = null;
    hint?.classList.remove('hidden');
    body?.classList.add('hidden');
    return;
  }
  hint?.classList.add('hidden');
  body?.classList.remove('hidden');
  connectWs();
  const threadListEl = document.getElementById('inbox-thread-list');
  if (threadListEl && !state.conversations.length && window.__lpFeedback) {
    threadListEl.innerHTML = window.__lpFeedback.skeletonHtml('threads', 4);
  }

  try {
    const [metaRes, snRes, wRes, waTplRes] = await Promise.all([
      api('/api/inbox/meta'),
      api('/api/snippets'),
      api('/api/chat-widgets'),
      api('/api/whatsapp/templates').catch(() => ({ templates: [] })),
    ]);
    state.workspaceName = metaRes.workspaceName || 'LeadPulse';
    state.snippets = snRes.snippets || [];
    state.widgets = wRes.widgets || [];
    state.waTemplates = waTplRes.templates || [];
    if (!document.getElementById('inbox-widget-modal')?.classList.contains('hidden')) renderWidgetModal();
    if (!document.getElementById('inbox-snippets-modal')?.classList.contains('hidden')) renderSnippetsModal();
    await loadConversations();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'loading inbox', retry: () => refreshInboxView() });
  }
}

async function loadConversations() {
  if (!deps.store?.session) return;
  const qs = new URLSearchParams({ filter: state.filter });
  if (state.channel) qs.set('channel', state.channel);
  if (state.search) qs.set('q', state.search);
  const res = await api(`/api/inbox/conversations?${qs.toString()}`);
  state.conversations = res.conversations || [];
  renderThreadList();
  const unreadTotal = state.conversations.reduce((acc, c) => acc + (c.unreadCount || 0), 0);
  const badge = document.getElementById('inbox-unread-badge');
  if (badge) {
    badge.textContent = String(unreadTotal);
    badge.classList.toggle('is-zero', unreadTotal <= 0);
  }
  const homeUnread = document.getElementById('home-stat-unread');
  if (homeUnread) homeUnread.textContent = String(unreadTotal);
  const homeUnreadHint = document.getElementById('home-stat-unread-hint');
  if (homeUnreadHint) homeUnreadHint.textContent = unreadTotal > 0 ? 'Waiting in Inbox' : 'All caught up';
  if (state.activeId && !state.conversations.some((c) => c.id === state.activeId) && state.filter === 'all') {
    state.activeId = null;
    state.activeDetail = null;
    renderActiveThread();
  }
}

function renderThreadList() {
  const box = document.getElementById('inbox-thread-list');
  if (!box) return;
  box.innerHTML =
    state.conversations
      .map(
        (c) => `<div class="inbox-thread-item ${c.id === state.activeId ? 'active' : ''}" data-cid="${esc(c.id)}">
          <div class="row-inline" style="justify-content:space-between;">
            <strong style="font-size:0.86rem;">${c.isStarred ? '★ ' : ''}${esc(c.contact?.fullName || c.subject || 'Visitor')}</strong>
            ${c.unreadCount > 0 ? `<span class="badge-count">${c.unreadCount}</span>` : ''}
          </div>
          <div class="muted" style="font-size:0.76rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(c.lastMessagePreview || c.subject || 'No messages yet')}</div>
          <div class="row-inline" style="justify-content:space-between;margin-top:4px;gap:4px;">
            <span class="pill pill-slate">${esc(c.channel)}</span>
            ${formatSla(c.sla)}
          </div>
        </div>`
      )
      .join('') || (window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No conversations yet',
            body: 'Open Widget & Embed to test live 2-way web chat, or connect SMS and email.',
          })
        : '<div class="muted" style="padding:16px;font-size:0.82rem;">No conversations yet.</div>');

  box.querySelectorAll('.inbox-thread-item').forEach((el) =>
    el.addEventListener('click', () => void openConversation(el.dataset.cid))
  );
}

async function openConversation(id) {
  state.activeId = id;
  state.visitorTyping = false;
  state.agentTypingName = '';
  renderThreadList();
  if (state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify({ type: 'presence.view', conversationId: id }));
  }
  const data = await api(`/api/inbox/conversations/${id}`);
  state.activeDetail = data;
  renderActiveThread();
  if (data.conversation?.unreadCount > 0) {
    await api(`/api/inbox/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ markRead: true }) });
    void loadConversations();
  }
}

function renderPresenceBar() {
  const bar = document.getElementById('inbox-presence-bar');
  if (!bar) return;
  const parts = [];
  const otherViewers = state.viewers.filter((v) => v.userId !== deps.store?.session?.user?.id);
  if (otherViewers.length > 0) parts.push(`👀 ${otherViewers.map((v) => esc(v.name)).join(', ')} viewing`);
  if (state.visitorTyping) parts.push('✍️ Visitor is typing...');
  if (state.agentTypingName) parts.push(`⌨️ ${esc(state.agentTypingName)} is typing...`);
  bar.innerHTML = parts.join(' &nbsp;•&nbsp; ');
  bar.classList.toggle('hidden', parts.length === 0);
}

function renderActiveThread() {
  const hdr = document.getElementById('inbox-thread-header');
  const empty = document.getElementById('inbox-empty-state');
  const comp = document.getElementById('inbox-composer-wrap');
  const d = state.activeDetail;
  if (!d) {
    hdr?.classList.add('hidden');
    comp?.classList.add('hidden');
    empty?.classList.remove('hidden');
    document.getElementById('inbox-timeline').innerHTML = '';
    document.getElementById('inbox-contact-sidebar').innerHTML = '<div class="muted" style="font-size:0.82rem;">Select a conversation to view contact details &amp; deals.</div>';
    return;
  }
  empty?.classList.add('hidden');
  hdr?.classList.remove('hidden');
  comp?.classList.remove('hidden');

  document.getElementById('inbox-hdr-name').textContent = d.contact?.fullName || d.conversation.subject || 'Visitor';
  document.getElementById('inbox-hdr-meta').innerHTML = `<span class="pill pill-slate">${esc(d.conversation.channel)}</span> <span class="pill pill-blue">${esc(d.conversation.status)}</span> ${formatSla(d.conversation.sla)}`;
  document.getElementById('btn-inbox-star').textContent = d.conversation.isStarred ? '★ Starred' : '☆ Star';
  document.getElementById('btn-inbox-close').textContent = d.conversation.status === 'closed' ? 'Reopen' : 'Close';

  const chSel = document.getElementById('inbox-reply-channel');
  if (chSel && ['web_chat', 'whatsapp', 'sms', 'mms', 'email'].includes(d.conversation.channel)) {
    chSel.value = d.conversation.channel;
  }

  renderPresenceBar();
  renderTimeline();
  renderContactSidebar();
  renderWhatsAppComposerState();
}

function renderTimeline() {
  const box = document.getElementById('inbox-timeline');
  const msgs = state.activeDetail?.messages || [];
  if (!box) return;
  box.innerHTML = msgs
    .map((m) => {
      const cls = m.isInternal || m.direction === 'internal' ? 'internal' : m.direction === 'outbound' ? 'outbound' : 'inbound';
      const atts = (m.attachmentsJson || [])
        .map((a) => `<button type="button" class="btn btn-secondary btn-sm btn-dl-att" data-asset="${esc(a.assetId)}" style="margin-top:4px;font-size:0.72rem;padding:2px 7px;">📎 ${esc(a.filename)}</button>`)
        .join(' ');
      const ment = (m.mentionsJson || []).length ? `<div class="muted" style="font-size:0.7rem;margin-top:4px;">Mentions: ${m.mentionsJson.map((u) => `@${esc(u)}`).join(' ')}</div>` : '';
      const meta = m.metadataJson || {};
      const waLoc = meta.waType === 'location' && meta.latitude != null && meta.longitude != null
        ? `<div style="margin-top:4px;font-size:0.74rem;"><a href="https://maps.google.com/?q=${encodeURIComponent(`${meta.latitude},${meta.longitude}`)}" target="_blank" rel="noopener noreferrer">Open Map Pin ↗</a></div>`
        : '';
      const statusTick = m.channel === 'whatsapp' && m.direction === 'outbound'
        ? ` · ${m.status === 'read' ? '✓✓ Read' : m.status === 'delivered' ? '✓✓' : m.status === 'failed' ? 'Failed' : '✓'}`
        : '';
      return `<div class="inbox-bubble ${cls}">
        ${cls === 'internal' ? '<div style="font-size:0.68rem;font-weight:700;color:#854d0e;margin-bottom:2px;">🔒 INTERNAL TEAM NOTE (Hidden from visitor)</div>' : ''}
        <div style="white-space:pre-wrap;">${esc(m.body)}</div>
        ${waLoc}${atts}${ment}
        <div class="inbox-bubble-time">${new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${esc(m.channel)}${statusTick}</div>
      </div>`;
    })
    .join('');
  box.scrollTop = box.scrollHeight;
  box.querySelectorAll('.btn-dl-att').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/media/${btn.dataset.asset}/download-url`);
        if (res.downloadUrl) window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

function renderContactSidebar() {
  const box = document.getElementById('inbox-contact-sidebar');
  const d = state.activeDetail;
  if (!box || !d) return;
  const c = d.contact;
  if (!c) {
    box.innerHTML = '<div class="muted" style="font-size:0.82rem;">No CRM contact linked yet.</div>';
    return;
  }
  const tagPills = (d.tags || []).map((t) => `<span class="pill pill-blue" style="font-size:0.7rem;">${esc(t.name)}</span>`).join(' ');
  const dealsHtml = (d.opportunities || [])
    .map(
      (o) => `<div class="question-editor-box" style="padding:8px;margin-top:8px;">
        <div style="font-weight:700;font-size:0.8rem;">${esc(o.title)}</div>
        <div class="muted" style="font-size:0.74rem;margin-bottom:6px;">$${(Number(o.valueCents || 0) / 100).toLocaleString()}</div>
        <select class="quick-deal-stage" data-opp-id="${esc(o.id)}" style="padding:5px 8px;font-size:0.78rem;">
          ${(d.pipelineStages || []).filter((s) => s.pipelineId === o.pipelineId).map((s) => `<option value="${esc(s.id)}" ${s.id === o.stageId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
        </select>
      </div>`
    )
    .join('');

  box.innerHTML = `<div style="font-weight:800;font-size:1rem;">${esc(c.fullName)}</div>
    <div class="muted" style="font-size:0.8rem;margin:4px 0;">${esc(c.email || '—')}</div>
    <div class="muted" style="font-size:0.8rem;margin-bottom:8px;">${esc(c.phoneE164 || c.phoneRaw || '—')}</div>
    <div class="row-inline" style="gap:6px;margin-bottom:8px;">
      <span class="pill pill-green">Score ${c.leadScore}</span>
      <span class="pill pill-slate">${esc(c.source)}</span>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:12px;">${tagPills}</div>
    <div class="muted" style="font-weight:700;font-size:0.74rem;text-transform:uppercase;">Quick Deal Move</div>
    ${dealsHtml || '<div class="muted" style="font-size:0.78rem;margin-top:4px;">No linked opportunities yet.</div>'}`;

  box.querySelectorAll('.quick-deal-stage').forEach((sel) =>
    sel.addEventListener('change', async () => {
      try {
        await api(`/api/opportunities/${sel.dataset.oppId}/move`, {
          method: 'PATCH',
          body: JSON.stringify({ stageId: sel.value }),
        });
        deps.showToast('Deal stage updated in pipeline!');
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

function renderSnippetPopup(text) {
  const pop = document.getElementById('inbox-snippet-popup');
  if (!pop) return;
  const m = String(text || '').match(/\/([a-zA-Z0-9_-]*)$/);
  if (!m) {
    pop.classList.add('hidden');
    return;
  }
  const q = m[1].toLowerCase();
  const hits = state.snippets.filter((s) => s.shortcut.includes(q) || s.title.toLowerCase().includes(q));
  if (!hits.length) {
    pop.classList.add('hidden');
    return;
  }
  pop.classList.remove('hidden');
  pop.innerHTML = hits
    .slice(0, 6)
    .map((s) => `<button type="button" class="snippet-opt" data-sc="${esc(s.shortcut)}"><strong>/${esc(s.shortcut)}</strong> — ${esc(s.title)}</button>`)
    .join('');
  pop.querySelectorAll('.snippet-opt').forEach((btn) =>
    btn.addEventListener('click', () => {
      const sn = state.snippets.find((x) => x.shortcut === btn.dataset.sc);
      const ta = document.getElementById('inbox-composer-input');
      if (!sn || !ta) return;
      const expanded = interpolate(sn.body, state.activeDetail?.contact);
      ta.value = ta.value.replace(/\/[a-zA-Z0-9_-]*$/, expanded);
      pop.classList.add('hidden');
      ta.focus();
    })
  );
}

async function handleSendMessage(e) {
  e.preventDefault();
  if (!state.activeId) return;
  const ta = document.getElementById('inbox-composer-input');
  const body = ta?.value.trim();
  if (!body) return;
  const submitBtn = e.currentTarget?.querySelector('button[type="submit"]');
  const isInternal = state.composerMode === 'internal_note';
  const chSel = document.getElementById('inbox-reply-channel');
  const fb = window.__lpFeedback;
  const run = async () => {
    try {
      const res = await api(`/api/inbox/conversations/${state.activeId}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          body,
          channel: isInternal ? 'internal_note' : chSel?.value || state.activeDetail?.conversation?.channel || 'web_chat',
          isInternal,
          attachments: state.pendingAttachments,
        }),
      });
      ta.value = '';
      updateSmsSegmentBar();
      state.pendingAttachments = [];
      document.getElementById('inbox-att-list').textContent = '';
      document.getElementById('inbox-snippet-popup')?.classList.add('hidden');
      if (res.message && state.activeDetail && !state.activeDetail.messages.some((m) => m.id === res.message.id)) {
        state.activeDetail.messages.push(res.message);
        renderTimeline();
      }
      void loadConversations();
    } catch (err) {
      deps.showToast(err, { type: 'error', context: 'sending message', retry: run });
    }
  };
  await (fb ? fb.withButtonLoading(submitBtn, 'Sending...', run) : run());
}

async function handleAttachFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const signed = await api('/api/media/upload-url', {
      method: 'POST',
      body: JSON.stringify({ filename: file.name, mimeType: file.type || 'application/octet-stream', sizeBytes: file.size }),
    });
    await fetch(signed.uploadUrl, { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
    state.pendingAttachments.push({ assetId: signed.assetId, filename: file.name, mimeType: file.type || 'application/octet-stream', sizeBytes: file.size });
    document.getElementById('inbox-att-list').textContent = state.pendingAttachments.map((a) => `📎 ${a.filename}`).join('  ');
    deps.showToast(`Attached ${file.name}`);
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
  e.target.value = '';
}

async function handleToggleStar() {
  if (!state.activeDetail) return;
  const next = !state.activeDetail.conversation.isStarred;
  const res = await api(`/api/inbox/conversations/${state.activeId}`, { method: 'PATCH', body: JSON.stringify({ isStarred: next }) });
  state.activeDetail.conversation = { ...state.activeDetail.conversation, ...res.conversation };
  renderActiveThread();
  void loadConversations();
}

async function handleSnooze() {
  if (!state.activeId) return;
  const until = new Date(Date.now() + 3600_000).toISOString();
  const res = await api(`/api/inbox/conversations/${state.activeId}`, { method: 'PATCH', body: JSON.stringify({ status: 'snoozed', snoozedUntil: until }) });
  state.activeDetail.conversation = { ...state.activeDetail.conversation, ...res.conversation };
  deps.showToast('Conversation snoozed for 1 hour');
  renderActiveThread();
  void loadConversations();
}

async function handleToggleClose() {
  if (!state.activeDetail) return;
  const next = state.activeDetail.conversation.status === 'closed' ? 'open' : 'closed';
  const res = await api(`/api/inbox/conversations/${state.activeId}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
  state.activeDetail.conversation = { ...state.activeDetail.conversation, ...res.conversation };
  renderActiveThread();
  void loadConversations();
}

async function handleAssignMe() {
  if (!state.activeId || !deps.store?.session?.user?.id) return;
  await api(`/api/inbox/conversations/${state.activeId}`, { method: 'PATCH', body: JSON.stringify({ assignedToUserId: deps.store.session.user.id }) });
  deps.showToast('Assigned to you');
  void loadConversations();
}

function renderWidgetModal() {
  const box = document.getElementById('inbox-widgets-list');
  if (!box) return;
  const origin = window.location.origin;
  box.innerHTML = state.widgets
    .map(
      (w) => `<div class="question-editor-box" style="margin-bottom:10px;">
        <div class="row-inline" style="justify-content:space-between;">
          <strong>${esc(w.name)}</strong>
          <a class="btn btn-primary btn-sm" href="/chat-demo/${encodeURIComponent(w.widgetKey)}" target="_blank" rel="noopener noreferrer">Open Live Demo ↗</a>
        </div>
        <div class="dns-code-box">&lt;script src="${esc(origin)}/chat-widget.js" data-widget-key="${esc(w.widgetKey)}" defer&gt;&lt;/script&gt;</div>
      </div>`
    )
    .join('');
}

async function handleCreateWidget(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const res = await api('/api/chat-widgets', {
    method: 'POST',
    body: JSON.stringify({ name: String(fd.get('name') || 'Website Chat'), brandColor: String(fd.get('brandColor') || '#9A4320'), isOnline: fd.get('isOnline') === 'on' }),
  });
  state.widgets.push(res.widget);
  e.target.reset();
  renderWidgetModal();
  deps.showToast('Chat widget created');
}

function renderSnippetsModal() {
  const box = document.getElementById('inbox-snippets-list');
  if (!box) return;
  box.innerHTML = state.snippets
    .map(
      (s) => `<div class="task-item">
        <div><strong>/${esc(s.shortcut)}</strong> — ${esc(s.title)}<div class="muted" style="font-size:0.75rem;">${esc(s.body)}</div></div>
        <button type="button" class="btn btn-secondary btn-sm btn-del-sn" data-id="${esc(s.id)}">✕</button>
      </div>`
    )
    .join('');
  box.querySelectorAll('.btn-del-sn').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/snippets/${b.dataset.id}`, { method: 'DELETE' });
      state.snippets = state.snippets.filter((x) => x.id !== b.dataset.id);
      renderSnippetsModal();
    })
  );
}

async function handleCreateSnippet(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const res = await api('/api/snippets', {
    method: 'POST',
    body: JSON.stringify({ shortcut: String(fd.get('shortcut') || '').trim(), title: String(fd.get('title') || '').trim(), body: String(fd.get('body') || '').trim() }),
  });
  state.snippets.push(res.snippet);
  e.target.reset();
  renderSnippetsModal();
  deps.showToast(`Snippet /${res.snippet.shortcut} saved`);
}

// ==========================================
// META WHATSAPP CLOUD API (24h Window, Template Picker & Settings Modal)
// ==========================================
function renderWhatsAppComposerState() {
  const banner = document.getElementById('inbox-wa-window-banner');
  const tplBar = document.getElementById('inbox-wa-template-bar');
  const sendBtn = document.getElementById('btn-inbox-send');
  const ch = document.getElementById('inbox-reply-channel')?.value || state.activeDetail?.conversation?.channel;
  const isWa = state.composerMode !== 'internal_note' && ch === 'whatsapp' && Boolean(state.activeDetail);
  if (!banner || !tplBar) return;
  if (!isWa) {
    banner.classList.add('hidden');
    tplBar.classList.add('hidden');
    if (sendBtn && state.composerMode !== 'internal_note') sendBtn.disabled = false;
    return;
  }

  const contact = state.activeDetail?.contact;
  const win = state.activeDetail?.conversation?.whatsappWindow || { open: false, remainingMs: 0 };
  const approved = (state.waTemplates || []).filter((t) => String(t.status).toUpperCase() === 'APPROVED');

  const tplSel = document.getElementById('inbox-wa-template-select');
  if (tplSel) {
    tplSel.innerHTML = approved.length
      ? approved.map((t) => `<option value="${esc(t.name)}" data-lang="${esc(t.language)}">${esc(t.name)} (${esc(t.language)})</option>`).join('')
      : '<option value="">No approved templates synced</option>';
    updateWaTemplatePreview();
  }

  if (contact?.dndWhatsapp) {
    banner.className = 'status-banner warn';
    banner.textContent = 'This contact opted out of WhatsApp messages (STOP/UNSUBSCRIBE). Outbound sends are blocked until they reply START.';
    banner.classList.remove('hidden');
    tplBar.classList.add('hidden');
    if (sendBtn) sendBtn.disabled = true;
    return;
  }

  if (win.open) {
    const hrs = Math.floor(win.remainingMs / 3_600_000);
    const mins = Math.floor((win.remainingMs % 3_600_000) / 60_000);
    banner.className = 'status-banner ok';
    banner.textContent = `WhatsApp 24h customer service window open · ${hrs}h ${mins}m left for free-form replies.`;
    banner.classList.remove('hidden');
    tplBar.classList.toggle('hidden', approved.length === 0);
    if (sendBtn) sendBtn.disabled = false;
  } else {
    banner.className = 'status-banner warn';
    banner.textContent = 'Outside the 24-hour WhatsApp window — select an approved Meta template below to re-engage this contact.';
    banner.classList.remove('hidden');
    tplBar.classList.remove('hidden');
    if (sendBtn) sendBtn.disabled = true;
  }
}

function updateWaTemplatePreview() {
  const prev = document.getElementById('inbox-wa-template-preview');
  const sel = document.getElementById('inbox-wa-template-select');
  const varsRaw = document.getElementById('inbox-wa-template-vars')?.value || '';
  if (!prev || !sel) return;
  const tpl = (state.waTemplates || []).find((t) => t.name === sel.value);
  if (!tpl) {
    prev.textContent = 'Connect WhatsApp and sync approved Meta templates to send outside 24h.';
    return;
  }
  const vars = varsRaw.split(',').map((s) => s.trim());
  const rendered = String(tpl.bodyText || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, i) => vars[Number(i) - 1] || `{{${i}}}`);
  prev.textContent = rendered ? `Preview: ${rendered}` : `Template: ${tpl.name}`;
}

async function handleSendWaTemplate() {
  if (!state.activeId) return;
  const sel = document.getElementById('inbox-wa-template-select');
  const tplName = sel?.value;
  if (!tplName) {
    deps.showToast('Sync an approved Meta template first.', { type: 'warning' });
    return;
  }
  const lang = sel.selectedOptions?.[0]?.getAttribute('data-lang') || 'en_US';
  const vars = (document.getElementById('inbox-wa-template-vars')?.value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const btn = document.getElementById('btn-inbox-wa-send-template');
  const run = async () => {
    try {
      const res = await api(`/api/whatsapp/conversations/${state.activeId}/send-template`, {
        method: 'POST',
        body: JSON.stringify({ templateName: tplName, templateLanguage: lang, variables: vars }),
      });
      if (res.message && state.activeDetail && !state.activeDetail.messages.some((m) => m.id === res.message.id)) {
        state.activeDetail.messages.push(res.message);
        renderTimeline();
      }
      deps.showToast(`WhatsApp template "${tplName}" sent!`, { type: 'success' });
      void loadConversations();
    } catch (err) {
      deps.showToast(err, { type: 'error', context: 'sending WhatsApp template' });
    }
  };
  await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(btn, 'Sending...', run) : run());
}

async function loadWhatsAppMeta() {
  try {
    const [aRes, tRes, cRes] = await Promise.all([
      api('/api/whatsapp/accounts'),
      api('/api/whatsapp/templates'),
      api('/api/whatsapp/consent-logs'),
    ]);
    state.waAccounts = aRes.accounts || [];
    state.waTemplates = tRes.templates || [];
    state.waConsentLogs = cRes.logs || [];
    renderWhatsAppModal();
    renderWhatsAppComposerState();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'loading WhatsApp settings' });
  }
}

function renderWhatsAppModal() {
  const acctBox = document.getElementById('wa-accounts-list');
  const tplBox = document.getElementById('wa-templates-list');
  const logBox = document.getElementById('wa-consent-logs-list');

  if (acctBox) {
    acctBox.innerHTML = state.waAccounts.length
      ? state.waAccounts
          .map((a) => {
            const pillCls = a.status === 'connected' ? 'pill-green' : a.status === 'error' ? 'pill-red' : 'pill-amber';
            const errHtml = a.lastError ? `<div role="alert" style="margin-top:4px;font-size:0.74rem;color:var(--danger-text);">${esc(a.lastError)}</div>` : '';
            return `<div class="task-item" style="align-items:flex-start;">
              <div>
                <strong>${esc(a.displayName)}</strong> <span class="pill ${pillCls}">${esc(a.status)}</span>
                <div class="muted" style="font-size:0.73rem;">Phone ID: <code>${esc(a.phoneNumberId)}</code> · WABA: <code>${esc(a.wabaId || '—')}</code></div>
                <div class="muted" style="font-size:0.72rem;">Verify Token: <code>${esc(a.verifyToken)}</code> · Access Token: ${a.hasAccessToken ? 'Saved (encrypted)' : 'Missing'}</div>
                ${errHtml}
              </div>
              <button type="button" class="btn btn-secondary btn-sm btn-wa-sync" data-id="${esc(a.id)}">Sync Templates</button>
            </div>`;
          })
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No WhatsApp accounts connected yet.</div>';

    acctBox.querySelectorAll('.btn-wa-sync').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const run = async () => {
          try {
            const r = await api(`/api/whatsapp/accounts/${btn.dataset.id}/sync-templates`, { method: 'POST' });
            deps.showToast(`Synced ${r.syncedCount} WhatsApp templates!`, { type: 'success' });
          } catch (err) {
            deps.showToast(err, { type: 'error', context: 'syncing WhatsApp templates' });
          } finally {
            await loadWhatsAppMeta();
          }
        };
        await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(btn, 'Syncing...', run) : run());
      })
    );
  }

  if (tplBox) {
    tplBox.innerHTML = state.waTemplates.length
      ? state.waTemplates
          .map(
            (t) => `<div class="task-item">
              <div><strong>${esc(t.name)}</strong> <span class="muted">(${esc(t.language)})</span><div class="muted" style="font-size:0.73rem;">${esc(t.bodyText || '')}</div></div>
              <span class="pill ${t.status === 'APPROVED' ? 'pill-green' : t.status === 'REJECTED' ? 'pill-red' : 'pill-amber'}">${esc(t.status)}</span>
            </div>`
          )
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No templates synced yet.</div>';
  }

  if (logBox) {
    logBox.innerHTML = state.waConsentLogs.length
      ? state.waConsentLogs
          .slice(0, 15)
          .map(
            (l) => `<div class="task-item">
              <span><strong>${esc(l.phoneE164 || 'Contact')}</strong> · <code>${esc(l.keyword)}</code> (${esc(l.source)})</span>
              <span class="pill ${l.action === 'opt_out' ? 'pill-red' : 'pill-green'}">${esc(l.action)}</span>
            </div>`
          )
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No consent events recorded yet.</div>';
  }
}

async function handleSaveWaAccount(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/whatsapp/accounts', {
      method: 'POST',
      body: JSON.stringify({
        displayName: String(fd.get('displayName') || '').trim(),
        displayPhoneNumber: String(fd.get('displayPhoneNumber') || '').trim(),
        phoneNumberId: String(fd.get('phoneNumberId') || '').trim(),
        wabaId: String(fd.get('wabaId') || '').trim(),
        accessToken: String(fd.get('accessToken') || '').trim() || undefined,
        appSecret: String(fd.get('appSecret') || '').trim() || undefined,
        verifyToken: String(fd.get('verifyToken') || '').trim() || undefined,
      }),
    });
    e.target.reset();
    deps.showToast('WhatsApp account saved with encrypted credentials.', { type: 'success' });
    await loadWhatsAppMeta();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'saving WhatsApp account' });
  }
}
