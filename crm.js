// Step 2 CRM Module: Contacts, Smart Lists, Duplicate Merge, Rule-Based Scoring,
// Contact 360° Drawer, Multi-Pipeline Kanban Board, Companies & Streaming CSV Import.
// Uses existing LeadPulse styles.css tokens & stays inside Tab 4 ("4. Leads CRM").

import { loadContactFootprint, refreshDiscoveryTab } from './discovery-ui.js';

const crmState = {
  subTab: 'contacts', // contacts | pipeline | companies | settings
  contacts: [],
  totalContacts: 0,
  page: 1,
  companies: [],
  tags: [],
  customFields: [],
  segments: [],
  scoringRules: [],
  pipelines: [],
  activePipelineId: null,
  opportunities: [],
  duplicates: [],
  activeSegmentId: '',
  activeAst: null,
  csvRaw: '',
  csvHeaders: [],
  pendingMove: null,
  activeContactId: null,
};

let deps = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
  updateStats: () => {},
  exportRowsToCsv: () => {},
};

function esc(v) {
  return deps.escapeHtml(v);
}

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
  if (!res.ok) {
    const err = new Error(json.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = json;
    throw err;
  }
  return json;
}

function money(cents, currency = 'USD') {
  const val = (Number(cents || 0) / 100).toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  });
  return currency === 'USD' ? `$${val}` : `${currency} ${val}`;
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function setSubTab(name) {
  crmState.subTab = name;
  document.querySelectorAll('.crm-subtab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.crmTab === name);
  });
  document.querySelectorAll('.crm-subpane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.id !== `crm-pane-${name}`);
  });
  if (name === 'contacts') void loadContacts();
  else if (name === 'pipeline') void loadPipelinesAndOpps();
  else if (name === 'companies') void loadCompanies();
  else if (name === 'discovery') void refreshDiscoveryTab();
  else if (name === 'settings') void loadSettingsData();
}

export function initCrmModule(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.querySelectorAll('.crm-subtab').forEach((btn) => {
    btn.addEventListener('click', () => setSubTab(btn.dataset.crmTab));
  });

  // Search / filters
  ['crm-search', 'crm-source-filter', 'crm-status-filter', 'crm-tag-filter', 'crm-segment-filter'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    const handler = () => {
      crmState.page = 1;
      if (id === 'crm-segment-filter') {
        crmState.activeSegmentId = el.value;
        crmState.activeAst = null;
      }
      if (deps.store.session) void loadContacts();
      else renderOfflineCrmFallback();
    };
    el.addEventListener(id === 'crm-search' ? 'input' : 'change', handler);
  });

  // Header buttons
  document.getElementById('btn-crm-new-contact')?.addEventListener('click', () => openNewContactModal());
  document.getElementById('btn-crm-import-csv')?.addEventListener('click', () => openCsvImportModal());
  document.getElementById('btn-crm-duplicates')?.addEventListener('click', () => openDuplicateModal());
  document.getElementById('btn-crm-smart-filter')?.addEventListener('click', () => openSegmentModal());
  document.getElementById('btn-crm-export')?.addEventListener('click', () => exportCurrentContacts());
  document.getElementById('btn-crm-new-opp')?.addEventListener('click', () => openNewOppModal());
  document.getElementById('btn-crm-new-pipeline')?.addEventListener('click', () => handleCreatePipeline());
  document.getElementById('crm-pipeline-select')?.addEventListener('change', (e) => {
    crmState.activePipelineId = e.target.value;
    void loadOpportunities();
  });
  document.getElementById('btn-crm-new-company')?.addEventListener('click', () => handleCreateCompany());

  // Modals close buttons
  wireBackdropClose('contact-drawer', 'btn-close-drawer');
  wireBackdropClose('new-contact-modal', 'btn-close-new-contact');
  wireBackdropClose('merge-modal', 'btn-close-merge-modal');
  wireBackdropClose('csv-import-modal', 'btn-close-csv-modal');
  wireBackdropClose('segment-modal', 'btn-close-segment-modal');
  wireBackdropClose('new-opp-modal', 'btn-close-new-opp');
  wireBackdropClose('loss-reason-modal', 'btn-close-loss-modal');

  // Forms
  document.getElementById('new-contact-form')?.addEventListener('submit', handleCreateContact);
  document.getElementById('new-opp-form')?.addEventListener('submit', handleCreateOpportunity);
  document.getElementById('loss-reason-form')?.addEventListener('submit', handleConfirmLossMove);
  document.getElementById('csv-preview-btn')?.addEventListener('click', handleCsvPreview);
  document.getElementById('csv-file-input')?.addEventListener('change', handleCsvFileUpload);
  document.getElementById('csv-import-form')?.addEventListener('submit', handleCsvImportSubmit);
  document.getElementById('segment-form')?.addEventListener('submit', handleSaveSegment);
  document.getElementById('btn-add-ast-rule')?.addEventListener('click', addAstRuleRow);

  // Settings forms
  document.getElementById('new-tag-form')?.addEventListener('submit', handleCreateTag);
  document.getElementById('new-custom-field-form')?.addEventListener('submit', handleCreateCustomField);
  document.getElementById('new-scoring-rule-form')?.addEventListener('submit', handleCreateScoringRule);
  document.getElementById('btn-recalc-scores')?.addEventListener('click', handleRecalcScores);

  // Contact 360° drawer forms
  document.getElementById('drawer-edit-form')?.addEventListener('submit', handleDrawerSaveContact);
  document.getElementById('drawer-note-form')?.addEventListener('submit', handleDrawerAddNote);
  document.getElementById('drawer-task-form')?.addEventListener('submit', handleDrawerAddTask);
  document.getElementById('drawer-add-tag-btn')?.addEventListener('click', handleDrawerAssignTags);
  document.getElementById('drawer-delete-contact-btn')?.addEventListener('click', handleDrawerDeleteContact);
}

function wireBackdropClose(modalId, closeBtnId) {
  const modal = document.getElementById(modalId);
  const btn = document.getElementById(closeBtnId);
  if (btn && modal) btn.addEventListener('click', () => modal.classList.add('hidden'));
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });
  }
}

