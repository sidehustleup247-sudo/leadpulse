// Step 5 of 14: 24/7 AI Conversation Agent ("AI Employee") Admin UI
// Grounded RAG Knowledge Base (FAQ/Text/PDF/URL), Multi-Provider BYOK, Safety Caps & Audit Log

const aiState = {
  providers: [],
  agents: [],
  activeAgentId: null,
  sources: [],
  runs: [],
  summary: { runs: 0, tokens: 0, costMicros: 0, escalated: 0 },
  calendars: [],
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

const PROVIDER_MODELS = {
  openai: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o'],
  gemini: ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-1.5-pro'],
  anthropic: ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest'],
};

function fmtUsdMicros(micros) {
  return `$${(Number(micros || 0) / 1_000_000).toFixed(4)}`;
}

export function initAiAgentModule(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.getElementById('btn-ai-refresh')?.addEventListener('click', () => void refreshAiAgentView());
  document.getElementById('ai-agent-provider')?.addEventListener('change', (e) => {
    populateModelOptions(e.target.value, '');
    renderProviderStatusNote(e.target.value);
  });
  document.getElementById('ai-agent-form')?.addEventListener('submit', (e) => void handleSaveAgent(e));
  document.getElementById('ai-kb-text-form')?.addEventListener('submit', (e) => void handleAddKbText(e));
  document.getElementById('ai-kb-url-form')?.addEventListener('submit', (e) => void handleAddKbUrl(e));
  document.getElementById('ai-kb-pdf-form')?.addEventListener('submit', (e) => void handleAddKbPdf(e));
  document.getElementById('ai-kb-search-form')?.addEventListener('submit', (e) => void handleSearchKb(e));
}

function populateModelOptions(provider, selectedModel) {
  const sel = document.getElementById('ai-agent-model');
  if (!sel) return;
  const models = PROVIDER_MODELS[provider] || PROVIDER_MODELS.openai;
  sel.innerHTML = models
    .map((m) => `<option value="${esc(m)}" ${m === selectedModel ? 'selected' : ''}>${esc(m)}</option>`)
    .join('');
}

function renderProviderStatusNote(provider) {
  const note = document.getElementById('ai-provider-key-note');
  if (!note) return;
  const info = aiState.providers.find((p) => p.provider === provider);
  const agent = aiState.agents.find((a) => a.id === aiState.activeAgentId);
  if (!info) return;
  if (agent?.hasByokKey && agent.provider === provider) {
    note.textContent = `Workspace BYOK key saved (encrypted). Calls bill directly to your ${info.label} account.`;
    note.className = 'status-banner ok';
  } else if (info.envConfigured) {
    note.textContent = `${info.label} server key is configured. Usage is tracked atomically in your workspace wallet.`;
    note.className = 'status-banner ok';
  } else {
    note.textContent = `${info.label} server key is not set yet. Save a workspace BYOK API key below to activate live responses.`;
    note.className = 'status-banner warn';
  }
}

export async function refreshAiAgentView() {
  const hint = document.getElementById('ai-auth-hint');
  const body = document.getElementById('ai-workspace-body');
  if (!deps.store?.session) {
    hint?.classList.remove('hidden');
    body?.classList.add('hidden');
    return;
  }
  hint?.classList.add('hidden');
  body?.classList.remove('hidden');

  try {
    const [provRes, agentRes, kbRes, runRes, calRes] = await Promise.all([
      api('/api/ai/providers'),
      api('/api/ai/agents'),
      api('/api/ai/knowledge'),
      api('/api/ai/runs'),
      api('/api/calendars').catch(() => ({ calendars: [] })),
    ]);
    aiState.providers = provRes.providers || [];
    aiState.agents = agentRes.agents || [];
    aiState.sources = kbRes.sources || [];
    aiState.runs = runRes.runs || [];
    aiState.summary = runRes.summary || { runs: 0, tokens: 0, costMicros: 0, escalated: 0 };
    aiState.calendars = calRes.calendars || [];
    if (!aiState.activeAgentId && aiState.agents[0]) aiState.activeAgentId = aiState.agents[0].id;

    renderProviderCards();
    renderAgentForm();
    renderKnowledgeSources();
    renderRunsLog();
  } catch (err) {
    deps.showToast(err, { type: 'error', context: 'loading AI Agent', retry: () => refreshAiAgentView() });
  }
}

function renderProviderCards() {
  const box = document.getElementById('ai-provider-badges');
  if (!box) return;
  box.innerHTML = aiState.providers
    .map((p) => {
      const cls = p.envConfigured ? 'pill-green' : 'pill-amber';
      const lbl = p.envConfigured ? 'Server Key Ready' : 'BYOK Required';
      return `<span class="pill ${cls}" style="font-size:0.74rem;">${esc(p.label)}: ${esc(lbl)}</span>`;
    })
    .join(' ');
}

function renderAgentForm() {
  const form = document.getElementById('ai-agent-form');
  if (!form) return;
  const agent = aiState.agents.find((a) => a.id === aiState.activeAgentId) || null;
  const calSel = document.getElementById('ai-agent-calendar');
  if (calSel) {
    calSel.innerHTML =
      '<option value="">All active workspace calendars</option>' +
      aiState.calendars.map((c) => `<option value="${esc(c.id)}" ${agent?.defaultCalendarId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  }

  if (agent) {
    form.elements.name.value = agent.name || '';
    form.elements.provider.value = agent.provider || 'openai';
    populateModelOptions(agent.provider || 'openai', agent.model || '');
    form.elements.tone.value = agent.tone || 'friendly';
    form.elements.autoReplyMode.value = agent.autoReplyMode || 'suggest';
    form.elements.maxTurnsPerThread.value = String(agent.maxTurnsPerThread ?? 6);
    form.elements.confidenceThreshold.value = String(agent.confidenceThreshold ?? 65);
    form.elements.dailyCostCapDollars.value = (Number(agent.dailyCostCapMicros || 5_000_000) / 1_000_000).toFixed(2);
    form.elements.maxDailyRuns.value = String(agent.maxDailyRuns ?? 500);
    form.elements.systemInstructions.value = agent.systemInstructions || '';
    form.elements.escalationMessage.value = agent.escalationMessage || 'I am looping in a team member to help you right away.';
    form.elements.allowCalendarTools.checked = Boolean(agent.allowCalendarTools);
    form.elements.allowCrmTools.checked = Boolean(agent.allowCrmTools);
    form.elements.isActive.checked = Boolean(agent.isActive);
    form.elements.apiKey.value = '';
    form.elements.clearByokKey.checked = false;
    const bh = agent.businessHours || {};
    form.elements.bhEnabled.checked = Boolean(bh.enabled);
    form.elements.bhTimezone.value = bh.timezone || 'UTC';
    form.elements.bhOpen.value = bh.openTime || '09:00';
    form.elements.bhClose.value = bh.closeTime || '17:00';
    const enabled = new Set(agent.enabledChannels || []);
    form.querySelectorAll('input[name="enabledChannel"]').forEach((cb) => {
      cb.checked = enabled.has(cb.value);
    });
    const badge = document.getElementById('ai-byok-badge');
    if (badge) badge.textContent = agent.hasByokKey ? 'Encrypted BYOK key stored' : 'No BYOK key stored';
  } else {
    populateModelOptions(form.elements.provider.value || 'openai', '');
    const badge = document.getElementById('ai-byok-badge');
    if (badge) badge.textContent = 'No BYOK key stored';
  }
  renderProviderStatusNote(form.elements.provider.value || 'openai');
}

async function handleSaveAgent(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  const channels = Array.from(form.querySelectorAll('input[name="enabledChannel"]:checked')).map((el) => el.value);
  const payload = {
    name: form.elements.name.value.trim(),
    provider: form.elements.provider.value,
    model: form.elements.model.value,
    tone: form.elements.tone.value,
    autoReplyMode: form.elements.autoReplyMode.value,
    maxTurnsPerThread: Number(form.elements.maxTurnsPerThread.value || 6),
    confidenceThreshold: Number(form.elements.confidenceThreshold.value || 65),
    dailyCostCapMicros: Math.max(10_000, Math.round(Number(form.elements.dailyCostCapDollars.value || 5) * 1_000_000)),
    maxDailyRuns: Number(form.elements.maxDailyRuns.value || 500),
    systemInstructions: form.elements.systemInstructions.value.trim(),
    escalationMessage: form.elements.escalationMessage.value.trim(),
    allowCalendarTools: Boolean(form.elements.allowCalendarTools.checked),
    allowCrmTools: Boolean(form.elements.allowCrmTools.checked),
    defaultCalendarId: form.elements.defaultCalendarId.value || null,
    isActive: Boolean(form.elements.isActive.checked),
    enabledChannels: channels,
    businessHours: {
      enabled: Boolean(form.elements.bhEnabled.checked),
      timezone: form.elements.bhTimezone.value.trim() || 'UTC',
      openTime: form.elements.bhOpen.value || '09:00',
      closeTime: form.elements.bhClose.value || '17:00',
      days: [1, 2, 3, 4, 5],
    },
    ...(form.elements.apiKey.value.trim() ? { apiKey: form.elements.apiKey.value.trim() } : {}),
    clearByokKey: Boolean(form.elements.clearByokKey.checked),
  };

  const run = async () => {
    try {
      const existingId = aiState.activeAgentId;
      const res = existingId
        ? await api(`/api/ai/agents/${existingId}`, { method: 'PATCH', body: JSON.stringify(payload) })
        : await api('/api/ai/agents', { method: 'POST', body: JSON.stringify(payload) });
      aiState.activeAgentId = res.agent.id;
      deps.showToast('AI Agent settings saved securely!');
      await refreshAiAgentView();
    } catch (err) {
      deps.showToast(err, { type: 'error', context: 'saving AI Agent' });
    }
  };
  await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(submitBtn, 'Saving...', run) : run());
}

function renderKnowledgeSources() {
  const box = document.getElementById('ai-kb-sources-list');
  if (!box) return;
  if (!aiState.sources.length) {
    box.innerHTML = window.__lpEmptyState
      ? window.__lpEmptyState({
          title: 'No knowledge indexed yet',
          body: 'Add FAQs, policies, PDFs, or HTTPS pages so AI replies stay strictly grounded in your business.',
        })
      : '<div class="muted" style="font-size:0.82rem;">No knowledge sources indexed yet.</div>';
    return;
  }
  box.innerHTML = aiState.sources
    .map(
      (s) => `<div class="row-inline" style="justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);gap:8px;flex-wrap:wrap;">
        <div>
          <strong style="font-size:0.84rem;">${esc(s.title)}</strong>
          <div class="muted" style="font-size:0.74rem;">${esc(s.sourceType.toUpperCase())} · ${Number(s.chunkCount || 0)} chunks${s.sourceUrl ? ` · ${esc(s.sourceUrl)}` : ''}</div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm btn-ai-del-kb" data-id="${esc(s.id)}">Remove</button>
      </div>`
    )
    .join('');

  box.querySelectorAll('.btn-ai-del-kb').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/ai/knowledge/${btn.dataset.id}`, { method: 'DELETE' });
        deps.showToast('Knowledge source removed');
        await refreshAiAgentView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

async function handleAddKbText(e) {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    await api('/api/ai/knowledge/text', {
      method: 'POST',
      body: JSON.stringify({
        agentId: aiState.activeAgentId,
        sourceType: f.elements.sourceType.value,
        title: f.elements.title.value.trim(),
        content: f.elements.content.value.trim(),
      }),
    });
    f.reset();
    deps.showToast('Knowledge document chunked & indexed for RAG!');
    await refreshAiAgentView();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleAddKbUrl(e) {
  e.preventDefault();
  const f = e.currentTarget;
  const btn = f.querySelector('button[type="submit"]');
  const run = async () => {
    try {
      await api('/api/ai/knowledge/url', {
        method: 'POST',
        body: JSON.stringify({
          agentId: aiState.activeAgentId,
          title: f.elements.title.value.trim() || undefined,
          url: f.elements.url.value.trim(),
        }),
      });
      f.reset();
      deps.showToast('URL fetched & indexed for RAG!');
      await refreshAiAgentView();
    } catch (err) {
      deps.showToast(err, { type: 'error' });
    }
  };
  await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(btn, 'Importing...', run) : run());
}

async function handleAddKbPdf(e) {
  e.preventDefault();
  const f = e.currentTarget;
  const file = f.elements.pdfFile.files?.[0];
  if (!file) return deps.showToast('Select a PDF file first.', { type: 'warning' });
  if (file.size > 5 * 1024 * 1024) return deps.showToast('PDF must be under 5 MB.', { type: 'warning' });
  const btn = f.querySelector('button[type="submit"]');
  const run = async () => {
    try {
      const b64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read PDF file.'));
        reader.readAsDataURL(file);
      });
      await api('/api/ai/knowledge/pdf', {
        method: 'POST',
        body: JSON.stringify({
          agentId: aiState.activeAgentId,
          title: f.elements.title.value.trim() || file.name,
          pdfBase64: b64,
        }),
      });
      f.reset();
      deps.showToast('PDF extracted & indexed for RAG!');
      await refreshAiAgentView();
    } catch (err) {
      deps.showToast(err, { type: 'error' });
    }
  };
  await (window.__lpFeedback ? window.__lpFeedback.withButtonLoading(btn, 'Indexing...', run) : run());
}

async function handleSearchKb(e) {
  e.preventDefault();
  const q = e.currentTarget.elements.query.value.trim();
  const out = document.getElementById('ai-kb-search-results');
  if (!q || !out) return;
  try {
    const res = await api('/api/ai/knowledge/search', { method: 'POST', body: JSON.stringify({ query: q }) });
    const chunks = res.chunks || [];
    if (!chunks.length) {
      out.innerHTML = '<div class="muted" style="font-size:0.8rem;">No matching knowledge chunks found — the AI would escalate rather than hallucinate.</div>';
      return;
    }
    out.innerHTML = chunks
      .map(
        (c) => `<div style="padding:8px;border:1px solid var(--border);border-radius:8px;margin-top:6px;background:var(--surface-sidebar);font-size:0.78rem;">
          <div class="row-inline" style="justify-content:space-between;">
            <strong>${esc(c.sourceTitle || 'Source')}</strong>
            <span class="pill pill-slate">score ${Number(c.score || 0).toFixed(2)}</span>
          </div>
          <div class="muted" style="margin-top:4px;white-space:pre-wrap;">${esc(c.content.slice(0, 320))}${c.content.length > 320 ? '…' : ''}</div>
        </div>`
      )
      .join('');
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderRunsLog() {
  const s = aiState.summary || {};
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  set('ai-stat-runs', String(s.runs || 0));
  set('ai-stat-tokens', Number(s.tokens || 0).toLocaleString());
  set('ai-stat-cost', fmtUsdMicros(s.costMicros || 0));
  set('ai-stat-escalated', String(s.escalated || 0));

  const tbody = document.getElementById('ai-runs-tbody');
  if (!tbody) return;
  if (!aiState.runs.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="padding:12px;">${
      window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No AI replies logged yet',
            body: 'Open any Inbox conversation and click "Draft with AI" to test your assistant.',
          })
        : 'No AI runs recorded yet.'
    }</td></tr>`;
    return;
  }
  tbody.innerHTML = aiState.runs
    .map((r) => {
      const statusCls = r.status === 'completed' ? 'pill-green' : r.status === 'escalated' ? 'pill-amber' : 'pill-red';
      const tools = Array.isArray(r.toolCallsJson) && r.toolCallsJson.length
        ? r.toolCallsJson.map((t) => esc(t.name)).join(', ')
        : '—';
      return `<tr>
        <td style="font-size:0.78rem;white-space:nowrap;">${new Date(r.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
        <td><span class="pill pill-slate">${esc(r.mode)}</span></td>
        <td style="font-size:0.78rem;">${esc(r.provider)} / ${esc(r.model)}</td>
        <td style="font-size:0.78rem;font-variant-numeric:tabular-nums;">${Number(r.totalTokens || 0).toLocaleString()}</td>
        <td style="font-size:0.78rem;font-variant-numeric:tabular-nums;">${fmtUsdMicros(r.costMicros)}</td>
        <td style="font-size:0.78rem;font-variant-numeric:tabular-nums;">${Number(r.confidence || 0)}%</td>
        <td><span class="pill ${statusCls}">${esc(r.status)}</span> <span class="muted" style="font-size:0.72rem;">${tools}</span></td>
      </tr>`;
    })
    .join('');
}
