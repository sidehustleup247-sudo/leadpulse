import { generateFunnelForCategory } from './presets.js';
import { store, calculateLeadScore, exportRowsToCsv } from './store.js';
import {
  searchBusinesses,
  runServerProspectingSearch,
  fetchRecentFinderJobs,
  fetchFinderJobById,
  promoteProspectsToCrm,
} from './finder.js';
import { initFinderMap, updateFinderMapPins, notifyFinderMapVisible } from './finder-map.js';
import { initCrmModule, refreshCrmView } from './crm.js';
import {
  initFormsBuilder,
  mountLiveTabDynamicForm,
  saveFormDraftFromEditor,
  syncFormsFromServer,
} from './forms-builder.js';
import { initFunnelsUi, refreshFunnelsSuite } from './funnels-ui.js';
import { initSitesBuilder, refreshSitesView } from './sites-builder.js';
import { disconnectInboxWs, initInboxModule, refreshInboxView } from './inbox-ui.js';
import { initAiAgentModule, refreshAiAgentView } from './ai-agent-ui.js';
import { initSocialPlannerModule, refreshSocialPlannerView } from './social-planner-ui.js';
import { initAffiliatesModule, refreshAffiliatesView } from './affiliates-ui.js';
import { initStorefrontModule, refreshStorefrontView } from './storefront-ui.js';
import { initOutboundAccelerators, refreshOutboundAll } from './outbound-ui.js';
import { initDiscoveryModule, refreshDiscoveryTab, loadContactFootprint } from './discovery-ui.js';
import { initRetentionModule, refreshHelpdeskView, refreshKbView, refreshWebinarsView } from './retention-ui.js';
import { initEnterpriseModule, refreshEnterprisePanel } from './enterprise-ui.js';
import { initEmailModule, refreshEmailView } from './email-ui.js';
import { initSmsUi } from './sms-ui.js';
import { initCalendarsModule, refreshCalendarsView } from './calendars-ui.js';
import { initWorkflowsModule, refreshWorkflowsView } from './workflows-ui.js';
import { initCallsUi, refreshCallsModal } from './calls-ui.js';
import { initReviewsUi, refreshReviewsModal } from './reviews-ui.js';
import { initDocsModule, refreshDocsView } from './docs-ui.js';
import { initCoursesModule, refreshCoursesView } from './courses-ui.js';
import { initCommunitiesModule, refreshCommunitiesView } from './communities-ui.js';
import { initAnalyticsModule, refreshAnalyticsView } from './analytics-ui.js';
import { initPlatformUi, refreshPlatformModal } from './platform-ui.js';
import { initAppShell, refreshHomeView, refreshSetupChecklist, syncShellChrome, syncSidebarAuthMirror } from './shell-ui.js';
import {
  clearFieldErrors,
  createDraftGuard,
  initOfflineBanner,
  showFieldError,
  showToast as fbShowToast,
  translateError,
  withButtonLoading,
} from './ui-feedback.js';

const uiState = {
  activeTab: 'home',
  activeFunnelId: null,
  finderJobId: null,
  finderResults: [],
  finderMeta: null,
  savedFinderIds: new Set()
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, opts) {
  return fbShowToast(message, opts);
}

function attachFormDraftGuard(key, formId, fieldNames, clearOnSubmit = true) {
  const form = document.getElementById(formId);
  if (!form) return null;
  let statusEl = document.getElementById(`draft-status-${key}`);
  if (!statusEl) {
    statusEl = document.createElement('span');
    statusEl.id = `draft-status-${key}`;
    statusEl.className = 'draft-status';
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn && submitBtn.parentElement) {
      submitBtn.parentElement.appendChild(statusEl);
    } else {
      form.appendChild(statusEl);
    }
  }

  const readFields = () => {
    const out = {};
    for (const name of fieldNames) {
      const el = form.elements[name] || document.getElementById(name);
      if (el) out[name] = el.value;
    }
    return out;
  };
  const writeFields = (data) => {
    if (!data || typeof data !== 'object') return;
    for (const name of fieldNames) {
      const el = form.elements[name] || document.getElementById(name);
      if (el && typeof data[name] === 'string') el.value = data[name];
    }
  };

  const guard = createDraftGuard(key, readFields, writeFields, statusEl);
  form.addEventListener('input', () => guard.markDirty());
  form.addEventListener('change', () => guard.markDirty());
  if (clearOnSubmit) {
    form.addEventListener('submit', () => {
      // Wait briefly so async save failures don't discard unsaved input
      setTimeout(() => {
        if (!form.querySelector('.input-invalid')) guard.markSynced();
      }, 150);
    });
  }
  guard.checkRestore(form);
  return guard;
}

function initEditorDraftGuards() {
  attachFormDraftGuard('funnel-builder', 'funnel-editor-form', [
    'edit-category', 'edit-brand', 'edit-offer', 'edit-headline', 'edit-subheadline', 'edit-cta', 'edit-color', 'edit-webhook',
  ]);
  attachFormDraftGuard('blog-post', 'blog-post-form', [
    'title', 'category', 'tags', 'status', 'excerpt', 'markdown', 'seoTitle', 'coverImageUrl',
  ]);
  attachFormDraftGuard('email-template', 'email-tpl-form', ['name', 'subject', 'physicalAddress']);
  const wfGuard = attachFormDraftGuard('workflow-editor', 'wf-create-form', ['name', 'template']);
  document.getElementById('btn-wf-save')?.addEventListener('click', () => wfGuard?.markSynced());
  attachFormDraftGuard('doc-proposal', 'docs-create-form', [
    'title', 'mode', 'scopeBody', 'itemDesc', 'itemPrice', 'discountDollars', 'taxPct', 'signer1Name', 'signer1Email',
  ]);
  attachFormDraftGuard('inbox-composer', 'inbox-composer-form', ['inbox-composer-input']);
}

// ==========================================
// NAVIGATION & KPI STATS
// ==========================================