export async function refreshCrmView() {
  const authBanner = document.getElementById('crm-auth-required');
  const workspaceUi = document.getElementById('crm-workspace-ui');
  if (!deps.store.session) {
    authBanner?.classList.remove('hidden');
    workspaceUi?.classList.add('hidden');
    renderOfflineCrmFallback();
    return;
  }
  authBanner?.classList.add('hidden');
  workspaceUi?.classList.remove('hidden');
  await loadMetadata();
  if (crmState.subTab === 'contacts') await loadContacts();
  else if (crmState.subTab === 'pipeline') await loadPipelinesAndOpps();
  else if (crmState.subTab === 'companies') await loadCompanies();
  else if (crmState.subTab === 'settings') await loadSettingsData();
}

async function loadMetadata() {
  try {
    const [tRes, cfRes, segRes, dupRes] = await Promise.all([
      api('/api/tags'),
      api('/api/custom-fields'),
      api('/api/segments'),
      api('/api/contacts/duplicates'),
    ]);
    crmState.tags = tRes.tags || [];
    crmState.customFields = cfRes.customFields || [];
    crmState.segments = segRes.segments || [];
    crmState.duplicates = dupRes.duplicates || [];

    const tagSel = document.getElementById('crm-tag-filter');
    if (tagSel) {
      const prev = tagSel.value;
      tagSel.innerHTML = `<option value="">All Tags</option>${crmState.tags
        .map((t) => `<option value="${esc(t.name)}" ${prev === t.name ? 'selected' : ''}>${esc(t.name)}</option>`)
        .join('')}`;
    }

    const segSel = document.getElementById('crm-segment-filter');
    if (segSel) {
      const prev = crmState.activeSegmentId;
      segSel.innerHTML = `<option value="">All Contacts (Smart Lists)</option>${crmState.segments
        .map((s) => `<option value="${esc(s.id)}" ${prev === s.id ? 'selected' : ''}>★ ${esc(s.name)}</option>`)
        .join('')}`;
    }

    const dupBtn = document.getElementById('btn-crm-duplicates');
    if (dupBtn) {
      dupBtn.textContent =
        crmState.duplicates.length > 0 ? `Duplicates (${crmState.duplicates.length})` : 'Duplicates';
    }
  } catch {
    // Non-fatal
  }
}

function renderOfflineCrmFallback() {
  const tbody = document.getElementById('crm-tbody');
  if (!tbody) return;
  const leads = deps.store.getLeads();
  if (leads.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="muted" style="text-align:center;padding:26px;">Sign in above to unlock full PostgreSQL CRM, Kanban, Smart Lists &amp; CSV Importer.</td></tr>`;
    return;
  }
  tbody.innerHTML = leads
    .map(
      (l) => `
      <tr>
        <td><div style="font-weight:700;">${esc(l.name)}</div><div class="muted" style="font-size:0.76rem;">Local Preview</div></td>
        <td>${esc(l.category)}<br/><span class="pill pill-slate">${esc(l.source)}</span></td>
        <td>${esc(l.email || '—')}<br/>${esc(l.phone || '')}</td>
        <td class="muted">${esc(l.notes || '—')}</td>
        <td><span class="pill pill-blue">${esc(l.score)}</span></td>
        <td>${esc(l.status)}</td>
        <td class="muted">Sign in for 360°</td>
      </tr>`
    )
    .join('');
}

async function loadContacts() {
  if (!deps.store.session) return renderOfflineCrmFallback();
  const params = new URLSearchParams();
  params.set('page', String(crmState.page));
  params.set('limit', '50');
  const q = document.getElementById('crm-search')?.value.trim() || '';
  const source = document.getElementById('crm-source-filter')?.value || 'all';
  const status = document.getElementById('crm-status-filter')?.value || 'all';
  const tag = document.getElementById('crm-tag-filter')?.value || '';
  if (q) params.set('q', q);
  if (source !== 'all') params.set('source', source);
  if (status !== 'all') params.set('status', status);
  if (tag) params.set('tag', tag);
  if (crmState.activeSegmentId) params.set('segmentId', crmState.activeSegmentId);
  else if (crmState.activeAst) params.set('ast', JSON.stringify(crmState.activeAst));

  const tbody = document.getElementById('crm-tbody');
  if (tbody && !crmState.contacts.length && window.__lpFeedback) {
    tbody.innerHTML = `<tr><td colspan="7">${window.__lpFeedback.skeletonHtml('table', 5)}</td></tr>`;
  }
  try {
    const data = await api(`/api/contacts?${params.toString()}`);
    crmState.contacts = data.contacts || [];
    crmState.totalContacts = data.total || 0;
    const countBadge = document.getElementById('crm-count');
    if (countBadge) countBadge.textContent = String(crmState.totalContacts);
    const totalStat = document.getElementById('stat-total');
    if (totalStat) totalStat.textContent = String(crmState.totalContacts);
    renderContactsTable();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderContactsTable() {
  const tbody = document.getElementById('crm-tbody');
  const pageInfo = document.getElementById('crm-page-info');
  if (!tbody) return;
  if (pageInfo) {
    pageInfo.textContent = `${crmState.contacts.length} of ${crmState.totalContacts} contacts`;
  }
  if (crmState.contacts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7">${
      window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No matching contacts',
            body: 'Adjust your search or filters, add a contact, or pull prospects from B2B Lead Finder.',
          })
        : 'No contacts match your current filters.'
    }</td></tr>`;
    return;
  }

  tbody.innerHTML = crmState.contacts
    .map((c) => {
      const tagHtml = (c.tags || [])
        .map((t) => `<span class="tag-chip" style="background:${esc(t.color)};">${esc(t.name)}</span>`)
        .join('');
      const scoreCls = c.leadScore >= 85 ? 'pill-green' : c.leadScore >= 65 ? 'pill-blue' : 'pill-amber';
      const sourceCls = c.source === 'Inbound Funnel' ? 'pill-blue' : 'pill-green';
      return `
        <tr class="clickable-row" data-contact-id="${esc(c.id)}">
          <td>
            <div style="font-weight:700;">${esc(c.fullName)}</div>
            ${c.companyName ? `<div class="muted" style="font-size:0.76rem;">${esc(c.companyName)}</div>` : ''}
            ${tagHtml ? `<div style="margin-top:4px;">${tagHtml}</div>` : ''}
          </td>
          <td>
            <div style="font-weight:600;margin-bottom:4px;">${esc(c.category)}</div>
            <span class="pill ${sourceCls}">${esc(c.source)}</span>
          </td>
          <td>
            ${c.email ? `<div>${esc(c.email)}</div>` : ''}
            ${c.phoneE164 ? `<div style="font-size:0.8rem;font-weight:600;">${esc(c.phoneE164)}</div>` : c.phoneRaw ? `<div class="muted" style="font-size:0.8rem;">${esc(c.phoneRaw)}</div>` : ''}
            ${!c.email && !c.phoneE164 && !c.phoneRaw ? '<span class="muted">—</span>' : ''}
          </td>
          <td style="max-width:220px;"><div class="muted" style="font-size:0.8rem;">${esc(c.notes || '—')}</div></td>
          <td><span class="pill ${scoreCls}">${esc(c.leadScore)}</span></td>
          <td class="stop-prop">
            <select class="crm-inline-status" data-id="${esc(c.id)}" style="padding:5px 8px;font-size:0.8rem;width:auto;">
              ${['New', 'Contacted', 'Qualified', 'Converted']
                .map((st) => `<option value="${st}" ${c.status === st ? 'selected' : ''}>${st}</option>`)
                .join('')}
            </select>
          </td>
          <td class="stop-prop">
            <button type="button" class="btn btn-secondary btn-sm btn-open-360" data-id="${esc(c.id)}">360°</button>
          </td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('tr.clickable-row').forEach((tr) => {
    tr.addEventListener('click', (e) => {
      if (e.target.closest('.stop-prop')) return;
      void openContact360(tr.dataset.contactId);
    });
  });
  tbody.querySelectorAll('.btn-open-360').forEach((btn) => {
    btn.addEventListener('click', () => void openContact360(btn.dataset.id));
  });
  tbody.querySelectorAll('.crm-inline-status').forEach((sel) => {
    sel.addEventListener('change', async () => {
      try {
        await api(`/api/contacts/${sel.dataset.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: sel.value }),
        });
        deps.showToast(`Status updated to ${sel.value}`);
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    });
  });
}

