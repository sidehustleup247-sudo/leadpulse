// Step 12 of 14: Outbound Sales Accelerators UI
// (Single-Line Power Dialer, Multi-Inbox Cold-Email Rotation & Health Monitor, Waterfall Contact Enrichment)

const obState = {
  dialerSessions: [],
  activeSession: null,
  mailboxes: [],
  enrichmentProviders: [],
  enrichmentJobs: [],
};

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

export function initOutboundAccelerators(providedDeps) {
  deps = { ...deps, ...providedDeps };

  // Power Dialer listeners
  document.getElementById('dialer-create-form')?.addEventListener('submit', (e) => void handleCreateDialerSession(e));
  document.getElementById('btn-dialer-refresh')?.addEventListener('click', () => void refreshDialerData());
  document.querySelectorAll('[data-cpane="dialer"]').forEach((b) =>
    b.addEventListener('click', () => void refreshDialerData())
  );
  document.querySelectorAll('.dialer-disp-btn').forEach((btn) =>
    btn.addEventListener('click', () => void handleDialerDisposition(btn.dataset.disp))
  );

  // Cold-Email Rotation listeners
  document.getElementById('cold-mailbox-form')?.addEventListener('submit', (e) => void handleCreateMailbox(e));
  document.getElementById('btn-cold-refresh')?.addEventListener('click', () => void refreshMailboxesData());
  document.getElementById('btn-cold-next-route')?.addEventListener('click', () => void handleTestRoundRobin());
  document.querySelectorAll('[data-subtab="rotation"]').forEach((b) =>
    b.addEventListener('click', () => void refreshMailboxesData())
  );

  // Waterfall Enrichment listeners
  document.getElementById('enrich-provider-form')?.addEventListener('submit', (e) => void handleSaveEnrichProvider(e));
  document.getElementById('enrich-run-form')?.addEventListener('submit', (e) => void handleRunEnrichment(e));
  document.getElementById('btn-enrich-refresh')?.addEventListener('click', () => void refreshEnrichmentData());
}

export async function refreshOutboundAll() {
  if (!deps.store?.session) return;
  await Promise.allSettled([refreshDialerData(), refreshMailboxesData(), refreshEnrichmentData()]);
}

