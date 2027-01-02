// Legal Social Lead Discovery & Public Business Footprint UI (Refined Editorial Noir, zero emojis)
import { withButtonLoading } from './ui-feedback.js';

const state = {
  sources: [],
  igQuota: { used: 0, limit: 30, remaining: 30, windowDays: 7 },
  aiConfigured: false,
  monitors: [],
  signals: [],
  activeContactId: null,
  activeContactName: '',
  filterPlatform: 'all',
  filterStatus: 'all',
};

let deps = { store: null, escapeHtml: (s) => String(s ?? ''), showToast: () => {} };
const esc = (s) => deps.escapeHtml(s);

const ICONS = {
  globe: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>',
  radar: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.07 4.93A10 10 0 0 0 6.99 3.34"/><path d="M4 6h.01"/><path d="M2.29 9.62A10 10 0 1 0 21.31 8.35"/><path d="M16.24 7.76A6 6 0 1 0 8.23 16.67"/><path d="M12 18h.01"/><path d="M17.99 11.66A6 6 0 0 1 15.77 16.67"/><circle cx="12" cy="12" r="2"/></svg>',
  ext: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
  shield: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>',
};

const METHOD_LABELS = {
  official_api: 'Official API',
  ad_library: 'Ad Library',
  hashtag_api: 'Hashtag API',
  connected_page: 'Connected Page',
  licensed_search: 'Search Index',
};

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

export function initDiscoveryModule(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.getElementById('disc-monitor-form')?.addEventListener('submit', (e) => void handleCreateMonitor(e));
  document.getElementById('btn-disc-refresh')?.addEventListener('click', () => void refreshDiscoveryTab());
  document.getElementById('btn-disc-setup-toggle')?.addEventListener('click', () => {
    document.getElementById('disc-setup-guide')?.classList.toggle('hidden');
  });
  document.getElementById('disc-filter-platform')?.addEventListener('change', (e) => {
    state.filterPlatform = e.target.value;
    void loadSignals();
  });
  document.getElementById('disc-filter-status')?.addEventListener('change', (e) => {
    state.filterStatus = e.target.value;
    void loadSignals();
  });
  document.getElementById('btn-drawer-scan-footprint')?.addEventListener('click', (e) => void handleDrawerScanFootprint(e.currentTarget));
  document.getElementById('btn-drawer-optout-footprint')?.addEventListener('click', (e) => void handleDrawerOptOut(e.currentTarget));
}

export async function refreshDiscoveryTab() {
  if (!deps.store?.session) {
    renderSignedOutDiscovery();
    return;
  }
  await Promise.allSettled([loadSources(), loadMonitors(), loadSignals()]);
}

function renderSignedOutDiscovery() {
  const bar = document.getElementById('disc-sources-bar');
  if (bar) bar.innerHTML = '<span class="muted">Sign in to inspect platform API statuses and run legal intent monitors.</span>';
}