function exportCurrentContacts() {
  const rows = crmState.contacts.map((c) => ({
    name: c.fullName,
    category: c.category,
    source: c.source,
    status: c.status,
    score: c.leadScore,
    email: c.email,
    phone: c.phoneE164 || c.phoneRaw,
    company: c.companyName || '',
    website: c.customFieldsJson?.website || '',
    address: c.customFieldsJson?.address || '',
    notes: c.notes,
    createdAt: c.createdAt,
  }));
  deps.exportRowsToCsv('leadpulse-crm-contacts.csv', rows);
  deps.showToast(`Exported ${rows.length} contacts`);
}

// ==========================================
// NEW CONTACT MODAL
// ==========================================
function openNewContactModal() {
  if (!deps.store.session) return deps.showToast('Please sign in first.');
  document.getElementById('new-contact-error')?.classList.add('hidden');
  document.getElementById('new-contact-form')?.reset();
  document.getElementById('new-contact-modal')?.classList.remove('hidden');
}

async function handleCreateContact(e) {
  e.preventDefault();
  const form = e.target;
  const errEl = document.getElementById('new-contact-error');
  errEl.classList.add('hidden');
  const fb = window.__lpFeedback;
  fb?.clearFieldErrors(form);
  const fd = new FormData(form);
  const fullName = String(fd.get('fullName') || '').trim();
  const email = String(fd.get('email') || '').trim();
  const phone = String(fd.get('phone') || '').trim();
  if (!fullName) {
    fb?.showFieldError(form.elements.fullName, 'Enter the contact name.');
    return;
  }
  if (email && !email.includes('@')) {
    fb?.showFieldError(form.elements.email, 'Enter a valid email address.');
    return;
  }
  const tagRaw = String(fd.get('tags') || '');
  const payload = {
    fullName,
    email,
    phone,
    companyName: String(fd.get('companyName') || '').trim(),
    source: String(fd.get('source') || 'Manual Entry'),
    category: String(fd.get('category') || 'General').trim(),
    notes: String(fd.get('notes') || '').trim(),
    tagNames: tagRaw ? tagRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
    allowDuplicate: fd.get('allowDuplicate') === 'on',
  };
  const submitBtn = form.querySelector('button[type="submit"]');
  const run = async () => {
    try {
      const res = await api('/api/contacts', { method: 'POST', body: JSON.stringify(payload) });
      document.getElementById('new-contact-modal').classList.add('hidden');
      if (window.__lpPeak && !localStorage.getItem('lp_peak_first_lead')) {
        try { localStorage.setItem('lp_peak_first_lead', '1'); } catch {}
        window.__lpPeak({
          title: 'First lead saved to CRM',
          summary: `${fullName} is now stored in your workspace with a full activity timeline ready for notes, calls, and deals.`,
          steps: [
            'Open their profile to log a note, task, or deal.',
            'Send a quick follow-up from the Inbox.',
          ],
          primaryLabel: 'Great, continue',
        });
      }
      deps.showToast(`Contact saved (Score: ${res.contact.leadScore})`, { type: 'success' });
      await loadMetadata();
      await loadContacts();
    } catch (err) {
      errEl.textContent =
        err.status === 409
          ? `Duplicate found (${(err.data?.duplicates || []).map((d) => d.fullName).join(', ')}). Check "Allow duplicate" or merge from Duplicates.`
          : fb
          ? fb.translateError(err, 'saving contact').message
          : err.message;
      errEl.classList.remove('hidden');
    }
  };
  await (fb ? fb.withButtonLoading(submitBtn, 'Saving...', run) : run());
}

