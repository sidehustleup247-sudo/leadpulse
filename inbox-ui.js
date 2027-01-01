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
  socialProviders: [],
  socialConnections: [],
  socialRules: [],
  socialEvents: [],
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

const CHANNEL_LABELS = {
  web_chat: 'Web Chat',
  whatsapp: 'WhatsApp',
  instagram_dm: 'Instagram DM',
  facebook_messenger: 'Messenger',
  tiktok_dm: 'TikTok DM',
  linkedin_dm: 'LinkedIn DM',
  sms: 'SMS',
  mms: 'MMS',
  email: 'Email',
  call: 'Call',
  review: 'Review',
  internal_note: 'Note',
};

function channelIconSvg(channel) {
  const s = 'width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  switch (channel) {
    case 'instagram_dm':
      return `<svg ${s}><rect width="20" height="20" x="2" y="2" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>`;
    case 'facebook_messenger':
      return `<svg ${s}><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="m8 13 3-3 2 2 3-3"/></svg>`;
    case 'tiktok_dm':
      return `<svg ${s}><path d="M9 12a4 4 0 1 0 4 4V4a5 5 0 0 0 5 5"/></svg>`;
    case 'linkedin_dm':
      return `<svg ${s}><rect width="20" height="20" x="2" y="2" rx="3"/><path d="M8 11v5"/><path d="M8 8h.01"/><path d="M12 16v-5"/><path d="M16 16v-3a2 2 0 0 0-4 0"/></svg>`;
    case 'whatsapp':
      return `<svg ${s}><path d="M3 21l1.65-3.8a9 9 0 1 1 3.4 2.9L3 21"/><path d="M9 10a.5.5 0 0 0 1 0V9a.5.5 0 0 0-1 0v1a5 5 0 0 0 5 5h1a.5.5 0 0 0 0-1h-1"/></svg>`;
    case 'sms':
    case 'mms':
      return `<svg ${s}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
    case 'email':
      return `<svg ${s}><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`;
    case 'call':
      return `<svg ${s}><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>`;
    case 'review':
      return `<svg ${s}><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    default:
      return `<svg ${s}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
  }
}

function channelBadgeHtml(channel) {
  const lbl = CHANNEL_LABELS[channel] || channel;
  return `<span class="pill pill-slate" style="display:inline-flex;align-items:center;gap:4px;">${channelIconSvg(channel)}<span>${esc(lbl)}</span></span>`;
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
  document.getElementById('btn-inbox-ai-toggle')?.addEventListener('click', () => void handleToggleAiPause());
  document.getElementById('btn-inbox-ai-draft')?.addEventListener('click', () => void handleDraftWithAi());
  document.getElementById('btn-inbox-open-ai')?.addEventListener('click', () => window.__lpSwitchTab?.('ai'));
  document.getElementById('btn-wf-open-ai')?.addEventListener('click', () => window.__lpSwitchTab?.('ai'));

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

  document.getElementById('btn-inbox-open-social')?.addEventListener('click', () => {
    const wh = document.getElementById('social-webhook-url');
    if (wh) wh.textContent = `${window.location.origin}/api/webhooks/social`;
    document.getElementById('inbox-social-modal')?.classList.remove('hidden');
    void loadSocialMeta();
  });
  document.getElementById('btn-close-social-modal')?.addEventListener('click', () => {
    document.getElementById('inbox-social-modal')?.classList.add('hidden');
  });
  document.getElementById('social-conn-form')?.addEventListener('submit', (e) => void handleSaveSocialConn(e));
  document.getElementById('social-rule-form')?.addEventListener('submit', (e) => void handleSaveSocialRule(e));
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
            ${channelBadgeHtml(c.channel)}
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
  const aiPausedBadge = d.conversation.aiPaused ? `<span class="pill pill-amber">AI Paused</span>` : '';
  document.getElementById('inbox-hdr-meta').innerHTML = `${channelBadgeHtml(d.conversation.channel)} <span class="pill pill-blue">${esc(d.conversation.status)}</span> ${formatSla(d.conversation.sla)} ${aiPausedBadge}`;
  const aiToggleBtn = document.getElementById('btn-inbox-ai-toggle');
  if (aiToggleBtn) {
    aiToggleBtn.textContent = d.conversation.aiPaused ? 'Resume AI' : 'Pause AI';
    aiToggleBtn.title = d.conversation.aiPaused
      ? `AI paused${d.conversation.aiPausedReason ? `: ${d.conversation.aiPausedReason}` : ''}. Click to resume.`
      : `AI active (${Number(d.conversation.aiTurnsCount || 0)} turns used). Click to pause for human takeover.`;
  }
  document.getElementById('inbox-ai-draft-banner')?.classList.add('hidden');
  document.getElementById('btn-inbox-star').textContent = d.conversation.isStarred ? '★ Starred' : '☆ Star';
  document.getElementById('btn-inbox-close').textContent = d.conversation.status === 'closed' ? 'Reopen' : 'Close';

  const chSel = document.getElementById('inbox-reply-channel');
  if (chSel && ['web_chat', 'whatsapp', 'instagram_dm', 'facebook_messenger', 'tiktok_dm', 'linkedin_dm', 'sms', 'mms', 'email'].includes(d.conversation.channel)) {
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
      const storyPill = meta.isStoryReply
        ? `<div style="margin-bottom:3px;"><span class="pill pill-amber" style="font-size:0.68rem;">Story Reply</span></div>`
        : '';
      const statusTick = (m.channel === 'whatsapp' || m.channel === 'instagram_dm' || m.channel === 'facebook_messenger') && m.direction === 'outbound'
        ? ` · ${m.status === 'read' ? 'Read' : m.status === 'delivered' ? 'Delivered' : m.status === 'failed' ? 'Failed' : 'Sent'}`
        : '';
      return `<div class="inbox-bubble ${cls}">
        ${cls === 'internal' ? '<div style="font-size:0.68rem;font-weight:700;color:#854d0e;margin-bottom:2px;">🔒 INTERNAL TEAM NOTE (Hidden from visitor)</div>' : ''}
        ${storyPill}
        <div style="white-space:pre-wrap;">${esc(m.body)}</div>
        ${waLoc}${atts}${ment}
        <div class="inbox-bubble-time" style="display:flex;align-items:center;gap:4px;">${channelIconSvg(m.channel)}<span>${new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${esc(CHANNEL_LABELS[m.channel] || m.channel)}${statusTick}</span></div>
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
      if (!isInternal && state.activeDetail?.conversation) {
        state.activeDetail.conversation.aiPaused = true;
        state.activeDetail.conversation.aiPausedReason = 'Human agent replied';
        const aiToggleBtn = document.getElementById('btn-inbox-ai-toggle');
        if (aiToggleBtn) aiToggleBtn.textContent = 'Resume AI';
      }
      document.getElementById('inbox-ai-draft-banner')?.classList.add('hidden');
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

async function handleToggleAiPause() {
  if (!state.activeDetail || !state.activeId) return;
  const nextPaused = !state.activeDetail.conversation.aiPaused;
  try {
    const res = await api(`/api/ai/conversations/${state.activeId}/pause`, {
      method: 'PATCH',
      body: JSON.stringify({
        paused: nextPaused,
        resetTurns: !nextPaused,
        reason: nextPaused ? 'Human agent paused AI on this thread' : '',
      }),
    });
    state.activeDetail.conversation = { ...state.activeDetail.conversation, ...res.conversation };
    renderActiveThread();
    deps.showToast(nextPaused ? 'AI paused on this thread — you have full control.' : 'AI resumed on this thread.');
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'toggling AI takeover' });
  }
}