function switchTab(tabName) {
  if (!tabName) return;
  uiState.activeTab = tabName;
  document.querySelectorAll('.nav-tab[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.view-pane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.id !== `view-${tabName}`);
  });
  syncShellChrome(tabName);

  if (tabName === 'home') {
    void refreshHomeView({ store, switchTab, escapeHtml });
  } else if (tabName === 'live') {
    renderLiveFunnelView();
  } else if (tabName === 'finder') {
    void refreshFinderHistory();
    void refreshOutboundAll();
    notifyFinderMapVisible();
  } else if (tabName === 'crm') {
    renderCrmTable();
  } else if (tabName === 'sites') {
    void refreshSitesView();
  } else if (tabName === 'social-planner') {
    void refreshSocialPlannerView();
  } else if (tabName === 'affiliates') {
    void refreshAffiliatesView();
  } else if (tabName === 'store') {
    void refreshStorefrontView();
  } else if (tabName === 'inbox') {
    void refreshInboxView();
  } else if (tabName === 'email') {
    void refreshEmailView();
    void refreshOutboundAll();
  } else if (tabName === 'calendars') {
    void refreshCalendarsView();
  } else if (tabName === 'workflows') {
    void refreshWorkflowsView();
  } else if (tabName === 'docs') {
    void refreshDocsView();
  } else if (tabName === 'courses') {
    void refreshCoursesView();
  } else if (tabName === 'communities') {
    void refreshCommunitiesView();
  } else if (tabName === 'webinars') {
    void refreshWebinarsView();
  } else if (tabName === 'helpdesk') {
    void refreshHelpdeskView();
  } else if (tabName === 'kb') {
    void refreshKbView();
  } else if (tabName === 'analytics') {
    void refreshAnalyticsView();
    void refreshSetupChecklist({ store, switchTab, escapeHtml });
  } else if (tabName === 'calls') {
    void refreshCallsModal();
    void refreshOutboundAll();
  } else if (tabName === 'reviews') {
    void refreshReviewsModal();
  } else if (tabName === 'ai') {
    void refreshAiAgentView();
  } else if (tabName === 'platform') {
    void refreshPlatformModal();
    void refreshEnterprisePanel();
  }
}
window.__lpSwitchTab = switchTab;

function updateStats() {
  const leads = store.getLeads();
  const funnels = store.getFunnels();
  const inbound = leads.filter((l) => l.source === 'Inbound Funnel').length;
  const outbound = leads.filter((l) => l.source === 'Outbound Finder').length;

  document.getElementById('stat-total').textContent = leads.length;
  document.getElementById('stat-inbound').textContent = inbound;
  document.getElementById('stat-outbound').textContent = outbound;
  document.getElementById('stat-funnels').textContent = funnels.length;
  const crmCount = document.getElementById('crm-count');
  if (crmCount) crmCount.textContent = leads.length;
  const homeLeads = document.getElementById('home-stat-leads');
  if (homeLeads && !store.session) homeLeads.textContent = String(leads.length);
  const homeFunnels = document.getElementById('home-stat-funnels');
  if (homeFunnels) homeFunnels.textContent = String(funnels.length);
}

// ==========================================
// INBOUND FUNNEL BUILDER + INTERACTIVE RUNNER
// ==========================================

function renderFunnelChips() {
  const chipsEl = document.getElementById('funnel-chips');
  const funnels = store.getFunnels();
  chipsEl.innerHTML = funnels
    .map(
      (f) => `
      <button type="button" class="chip ${f.id === uiState.activeFunnelId ? 'active' : ''}" data-funnel-id="${escapeHtml(f.id)}">
        ${escapeHtml(f.category)}
      </button>`
    )
    .join('');

  chipsEl.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      uiState.activeFunnelId = chip.dataset.funnelId;
      syncEditorWithActiveFunnel();
    });
  });

  // Also keep Live Funnel selector synced
  const liveSelect = document.getElementById('live-funnel-select');
  liveSelect.innerHTML = funnels
    .map((f) => `<option value="${escapeHtml(f.id)}" ${f.id === uiState.activeFunnelId ? 'selected' : ''}>${escapeHtml(f.category)} (${escapeHtml(f.brandName)})</option>`)
    .join('');
}

function syncEditorWithActiveFunnel() {
  const funnel = store.getFunnelById(uiState.activeFunnelId);
  uiState.activeFunnelId = funnel.id;

  document.getElementById('edit-category').value = funnel.category;
  document.getElementById('edit-brand').value = funnel.brandName;
  document.getElementById('edit-offer').value = funnel.offerBadge;
  document.getElementById('edit-headline').value = funnel.headline;
  document.getElementById('edit-subheadline').value = funnel.subheadline;
  document.getElementById('edit-cta').value = funnel.ctaText;
  document.getElementById('edit-color').value = funnel.accentColor || '#9A4320';
  document.getElementById('edit-webhook').value = funnel.webhookUrl || '';
  const urlBar = document.getElementById('builder-preview-url');
  if (urlBar) urlBar.textContent = `leadpulse.app/f/${funnel.slug || 'preview'}`;

  void syncFormsFromServer(funnel);
  renderFunnelChips();
}