// ==========================================
// CONTACT 360° DRAWER
// ==========================================
async function openContact360(contactId) {
  crmState.activeContactId = contactId;
  try {
    const data = await api(`/api/contacts/${contactId}`);
    const c = data.contact;
    document.getElementById('drawer-title').textContent = c.fullName;
    document.getElementById('drawer-subtitle').textContent = `${c.email || 'No email'} • ${c.phoneE164 || c.phoneRaw || 'No phone'} • Score ${c.leadScore}`;

    const form = document.getElementById('drawer-edit-form');
    form.fullName.value = c.fullName || '';
    form.email.value = c.email || '';
    form.phone.value = c.phoneE164 || c.phoneRaw || '';
    form.category.value = c.category || '';
    form.status.value = c.status || 'New';
    form.dndEmail.checked = Boolean(c.dndEmail);
    form.dndSms.checked = Boolean(c.dndSms);

    // Custom fields inputs inside drawer
    const cfWrap = document.getElementById('drawer-custom-fields');
    if (cfWrap) {
      const cfVals = c.customFieldsJson || {};
      const contactDefs = crmState.customFields.filter((d) => d.entityType === 'contact');
      cfWrap.innerHTML =
        contactDefs.length === 0
          ? `<div class="muted" style="font-size:0.78rem;">No custom fields defined yet (add in Settings).</div>`
          : contactDefs
              .map(
                (def) => `
              <div class="field" style="margin-bottom:8px;">
                <label>${esc(def.label)}</label>
                <input type="text" class="drawer-cf-input" data-key="${esc(def.fieldKey)}" value="${esc(cfVals[def.fieldKey] ?? '')}" />
              </div>`
              )
              .join('');
    }

    // Score breakdown
    const sbEl = document.getElementById('drawer-score-breakdown');
    if (sbEl) {
      sbEl.innerHTML = (data.scoreBreakdown || [])
        .map((b) => `<span class="pill ${b.points >= 0 ? 'pill-green' : 'pill-red'}" style="margin:2px;">${b.points >= 0 ? '+' : ''}${b.points} ${esc(b.ruleName)}</span>`)
        .join('') || '<span class="muted">Base score 50</span>';
    }

    // Tags
    const tagBox = document.getElementById('drawer-tags-list');
    tagBox.innerHTML = (data.tags || [])
      .map((t) => `<span class="tag-chip" style="background:${esc(t.color)};">${esc(t.name)}</span>`)
      .join('') || '<span class="muted">No tags</span>';
    document.getElementById('drawer-tags-input').value = (data.tags || []).map((t) => t.name).join(', ');

    // Linked company & deals
    const relEl = document.getElementById('drawer-relations');
    relEl.innerHTML = `
      <div style="font-size:0.84rem;margin-bottom:6px;"><strong>Company:</strong> ${data.company ? esc(data.company.name) : '<span class="muted">None</span>'}</div>
      <div style="font-size:0.84rem;"><strong>Opportunities (${(data.opportunities || []).length}):</strong>
        ${(data.opportunities || [])
          .map((o) => `<div class="muted" style="margin-top:3px;">• ${esc(o.title)} — <strong>${money(o.valueCents, o.currency)}</strong> (${esc(o.stageName)})</div>`)
          .join('') || '<span class="muted">None yet</span>'}
      </div>`;
    void loadContactFootprint(contactId, data.contact?.fullName || '');

    // Tasks
    const taskBox = document.getElementById('drawer-tasks-list');
    taskBox.innerHTML = (data.tasks || [])
      .map(
        (t) => `
        <div class="task-item ${t.completedAt ? 'done' : ''}">
          <label class="row-inline" style="gap:6px;cursor:pointer;font-size:0.84rem;">
            <input type="checkbox" class="drawer-task-toggle" data-id="${esc(t.id)}" ${t.completedAt ? 'checked' : ''} />
            <span>${esc(t.title)}</span>
          </label>
          <span class="pill ${t.priority === 'high' ? 'pill-red' : 'pill-slate'}">${esc(t.priority)}</span>
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.8rem;">No tasks yet.</div>';
    taskBox.querySelectorAll('.drawer-task-toggle').forEach((chk) => {
      chk.addEventListener('change', async () => {
        await api(`/api/tasks/${chk.dataset.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ completed: chk.checked }),
        });
        await openContact360(contactId);
      });
    });

    // Immutable Timeline
    const actBox = document.getElementById('drawer-activities-list');
    actBox.innerHTML = (data.activities || [])
      .map(
        (a) => `
        <div class="timeline-item">
          <div style="font-size:0.85rem;font-weight:600;">${esc(a.summary)}</div>
          <div class="timeline-meta">${esc(a.activityType)} • ${formatDateTime(a.createdAt)}</div>
        </div>`
      )
      .join('') || '<div class="muted">No activity recorded yet.</div>';

    document.getElementById('contact-drawer')?.classList.remove('hidden');
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleDrawerSaveContact(e) {
  e.preventDefault();
  if (!crmState.activeContactId) return;
  const fd = new FormData(e.target);
  const customFields = {};
  document.querySelectorAll('.drawer-cf-input').forEach((inp) => {
    customFields[inp.dataset.key] = inp.value;
  });
  try {
    await api(`/api/contacts/${crmState.activeContactId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        fullName: String(fd.get('fullName') || '').trim(),
        email: String(fd.get('email') || '').trim(),
        phone: String(fd.get('phone') || '').trim(),
        category: String(fd.get('category') || '').trim(),
        status: String(fd.get('status') || 'New'),
        dndEmail: fd.get('dndEmail') === 'on',
        dndSms: fd.get('dndSms') === 'on',
        customFields,
      }),
    });
    deps.showToast('Contact updated');
    await openContact360(crmState.activeContactId);
    await loadContacts();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleDrawerAssignTags() {
  if (!crmState.activeContactId) return;
  const raw = document.getElementById('drawer-tags-input').value;
  const tagNames = raw.split(',').map((s) => s.trim()).filter(Boolean);
  try {
    await api(`/api/contacts/${crmState.activeContactId}/tags`, {
      method: 'POST',
      body: JSON.stringify({ tagNames }),
    });
    deps.showToast('Tags updated');
    await loadMetadata();
    await openContact360(crmState.activeContactId);
    await loadContacts();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleDrawerAddNote(e) {
  e.preventDefault();
  if (!crmState.activeContactId) return;
  const fd = new FormData(e.target);
  const summary = String(fd.get('summary') || '').trim();
  const activityType = String(fd.get('activityType') || 'note');
  if (!summary) return;
  try {
    await api(`/api/contacts/${crmState.activeContactId}/notes`, {
      method: 'POST',
      body: JSON.stringify({ summary, activityType }),
    });
    e.target.reset();
    deps.showToast('Activity logged & score updated');
    await openContact360(crmState.activeContactId);
    await loadContacts();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleDrawerAddTask(e) {
  e.preventDefault();
  if (!crmState.activeContactId) return;
  const fd = new FormData(e.target);
  const title = String(fd.get('title') || '').trim();
  if (!title) return;
  const dueDate = String(fd.get('dueDate') || '');
  try {
    await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        contactId: crmState.activeContactId,
        title,
        priority: String(fd.get('priority') || 'medium'),
        dueAt: dueDate ? new Date(`${dueDate}T12:00:00Z`).toISOString() : null,
      }),
    });
    e.target.reset();
    deps.showToast('Task added');
    await openContact360(crmState.activeContactId);
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleDrawerDeleteContact() {
  if (!crmState.activeContactId) return;
  try {
    await api(`/api/contacts/${crmState.activeContactId}`, { method: 'DELETE' });
    document.getElementById('contact-drawer')?.classList.add('hidden');
    crmState.activeContactId = null;
    deps.showToast('Contact archived');
    await loadContacts();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

// ==========================================
// DUPLICATE DETECTION & SIDE-BY-SIDE MERGE
// ==========================================
async function openDuplicateModal() {
  if (!deps.store.session) return deps.showToast('Please sign in first.');
  await loadMetadata();
  const body = document.getElementById('merge-modal-body');
  if (crmState.duplicates.length === 0) {
    body.innerHTML = `<div class="status-banner ok">Zero duplicate emails or E.164 phone numbers found in this workspace.</div>`;
  } else {
    body.innerHTML = crmState.duplicates
      .map((grp, idx) => {
        const a = grp.contacts[0];
        const b = grp.contacts[1];
        const fields = [
          ['fullName', 'Full Name'],
          ['email', 'Email'],
          ['phoneE164', 'Phone (E.164)'],
          ['source', 'Source'],
          ['category', 'Category'],
          ['status', 'Status'],
        ];
        return `
          <div class="card" style="padding:14px;margin-bottom:12px;">
            <div class="muted" style="font-weight:700;margin-bottom:6px;">Match on ${esc(grp.matchType)}: ${esc(grp.matchValue)}</div>
            <table class="merge-table" data-group="${idx}">
              <thead><tr><th>Field</th><th>Keep A (${esc(a.fullName)})</th><th>Keep B (${esc(b.fullName)})</th></tr></thead>
              <tbody>
                ${fields
                  .map(
                    ([key, label]) => `
                  <tr>
                    <td><strong>${label}</strong></td>
                    <td><label style="cursor:pointer;"><input type="radio" name="m-${idx}-${key}" value="primary" checked /> ${esc(a[key] || '—')}</label></td>
                    <td><label style="cursor:pointer;"><input type="radio" name="m-${idx}-${key}" value="secondary" /> ${esc(b[key] || '—')}</label></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
            <button type="button" class="btn btn-primary btn-sm btn-exec-merge" data-primary="${esc(a.id)}" data-secondary="${esc(b.id)}" data-idx="${idx}">
              Merge into A (Preserves All Notes, Deals &amp; Timeline)
            </button>
          </div>`;
      })
      .join('');
    body.querySelectorAll('.btn-exec-merge').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = btn.dataset.idx;
        const fieldChoices = {};
        ['fullName', 'email', 'phoneE164', 'source', 'category', 'status'].forEach((key) => {
          const picked = body.querySelector(`input[name="m-${idx}-${key}"]:checked`);
          if (picked) fieldChoices[key] = picked.value;
        });
        try {
          await api('/api/contacts/merge', {
            method: 'POST',
            body: JSON.stringify({
              primaryId: btn.dataset.primary,
              secondaryId: btn.dataset.secondary,
              fieldChoices,
            }),
          });
          deps.showToast('Duplicates merged cleanly!');
          await openDuplicateModal();
          await loadContacts();
        } catch (err) {
          deps.showToast(err, { type: 'error' });
        }
      });
    });
  }
  document.getElementById('merge-modal')?.classList.remove('hidden');
}