// ==========================================
// 1. POWER DIALER
// ==========================================
async function refreshDialerData() {
  if (!deps.store?.session) return;
  try {
    const res = await api('/api/dialer/sessions');
    obState.dialerSessions = res.sessions || [];
    if (obState.dialerSessions.length && !obState.activeSession) {
      await loadDialerSession(obState.dialerSessions[0].id);
    } else {
      renderDialer();
    }
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function loadDialerSession(id) {
  const data = await api(`/api/dialer/sessions/${encodeURIComponent(id)}`);
  obState.activeSession = data;
  renderDialer();
}

function renderDialer() {
  const listEl = document.getElementById('dialer-sessions-list');
  if (listEl) {
    listEl.innerHTML = obState.dialerSessions.length
      ? obState.dialerSessions
          .map((s) => `<button type="button" class="btn ${obState.activeSession?.session?.id === s.id ? 'btn-primary' : 'btn-secondary'} btn-sm" data-open-dialer="${esc(s.id)}">${esc(s.name)} (${esc(s.status)})</button>`)
          .join(' ')
      : '<span class="muted" style="font-size:0.8rem;">No dialer queues yet.</span>';
    listEl.querySelectorAll('[data-open-dialer]').forEach((b) =>
      b.addEventListener('click', () => void loadDialerSession(b.dataset.openDialer))
    );
  }

  const card = document.getElementById('dialer-active-card');
  if (!card) return;
  const active = obState.activeSession;
  if (!active || !active.activeItem) {
    card.innerHTML = window.__lpEmptyState
      ? window.__lpEmptyState({
          title: 'No active call queue selected',
          body: 'Create a queue with prospects or manual numbers to start dialing one lead at a time.',
        })
      : '<div class="muted" style="font-size:0.82rem;">Select or create a queue with pending numbers to start dialing.</div>';
    return;
  }
  const it = active.activeItem;
  const elg = active.eligibility || { allowed: true, message: '' };
  const s = active.session;
  card.innerHTML = `
    <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
      <div>
        <strong style="font-size:1rem;">${esc(it.displayName)}</strong>
        <div class="muted" style="font-size:0.8rem;">${esc(it.phoneE164 || it.phoneRaw || 'No valid phone')} · TZ: ${esc(it.timezone || 'UTC')} · Caller ID: ${esc(active.recommendedCallerId || 'Configure pool')}</div>
      </div>
      <span class="pill ${elg.allowed ? 'pill-green' : 'pill-red'}">${elg.allowed ? 'Eligible to Dial' : esc(elg.blockedReason)}</span>
    </div>
    ${!elg.allowed ? `<div class="status-banner warn" style="margin-bottom:8px;">${esc(elg.message)}</div>` : ''}
    ${s.scriptText ? `<div class="question-editor-box" style="margin-bottom:8px;font-size:0.8rem;"><strong>Call Script:</strong> ${esc(s.scriptText)}</div>` : ''}
    <div class="muted" style="font-size:0.75rem;">Stats — Connected: ${s.statsJson?.connected || 0} · VM: ${s.statsJson?.voicemail || 0} · No Answer: ${s.statsJson?.no_answer || 0} · DNC: ${s.statsJson?.dnc || 0} · Booked: ${s.statsJson?.booked || 0}</div>
  `;
}

async function handleCreateDialerSession(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const manualRaw = String(fd.get('manualPhones') || '').trim();
  const manualEntries = manualRaw
    ? manualRaw.split('\n').map((line) => {
        const [name, phone, tz] = line.split(',').map((s) => s.trim());
        return { displayName: name || 'Lead', phone: phone || name, timezone: tz || 'UTC' };
      }).filter((x) => x.phone)
    : undefined;
  try {
    const res = await api('/api/dialer/sessions', {
      method: 'POST',
      body: JSON.stringify({
        name: fd.get('name'),
        sourceType: manualEntries?.length ? 'manual' : 'prospects',
        manualEntries,
        scriptText: fd.get('scriptText') || '',
        localPresenceEnabled: fd.get('localPresenceEnabled') === 'on',
        voicemailDropEnabled: fd.get('voicemailDropEnabled') === 'on',
        voicemailDropComplianceAck: fd.get('voicemailDropComplianceAck') === 'on',
        quietHoursStart: fd.get('quietHoursStart') || '08:00',
        quietHoursEnd: fd.get('quietHoursEnd') || '21:00',
      }),
    });
    e.currentTarget.reset();
    deps.showToast(`Dialer queue created with ${res.queueCount} lead(s).`);
    await loadDialerSession(res.session.id);
    await refreshDialerData();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleDialerDisposition(disp) {
  const active = obState.activeSession;
  if (!active?.activeItem) return deps.showToast('No active lead in queue.');
  const notes = document.getElementById('dialer-call-notes')?.value || '';
  try {
    const res = await api(`/api/dialer/sessions/${encodeURIComponent(active.session.id)}/items/${encodeURIComponent(active.activeItem.id)}/disposition`, {
      method: 'POST',
      body: JSON.stringify({ disposition: disp, notes }),
    });
    const notesEl = document.getElementById('dialer-call-notes');
    if (notesEl) notesEl.value = '';
    deps.showToast(res.dncSuppressed ? 'Marked DNC and suppressed from queue.' : `Saved ${disp} — advancing queue.`);
    await loadDialerSession(active.session.id);
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

// ==========================================
// 2. MULTI-INBOX COLD-EMAIL ROTATION
// ==========================================
async function refreshMailboxesData() {
  if (!deps.store?.session) return;
  try {
    const res = await api('/api/email/mailboxes');
    obState.mailboxes = res.mailboxes || [];
    renderMailboxes();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderMailboxes() {
  const tbody = document.getElementById('cold-mailboxes-tbody');
  if (!tbody) return;
  tbody.innerHTML = obState.mailboxes.length
    ? obState.mailboxes
        .map((m) => {
          const dns = m.dnsStatusJson || {};
          const dnsSummary = `SPF:${dns.spf ? 'OK' : '-'} DKIM:${dns.dkim ? 'OK' : '-'} DMARC:${dns.dmarc ? 'OK' : '-'} MX:${dns.mx ? 'OK' : '-'}`;
          return `<tr>
            <td><strong>${esc(m.emailAddress)}</strong><div class="muted" style="font-size:0.72rem;">${esc(m.provider)} · Warmup: ${esc(m.warmupStatusHonest)}</div></td>
            <td style="font-variant-numeric:tabular-nums;">${m.sentTodayEffective}/${m.dailyCap}</td>
            <td style="font-variant-numeric:tabular-nums;font-size:0.74rem;">B: ${m.bounceRatePct}% · C: ${m.complaintRatePct}%</td>
            <td style="font-size:0.72rem;font-family:monospace;">${esc(dnsSummary)}</td>
            <td><span class="pill ${m.status === 'active' ? 'pill-green' : m.status === 'paused_circuit_breaker' ? 'pill-red' : 'pill-amber'}">${esc(m.status)}</span>${m.pauseReason ? `<div class="muted" style="font-size:0.7rem;">${esc(m.pauseReason)}</div>` : ''}</td>
            <td style="white-space:nowrap;">
              <button type="button" class="btn btn-secondary btn-sm" data-mb-dns="${esc(m.id)}">Check DNS</button>
              ${m.status === 'paused_circuit_breaker' ? `<button type="button" class="btn btn-primary btn-sm" data-mb-resume="${esc(m.id)}">Resume</button>` : ''}
            </td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="6" style="padding:12px;">${
        window.__lpEmptyState
          ? window.__lpEmptyState({
              title: 'No sending mailboxes yet',
              body: 'Add a mailbox or subdomain above to rotate daily caps and protect deliverability.',
            })
          : 'No sending mailboxes configured yet.'
      }</td></tr>`;

  tbody.querySelectorAll('[data-mb-dns]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/email/mailboxes/${encodeURIComponent(btn.dataset.mbDns)}/check-dns`, { method: 'POST' });
        deps.showToast(res.dns?.error || 'All DNS records verified (SPF/DKIM/DMARC/MX).');
        await refreshMailboxesData();
      } catch (err) { deps.showToast(err, { type: 'error' }); }
    })
  );
  tbody.querySelectorAll('[data-mb-resume]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/email/mailboxes/${encodeURIComponent(btn.dataset.mbResume)}/resume`, { method: 'POST' });
        deps.showToast('Mailbox resumed.');
        await refreshMailboxesData();
      } catch (err) { deps.showToast(err, { type: 'error' }); }
    })
  );
}

async function handleCreateMailbox(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/email/mailboxes', {
      method: 'POST',
      body: JSON.stringify({
        emailAddress: fd.get('emailAddress'),
        displayName: fd.get('displayName') || '',
        provider: fd.get('provider') || 'smtp',
        smtpHost: fd.get('smtpHost') || '',
        dailyCap: Number(fd.get('dailyCap') || 40),
        bouncePauseThresholdPct: Number(fd.get('bounceThresh') || 5),
        startWarmup: fd.get('startWarmup') === 'on',
      }),
    });
    e.currentTarget.reset();
    deps.showToast('Sending mailbox added (run Check DNS before activating).');
    await refreshMailboxesData();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleTestRoundRobin() {
  try {
    const res = await api('/api/email/mailboxes/next-route', { method: 'POST' });
    deps.showToast(res.selected ? `Next inbox: ${res.selected.emailAddress} (${res.selected.sentToday}/${res.selected.dailyCap})` : 'No active under-cap mailboxes available.');
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

// ==========================================
// 3. WATERFALL ENRICHMENT
// ==========================================
async function refreshEnrichmentData() {
  if (!deps.store?.session) return;
  try {
    const [pRes, jRes] = await Promise.all([api('/api/enrichment/providers'), api('/api/enrichment/jobs')]);
    obState.enrichmentProviders = pRes.providers || [];
    obState.enrichmentJobs = jRes.jobs || [];
    renderEnrichment();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderEnrichment() {
  const pEl = document.getElementById('enrich-providers-list');
  if (pEl) {
    pEl.innerHTML = obState.enrichmentProviders.length
      ? obState.enrichmentProviders.map((p) => `<span class="pill ${p.enabled ? 'pill-green' : 'pill-slate'}">#${p.priority} ${esc(p.provider)}${p.hasApiKey ? ' (BYOK)' : ''}</span>`).join(' ')
      : '<span class="muted" style="font-size:0.78rem;">Default chain: #10 website_crawler (robots.txt) → #20 dns_mx → optional BYOK Apollo / Hunter / Clearbit</span>';
  }
  const tbody = document.getElementById('enrich-jobs-tbody');
  if (tbody) {
    tbody.innerHTML = obState.enrichmentJobs.length
      ? obState.enrichmentJobs
          .map((j) => {
            const r = j.resultJson || {};
            return `<tr>
              <td style="font-size:0.74rem;">${esc(j.targetType)}: <code>${esc(String(j.targetId).slice(0, 8))}</code></td>
              <td><span class="pill ${r.verifiedStatus === 'valid' ? 'pill-green' : r.verifiedStatus === 'invalid' ? 'pill-red' : 'pill-amber'}">${esc(r.verifiedStatus || 'unknown')}</span></td>
              <td style="font-size:0.74rem;">${esc(r.source || 'none')} (${Math.round(Number(r.confidence || 0) * 100)}%)</td>
              <td style="font-size:0.72rem;">+${(j.appliedFieldsJson || []).length} applied · ${(j.skippedManualFieldsJson || []).length} manual protected</td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="4" style="padding:12px;">${
          window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No enrichment runs yet',
                body: 'Run enrichment on any prospect or contact ID to verify email records without overwriting edits.',
              })
            : 'No enrichment runs yet.'
        }</td></tr>`;
  }
}

async function handleSaveEnrichProvider(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/enrichment/providers', {
      method: 'POST',
      body: JSON.stringify({
        provider: fd.get('provider'),
        priority: Number(fd.get('priority') || 30),
        enabled: fd.get('enabled') === 'on',
        apiKey: String(fd.get('apiKey') || '').trim() || undefined,
      }),
    });
    e.currentTarget.reset();
    deps.showToast('Enrichment provider saved (key encrypted at rest).');
    await refreshEnrichmentData();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleRunEnrichment(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const res = await api('/api/enrichment/run', {
      method: 'POST',
      body: JSON.stringify({
        targetType: fd.get('targetType'),
        targetId: String(fd.get('targetId') || '').trim(),
      }),
    });
    deps.showToast(`Enrichment complete (${res.job?.resultJson?.verifiedStatus || 'unknown'}).`);
    await refreshEnrichmentData();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}