function mountInteractiveFunnel(container, funnel, standalone = false) {
  let currentStep = 0; // 0..questions.length-1 = quiz, questions.length = contact form, +1 = thank you
  const answers = new Array(funnel.questions.length).fill('');
  const totalSteps = funnel.questions.length + 1;

  function render() {
    const accent = funnel.accentColor || '#9A4320';
    const pct = Math.min(100, Math.round(((currentStep + 1) / totalSteps) * 100));

    if (currentStep < funnel.questions.length) {
      const q = funnel.questions[currentStep];
      container.innerHTML = `
        <div class="funnel-stage ${standalone ? 'standalone' : ''}">
          <div class="funnel-brand">
            <span>${escapeHtml(funnel.brandName)}</span>
            <span>Step ${currentStep + 1} of ${totalSteps}</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:${pct}%; background:${escapeHtml(accent)};"></div>
          </div>
          <div class="offer-pill" style="background:${escapeHtml(accent)}18; color:${escapeHtml(accent)};">
            ${escapeHtml(funnel.offerBadge)}
          </div>
          <h2 class="funnel-headline">${escapeHtml(funnel.headline)}</h2>
          <p class="funnel-sub">${escapeHtml(funnel.subheadline)}</p>

          <div style="font-weight:700; margin-bottom:12px; font-size:1rem;">${escapeHtml(q.label)}</div>
          <div>
            ${q.options
              .map(
                (opt) => `
              <button type="button" class="quiz-option ${answers[currentStep] === opt ? 'selected' : ''}" data-opt="${escapeHtml(opt)}">
                <span>${escapeHtml(opt)}</span>
                <span>→</span>
              </button>`
              )
              .join('')}
          </div>
          ${
            currentStep > 0
              ? `<button type="button" class="btn btn-secondary btn-sm" id="funnel-prev-btn" style="margin-top:8px;">← Back</button>`
              : ''
          }
        </div>
      `;

      container.querySelectorAll('.quiz-option').forEach((btn) => {
        btn.addEventListener('click', () => {
          answers[currentStep] = btn.dataset.opt;
          currentStep += 1;
          render();
        });
      });
      const prevBtn = container.querySelector('#funnel-prev-btn');
      if (prevBtn) {
        prevBtn.addEventListener('click', () => {
          currentStep = Math.max(0, currentStep - 1);
          render();
        });
      }
      return;
    }

    if (currentStep === funnel.questions.length) {
      container.innerHTML = `
        <div class="funnel-stage ${standalone ? 'standalone' : ''}">
          <div class="funnel-brand">
            <span>${escapeHtml(funnel.brandName)}</span>
            <span>Final Step</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:100%; background:${escapeHtml(accent)};"></div>
          </div>
          <div class="offer-pill" style="background:${escapeHtml(accent)}18; color:${escapeHtml(accent)};">
            Almost Done — Unlock Your Custom Result
          </div>
          <h2 class="funnel-headline" style="font-size:1.35rem;">Where should we send your ${escapeHtml(funnel.category)} plan?</h2>
          <p class="funnel-sub" style="margin-bottom:14px;">Selected: ${answers.filter(Boolean).map(escapeHtml).join(' • ')}</p>

          <form id="funnel-capture-form">
            <div class="row-2">
              <div class="field">
                <label>Full Name *</label>
                <input type="text" name="name" placeholder="Alex Rivera" required />
              </div>
              <div class="field">
                <label>Work or Personal Email *</label>
                <input type="email" name="email" placeholder="alex@company.com" required />
              </div>
            </div>
            <div class="row-2">
              <div class="field">
                <label>Phone Number *</label>
                <input type="tel" name="phone" placeholder="(555) 123-4567" required />
              </div>
              <div class="field">
                <label>Company / City (optional)</label>
                <input type="text" name="company" placeholder="Acme Co. / Austin, TX" />
              </div>
            </div>
            <div class="row-inline" style="justify-content: space-between; margin-top: 8px;">
              <button type="button" class="btn btn-secondary" id="funnel-back-last">← Back</button>
              <button type="submit" class="btn btn-primary" style="background:${escapeHtml(accent)};">
                ${escapeHtml(funnel.ctaText || 'Submit Request')}
              </button>
            </div>
          </form>
        </div>
      `;

      container.querySelector('#funnel-back-last').addEventListener('click', () => {
        currentStep = funnel.questions.length - 1;
        render();
      });

      container.querySelector('#funnel-capture-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const name = String(fd.get('name') || '').trim();
        const email = String(fd.get('email') || '').trim();
        const phone = String(fd.get('phone') || '').trim();
        const company = String(fd.get('company') || '').trim();

        const score = calculateLeadScore({ email, phone, answers });
        await store.addLead({
          source: 'Inbound Funnel',
          category: funnel.category,
          name,
          email,
          phone,
          company,
          status: score >= 85 ? 'Qualified' : 'New',
          score,
          notes: answers.filter(Boolean).join(' • '),
          webhookUrl: funnel.webhookUrl
        });

        updateStats();
        showToast(`Lead captured for ${funnel.category} (Score: ${score})`);
        currentStep += 1;
        render();
      });
      return;
    }

    // Thank you state
    container.innerHTML = `
      <div class="funnel-stage ${standalone ? 'standalone' : ''}" style="text-align:center; padding-top:36px; padding-bottom:36px;">
        <div class="offer-pill" style="background:var(--success-soft); color:var(--success);">
          Request Confirmed
        </div>
        <h2 class="funnel-headline">Thank You! Your ${escapeHtml(funnel.category)} Plan Is Ready.</h2>
        <p class="funnel-sub">A specialist from <strong>${escapeHtml(funnel.brandName)}</strong> has received your answers and will reach out shortly.</p>
        <div class="row-inline" style="justify-content:center;">
          <button type="button" class="btn btn-secondary" id="funnel-restart-btn">Start Another Submission</button>
          <button type="button" class="btn btn-primary" id="funnel-view-crm-btn">View Lead in CRM</button>
        </div>
      </div>
    `;

    container.querySelector('#funnel-restart-btn').addEventListener('click', () => {
      answers.fill('');
      currentStep = 0;
      render();
    });
    container.querySelector('#funnel-view-crm-btn').addEventListener('click', () => {
      switchTab('crm');
    });
  }

  render();
}

function renderLiveFunnelView() {
  const mount = document.getElementById('live-funnel-mount');
  if (mount) mountLiveTabDynamicForm(mount);
}

// ==========================================
// OUTBOUND B2B LEAD FINDER
// ==========================================