// ==========================================
// SMART LISTS (SAVED SEGMENT AST)
// ==========================================
function openSegmentModal() {
  if (!deps.store.session) return deps.showToast('Please sign in first.');
  const box = document.getElementById('ast-rules-container');
  box.innerHTML = '';
  addAstRuleRow();
  document.getElementById('segment-modal')?.classList.remove('hidden');
}

function addAstRuleRow() {
  const box = document.getElementById('ast-rules-container');
  const row = document.createElement('div');
  row.className = 'ast-rule-row';
  row.innerHTML = `
    <select class="ast-field">
      <option value="lead_score">Lead Score</option>
      <option value="source">Source</option>
      <option value="category">Category</option>
      <option value="status">Status</option>
      <option value="tag">Tag Name</option>
      <option value="email">Email</option>
      <option value="has_email">Has Email (true/false)</option>
      <option value="has_phone">Has Phone (true/false)</option>
    </select>
    <select class="ast-op">
      <option value="gte">&gt;=</option>
      <option value="lte">&lt;=</option>
      <option value="eq">=</option>
      <option value="neq">!=</option>
      <option value="contains">contains</option>
    </select>
    <input type="text" class="ast-val" placeholder="e.g. 80 or Inbound Funnel" />
    <button type="button" class="btn btn-secondary btn-sm ast-rm">✕</button>
  `;
  row.querySelector('.ast-rm').addEventListener('click', () => row.remove());
  box.appendChild(row);
}