async function loadSources() {
  try {
    const res = await api('/api/discovery/sources');
    state.sources = res.sources || [];
    state.igQuota = res.igHashtagQuota || state.igQuota;
    state.aiConfigured = Boolean(res.aiConfigured);
    renderSources();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderSources() {
  const bar = document.getElementById('disc-sources-bar');
  if (bar) {
    bar.innerHTML = state.sources
      .map((s) => {
        const cls = s.status === 'live' ? 'pill-green' : s.status === 'pending_partner_api' ? 'pill-amber' : 'pill-slate';
        const label = s.status === 'live' ? 'Live' : s.status === 'pending_partner_api' ? 'Pending Partner API' : 'Unconfigured';
        return `<span class="pill ${cls}" title="${esc(s.reason)}">${esc(s.label)} · ${esc(label)}</span>`;
      })
      .join('');
  }
  const qEl = document.getElementById('disc-ig-quota-pill');
  if (qEl) {
    const { used, limit, windowDays } = state.igQuota;
    qEl.textContent = `${used}/${limit} IG hashtags used (${windowDays}d)`;
    qEl.className = `pill ${used >= limit ? 'pill-red' : 'pill-slate'}`;
  }
  const aiEl = document.getElementById('disc-ai-status-pill');
  if (aiEl) {
    aiEl.textContent = state.aiConfigured ? 'AI scoring ready' : 'AI unconfigured';
    aiEl.className = `pill ${state.aiConfigured ? 'pill-green' : 'pill-slate'}`;
  }
  const guide = document.getElementById('disc-setup-guide-body');
  if (guide) {
    guide.innerHTML = state.sources
      .map((s) => `<tr><td><strong>${esc(s.label)}</strong></td><td>${esc(METHOD_LABELS[s.method] || s.method)}</td><td>${esc(s.reason)}</td><td><code>${esc(s.setupEnvVars.join(', ') || 'None required')}</code></td></tr>`)
      .join('');
  }
}

async function loadMonitors() {
  try {
    const res = await api('/api/discovery/monitors');
    state.monitors = res.monitors || [];
    renderMonitors();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderMonitors() {
  const wrap = document.getElementById('disc-monitors-list');
  if (!wrap) return;
  if (!state.monitors.length) {
    wrap.innerHTML = '<div class="muted" style="font-size:0.84rem;">No intent monitors yet. Create one to scan Hacker News (live with no key) or connected official APIs.</div>';
    return;
  }
  wrap.innerHTML = state.monitors
    .map((m) => {
      const kws = (m.keywordsJson || []).join(', ');
      const tags = (m.hashtagsJson || []).map((t) => `#${t}`).join(', ');
      const srcs = (m.enabledSourcesJson || []).join(', ');
      return `
        <div class="card" style="padding:12px 14px;margin-bottom:8px;">
          <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
            <div>
              <strong>${esc(m.name)}</strong>
              <div class="muted" style="font-size:0.78rem;">Keywords: ${esc(kws)}${tags ? ` · Hashtags: ${esc(tags)}` : ''} · Sources: ${esc(srcs)}</div>
            </div>
            <div class="row-inline" style="gap:6px;">
              <button type="button" class="btn btn-primary btn-sm" data-run-monitor="${esc(m.id)}">Run Now</button>
              <button type="button" class="btn btn-secondary btn-sm" data-del-monitor="${esc(m.id)}">Delete</button>
            </div>
          </div>
        </div>`;
    })
    .join('');

  wrap.querySelectorAll('[data-run-monitor]').forEach((btn) => {
    btn.addEventListener('click', () =>
      void withButtonLoading(btn, 'Scanning...', async () => {
        const res = await api(`/api/discovery/monitors/${encodeURIComponent(btn.dataset.runMonitor)}/run`, {
          method: 'POST',
          body: JSON.stringify({ scoreWithAi: true }),
        });
        deps.showToast(`Fetched ${res.fetchedCount} public signals (${res.newInsertedCount} new).`, { type: 'success' });
        await Promise.allSettled([loadSources(), loadSignals()]);
      })
    );
  });

  wrap.querySelectorAll('[data-del-monitor]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/discovery/monitors/${encodeURIComponent(btn.dataset.delMonitor)}`, { method: 'DELETE' });
      deps.showToast('Monitor removed.', { type: 'success' });
      await loadMonitors();
    });
  });
}

async function handleCreateMonitor(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const splitList = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  const enabledSources = Array.from(e.target.querySelectorAll('input[name="sources"]:checked')).map((c) => c.value);
  const btn = e.target.querySelector('button[type="submit"]');
  await withButtonLoading(btn, 'Saving...', async () => {
    await api('/api/discovery/monitors', {
      method: 'POST',
      body: JSON.stringify({
        name: String(fd.get('name') || '').trim(),
        keywords: splitList(fd.get('keywords')),
        hashtags: splitList(fd.get('hashtags')),
        locations: splitList(fd.get('locations')),
        excludedTerms: splitList(fd.get('excludedTerms')),
        enabledSources: enabledSources.length ? enabledSources : ['hackernews'],
      }),
    });
    e.target.reset();
    deps.showToast('Intent monitor created.', { type: 'success' });
    await loadMonitors();
  });
}

async function loadSignals() {
  try {
    const qs = new URLSearchParams();
    if (state.filterPlatform !== 'all') qs.set('platform', state.filterPlatform);
    if (state.filterStatus !== 'all') qs.set('status', state.filterStatus);
    const res = await api(`/api/discovery/signals?${qs.toString()}`);
    state.signals = res.signals || [];
    renderSignals();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderSignals() {
  const wrap = document.getElementById('disc-signals-feed');
  if (!wrap) return;
  if (!state.signals.length) {
    wrap.innerHTML = `<div class="empty-state">${ICONS.radar}<h3>No intent signals yet</h3><p>Create a monitor and run it against Hacker News or your configured official APIs.</p></div>`;
    return;
  }
  wrap.innerHTML = state.signals
    .map((sig) => {
      const scorePill =
        sig.aiIntentScore === null || sig.aiIntentScore === undefined
          ? '<span class="pill pill-slate">Unscored</span>'
          : `<span class="pill ${sig.aiIntentScore >= 75 ? 'pill-green' : sig.aiIntentScore >= 45 ? 'pill-amber' : 'pill-slate'}">${sig.aiIntentScore}/100 · ${esc(sig.aiIntentLabel || '')}</span>`;
      const methodLabel = METHOD_LABELS[sig.sourceMethod] || sig.sourceMethod;
      const safeHref = sig.sourceUrl && /^https:\/\//i.test(sig.sourceUrl) ? sig.sourceUrl : '';
      return `
        <article class="card" style="padding:14px;margin-bottom:10px;">
          <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:6px;">
            <div class="row-inline" style="gap:8px;flex-wrap:wrap;">
              <strong>${esc(sig.sourcePlatform)}</strong>
              <span class="pill pill-slate">${esc(methodLabel)}</span>
              ${scorePill}
              ${sig.authorHandle ? `<span class="muted" style="font-size:0.8rem;">${esc(sig.authorHandle)}</span>` : ''}
            </div>
            ${safeHref ? `<a href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm">Open ${ICONS.ext}</a>` : ''}
          </div>
          <p style="margin:6px 0;font-size:0.88rem;line-height:1.5;">${esc(sig.snippet)}</p>
          ${sig.aiReason ? `<div class="muted" style="font-size:0.8rem;margin-bottom:6px;"><strong>AI Why:</strong> ${esc(sig.aiReason)}</div>` : ''}
          ${sig.aiDraftOutreach ? `<div style="background:var(--surface-muted);padding:8px 10px;border-radius:8px;font-size:0.8rem;margin-bottom:8px;"><strong>Draft outreach:</strong> ${esc(sig.aiDraftOutreach)}</div>` : ''}
          <div class="row-inline" style="gap:6px;flex-wrap:wrap;">
            ${sig.status !== 'promoted' ? `<button type="button" class="btn btn-primary btn-sm" data-sig-act="promote" data-sig-id="${esc(sig.id)}">Save to CRM</button>` : '<span class="pill pill-green">In CRM</span>'}
            <button type="button" class="btn btn-secondary btn-sm" data-sig-draft="${esc(sig.id)}">Draft Outreach</button>
            ${sig.status === 'new' ? `<button type="button" class="btn btn-secondary btn-sm" data-sig-act="dismiss" data-sig-id="${esc(sig.id)}">Dismiss</button>` : ''}
          </div>
        </article>`;
    })
    .join('');

  wrap.querySelectorAll('[data-sig-act]').forEach((btn) => {
    btn.addEventListener('click', () =>
      void withButtonLoading(btn, 'Updating...', async () => {
        await api(`/api/discovery/signals/${encodeURIComponent(btn.dataset.sigId)}/action`, {
          method: 'POST',
          body: JSON.stringify({ action: btn.dataset.sigAct }),
        });
        deps.showToast(btn.dataset.sigAct === 'promote' ? 'Promoted to CRM Contact.' : 'Signal updated.', { type: 'success' });
        await loadSignals();
      })
    );
  });

  wrap.querySelectorAll('[data-sig-draft]').forEach((btn) => {
    btn.addEventListener('click', () =>
      void withButtonLoading(btn, 'Drafting...', async () => {
        const res = await api(`/api/discovery/signals/${encodeURIComponent(btn.dataset.sigDraft)}/draft-outreach`, { method: 'POST' });
        if (!res.configured) deps.showToast(res.note || 'Configure an AI key first.', { type: 'warning' });
        else deps.showToast('Draft outreach generated.', { type: 'success' });
        await loadSignals();
      })
    );
  });
}

// ==========================================
// Contact 360° Public Business Footprint Panel
// ==========================================
export async function loadContactFootprint(contactId, contactName = '') {
  state.activeContactId = contactId;
  state.activeContactName = contactName;
  const wrap = document.getElementById('drawer-footprint-body');
  if (!wrap) return;
  if (!contactId || !deps.store?.session) {
    wrap.innerHTML = '<div class="muted" style="font-size:0.8rem;">Sign in to scan public business footprints.</div>';
    return;
  }
  try {
    const data = await api(`/api/discovery/footprints/contact/${encodeURIComponent(contactId)}`);
    renderFootprintBody(data.footprint, data.provenance || []);
  } catch {
    wrap.innerHTML = '<div class="muted" style="font-size:0.8rem;">No footprint scanned yet.</div>';
  }
}

async function handleDrawerScanFootprint(btn) {
  if (!state.activeContactId) return;
  await withButtonLoading(btn, 'Scanning...', async () => {
    const res = await api(`/api/discovery/footprints/contact/${encodeURIComponent(state.activeContactId)}/scan`, {
      method: 'POST',
      body: JSON.stringify({ businessName: state.activeContactName }),
    });
    renderFootprintBody(res.footprint, res.provenance || []);
    deps.showToast(res.cached ? 'Loaded cached footprint (< 7d old).' : 'Public footprint scanned.', { type: 'success' });
  });
}

async function handleDrawerOptOut(btn) {
  if (!state.activeContactId) return;
  await withButtonLoading(btn, 'Erasing...', async () => {
    const res = await api(`/api/discovery/footprints/contact/${encodeURIComponent(state.activeContactId)}/opt-out`, { method: 'POST' });
    renderFootprintBody(res.footprint, []);
    deps.showToast('Footprint erased and opted out.', { type: 'success' });
  });
}

function renderFootprintBody(fp, prov) {
  const wrap = document.getElementById('drawer-footprint-body');
  if (!wrap) return;
  if (!fp) {
    wrap.innerHTML = '<div class="muted" style="font-size:0.8rem;">Click “Scan Public Footprint” to fetch robots.txt-compliant business profiles, tech stack, public contacts &amp; Meta ads status.</div>';
    return;
  }
  if (fp.optOutFlag) {
    wrap.innerHTML = `<div class="status-banner warn" style="margin:0;font-size:0.8rem;">${ICONS.shield}<span>Opt-out active — footprint erased and blocked from future scans.</span></div>`;
    return;
  }
  const profHtml = (fp.publicProfilesJson || [])
    .map((p) => `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer" class="pill pill-slate" style="text-decoration:none;">${esc(p.platform)} · ${esc(p.handle)}</a>`)
    .join(' ') || '<span class="muted">None found</span>';
  const techHtml = (fp.techStackJson || []).map((t) => `<span class="pill pill-slate">${esc(t)}</span>`).join(' ') || '<span class="muted">None detected</span>';
  const contactHtml = (fp.publicContactsJson || [])
    .map((c) => `<div style="font-size:0.8rem;">${esc(c.value)}${c.mxStatus ? ` <span class="pill pill-slate">MX: ${esc(c.mxStatus)}</span>` : ''}</div>`)
    .join('') || '<span class="muted" style="font-size:0.8rem;">None listed</span>';
  const provRows = prov
    .map((r) => `<tr><td>${esc(r.field)}</td><td>${esc(r.valuePreview)}</td><td>${esc(r.legalBasis)}</td><td>${esc(String(r.confidence))}</td></tr>`)
    .join('');

  wrap.innerHTML = `
    <div style="font-size:0.82rem;display:flex;flex-direction:column;gap:8px;">
      <div class="row-inline" style="justify-content:space-between;">
        <span>${ICONS.globe} <strong>${esc(fp.canonicalDomain || '—')}</strong></span>
        <span class="pill ${fp.activeAdsCount > 0 ? 'pill-green' : 'pill-slate'}">Active Meta Ads: ${Number(fp.activeAdsCount || 0)}</span>
      </div>
      <div><strong>Profiles:</strong> ${profHtml}</div>
      <div><strong>Tech stack:</strong> ${techHtml}</div>
      <div><strong>Public contacts:</strong> ${contactHtml}</div>
      ${fp.aiSummary ? `<div style="background:var(--surface-muted);padding:8px 10px;border-radius:8px;"><strong>Summary:</strong> ${esc(fp.aiSummary)}${fp.aiIcebreaker ? `<div style="margin-top:4px;"><strong>Icebreaker:</strong> ${esc(fp.aiIcebreaker)}</div>` : ''}</div>` : ''}
      ${provRows ? `<details><summary style="cursor:pointer;font-weight:600;">Sources &amp; Legal Provenance (${prov.length})</summary><div class="table-wrap" style="margin-top:6px;"><table><thead><tr><th>Field</th><th>Value</th><th>Legal Basis</th><th>Conf.</th></tr></thead><tbody>${provRows}</tbody></table></div></details>` : ''}
    </div>`;
}