function getFilteredFinderResults() {
  const needPhone = document.getElementById('filter-has-phone').checked;
  const needWeb = document.getElementById('filter-has-website').checked;
  const noWeb = document.getElementById('filter-no-website').checked;

  return uiState.finderResults.filter((item) => {
    if (needPhone && !item.phone) return false;
    if (needWeb && !item.website) return false;
    if (noWeb && item.website) return false;
    return true;
  });
}

function renderFinderTable() {
  const tbody = document.getElementById('finder-tbody');
  const filtered = getFilteredFinderResults();
  const countEl = document.getElementById('finder-result-count');

  document.getElementById('btn-export-finder').disabled = filtered.length === 0;
  document.getElementById('btn-save-all-finder').disabled = filtered.length === 0;

  if (uiState.finderResults.length === 0) {
    updateFinderMapPins([], uiState.savedFinderIds);
    countEl.textContent = 'No businesses found yet.';
    tbody.innerHTML = `<tr><td colspan="7">${
      window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No prospects loaded yet',
            body: 'Enter a business category and city above to discover B2B leads.',
          })
        : 'No results to display.'
    }</td></tr>`;
    return;
  }

  countEl.textContent = `Showing ${filtered.length} of ${uiState.finderResults.length} businesses`;
  updateFinderMapPins(filtered, uiState.savedFinderIds);

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="muted" style="text-align:center; padding:28px;">No businesses match the selected filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((item) => {
      const saved = uiState.savedFinderIds.has(item.id) || Boolean(item.promotedContactId);
      return `
        <tr>
          <td>
            <div style="font-weight:700;">${escapeHtml(item.name)}</div>
            <div class="muted" style="font-size:0.75rem;">${item.isLive ? 'Live Directory' : 'Sample Preview'}</div>
          </td>
          <td><span class="pill pill-slate">${escapeHtml(item.tag)}</span></td>
          <td>${item.phone ? escapeHtml(item.phone) : '<span class="muted">—</span>'}</td>
          <td>
            ${
              item.website
                ? `<div><a href="${escapeHtml(item.website)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.website.replace(/^https?:\/\//, ''))}</a></div>`
                : '<span class="pill pill-amber">No Website</span>'
            }
            ${item.email ? `<div class="muted" style="font-size:0.78rem;">${escapeHtml(item.email)}</div>` : ''}
          </td>
          <td style="max-width:220px;">${escapeHtml(item.address)}</td>
          <td><span class="pill ${item.score >= 85 ? 'pill-green' : 'pill-blue'}">${item.score}</span></td>
          <td>
            <button type="button" class="btn btn-sm ${saved ? 'btn-secondary' : 'btn-primary'} btn-save-prospect" data-id="${escapeHtml(item.id)}" ${saved ? 'disabled' : ''}>
              ${saved ? 'Saved + Deal ✓' : 'Save + Deal + Tag'}
            </button>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.btn-save-prospect').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = uiState.finderResults.find((r) => r.id === btn.dataset.id);
      if (!item || uiState.savedFinderIds.has(item.id) || item.promotedContactId) return;
      await saveProspectToCrm(item);
      renderFinderTable();
      showToast(`Saved "${item.name}" to CRM`);
    });
  });
}

function getPromoteOptions() {
  const createDeal = document.getElementById('finder-promote-create-deal')?.checked ?? true;
  const dealDollars = Number(document.getElementById('finder-promote-deal-value')?.value || 1500);
  const tagName = (document.getElementById('finder-promote-tag')?.value || 'Outbound').trim();
  return {
    createDeal,
    dealValueCents: Math.max(0, Math.round(dealDollars * 100)),
    tagName,
  };
}

async function saveProspectToCrm(item) {
  if (store.session && uiState.finderJobId && !String(item.id).startsWith('sample-')) {
    const opts = getPromoteOptions();
    await promoteProspectsToCrm({
      jobId: uiState.finderJobId,
      prospectIds: [item.id],
      ...opts,
    });
    item.promotedContactId = 'promoted';
    uiState.savedFinderIds.add(item.id);
    updateStats();
    return;
  }
  uiState.savedFinderIds.add(item.id);
  await store.addLead({
    source: 'Outbound Finder',
    category: item.category,
    name: item.name,
    email: item.email,
    phone: item.phone,
    company: item.name,
    website: item.website,
    address: item.address,
    status: 'New',
    score: item.score,
    notes: `${item.isLive ? 'Live OpenStreetMap listing' : 'Sample listing'} • Tag: ${item.tag}`
  });
  updateStats();
}

async function refreshFinderHistory() {
  const sel = document.getElementById('finder-job-history');
  if (!sel || !store.session) return;
  const jobs = await fetchRecentFinderJobs().catch(() => []);
  sel.innerHTML = `<option value="">Recent Server Searches (${jobs.length})</option>${jobs
    .map((j) => `<option value="${escapeHtml(j.id)}">${escapeHtml(j.category)} • ${escapeHtml(j.location)} (${j.resultCount})${j.fromCache ? ' [cached]' : ''}</option>`)
    .join('')}`;
}

async function runFinderSearch(category, location) {
  const searchBtn = document.getElementById('btn-finder-search');
  const banner = document.getElementById('finder-status-banner');
  const forceRefresh = Boolean(document.getElementById('finder-force-refresh')?.checked);
  searchBtn.disabled = true;
  searchBtn.textContent = 'Searching...';
  banner.className = 'status-banner info';
  banner.textContent = store.session
    ? `Running cached server-side OpenStreetMap job for "${category}" in "${location}"...`
    : `Preparing preview prospects for "${category}" in "${location}"...`;
  banner.classList.remove('hidden');

  try {
    const response = store.session
      ? await runServerProspectingSearch(category, location, { forceRefresh })
      : await searchBusinesses(category, location);

    uiState.finderJobId = response.jobId || null;
    uiState.finderResults = response.results;
    uiState.finderMeta = response;
    uiState.savedFinderIds.clear();

    if (response.mode === 'live') {
      banner.className = 'status-banner ok';
      banner.textContent = `${response.fromCache ? 'Cached' : 'Live'} OpenStreetMap Data: Found ${response.results.length} deduplicated "${category}" businesses near ${response.resolvedLocation}.`;
    } else if (response.mode === 'empty-live') {
      banner.className = 'status-banner warn';
      banner.textContent = `No exact OpenStreetMap tags matched "${category}" in ${response.resolvedLocation}. Showing sample prospects so you can test the CRM & pipeline workflow.`;
    } else {
      banner.className = 'status-banner warn';
      banner.textContent = `${response.error || 'Live directory unreachable'}. Showing sample prospects for "${category}" in "${location}".`;
    }

    if (store.session) void refreshFinderHistory();
  } catch (err) {
    banner.className = 'status-banner warn';
    banner.textContent = err.message || 'Search failed.';
  }

  searchBtn.disabled = false;
  searchBtn.textContent = 'Find Leads';
  renderFinderTable();
}