async function handleDraftWithAi() {
  if (!state.activeId) return;
  const btn = document.getElementById('btn-inbox-ai-draft');
  const ta = document.getElementById('inbox-composer-input');
  const banner = document.getElementById('inbox-ai-draft-banner');
  const run = async () => {
    try {
      const res = await api(`/api/ai/conversations/${state.activeId}/draft`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (ta && res.draft) {
        ta.value = res.draft;
        ta.focus();
        updateSmsSegmentBar();
      }
      if (banner) {
        const srcs = (res.retrievedChunks || []).map((c) => esc(c.title || 'KB')).join(', ');
        const tools = (res.toolCalls || []).map((t) => esc(t.name)).join(', ');
        if (res.escalated) {
          banner.className = 'status-banner warn';
          banner.innerHTML = `<strong>Escalation recommended:</strong> ${esc(res.escalationReason || 'Human review required.')} Review before sending or take over directly.`;
        } else {
          banner.className = 'status-banner ok';
          banner.innerHTML = `<strong>AI draft ready</strong> · Confidence ${Number(res.confidence || 0)}% · ${(Number(res.inputTokens || 0) + Number(res.outputTokens || 0)).toLocaleString()} tok${srcs ? ` · Sources: ${srcs}` : ''}${tools ? ` · Tools: ${tools}` : ''}`;
        }
        banner.classList.remove('hidden');
      }
      deps.showToast('AI draft inserted for your review (not sent).');
    } catch (err) {
      deps.showToast(err, { type: 'error', context: 'drafting AI reply' });
    }
  };
  await (window.__lpFeedback && btn ? window.__lpFeedback.withButtonLoading(btn, 'Drafting...', run) : run());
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
  const isMetaDm = state.composerMode !== 'internal_note' && (ch === 'instagram_dm' || ch === 'facebook_messenger') && Boolean(state.activeDetail);
  const isPartnerPending = state.composerMode !== 'internal_note' && (ch === 'tiktok_dm' || ch === 'linkedin_dm') && Boolean(state.activeDetail);
  if (!banner || !tplBar) return;
  if (isPartnerPending) {
    const name = ch === 'tiktok_dm' ? 'TikTok DMs' : 'LinkedIn Messaging';
    banner.className = 'status-banner warn';
    banner.textContent = `${name}: Pending Partner API Approval — configure developer keys in Social DMs before sending.`;
    banner.classList.remove('hidden');
    tplBar.classList.add('hidden');
    if (sendBtn) sendBtn.disabled = true;
    return;
  }
  if (isMetaDm) {
    const metaWin = state.activeDetail?.conversation?.metaWindow || state.activeDetail?.conversation?.whatsappWindow || { open: false, remainingMs: 0 };
    const chLabel = ch === 'instagram_dm' ? 'Instagram DM' : 'Facebook Messenger';
    tplBar.classList.add('hidden');
    if (metaWin.open) {
      const hrs = Math.floor(metaWin.remainingMs / 3_600_000);
      const mins = Math.floor((metaWin.remainingMs % 3_600_000) / 60_000);
      banner.className = 'status-banner ok';
      banner.textContent = `${chLabel} 24h messaging window open · ${hrs}h ${mins}m left.`;
      banner.classList.remove('hidden');
      if (sendBtn) sendBtn.disabled = false;
    } else {
      banner.className = 'status-banner warn';
      banner.textContent = `Outside Meta's 24-hour messaging window for ${chLabel}. Wait for a new message or trigger a comment-to-DM reply.`;
      banner.classList.remove('hidden');
      if (sendBtn) sendBtn.disabled = true;
    }
    return;
  }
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

// ==========================================
// SOCIAL DM CHANNELS (IG / FB / Comment-to-DM / TikTok / LinkedIn)
// ==========================================
async function loadSocialMeta() {
  try {
    const [pRes, cRes, rRes, eRes] = await Promise.all([
      api('/api/social/providers'),
      api('/api/social/connections'),
      api('/api/social/comment-rules'),
      api('/api/social/comment-events'),
    ]);
    state.socialProviders = pRes.providers || [];
    state.socialConnections = cRes.connections || [];
    state.socialRules = rRes.rules || [];
    state.socialEvents = eRes.events || [];
    const oauthBtn = document.getElementById('btn-social-meta-oauth');
    if (oauthBtn) oauthBtn.classList.toggle('hidden', !pRes.metaOauthConfigured);
    renderSocialModal();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'loading Social DM settings' });
  }
}

