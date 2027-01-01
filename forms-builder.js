// Step 3 Forms & Surveys Builder Module (upgrades Tab 1 "1. Funnel Builder" & Tab 2 "2. Live Funnel" in place)
// Reuses existing LeadPulse styles.css tokens + form-renderer.js for live interactive preview!

import { mountDynamicForm } from './form-renderer.js';

const FIELD_TYPES = [
  ['short_text', 'Short Text'],
  ['long_text', 'Long Text'],
  ['email', 'Email'],
  ['phone', 'Phone (E.164)'],
  ['number', 'Number'],
  ['dropdown', 'Dropdown'],
  ['radio', 'Radio / Choice'],
  ['checkbox', 'Checkbox (Multi)'],
  ['image_choice', 'Image Choice'],
  ['date_time', 'Date / Time'],
  ['linear_scale', 'Linear Scale'],
  ['nps', 'NPS (0–10)'],
  ['star_rating', 'Star Rating'],
  ['file_upload', 'File Upload'],
  ['signature', 'Signature Pad'],
];

const OPS = ['eq', 'neq', 'contains', 'gt', 'lt', 'gte', 'lte', 'is_empty', 'not_empty'];

export const formsState = {
  forms: [],
  activeFormId: null,
  activeLegacyFunnelId: null,
  draft: null,
  versions: [],
  analytics: null,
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

export function legacyFunnelToDraft(funnel) {
  const qs = Array.isArray(funnel.questions) ? funnel.questions : [];
  const fields = qs.map((q, idx) => ({
    key: q.id && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(q.id) ? q.id : `q${idx + 1}`,
    type: 'radio',
    label: q.label || `Question ${idx + 1}`,
    placeholder: '',
    required: true,
    page: idx + 1,
    options: (q.options || ['Option A', 'Option B']).map((o) => ({ label: String(o), value: String(o) })),
    crmMap: 'none',
  }));
  const cp = fields.length + 1;
  fields.push(
    { key: 'full_name', type: 'short_text', label: 'Full Name', placeholder: 'Alex Rivera', required: true, page: cp, options: [], crmMap: 'fullName' },
    { key: 'email', type: 'email', label: 'Work or Personal Email', placeholder: 'alex@company.com', required: true, page: cp, options: [], crmMap: 'email' },
    { key: 'phone', type: 'phone', label: 'Phone Number', placeholder: '(555) 123-4567', required: true, page: cp, options: [], crmMap: 'phone' },
    { key: 'company', type: 'short_text', label: 'Company / City (optional)', placeholder: 'Acme Co.', required: false, page: cp, options: [], crmMap: 'company' }
  );
  return {
    id: null,
    slug: funnel.slug || 'preview-form',
    category: funnel.category,
    brandName: funnel.brandName,
    accentColor: funnel.accentColor || '#9A4320',
    headline: funnel.headline,
    subheadline: funnel.subheadline || '',
    offerBadge: funnel.offerBadge || '',
    ctaText: funnel.ctaText || 'Submit Request',
    mode: 'quiz',
    status: 'draft',
    webhookUrl: funnel.webhookUrl || '',
    turnstileEnabled: false,
    autoCreateDeal: false,
    dealValueCents: 150000,
    submitTags: ['Inbound'],
    draftSchema: {
      fields,
      rules: [],
      outcomes: [
        { key: 'default', title: 'Thank You! Your Plan Is Ready.', message: 'We received your answers and will follow up shortly.', disqualified: false },
        { key: 'disqualified', title: 'Thanks for Reaching Out', message: 'Based on your answers, we saved your inquiry for later.', disqualified: true },
      ],
    },
  };
}

export function initFormsBuilder(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.getElementById('btn-add-form-field')?.addEventListener('click', () => {
    if (!formsState.draft) return;
    const type = document.getElementById('new-field-type-select')?.value || 'short_text';
    const idx = formsState.draft.draftSchema.fields.length + 1;
    const key = `f${idx}_${type.slice(0, 4)}`;
    const needsOpts = ['dropdown', 'radio', 'checkbox', 'image_choice'].includes(type);
    formsState.draft.draftSchema.fields.push({
      key,
      type,
      label: `New ${type.replace('_', ' ')} question`,
      placeholder: '',
      required: false,
      page: formsState.draft.mode === 'survey' ? Math.max(1, Math.ceil(idx / 2)) : idx,
      options: needsOpts ? [{ label: 'Option A', value: 'Option A' }, { label: 'Option B', value: 'Option B' }] : [],
      ...(type === 'linear_scale' ? { min: 1, max: 5 } : {}),
      crmMap: type === 'email' ? 'email' : type === 'phone' ? 'phone' : 'none',
    });
    renderFieldsEditor();
    renderPreviewAndSnippets();
  });

  document.getElementById('btn-add-branch-rule')?.addEventListener('click', () => {
    if (!formsState.draft) return;
    const fields = formsState.draft.draftSchema.fields;
    const firstKey = fields[0]?.key || 'q1';
    formsState.draft.draftSchema.rules.push({
      id: `rule_${Date.now().toString(36)}`,
      fromFieldKey: firstKey,
      logic: 'AND',
      conditions: [{ fieldKey: firstKey, op: 'eq', value: '' }],
      action: 'disqualify',
      target: 'disqualified',
      addTags: [],
    });
    renderRulesEditor();
  });

  document.getElementById('edit-form-mode')?.addEventListener('change', (e) => {
    if (!formsState.draft) return;
    formsState.draft.mode = e.target.value;
    renderPreviewAndSnippets();
  });

  document.getElementById('btn-publish-form')?.addEventListener('click', () => void handlePublishForm());
  document.getElementById('btn-test-form-webhook')?.addEventListener('click', () => void handleTestWebhook());
  document.getElementById('btn-refresh-form-analytics')?.addEventListener('click', () => void loadActiveFormAnalytics());
}

export async function syncFormsFromServer(activeLegacyFunnel) {
  if (!deps.store.session) {
    formsState.forms = [];
    formsState.activeFormId = null;
    formsState.draft = legacyFunnelToDraft(activeLegacyFunnel);
    renderBuilderEnhancements();
    return;
  }

  try {
    const res = await api('/api/forms');
    formsState.forms = res.forms || [];
    const matched =
      formsState.forms.find((f) => f.legacyFunnelId === activeLegacyFunnel.id) ||
      formsState.forms.find((f) => f.id === formsState.activeFormId) ||
      formsState.forms[0];

    if (matched) {
      formsState.activeFormId = matched.id;
      formsState.draft = JSON.parse(JSON.stringify(matched));
      const detail = await api(`/api/forms/${matched.id}`);
      formsState.versions = detail.versions || [];
      await loadActiveFormAnalytics();
    } else {
      formsState.activeFormId = null;
      formsState.draft = legacyFunnelToDraft(activeLegacyFunnel);
    }
    renderBuilderEnhancements();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
    formsState.draft = legacyFunnelToDraft(activeLegacyFunnel);
    renderBuilderEnhancements();
  }
}

export async function saveFormDraftFromEditor(baseFields) {
  if (!formsState.draft) return null;
  Object.assign(formsState.draft, baseFields);
  formsState.draft.mode = document.getElementById('edit-form-mode')?.value || formsState.draft.mode || 'quiz';
  formsState.draft.turnstileEnabled = Boolean(document.getElementById('edit-turnstile-enabled')?.checked);
  formsState.draft.autoCreateDeal = Boolean(document.getElementById('edit-auto-deal')?.checked);
  formsState.draft.dealValueCents = Math.max(0, Math.round(Number(document.getElementById('edit-deal-value')?.value || 1500) * 100));
  formsState.draft.submitTags = (document.getElementById('edit-submit-tags')?.value || 'Inbound')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const webhookSecretInput = document.getElementById('edit-webhook-secret')?.value.trim() || '';

  if (!deps.store.session) {
    renderPreviewAndSnippets();
    return formsState.draft;
  }

  const payload = {
    name: formsState.draft.category,
    category: formsState.draft.category,
    brandName: formsState.draft.brandName,
    accentColor: formsState.draft.accentColor,
    headline: formsState.draft.headline,
    subheadline: formsState.draft.subheadline,
    offerBadge: formsState.draft.offerBadge,
    ctaText: formsState.draft.ctaText,
    mode: formsState.draft.mode,
    webhookUrl: formsState.draft.webhookUrl || '',
    ...(webhookSecretInput ? { webhookSecret: webhookSecretInput } : {}),
    turnstileEnabled: formsState.draft.turnstileEnabled,
    autoCreateDeal: formsState.draft.autoCreateDeal,
    dealValueCents: formsState.draft.dealValueCents,
    submitTags: formsState.draft.submitTags,
    schema: formsState.draft.draftSchema,
  };

  if (formsState.activeFormId) {
    const res = await api(`/api/forms/${formsState.activeFormId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    formsState.draft = JSON.parse(JSON.stringify(res.form));
    if (document.getElementById('edit-webhook-secret')) {
      document.getElementById('edit-webhook-secret').value = '';
    }
  } else {
    const res = await api('/api/forms', {
      method: 'POST',
      body: JSON.stringify({ ...payload, legacyFunnelId: baseFields.legacyFunnelId || undefined, publishNow: true }),
    });
    formsState.activeFormId = res.form.id;
    formsState.draft = JSON.parse(JSON.stringify(res.form));
  }
  renderBuilderEnhancements();
  return formsState.draft;
}

async function handlePublishForm() {
  if (!deps.store.session) return deps.showToast('Sign in to publish hosted /f/[slug] forms.');
  if (!formsState.activeFormId) return deps.showToast('Save draft first.');
  try {
    const res = await api(`/api/forms/${formsState.activeFormId}/publish`, { method: 'POST' });
    formsState.draft = JSON.parse(JSON.stringify(res.form));
    const detail = await api(`/api/forms/${formsState.activeFormId}`);
    formsState.versions = detail.versions || [];
    deps.showToast(`Published v${res.version.versionNumber} at /f/${res.form.slug}`);
    renderBuilderEnhancements();
    if (window.__lpPeak && !localStorage.getItem('lp_peak_funnel_pub')) {
      try { localStorage.setItem('lp_peak_funnel_pub', '1'); } catch {}
      window.__lpPeak({
        title: 'Your first funnel is live!',
        summary: `Published version ${res.version.versionNumber} at /f/${res.form.slug}. Share the link to start capturing leads right into your CRM.`,
        steps: [
          'Copy your live link or embed snippet and share it anywhere.',
          'Every submission automatically creates or updates a contact in Leads & CRM.',
          'Turn on follow-ups in Inbox or Automations to reply instantly.',
        ],
        trustNote: 'Public form pages run isolated from your private dashboard.',
        primaryLabel: 'Open Live Link',
        onPrimary: () => window.open(`/f/${res.form.slug}`, '_blank', 'noopener,noreferrer'),
        secondaryLabel: 'Back to Builder',
      });
    }
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleTestWebhook() {
  if (!deps.store.session || !formsState.activeFormId) return deps.showToast('Sign in and save a form first.');
  try {
    const res = await api(`/api/forms/${formsState.activeFormId}/webhook-test`, { method: 'POST' });
    const status = res.result?.status || 'unknown';
    deps.showToast(`Test webhook: ${status} (${res.result?.attempts || 0} attempts)`);
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function loadActiveFormAnalytics() {
  if (!deps.store.session || !formsState.activeFormId) return;
  try {
    formsState.analytics = await api(`/api/forms/${formsState.activeFormId}/analytics`);
    renderAnalyticsPanel();
  } catch {
    // Non-fatal
  }
}

function renderBuilderEnhancements() {
  if (!formsState.draft) return;
  const d = formsState.draft;
  const modeSel = document.getElementById('edit-form-mode');
  if (modeSel) modeSel.value = d.mode || 'quiz';
  const tsChk = document.getElementById('edit-turnstile-enabled');
  if (tsChk) tsChk.checked = Boolean(d.turnstileEnabled);
  const dealChk = document.getElementById('edit-auto-deal');
  if (dealChk) dealChk.checked = Boolean(d.autoCreateDeal);
  const dealVal = document.getElementById('edit-deal-value');
  if (dealVal) dealVal.value = String(Math.round((d.dealValueCents || 150000) / 100));
  const tagsEl = document.getElementById('edit-submit-tags');
  if (tagsEl) tagsEl.value = (d.submitTags || ['Inbound']).join(', ');

  const statusPill = document.getElementById('form-status-pill');
  if (statusPill) {
    statusPill.textContent = d.status === 'published' ? `Published v${formsState.versions[0]?.versionNumber || 1}` : 'Draft';
    statusPill.className = `pill ${d.status === 'published' ? 'pill-green' : 'pill-amber'}`;
  }

  renderFieldsEditor();
  renderRulesEditor();
  renderPreviewAndSnippets();
  renderAnalyticsPanel();
}

function renderFieldsEditor() {
  const box = document.getElementById('questions-editor');
  if (!box || !formsState.draft) return;
  const fields = formsState.draft.draftSchema?.fields || [];

  box.innerHTML = fields
    .map((f, idx) => {
      const hasOpts = ['dropdown', 'radio', 'checkbox', 'image_choice'].includes(f.type);
      const optsStr = (f.options || []).map((o) => (o.imageUrl ? `${o.label}|${o.imageUrl}` : o.label)).join(', ');
      return `
        <div class="question-editor-box" data-f-idx="${idx}">
          <div class="row-inline" style="justify-content:space-between;margin-bottom:6px;">
            <span class="pill pill-slate">#${idx + 1} • ${esc(f.type)} • {{answer.${esc(f.key)}}}</span>
            <div class="row-inline" style="gap:4px;">
              <button type="button" class="btn btn-secondary btn-sm f-up" data-idx="${idx}" title="Move up">↑</button>
              <button type="button" class="btn btn-secondary btn-sm f-down" data-idx="${idx}" title="Move down">↓</button>
              <button type="button" class="btn btn-secondary btn-sm f-rm" data-idx="${idx}" title="Remove">✕</button>
            </div>
          </div>
          <div class="row-2" style="margin-bottom:6px;">
            <input type="text" class="f-label" data-idx="${idx}" value="${esc(f.label)}" placeholder="Question label (supports {{answer.key}})" />
            <div class="row-inline" style="gap:6px;flex-wrap:nowrap;">
              <input type="text" class="f-key" data-idx="${idx}" value="${esc(f.key)}" placeholder="key" style="width:96px;" />
              <select class="f-type" data-idx="${idx}" style="flex:1;">
                ${FIELD_TYPES.map(([val, lbl]) => `<option value="${val}" ${f.type === val ? 'selected' : ''}>${lbl}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="row-inline" style="font-size:0.78rem;gap:10px;margin-bottom:${hasOpts ? '6px' : '0'};">
            <label style="cursor:pointer;"><input type="checkbox" class="f-req" data-idx="${idx}" ${f.required ? 'checked' : ''} /> Required</label>
            <label class="row-inline" style="gap:4px;">Page <input type="number" class="f-page" data-idx="${idx}" value="${Number(f.page || 1)}" min="1" max="20" style="width:54px;padding:4px 6px;" /></label>
            <label class="row-inline" style="gap:4px;">CRM Map
              <select class="f-crm" data-idx="${idx}" style="width:auto;padding:4px 6px;font-size:0.76rem;">
                ${['none', 'fullName', 'email', 'phone', 'company', 'notes'].map((m) => `<option value="${m}" ${(f.crmMap || 'none') === m ? 'selected' : ''}>${m}</option>`).join('')}
              </select>
            </label>
          </div>
          ${hasOpts ? `<input type="text" class="f-opts" data-idx="${idx}" value="${esc(optsStr)}" placeholder="Options comma-separated (image_choice: Label|https://...)" />` : ''}
        </div>`;
    })
    .join('');

  const sync = () => renderPreviewAndSnippets();
  box.querySelectorAll('.f-label').forEach((el) => el.addEventListener('input', () => { fields[el.dataset.idx].label = el.value; sync(); }));
  box.querySelectorAll('.f-key').forEach((el) => el.addEventListener('input', () => { fields[el.dataset.idx].key = el.value.trim(); }));
  box.querySelectorAll('.f-type').forEach((el) => el.addEventListener('change', () => {
    const f = fields[el.dataset.idx];
    f.type = el.value;
    if (['dropdown', 'radio', 'checkbox', 'image_choice'].includes(f.type) && (!f.options || f.options.length === 0)) {
      f.options = [{ label: 'Option A', value: 'Option A' }, { label: 'Option B', value: 'Option B' }];
    }
    renderFieldsEditor();
    sync();
  }));
  box.querySelectorAll('.f-req').forEach((el) => el.addEventListener('change', () => { fields[el.dataset.idx].required = el.checked; sync(); }));
  box.querySelectorAll('.f-page').forEach((el) => el.addEventListener('change', () => { fields[el.dataset.idx].page = Number(el.value || 1); sync(); }));
  box.querySelectorAll('.f-crm').forEach((el) => el.addEventListener('change', () => { fields[el.dataset.idx].crmMap = el.value; }));
  box.querySelectorAll('.f-opts').forEach((el) => el.addEventListener('input', () => {
    fields[el.dataset.idx].options = el.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((part) => {
        const [lbl, img] = part.split('|');
        return { label: lbl.trim(), value: lbl.trim(), ...(img ? { imageUrl: img.trim() } : {}) };
      });
    sync();
  }));
  box.querySelectorAll('.f-up').forEach((btn) => btn.addEventListener('click', () => {
    const i = Number(btn.dataset.idx);
    if (i > 0) { [fields[i - 1], fields[i]] = [fields[i], fields[i - 1]]; renderFieldsEditor(); sync(); }
  }));
  box.querySelectorAll('.f-down').forEach((btn) => btn.addEventListener('click', () => {
    const i = Number(btn.dataset.idx);
    if (i < fields.length - 1) { [fields[i + 1], fields[i]] = [fields[i], fields[i + 1]]; renderFieldsEditor(); sync(); }
  }));
  box.querySelectorAll('.f-rm').forEach((btn) => btn.addEventListener('click', () => {
    if (fields.length <= 1) return;
    fields.splice(Number(btn.dataset.idx), 1);
    renderFieldsEditor();
    sync();
  }));
}

function renderRulesEditor() {
  const box = document.getElementById('branch-rules-editor');
  if (!box || !formsState.draft) return;
  const rules = formsState.draft.draftSchema?.rules || [];
  const fields = formsState.draft.draftSchema?.fields || [];
  if (rules.length === 0) {
    box.innerHTML = `<div class="muted" style="font-size:0.78rem;">No branching rules yet. Click <strong>+ Branch Rule</strong> to jump steps, tag, or disqualify conditionally.</div>`;
    return;
  }

  box.innerHTML = rules
    .map((r, idx) => {
      const c = r.conditions?.[0] || { fieldKey: fields[0]?.key || '', op: 'eq', value: '' };
      return `
        <div class="question-editor-box" style="padding:8px;">
          <div class="row-inline" style="gap:6px;">
            <span class="muted" style="font-weight:700;">IF</span>
            <select class="br-field" data-idx="${idx}" style="width:auto;padding:5px 7px;font-size:0.78rem;">
              ${fields.map((f) => `<option value="${esc(f.key)}" ${c.fieldKey === f.key ? 'selected' : ''}>${esc(f.key)}</option>`).join('')}
            </select>
            <select class="br-op" data-idx="${idx}" style="width:auto;padding:5px 7px;font-size:0.78rem;">
              ${OPS.map((op) => `<option value="${op}" ${c.op === op ? 'selected' : ''}>${op}</option>`).join('')}
            </select>
            <input type="text" class="br-val" data-idx="${idx}" value="${esc(c.value)}" placeholder="value" style="width:110px;padding:5px 7px;font-size:0.78rem;" />
            <select class="br-action" data-idx="${idx}" style="width:auto;padding:5px 7px;font-size:0.78rem;">
              <option value="disqualify" ${r.action === 'disqualify' ? 'selected' : ''}>disqualify</option>
              <option value="jump_to" ${r.action === 'jump_to' ? 'selected' : ''}>jump_to</option>
              <option value="outcome" ${r.action === 'outcome' ? 'selected' : ''}>outcome</option>
            </select>
            <input type="text" class="br-target" data-idx="${idx}" value="${esc(r.target || '')}" placeholder="target key" style="width:96px;padding:5px 7px;font-size:0.78rem;" />
            <button type="button" class="btn btn-secondary btn-sm br-rm" data-idx="${idx}">✕</button>
          </div>
        </div>`;
    })
    .join('');

  box.querySelectorAll('.br-field').forEach((el) => el.addEventListener('change', () => { rules[el.dataset.idx].fromFieldKey = el.value; rules[el.dataset.idx].conditions[0].fieldKey = el.value; }));
  box.querySelectorAll('.br-op').forEach((el) => el.addEventListener('change', () => { rules[el.dataset.idx].conditions[0].op = el.value; }));
  box.querySelectorAll('.br-val').forEach((el) => el.addEventListener('input', () => { rules[el.dataset.idx].conditions[0].value = el.value; }));
  box.querySelectorAll('.br-action').forEach((el) => el.addEventListener('change', () => { rules[el.dataset.idx].action = el.value; }));
  box.querySelectorAll('.br-target').forEach((el) => el.addEventListener('input', () => { rules[el.dataset.idx].target = el.value.trim(); }));
  box.querySelectorAll('.br-rm').forEach((el) => el.addEventListener('click', () => { rules.splice(Number(el.dataset.idx), 1); renderRulesEditor(); }));
}

export function renderPreviewAndSnippets() {
  if (!formsState.draft) return;
  const d = formsState.draft;
  const hostedUrl = `${window.location.origin}/f/${encodeURIComponent(d.slug || 'form')}`;
  const previewUrlBar = document.getElementById('builder-preview-url');
  if (previewUrlBar) previewUrlBar.textContent = `${window.location.host}/f/${d.slug || 'preview'}`;
  const embedScript = `<script src="${window.location.origin}/embed.js" data-form-slug="${d.slug || 'form'}" data-mode="inline" async></script>`;
  const iframeSnippet = `<iframe src="${hostedUrl}?embed=1" width="100%" height="620" style="border:none;border-radius:14px;"></iframe>`;

  const codeBox = document.getElementById('embed-code-box');
  if (codeBox) {
    codeBox.textContent = `Hosted URL:\n${hostedUrl}\n\nAuto-Resizing Script Embed:\n${embedScript}\n\nIframe Fallback:\n${iframeSnippet}`;
  }

  const hostedLink = document.getElementById('btn-open-hosted-form');
  if (hostedLink) {
    hostedLink.href = hostedUrl;
    hostedLink.classList.toggle('hidden', d.status !== 'published' || !deps.store.session);
  }

  const previewMount = document.getElementById('builder-preview-mount');
  if (previewMount) {
    mountDynamicForm(previewMount, { ...d, schema: d.draftSchema }, {
      liveApi: false,
      onSubmitted: () => deps.showToast('Preview submitted! Open hosted /f/[slug] to save live to CRM.'),
    });
  }
}

export function mountLiveTabDynamicForm(container) {
  if (!formsState.draft) return;
  const d = formsState.draft;
  mountDynamicForm(container, { ...d, schema: d.draftSchema }, {
    liveApi: Boolean(deps.store.session && d.status === 'published'),
    onSubmitted: (res) => {
      if (res.preview) deps.showToast('Preview submitted (sign in & publish to save live to CRM).');
      else {
        deps.showToast(`Submitted! Score ${res.score}${res.webhookStatus === 'delivered' ? ' • Webhook sent' : ''}`);
        void loadActiveFormAnalytics();
      }
    },
  });
}

function renderAnalyticsPanel() {
  const el = document.getElementById('form-analytics-panel');
  if (!el) return;
  if (!deps.store.session || !formsState.analytics) {
    el.innerHTML = `<div class="muted" style="font-size:0.82rem;">Sign in and publish this form to see live partial drop-off analytics and HMAC webhook delivery logs.</div>`;
    return;
  }
  const a = formsState.analytics;
  const drops = (a.dropOffByStep || [])
    .map((d) => `<span class="pill pill-amber" style="margin:2px;">${esc(d.stepKey)}: ${d.count} abandoned</span>`)
    .join('') || '<span class="muted">No drop-offs recorded yet.</span>';
  const utms = (a.byUtmSource || [])
    .map((u) => `<span class="pill pill-blue" style="margin:2px;">${esc(u.source)}: ${u.count}</span>`)
    .join('') || '<span class="muted">No submissions yet.</span>';
  const subs = (a.recentSubmissions || [])
    .slice(0, 5)
    .map((s) => `<div class="task-item" style="font-size:0.78rem;">
      <span>Score <strong>${s.computedScore}</strong> • Outcome: ${esc(s.outcomeKey)} • UTM: ${esc(s.hiddenFields?.utm_source || 'direct')}</span>
      <span class="pill ${s.webhookStatus === 'delivered' ? 'pill-green' : s.webhookStatus === 'failed' ? 'pill-red' : 'pill-slate'}">WH: ${esc(s.webhookStatus)} (${s.webhookAttempts})</span>
    </div>`)
    .join('') || '<div class="muted" style="font-size:0.78rem;">No submissions yet.</div>';

  el.innerHTML = `
    <div class="row-inline" style="gap:10px;margin-bottom:8px;font-size:0.82rem;">
      <span class="pill pill-slate">Started: ${a.totalStarted}</span>
      <span class="pill pill-green">Completed: ${a.completedCount} (${a.completionRate}%)</span>
      <span class="pill pill-amber">Abandoned: ${a.abandonedCount}</span>
    </div>
    <div style="margin-bottom:8px;"><div class="muted" style="font-weight:700;font-size:0.76rem;margin-bottom:4px;">Drop-Off by Step</div>${drops}</div>
    <div style="margin-bottom:8px;"><div class="muted" style="font-weight:700;font-size:0.76rem;margin-bottom:4px;">UTM Source Breakdown</div>${utms}</div>
    <div><div class="muted" style="font-weight:700;font-size:0.76rem;margin-bottom:4px;">Recent Submissions &amp; Webhook Log</div>${subs}</div>`;
}