async function handleSaveSegment(e) {
  e.preventDefault();
  const name = document.getElementById('segment-name').value.trim();
  const logic = document.getElementById('segment-logic').value;
  const rules = [];
  document.querySelectorAll('#ast-rules-container .ast-rule-row').forEach((r) => {
    const field = r.querySelector('.ast-field').value;
    const op = r.querySelector('.ast-op').value;
    const rawVal = r.querySelector('.ast-val').value.trim();
    if (!rawVal) return;
    let value = rawVal;
    if (field === 'lead_score') value = Number(rawVal);
    else if (field === 'has_email' || field === 'has_phone') value = rawVal.toLowerCase() === 'true';
    rules.push({ field, op, value });
  });
  if (!name) return;
  try {
    const res = await api('/api/segments', {
      method: 'POST',
      body: JSON.stringify({ name, filterAst: { logic, rules } }),
    });
    crmState.activeSegmentId = res.segment.id;
    document.getElementById('segment-modal').classList.add('hidden');
    deps.showToast(`Smart list "${name}" saved`);
    await loadMetadata();
    await loadContacts();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

// ==========================================
// STREAMING CSV IMPORTER
// ==========================================
function openCsvImportModal() {
  if (!deps.store.session) return deps.showToast('Please sign in first.');
  document.getElementById('csv-map-section')?.classList.add('hidden');
  document.getElementById('csv-import-result')?.classList.add('hidden');
  document.getElementById('csv-import-modal')?.classList.remove('hidden');
}

async function handleCsvFileUpload(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  document.getElementById('csv-raw-textarea').value = await file.text();
}

async function handleCsvPreview() {
  const csv = document.getElementById('csv-raw-textarea').value.trim();
  if (!csv) return deps.showToast('Paste CSV text or select a .csv file first.');
  try {
    const res = await api('/api/contacts/import/preview', { method: 'POST', body: JSON.stringify({ csv }) });
    crmState.csvRaw = csv;
    crmState.csvHeaders = res.headers || [];
    const targetFields = [
      ['fullName', 'Full Name'],
      ['firstName', 'First Name'],
      ['lastName', 'Last Name'],
      ['email', 'Email'],
      ['phone', 'Phone'],
      ['company', 'Company'],
      ['category', 'Category'],
      ['source', 'Source'],
      ['status', 'Status'],
      ['website', 'Website'],
      ['tags', 'Tags (comma-sep)'],
      ['notes', 'Notes'],
    ];
    const grid = document.getElementById('csv-mapping-grid');
    grid.innerHTML = targetFields
      .map(([key, label]) => {
        const auto = crmState.csvHeaders.find((h) => h.toLowerCase().replace(/[^a-z]/g, '').includes(key.toLowerCase().replace(/name$/, '')));
        return `
          <div class="field" style="margin-bottom:6px;">
            <label>${label}</label>
            <select class="csv-map-select" data-target="${key}">
              <option value="">(Ignore)</option>
              ${crmState.csvHeaders.map((h) => `<option value="${esc(h)}" ${auto === h ? 'selected' : ''}>${esc(h)}</option>`).join('')}
            </select>
          </div>`;
      })
      .join('');
    document.getElementById('csv-map-section')?.classList.remove('hidden');
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCsvImportSubmit(e) {
  e.preventDefault();
  const mapping = {};
  document.querySelectorAll('.csv-map-select').forEach((sel) => {
    if (sel.value) mapping[sel.dataset.target] = sel.value;
  });
  const dedupeMode = document.getElementById('csv-dedupe-mode').value;
  try {
    const summary = await api('/api/contacts/import', {
      method: 'POST',
      body: JSON.stringify({ csv: crmState.csvRaw, mapping, dedupeMode }),
    });
    const out = document.getElementById('csv-import-result');
    out.className = 'status-banner ok';
    out.textContent = `Import done: ${summary.created} created, ${summary.updated} updated, ${summary.skipped} skipped, ${summary.errors.length} errors.`;
    out.classList.remove('hidden');
    await loadMetadata();
    await loadContacts();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

// ==========================================
// MULTI-PIPELINE KANBAN BOARD
// ==========================================
async function loadPipelinesAndOpps() {
  if (!deps.store.session) return;
  const board = document.getElementById('crm-kanban-board');
  if (board && !crmState.opportunities.length && window.__lpFeedback) {
    board.innerHTML = window.__lpFeedback.skeletonHtml('kanban', 4);
  }
  const res = await api('/api/pipelines');
  crmState.pipelines = res.pipelines || [];
  if (!crmState.activePipelineId && crmState.pipelines.length > 0) {
    crmState.activePipelineId = crmState.pipelines[0].id;
  }
  const sel = document.getElementById('crm-pipeline-select');
  if (sel) {
    sel.innerHTML = crmState.pipelines
      .map((p) => `<option value="${esc(p.id)}" ${p.id === crmState.activePipelineId ? 'selected' : ''}>${esc(p.name)}</option>`)
      .join('');
  }
  await loadOpportunities();
}

async function loadOpportunities() {
  if (!crmState.activePipelineId) return;
  const res = await api(`/api/opportunities?pipelineId=${encodeURIComponent(crmState.activePipelineId)}`);
  crmState.opportunities = res.opportunities || [];
  renderKanbanBoard();
}

function renderKanbanBoard() {
  const board = document.getElementById('crm-kanban-board');
  if (!board) return;
  const pl = crmState.pipelines.find((p) => p.id === crmState.activePipelineId);
  if (!pl) {
    board.innerHTML = `<div class="muted">No pipeline found.</div>`;
    return;
  }
  const totalWeighted = crmState.opportunities
    .filter((o) => o.status !== 'lost')
    .reduce((acc, o) => acc + (o.weightedCents || 0), 0);
  const sumEl = document.getElementById('crm-weighted-forecast');
  if (sumEl) sumEl.textContent = `Weighted Forecast: ${money(totalWeighted)}`;

  board.innerHTML = pl.stages
    .map((stage) => {
      const cards = crmState.opportunities.filter((o) => o.stageId === stage.id);
      const colTotal = cards.reduce((a, b) => a + (b.valueCents || 0), 0);
      const colWeighted = cards.reduce((a, b) => a + (b.weightedCents || 0), 0);
      return `
        <div class="kanban-col" data-stage-id="${esc(stage.id)}" data-stage-name="${esc(stage.name)}">
          <div class="kanban-col-head" style="border-bottom-color:${esc(stage.color)};">
            <div>
              <div class="kanban-col-title">
                <span class="stage-dot" style="background:${esc(stage.color)};"></span>
                <span>${esc(stage.name)} (${cards.length})</span>
              </div>
              <div class="stage-meta">${money(colTotal)} total • ${money(colWeighted)} weighted (${stage.winProbability}%)</div>
            </div>
          </div>
          <div class="kanban-cards">
            ${cards
              .map(
                (o) => `
              <div class="kanban-card ${o.isStale ? 'stale' : ''}" draggable="true" data-opp-id="${esc(o.id)}">
                <div class="kanban-card-title">${esc(o.title)}</div>
                <div class="kanban-card-val">${money(o.valueCents, o.currency)}</div>
                <div class="kanban-card-meta">
                  ${o.contactName ? esc(o.contactName) : o.companyName ? esc(o.companyName) : 'Unlinked'}
                  • ${o.daysInStage}d in stage
                </div>
                <div class="row-inline" style="margin-top:6px;gap:6px;">
                  ${o.isStale ? `<span class="pill pill-amber">Stale (&ge;${stage.rottenAfterDays}d)</span>` : ''}
                  ${o.status === 'lost' && o.lossReason ? `<span class="pill pill-red">${esc(o.lossReason)}</span>` : ''}
                </div>
              </div>`
              )
              .join('')}
          </div>
        </div>`;
    })
    .join('');

  board.querySelectorAll('.kanban-card').forEach((card) => {
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', card.dataset.oppId);
    });
  });

  board.querySelectorAll('.kanban-col').forEach((col) => {
    col.addEventListener('dragover', (e) => {
      e.preventDefault();
      col.classList.add('drop-active');
    });
    col.addEventListener('dragleave', () => col.classList.remove('drop-active'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drop-active');
      const oppId = e.dataTransfer.getData('text/plain');
      const targetStageId = col.dataset.stageId;
      const targetName = (col.dataset.stageName || '').toLowerCase();
      if (!oppId || !targetStageId) return;

      if (targetName === 'lost') {
        crmState.pendingMove = { oppId, stageId: targetStageId };
        document.getElementById('loss-reason-input').value = '';
        document.getElementById('loss-reason-modal')?.classList.remove('hidden');
        return;
      }
      await moveOpportunity(oppId, targetStageId, targetName.includes('won') ? 'won' : undefined);
    });
  });
}

async function moveOpportunity(oppId, stageId, status, lossReason) {
  try {
    await api(`/api/opportunities/${oppId}/move`, {
      method: 'PATCH',
      body: JSON.stringify({ stageId, ...(status ? { status } : {}), ...(lossReason ? { lossReason } : {}) }),
    });
    deps.showToast(status === 'won' ? 'Deal marked Won!' : 'Deal stage updated', { type: 'success' });
    if (status === 'won' && window.__lpPeak) {
      window.__lpPeak({
        title: 'Deal Won!',
        summary: 'Nice work — your pipeline total and activity timeline have been updated.',
        steps: [
          'Send a proposal or invoice from Docs & Invoices if needed.',
          'Kick off onboarding automatically with an Automation workflow.',
        ],
        primaryLabel: 'Back to Pipeline',
      });
    }
    await loadOpportunities();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleConfirmLossMove(e) {
  e.preventDefault();
  if (!crmState.pendingMove) return;
  const reason = document.getElementById('loss-reason-input').value.trim();
  const { oppId, stageId } = crmState.pendingMove;
  crmState.pendingMove = null;
  document.getElementById('loss-reason-modal')?.classList.add('hidden');
  await moveOpportunity(oppId, stageId, 'lost', reason);
}

async function openNewOppModal() {
  if (!deps.store.session) return deps.showToast('Please sign in first.');
  if (crmState.pipelines.length === 0) await loadPipelinesAndOpps();
  const pl = crmState.pipelines.find((p) => p.id === crmState.activePipelineId);
  const stageSel = document.getElementById('opp-stage-select');
  if (pl && stageSel) {
    stageSel.innerHTML = pl.stages.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  }
  const cRes = await api('/api/contacts?limit=100');
  const cSel = document.getElementById('opp-contact-select');
  if (cSel) {
    cSel.innerHTML = `<option value="">(None)</option>${(cRes.contacts || [])
      .map((c) => `<option value="${esc(c.id)}">${esc(c.fullName)}${c.email ? ` — ${esc(c.email)}` : ''}</option>`)
      .join('')}`;
  }
  document.getElementById('new-opp-modal')?.classList.remove('hidden');
}

async function handleCreateOpportunity(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const dollars = Number(fd.get('valueDollars') || 0);
  try {
    await api('/api/opportunities', {
      method: 'POST',
      body: JSON.stringify({
        title: String(fd.get('title') || '').trim(),
        pipelineId: crmState.activePipelineId,
        stageId: String(fd.get('stageId') || '') || undefined,
        contactId: String(fd.get('contactId') || '') || null,
        valueCents: Math.max(0, Math.round(dollars * 100)),
      }),
    });
    e.target.reset();
    document.getElementById('new-opp-modal')?.classList.add('hidden');
    deps.showToast('Deal created');
    await loadOpportunities();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCreatePipeline() {
  const name = window.prompt('New pipeline name (e.g. Agency Retainers):');
  if (!name || !name.trim()) return;
  try {
    const res = await api('/api/pipelines', { method: 'POST', body: JSON.stringify({ name: name.trim() }) });
    crmState.activePipelineId = res.pipeline.id;
    deps.showToast(`Pipeline "${name.trim()}" created`);
    await loadPipelinesAndOpps();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

// ==========================================
// COMPANIES
// ==========================================
async function loadCompanies() {
  if (!deps.store.session) return;
  const res = await api('/api/companies');
  crmState.companies = res.companies || [];
  const tbody = document.getElementById('crm-companies-tbody');
  if (!tbody) return;
  if (crmState.companies.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5">${
      window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No companies yet',
            body: 'Save prospects from B2B Lead Finder or add a company manually.',
          })
        : 'No companies yet.'
    }</td></tr>`;
    return;
  }
  tbody.innerHTML = crmState.companies
    .map(
      (c) => `
      <tr>
        <td><strong>${esc(c.name)}</strong><div class="muted" style="font-size:0.75rem;">${esc(c.domain || c.address || '')}</div></td>
        <td>${esc(c.industry || '—')}</td>
        <td>${c.website ? `<a href="${esc(c.website)}" target="_blank" rel="noopener noreferrer">${esc(c.domain || c.website)}</a>` : '—'}</td>
        <td>${esc(c.phone || '—')}</td>
        <td><span class="pill pill-blue">${c.contactCount} contacts</span> <span class="pill pill-green">${c.opportunityCount} deals</span></td>
      </tr>`
    )
    .join('');
}

async function handleCreateCompany() {
  const name = window.prompt('Company name:');
  if (!name || !name.trim()) return;
  const website = window.prompt('Website (optional, e.g. https://acme.com):') || '';
  try {
    await api('/api/companies', { method: 'POST', body: JSON.stringify({ name: name.trim(), website: website.trim() }) });
    deps.showToast('Company added');
    await loadCompanies();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

// ==========================================
// SETTINGS: TAGS, CUSTOM FIELDS & RULE-BASED SCORING
// ==========================================
async function loadSettingsData() {
  if (!deps.store.session) return;
  await loadMetadata();
  const sRes = await api('/api/scoring-rules');
  crmState.scoringRules = sRes.rules || [];

  const tagEl = document.getElementById('settings-tags-list');
  if (tagEl) {
    tagEl.innerHTML = crmState.tags
      .map(
        (t) => `<span class="tag-chip" style="background:${esc(t.color)};">${esc(t.name)} <button type="button" class="tag-chip-rm" data-id="${esc(t.id)}">✕</button></span>`
      )
      .join('');
    tagEl.querySelectorAll('.tag-chip-rm').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/tags/${btn.dataset.id}`, { method: 'DELETE' });
        await loadSettingsData();
      });
    });
  }

  const cfEl = document.getElementById('settings-cf-list');
  if (cfEl) {
    cfEl.innerHTML =
      crmState.customFields
        .map(
          (f) => `<div class="task-item"><span><strong>${esc(f.label)}</strong> <span class="muted">(${esc(f.fieldKey)} • ${esc(f.fieldType)})</span></span><button type="button" class="btn btn-secondary btn-sm cf-rm" data-id="${esc(f.id)}">✕</button></div>`
        )
        .join('') || '<div class="muted">No custom fields yet.</div>';
    cfEl.querySelectorAll('.cf-rm').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/custom-fields/${btn.dataset.id}`, { method: 'DELETE' });
        await loadSettingsData();
      });
    });
  }

  const rulesEl = document.getElementById('settings-scoring-list');
  if (rulesEl) {
    rulesEl.innerHTML = crmState.scoringRules
      .map(
        (r) => `
        <div class="task-item">
          <div>
            <strong>${esc(r.name)}</strong>
            <div class="muted" style="font-size:0.75rem;">${esc(r.ruleKind)} • ${esc(JSON.stringify(r.conditionJson))}</div>
          </div>
          <div class="row-inline" style="gap:6px;">
            <span class="pill ${r.points >= 0 ? 'pill-green' : 'pill-red'}">${r.points >= 0 ? '+' : ''}${r.points}</span>
            <button type="button" class="btn btn-secondary btn-sm sr-rm" data-id="${esc(r.id)}">✕</button>
          </div>
        </div>`
      )
      .join('');
    rulesEl.querySelectorAll('.sr-rm').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/scoring-rules/${btn.dataset.id}`, { method: 'DELETE' });
        await loadSettingsData();
      });
    });
  }
}