// ==========================================
// LEADS CRM & EXPORT
// ==========================================

function renderCrmTable() {
  void refreshCrmView();
}

// ==========================================
// ACCOUNT & WORKSPACE SWITCHER MODAL (Step 1)
// ==========================================

function setAuthError(message) {
  const banner = document.getElementById('auth-error-banner');
  if (!message) {
    banner.textContent = '';
    banner.classList.add('hidden');
    return;
  }
  banner.textContent = message;
  banner.classList.remove('hidden');
}

function renderAuthState() {
  const session = store.session;
  const triggerLabel = document.getElementById('ws-trigger-label');
  const dot = document.getElementById('ws-status-dot');
  const signedOutPane = document.getElementById('auth-signed-out-pane');
  const signedInPane = document.getElementById('auth-signed-in-pane');

  if (!session) {
    window.__lpActiveWorkspaceId = 'local';
    triggerLabel.textContent = 'Sign In';
    dot.classList.remove('online');
    signedOutPane.classList.remove('hidden');
    signedInPane.classList.add('hidden');
    syncSidebarAuthMirror(null);
    return;
  }

  window.__lpActiveWorkspaceId = session.activeWorkspace.id;
  triggerLabel.textContent = session.activeWorkspace.name;
  dot.classList.add('online');
  syncSidebarAuthMirror(session);
  signedOutPane.classList.add('hidden');
  signedInPane.classList.remove('hidden');
  document.getElementById('signed-in-user-email').textContent = session.user.email;
  document.getElementById('signed-in-user-role').textContent = session.activeWorkspace.role;

  const select = document.getElementById('workspace-switch-select');
  select.innerHTML = (session.workspaces || [])
    .map(
      (ws) =>
        `<option value="${escapeHtml(ws.id)}" ${ws.id === session.activeWorkspace.id ? 'selected' : ''}>${escapeHtml(ws.name)} (${escapeHtml(ws.role)})</option>`
    )
    .join('');
}