function renderSocialModal() {
  const provGrid = document.getElementById('social-providers-grid');
  const connBox = document.getElementById('social-connections-list');
  const ruleSel = document.getElementById('social-rule-conn-select');
  const ruleBox = document.getElementById('social-rules-list');
  const evtBox = document.getElementById('social-events-list');

  if (provGrid) {
    provGrid.innerHTML = state.socialProviders
      .map(
        (p) => `<div class="question-editor-box" style="padding:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <div style="display:flex;align-items:center;gap:8px;">
            ${channelIconSvg(p.channel)}
            <div>
              <strong style="font-size:0.84rem;">${esc(CHANNEL_LABELS[p.channel] || p.provider)}</strong>
              ${p.reason ? `<div class="muted" style="font-size:0.71rem;">${esc(p.reason)}</div>` : ''}
            </div>
          </div>
          <span class="pill ${p.available ? 'pill-green' : 'pill-amber'}">${p.available ? 'Ready' : 'Pending Partner API Approval'}</span>
        </div>`
      )
      .join('');
  }

  if (connBox) {
    connBox.innerHTML = state.socialConnections.length
      ? state.socialConnections
          .map(
            (c) => `<div class="task-item">
              <div>
                <strong>${esc(c.accountName)}</strong> <span class="pill ${c.status === 'connected' ? 'pill-green' : c.status === 'pending_approval' ? 'pill-amber' : 'pill-red'}">${esc(c.status)}</span>
                <div class="muted" style="font-size:0.72rem;">${esc(c.provider)} · Page ID: <code>${esc(c.externalPageId)}</code>${c.igBusinessId ? ` · IG: <code>${esc(c.igBusinessId)}</code>` : ''}</div>
              </div>
              <span class="muted" style="font-size:0.72rem;">Token: ${c.hasAccessToken ? 'Encrypted' : 'None'}</span>
            </div>`
          )
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No social accounts connected yet.</div>';
  }

  if (ruleSel) {
    const metaConns = state.socialConnections.filter((c) => c.provider === 'instagram' || c.provider === 'facebook');
    ruleSel.innerHTML = metaConns.length
      ? metaConns.map((c) => `<option value="${esc(c.id)}">${esc(c.accountName)} (${esc(c.provider)})</option>`).join('')
      : '<option value="">Connect IG/FB account first</option>';
  }

  if (ruleBox) {
    ruleBox.innerHTML = state.socialRules.length
      ? state.socialRules
          .map(
            (r) => `<div class="task-item">
              <div><strong>${esc(r.keyword)}</strong> <span class="muted">(${esc(r.matchMode)} · ${esc(r.provider)} · ${r.rateLimitPerHour}/hr)</span><div class="muted" style="font-size:0.72rem;">${esc(r.dmReplyText || 'Triggers Workflow social.comment_matched')}</div></div>
              <button type="button" class="btn btn-secondary btn-sm btn-del-social-rule" data-id="${esc(r.id)}">Delete</button>
            </div>`
          )
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No comment automation rules yet.</div>';

    ruleBox.querySelectorAll('.btn-del-social-rule').forEach((btn) =>
      btn.addEventListener('click', async () => {
        await api(`/api/social/comment-rules/${btn.dataset.id}`, { method: 'DELETE' });
        await loadSocialMeta();
      })
    );
  }

  if (evtBox) {
    evtBox.innerHTML = state.socialEvents.length
      ? state.socialEvents
          .slice(0, 15)
          .map(
            (ev) => `<div class="task-item">
              <span><strong>${esc(ev.authorName || ev.authorId || 'User')}</strong>: "${esc(ev.commentText)}"</span>
              <span class="pill ${ev.status === 'matched' || ev.status === 'dm_sent' ? 'pill-green' : ev.status === 'rate_limited' ? 'pill-amber' : 'pill-slate'}">${esc(ev.status)}</span>
            </div>`
          )
          .join('')
      : '<div class="muted" style="font-size:0.78rem;">No comment events yet.</div>';
  }
}