async function handleCreateTag(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/tags', { method: 'POST', body: JSON.stringify({ name: String(fd.get('name') || '').trim(), color: String(fd.get('color') || '#9A4320') }) });
    e.target.reset();
    await loadSettingsData();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCreateCustomField(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/custom-fields', {
      method: 'POST',
      body: JSON.stringify({
        entityType: 'contact',
        label: String(fd.get('label') || '').trim(),
        fieldKey: String(fd.get('fieldKey') || '').trim(),
        fieldType: String(fd.get('fieldType') || 'text'),
      }),
    });
    e.target.reset();
    await loadSettingsData();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleCreateScoringRule(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const kind = String(fd.get('ruleKind') || 'attribute');
  const rawCheck = String(fd.get('conditionValue') || '').trim();
  const conditionJson =
    kind === 'event'
      ? { activityType: rawCheck || 'email_reply' }
      : kind === 'decay'
      ? { inactiveDays: Number(rawCheck) || 30 }
      : { check: 'notes_regex', pattern: rawCheck || 'urgent' };
  try {
    await api('/api/scoring-rules', {
      method: 'POST',
      body: JSON.stringify({
        name: String(fd.get('name') || '').trim(),
        ruleKind: kind,
        conditionJson,
        points: Number(fd.get('points') || 10),
      }),
    });
    e.target.reset();
    await loadSettingsData();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleRecalcScores() {
  try {
    const res = await api('/api/scoring-rules/recalculate', { method: 'POST' });
    deps.showToast(`Recalculated scores (${res.updatedCount} updated)`);
    await loadContacts();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}