function setupAuthModal() {
  const modal = document.getElementById('auth-modal');
  const loginTab = document.getElementById('auth-mode-login');
  const signupTab = document.getElementById('auth-mode-signup');
  const loginForm = document.getElementById('auth-login-form');
  const signupForm = document.getElementById('auth-signup-form');

  const closeModal = () => {
    modal.classList.add('hidden');
    setAuthError('');
  };

  document.getElementById('btn-open-auth-modal').addEventListener('click', () => {
    renderAuthState();
    modal.classList.remove('hidden');
  });
  document.getElementById('btn-close-auth-modal').addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  loginTab.addEventListener('click', () => {
    loginTab.classList.add('active');
    signupTab.classList.remove('active');
    loginForm.classList.remove('hidden');
    signupForm.classList.add('hidden');
    setAuthError('');
  });
  signupTab.addEventListener('click', () => {
    signupTab.classList.add('active');
    loginTab.classList.remove('active');
    signupForm.classList.remove('hidden');
    loginForm.classList.add('hidden');
    setAuthError('');
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAuthError('');
    clearFieldErrors(loginForm);
    const emailEl = document.getElementById('login-email');
    const pwEl = document.getElementById('login-password');
    const email = emailEl.value.trim();
    const password = pwEl.value;
    if (!email || !email.includes('@')) {
      showFieldError(emailEl, 'Enter a valid email address.');
      return;
    }
    if (!password) {
      showFieldError(pwEl, 'Enter your password.');
      return;
    }
    const submitBtn = loginForm.querySelector('button[type="submit"]');
    await withButtonLoading(submitBtn, 'Signing in...', async () => {
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ email, password }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          setAuthError(translateError({ status: res.status, message: json.error || 'Sign in failed.' }, 'signing in').message);
          return;
        }
        await store.init();
        uiState.activeFunnelId = store.getFunnels()[0].id;
        syncEditorWithActiveFunnel();
        updateStats();
        if (uiState.activeTab === 'crm') renderCrmTable();
        if (uiState.activeTab === 'builder') void refreshFunnelsSuite();
        if (uiState.activeTab === 'sites') void refreshSitesView();
        if (uiState.activeTab === 'inbox') void refreshInboxView();
        if (uiState.activeTab === 'email') void refreshEmailView();
        if (uiState.activeTab === 'calendars') void refreshCalendarsView();
        if (uiState.activeTab === 'workflows') void refreshWorkflowsView();
        if (uiState.activeTab === 'docs') void refreshDocsView();
        if (uiState.activeTab === 'courses') void refreshCoursesView();
        if (uiState.activeTab === 'communities') void refreshCommunitiesView();
        if (uiState.activeTab === 'analytics') void refreshAnalyticsView();
        if (uiState.activeTab === 'calls') void refreshCallsModal();
        if (uiState.activeTab === 'reviews') void refreshReviewsModal();
        if (uiState.activeTab === 'platform') void refreshPlatformModal();
        renderAuthState();
        void refreshHomeView({ store, switchTab, escapeHtml });
        closeModal();
        showToast(`Signed in to ${json.activeWorkspace?.name || 'workspace'}`, { type: 'success' });
      } catch (err) {
        setAuthError(translateError(err, 'connecting to server').message);
      }
    });
  });

  signupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAuthError('');
    clearFieldErrors(signupForm);
    const nameEl = document.getElementById('signup-name');
    const wsEl = document.getElementById('signup-workspace');
    const emailEl = document.getElementById('signup-email');
    const pwEl = document.getElementById('signup-password');
    const fullName = nameEl.value.trim();
    const workspaceName = wsEl.value.trim();
    const email = emailEl.value.trim();
    const password = pwEl.value;
    if (!fullName) { showFieldError(nameEl, 'Enter your full name.'); return; }
    if (!workspaceName) { showFieldError(wsEl, 'Enter a workspace name.'); return; }
    if (!email || !email.includes('@')) { showFieldError(emailEl, 'Enter a valid email address.'); return; }
    if (password.length < 8) { showFieldError(pwEl, 'Use at least 8 characters for your password.'); return; }
    const submitBtn = signupForm.querySelector('button[type="submit"]');
    await withButtonLoading(submitBtn, 'Creating...', async () => {
      try {
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ fullName, workspaceName, email, password }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          setAuthError(translateError({ status: res.status, message: json.error || 'Account creation failed.' }, 'creating your workspace').message);
          return;
        }
        await store.init();
        uiState.activeFunnelId = store.getFunnels()[0].id;
        syncEditorWithActiveFunnel();
        updateStats();
        if (uiState.activeTab === 'crm') renderCrmTable();
        if (uiState.activeTab === 'builder') void refreshFunnelsSuite();
        if (uiState.activeTab === 'sites') void refreshSitesView();
        if (uiState.activeTab === 'inbox') void refreshInboxView();
        if (uiState.activeTab === 'email') void refreshEmailView();
        if (uiState.activeTab === 'calendars') void refreshCalendarsView();
        if (uiState.activeTab === 'workflows') void refreshWorkflowsView();
        if (uiState.activeTab === 'docs') void refreshDocsView();
        if (uiState.activeTab === 'courses') void refreshCoursesView();
        if (uiState.activeTab === 'communities') void refreshCommunitiesView();
        if (uiState.activeTab === 'analytics') void refreshAnalyticsView();
        if (uiState.activeTab === 'calls') void refreshCallsModal();
        if (uiState.activeTab === 'reviews') void refreshReviewsModal();
        if (uiState.activeTab === 'platform') void refreshPlatformModal();
        renderAuthState();
        void refreshHomeView({ store, switchTab, escapeHtml });
        closeModal();
        showToast(`Workspace "${json.activeWorkspace?.name || 'LeadPulse'}" created!`, { type: 'success' });
      } catch (err) {
        setAuthError(translateError(err, 'creating your workspace').message);
      }
    });
  });

  document.getElementById('btn-logout').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => undefined);
    store.session = null;
    store.serverAvailable = false;
    disconnectInboxWs();
    void refreshFunnelsSuite();
    void refreshSitesView();
    void refreshInboxView();
    void refreshEmailView();
    void refreshCalendarsView();
    void refreshWorkflowsView();
    void refreshDocsView();
    void refreshCoursesView();
    void refreshCommunitiesView();
    void refreshAnalyticsView();
    void refreshCallsModal();
    void refreshReviewsModal();
    void refreshPlatformModal();
    renderAuthState();
    void refreshHomeView({ store, switchTab, escapeHtml });
    closeModal();
    showToast('Signed out');
  });

  document.getElementById('btn-switch-workspace').addEventListener('click', async () => {
    setAuthError('');
    const workspaceId = document.getElementById('workspace-switch-select').value;
    if (!workspaceId) return;
    const res = await fetch('/api/workspaces/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ workspaceId }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setAuthError(json.error || 'Could not switch workspace.');
      return;
    }
    await store.init();
    uiState.activeFunnelId = store.getFunnels()[0].id;
    syncEditorWithActiveFunnel();
    updateStats();
    if (uiState.activeTab === 'crm') renderCrmTable();
    if (uiState.activeTab === 'builder') void refreshFunnelsSuite();
    if (uiState.activeTab === 'sites') void refreshSitesView();
    if (uiState.activeTab === 'inbox') void refreshInboxView();
    if (uiState.activeTab === 'email') void refreshEmailView();
    if (uiState.activeTab === 'calendars') void refreshCalendarsView();
    if (uiState.activeTab === 'workflows') void refreshWorkflowsView();
    if (uiState.activeTab === 'docs') void refreshDocsView();
    if (uiState.activeTab === 'courses') void refreshCoursesView();
    if (uiState.activeTab === 'communities') void refreshCommunitiesView();
    if (uiState.activeTab === 'analytics') void refreshAnalyticsView();
    if (uiState.activeTab === 'calls') void refreshCallsModal();
    if (uiState.activeTab === 'reviews') void refreshReviewsModal();
    if (uiState.activeTab === 'platform') void refreshPlatformModal();
    renderAuthState();
    void refreshHomeView({ store, switchTab, escapeHtml });
    closeModal();
    showToast(`Switched to ${json.activeWorkspace?.name || 'workspace'}`);
  });

  document.getElementById('create-workspace-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAuthError('');
    const input = document.getElementById('new-workspace-name');
    const name = input.value.trim();
    if (!name) return;
    const res = await fetch('/api/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ name }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setAuthError(json.error || 'Could not create workspace.');
      return;
    }
    input.value = '';
    await store.init();
    uiState.activeFunnelId = store.getFunnels()[0].id;
    syncEditorWithActiveFunnel();
    updateStats();
    if (uiState.activeTab === 'crm') renderCrmTable();
    if (uiState.activeTab === 'builder') void refreshFunnelsSuite();
    if (uiState.activeTab === 'sites') void refreshSitesView();
    if (uiState.activeTab === 'inbox') void refreshInboxView();
    if (uiState.activeTab === 'email') void refreshEmailView();
    if (uiState.activeTab === 'calendars') void refreshCalendarsView();
    if (uiState.activeTab === 'workflows') void refreshWorkflowsView();
    if (uiState.activeTab === 'docs') void refreshDocsView();
    renderAuthState();
    showToast(`Created workspace "${name}"`);
  });

  renderAuthState();
}