async function handleSaveSocialConn(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/social/connections', {
      method: 'POST',
      body: JSON.stringify({
        provider: String(fd.get('provider') || 'instagram'),
        accountName: String(fd.get('accountName') || '').trim(),
        externalPageId: String(fd.get('externalPageId') || '').trim(),
        igBusinessId: String(fd.get('igBusinessId') || '').trim(),
        accessToken: String(fd.get('accessToken') || '').trim() || undefined,
        appSecret: String(fd.get('appSecret') || '').trim() || undefined,
        verifyToken: String(fd.get('verifyToken') || '').trim() || undefined,
      }),
    });
    e.target.reset();
    deps.showToast('Social DM connection saved.', { type: 'success' });
    await loadSocialMeta();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'saving social DM connection' });
  }
}

async function handleSaveSocialRule(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/social/comment-rules', {
      method: 'POST',
      body: JSON.stringify({
        connectionId: String(fd.get('connectionId') || ''),
        provider: String(fd.get('provider') || 'instagram'),
        keyword: String(fd.get('keyword') || '').trim(),
        matchMode: String(fd.get('matchMode') || 'contains'),
        postId: String(fd.get('postId') || '').trim(),
        rateLimitPerHour: Number(fd.get('rateLimitPerHour') || 30),
        dmReplyText: String(fd.get('dmReplyText') || '').trim(),
      }),
    });
    e.target.reset();
    deps.showToast('Comment-to-DM rule added!', { type: 'success' });
    await loadSocialMeta();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'adding comment rule' });
  }
}