// ==========================================
// BOOTSTRAP & EVENT WIRING
// ==========================================

async function bootstrap() {
  await store.init();
  setupAuthModal();
  const funnels = store.getFunnels();
  uiState.activeFunnelId = funnels[0].id;

  // Handle shareable hash links like #funnel/home-services
  if (window.location.hash.startsWith('#funnel/')) {
    const slug = decodeURIComponent(window.location.hash.slice('#funnel/'.length));
    const found = store.getFunnelBySlug(slug);
    if (found) {
      uiState.activeFunnelId = found.id;
      syncEditorWithActiveFunnel();
      updateStats();
      switchTab('live');
    }
  }

  // Nav tabs (only top-level primary tabs with data-tab, never CRM sub-tabs or auth modal tabs)
  document.querySelectorAll('.nav-tab[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Quick category generator
  document.getElementById('quick-generate-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    clearFieldErrors(form);
    const catEl = document.getElementById('quick-category-input');
    const brandEl = document.getElementById('quick-brand-input');
    const cat = catEl.value.trim();
    const brand = brandEl.value.trim();
    if (!cat) {
      showFieldError(catEl, 'Enter a niche or category first (e.g. Dental, Solar, Roofing).');
      return;
    }

    const submitBtn = form.querySelector('button[type="submit"]');
    await withButtonLoading(submitBtn, 'Generating...', async () => {
      try {
        const funnel = generateFunnelForCategory(cat, { brandName: brand || undefined });
        await store.saveFunnel(funnel);
        uiState.activeFunnelId = funnel.id;
        catEl.value = '';
        brandEl.value = '';
        syncEditorWithActiveFunnel();
        updateStats();
        showToast(`Generated "${funnel.category}" lead funnel!`, { type: 'success' });
      } catch (err) {
        showToast(err, { type: 'error', context: 'generating your funnel' });
      }
    });
  });

  // Funnel editor save (syncs both legacy state + Step 3 lp_v2.forms draft)
  document.getElementById('funnel-editor-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    clearFieldErrors(form);
    const catEl = document.getElementById('edit-category');
    const headEl = document.getElementById('edit-headline');
    if (!catEl.value.trim()) { showFieldError(catEl, 'Category is required.'); return; }
    if (!headEl.value.trim()) { showFieldError(headEl, 'Main headline is required.'); return; }

    const submitBtn = form.querySelector('button[type="submit"]');
    await withButtonLoading(submitBtn, 'Saving...', async () => {
      const current = store.getFunnelById(uiState.activeFunnelId);
      const updated = {
        ...current,
        category: catEl.value.trim(),
        brandName: document.getElementById('edit-brand').value.trim(),
        offerBadge: document.getElementById('edit-offer').value.trim(),
        headline: headEl.value.trim(),
        subheadline: document.getElementById('edit-subheadline').value.trim(),
        ctaText: document.getElementById('edit-cta').value.trim(),
        accentColor: document.getElementById('edit-color').value,
        webhookUrl: document.getElementById('edit-webhook').value.trim(),
      };

      await store.saveFunnel(updated);
      try {
        await saveFormDraftFromEditor({
          legacyFunnelId: updated.id,
          category: updated.category,
          brandName: updated.brandName,
          offerBadge: updated.offerBadge,
          headline: updated.headline,
          subheadline: updated.subheadline,
          ctaText: updated.ctaText,
          accentColor: updated.accentColor,
          webhookUrl: updated.webhookUrl,
        });
        renderFunnelChips();
        showToast('Form draft saved!', { type: 'success' });
      } catch (err) {
        showToast(err, { type: 'error', context: 'saving your funnel draft' });
      }
    });
  });

  document.getElementById('btn-delete-funnel').addEventListener('click', async () => {
    const ok = await store.deleteFunnel(uiState.activeFunnelId);
    if (!ok) {
      showToast('Keep at least one active funnel.');
      return;
    }
    uiState.activeFunnelId = store.getFunnels()[0].id;
    syncEditorWithActiveFunnel();
    updateStats();
    showToast('Funnel deleted');
  });

  document.getElementById('btn-open-live').addEventListener('click', () => switchTab('live'));
  document.getElementById('btn-back-builder').addEventListener('click', () => switchTab('builder'));

  document.getElementById('live-funnel-select').addEventListener('change', (e) => {
    uiState.activeFunnelId = e.target.value;
    syncEditorWithActiveFunnel();
    renderLiveFunnelView();
  });

  document.getElementById('btn-copy-share').addEventListener('click', async () => {
    const funnel = store.getFunnelById(uiState.activeFunnelId);
    const shareUrl = `${window.location.origin}${window.location.pathname}#funnel/${encodeURIComponent(funnel.slug)}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast('Shareable funnel link copied!');
    } catch {
      showToast(`Share URL: ${shareUrl}`);
    }
  });

  // B2B Lead Finder events
  document.getElementById('finder-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const cat = document.getElementById('finder-category').value;
    const loc = document.getElementById('finder-location').value;
    runFinderSearch(cat, loc);
  });

  document.querySelectorAll('.finder-quick').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('finder-category').value = btn.dataset.cat;
      document.getElementById('finder-location').value = btn.dataset.loc;
      runFinderSearch(btn.dataset.cat, btn.dataset.loc);
    });
  });

  ['filter-has-phone', 'filter-has-website', 'filter-no-website'].forEach((id) => {
    document.getElementById(id).addEventListener('change', renderFinderTable);
  });

  document.getElementById('btn-save-all-finder').addEventListener('click', async () => {
    const filtered = getFilteredFinderResults();
    const unsaved = filtered.filter((item) => !uiState.savedFinderIds.has(item.id) && !item.promotedContactId);
    if (unsaved.length === 0) {
      showToast('All visible prospects are already saved.');
      return;
    }
    if (store.session && uiState.finderJobId && unsaved.every((i) => !String(i.id).startsWith('sample-'))) {
      try {
        const opts = getPromoteOptions();
        const res = await promoteProspectsToCrm({
          jobId: uiState.finderJobId,
          prospectIds: unsaved.map((i) => i.id),
          ...opts,
        });
        for (const i of unsaved) {
          i.promotedContactId = 'promoted';
          uiState.savedFinderIds.add(i.id);
        }
        renderFinderTable();
        showToast(`Promoted ${res.count} prospects to CRM${opts.createDeal ? ' + Deals' : ''}`);
      } catch (err) {
        showToast(err, { type: 'error' });
      }
      return;
    }
    let added = 0;
    for (const item of unsaved) {
      await saveProspectToCrm(item);
      added += 1;
    }
    renderFinderTable();
    showToast(`Saved ${added} prospects to CRM`);
  });

  document.getElementById('finder-job-history')?.addEventListener('change', async (e) => {
    const jobId = e.target.value;
    if (!jobId) return;
    try {
      const response = await fetchFinderJobById(jobId);
      uiState.finderJobId = response.jobId;
      uiState.finderResults = response.results;
      uiState.savedFinderIds.clear();
      const banner = document.getElementById('finder-status-banner');
      banner.className = 'status-banner ok';
      banner.textContent = `Loaded saved server job: ${response.results.length} prospects near ${response.resolvedLocation}.`;
      banner.classList.remove('hidden');
      renderFinderTable();
    } catch (err) {
      showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-export-finder').addEventListener('click', () => {
    const filtered = getFilteredFinderResults();
    const rows = filtered.map((item) => ({
      name: item.name,
      category: item.category,
      source: 'Outbound Finder',
      status: 'New',
      score: item.score,
      email: item.email,
      phone: item.phone,
      company: item.name,
      website: item.website,
      address: item.address,
      notes: item.tag,
      createdAt: new Date().toISOString()
    }));
    exportRowsToCsv('b2b-prospects.csv', rows);
    showToast(`Exported ${rows.length} prospects to CSV`);
  });

  // Step 2 CRM, Step 3 Forms Builder & Step 4 Multi-Step Sales Funnels UI initialization
  initCrmModule({ store, escapeHtml, showToast, updateStats, exportRowsToCsv });
  initFormsBuilder({ store, escapeHtml, showToast });
  initFunnelsUi({ store, escapeHtml, showToast });
  initSitesBuilder({ store, escapeHtml, showToast });
  initInboxModule({ store, escapeHtml, showToast });
  initAiAgentModule({ store, escapeHtml, showToast });
  initSocialPlannerModule({ store, escapeHtml, showToast });
  initAffiliatesModule({ store, escapeHtml, showToast });
  initStorefrontModule({ store, escapeHtml, showToast });
  initOutboundAccelerators({ store, escapeHtml, showToast });
  initDiscoveryModule({ store, escapeHtml, showToast });
  initRetentionModule({ store, escapeHtml, showToast });
  initEnterpriseModule({ store, escapeHtml, showToast });
  initEmailModule({ store, escapeHtml, showToast });
  initSmsUi({ store, escapeHtml, showToast });
  initCalendarsModule({ store, escapeHtml, showToast });
  initWorkflowsModule({ store, escapeHtml, showToast });
  initCallsUi({ store, escapeHtml, showToast });
  initReviewsUi({ store, escapeHtml, showToast });
  initDocsModule({ store, escapeHtml, showToast });
  initCoursesModule({ store, escapeHtml, showToast });
  initCommunitiesModule({ store, escapeHtml, showToast });
  initAnalyticsModule({ store, escapeHtml, showToast });
  initPlatformUi({ store, escapeHtml, showToast });
  initFinderMap({
    onSaveProspect: async (item) => {
      if (uiState.savedFinderIds.has(item.id) || item.promotedContactId) return;
      await saveProspectToCrm(item);
      renderFinderTable();
      showToast(`Saved "${item.name}" to CRM`);
    },
  });
  initAppShell({ switchTab, escapeHtml });
  initOfflineBanner();
  initEditorDraftGuards();
  void refreshSetupChecklist({ store, switchTab, escapeHtml });

  document.querySelectorAll('[data-open-analytics="true"]').forEach((card) => {
    card.addEventListener('click', () => switchTab('analytics'));
  });

  const urlTab = new URLSearchParams(window.location.search).get('tab');
  if (urlTab && document.getElementById(`view-${urlTab}`)) {
    switchTab(urlTab);
  } else {
    switchTab(uiState.activeTab);
  }

  syncEditorWithActiveFunnel();
  updateStats();
  renderCrmTable();
  void refreshHomeView({ store, switchTab, escapeHtml });
  if (store.session) {
    if (uiState.activeTab === 'finder') void refreshFinderHistory();
    if (uiState.activeTab === 'builder') void refreshFunnelsSuite();
    if (uiState.activeTab === 'sites') void refreshSitesView();
    if (uiState.activeTab === 'inbox') void refreshInboxView();
    if (uiState.activeTab === 'email') void refreshEmailView();
    if (uiState.activeTab === 'calendars') void refreshCalendarsView();
    if (uiState.activeTab === 'workflows') void refreshWorkflowsView();
    if (uiState.activeTab === 'docs') void refreshDocsView();
    if (uiState.activeTab === 'courses') void refreshCoursesView();
    if (uiState.activeTab === 'communities') void refreshCommunitiesView();
    if (uiState.activeTab === 'analytics') void refreshAnalyticsView();
    if (uiState.activeTab === 'calls') void refreshCallsModal();
    if (uiState.activeTab === 'reviews') void refreshReviewsModal();
    if (uiState.activeTab === 'platform') void refreshPlatformModal();
  }
}

bootstrap();

