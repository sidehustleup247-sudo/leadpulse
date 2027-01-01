// Step 7: Email Marketing Engine UI (Domains SPF/DKIM/DMARC, Visual AST/MJML Builder + Spam Lint, Campaigns, Suppressions & Dev Sink)

const state = {
  domains: [],
  templates: [],
  campaigns: [],
  segments: [],
  suppressions: [],
  sink: [],
  subtab: 'domains',
  ast: {
    version: 1,
    accentColor: '#9A4320',
    backgroundColor: '#f1f5f9',
    blocks: [
      { id: 'h1', type: 'header', props: { title: 'LeadPulse Updates' } },
      { id: 'hd', type: 'heading', props: { text: 'Hi {{first_name | default: "there"}}!' } },
      { id: 'tx', type: 'text', props: { text: 'Thanks for connecting with {{workspace.name | default: "our team"}}. Here is your weekly growth summary.' } },
      { id: 'bt', type: 'button', props: { label: 'Book a Quick Call', url: 'https://example.com' } },
    ],
  },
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

export function initEmailModule(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.querySelectorAll('.email-subtab').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.subtab = btn.dataset.subtab;
      document.querySelectorAll('.email-subtab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.email-subpane').forEach((p) => p.classList.toggle('hidden', p.id !== `email-pane-${state.subtab}`));
    })
  );

  document.getElementById('btn-email-refresh')?.addEventListener('click', () => void refreshEmailView());
  document.getElementById('email-domain-form')?.addEventListener('submit', (e) => void handleCreateDomain(e));
  document.getElementById('email-tpl-form')?.addEventListener('submit', (e) => void handleSaveTemplate(e));
  document.getElementById('btn-email-compile')?.addEventListener('click', () => void handleCompilePreview());
  document.getElementById('btn-email-test-send')?.addEventListener('click', () => void handleTestSend());
  document.getElementById('email-campaign-form')?.addEventListener('submit', (e) => void handleCreateCampaign(e));
  document.getElementById('email-suppression-form')?.addEventListener('submit', (e) => void handleAddSuppression(e));

  document.querySelectorAll('.email-add-block').forEach((btn) =>
    btn.addEventListener('click', () => {
      const type = btn.dataset.type;
      const id = `e-${Math.random().toString(36).slice(2, 7)}`;
      const defaults = {
        header: { title: 'Brand Header' },
        heading: { text: 'New Heading' },
        text: { text: 'Hi {{first_name | default: "there"}}, write your update here.' },
        button: { label: 'Take Action', url: 'https://example.com' },
        image: { url: 'https://example.com/banner.png', alt: 'Banner' },
        divider: {},
        spacer: { heightPx: 16 },
      };
      state.ast.blocks.push({ id, type, props: defaults[type] || {} });
      renderTemplateBlocks();
    })
  );

  renderTemplateBlocks();
}

let emailRefreshSeq = 0;

export async function refreshEmailView() {
  const hint = document.getElementById('email-auth-hint');
  const body = document.getElementById('email-workspace-body');
  if (!deps.store?.session) {
    hint?.classList.remove('hidden');
    body?.classList.add('hidden');
    return;
  }
  if (document.getElementById('view-email')?.classList.contains('hidden')) return;
  hint?.classList.add('hidden');
  body?.classList.remove('hidden');

  const seq = ++emailRefreshSeq;
  try {
    const [dRes, tRes, cRes, sRes, kRes] = await Promise.all([
      api('/api/email/domains'),
      api('/api/email/templates'),
      api('/api/email/campaigns'),
      api('/api/email/suppressions'),
      api('/api/email/sink'),
    ]);
    if (seq !== emailRefreshSeq) return;
    state.domains = dRes.domains || [];
    state.templates = tRes.templates || [];
    state.campaigns = cRes.campaigns || [];
    state.segments = cRes.segments || [];
    state.suppressions = sRes.suppressions || [];
    state.sink = kRes.emails || [];
    renderAll();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

function renderAll() {
  renderDomains();
  renderTemplateBlocks();
  renderTemplateList();
  renderCampaignFormOptions();
  renderCampaigns();
  renderSuppressions();
  renderSink();
}

function renderDomains() {
  const box = document.getElementById('email-domains-list');
  if (!box) return;
  box.innerHTML =
    state.domains
      .map(
        (d) => `<div class="question-editor-box" style="margin-bottom:10px;">
          <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;gap:6px;">
            <span><strong>${esc(d.domain)}</strong> <span class="pill pill-slate">${esc(d.stream)}</span> <span class="pill pill-blue">${esc(d.provider)}</span> <span class="pill ${d.status === 'verified' ? 'pill-green' : 'pill-amber'}">${esc(d.status)}</span></span>
            <button type="button" class="btn btn-secondary btn-sm btn-ver-edom" data-id="${esc(d.id)}">Check DNS</button>
          </div>
          <div class="muted" style="font-size:0.74rem;margin:4px 0;">Warmup cap: ${d.sentToday}/${d.dailyCap} sent today</div>
          ${(d.dnsRecordsJson || []).map((r) => `<div class="dns-code-box"><strong>${esc(r.type)}</strong>  ${esc(r.name)}  →  ${esc(r.value)}  <span class="muted">(${esc(r.purpose || '')})</span></div>`).join('')}
          ${d.lastError ? `<div class="muted" style="color:#dc2626;font-size:0.75rem;margin-top:4px;">${esc(d.lastError)}</div>` : ''}
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.84rem;">No sending domains yet. Add a marketing or transactional domain above to view exact SPF, DKIM, DMARC &amp; tracking CNAME records.</div>';

  box.querySelectorAll('.btn-ver-edom').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const res = await api(`/api/email/domains/${btn.dataset.id}/verify`, { method: 'POST' });
      deps.showToast(res.check?.verified ? 'Domain verified!' : res.check?.error || 'DNS not verified yet.');
      await refreshEmailView();
    })
  );
}

function renderTemplateBlocks() {
  const box = document.getElementById('email-blocks-list');
  if (!box) return;
  box.innerHTML = state.ast.blocks
    .map((b, i) => {
      const fieldKey = b.type === 'header' ? 'title' : b.type === 'button' ? 'label' : b.type === 'image' ? 'url' : 'text';
      const val = b.props?.[fieldKey] ?? '';
      const hasInput = b.type !== 'divider' && b.type !== 'spacer';
      return `<div class="question-editor-box" style="margin-bottom:6px;padding:8px;">
        <div class="row-inline" style="justify-content:space-between;margin-bottom:4px;">
          <strong style="font-size:0.78rem;">${esc(b.type)}</strong>
          <button type="button" class="btn btn-secondary btn-sm btn-rem-eblk" data-i="${i}" style="padding:1px 6px;">✕</button>
        </div>
        ${hasInput ? `<input type="text" class="eblk-inp" data-i="${i}" data-k="${fieldKey}" value="${esc(val)}" style="padding:6px 8px;font-size:0.8rem;" />` : ''}
        ${b.type === 'button' ? `<input type="text" class="eblk-inp" data-i="${i}" data-k="url" value="${esc(b.props?.url || '')}" placeholder="https://..." style="padding:6px 8px;font-size:0.8rem;margin-top:4px;" />` : ''}
      </div>`;
    })
    .join('');
  box.querySelectorAll('.eblk-inp').forEach((inp) =>
    inp.addEventListener('input', () => {
      const idx = Number(inp.dataset.i);
      state.ast.blocks[idx].props[inp.dataset.k] = inp.value;
    })
  );
  box.querySelectorAll('.btn-rem-eblk').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.ast.blocks.splice(Number(btn.dataset.i), 1);
      renderTemplateBlocks();
    })
  );
}

function renderTemplateList() {
  const box = document.getElementById('email-templates-list');
  if (!box) return;
  box.innerHTML =
    state.templates.map((t) => `<div class="task-item"><span><strong>${esc(t.name)}</strong><div class="muted" style="font-size:0.75rem;">${esc(t.subject)}</div></span></div>`).join('') ||
    '<div class="muted" style="font-size:0.8rem;">No saved templates yet.</div>';
}

function renderCampaignFormOptions() {
  const domSel = document.getElementById('camp-domain-select');
  if (domSel) {
    domSel.innerHTML = state.domains.map((d) => `<option value="${esc(d.id)}">${esc(d.domain)} (${esc(d.stream)} · ${esc(d.status)})</option>`).join('') || '<option value="">Add a sending domain first</option>';
  }
  const tplSel = document.getElementById('camp-template-select');
  if (tplSel) {
    tplSel.innerHTML = `<option value="">Default template</option>${state.templates.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}`;
  }
  const segSel = document.getElementById('camp-segment-select');
  if (segSel) {
    segSel.innerHTML = `<option value="">All Contacts with Email</option>${state.segments.map((s) => `<option value="${esc(s.id)}">Smart List: ${esc(s.name)}</option>`).join('')}`;
  }
}

function renderCampaigns() {
  const box = document.getElementById('email-campaigns-list');
  if (!box) return;
  box.innerHTML =
    state.campaigns
      .map((c) => {
        const st = c.statsJson || {};
        return `<div class="question-editor-box" style="margin-bottom:8px;">
          <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;gap:6px;">
            <div><strong>${esc(c.name)}</strong> <span class="pill ${c.status === 'sent' ? 'pill-green' : 'pill-amber'}">${esc(c.status)}</span>
              <div class="muted" style="font-size:0.75rem;">${esc(c.subject)} · sent ${st.sent || 0} · skipped ${st.skipped || 0} · queued ${st.queued || 0}</div>
            </div>
            <button type="button" class="btn btn-primary btn-sm btn-send-camp" data-id="${esc(c.id)}">Dispatch Now</button>
          </div>
        </div>`;
      })
      .join('') || (window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No email campaigns yet',
            body: 'Verify a sending domain, pick a template, and schedule your first campaign.',
          })
        : '<div class="muted" style="font-size:0.84rem;">No campaigns yet.</div>');
  box.querySelectorAll('.btn-send-camp').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/email/campaigns/${btn.dataset.id}/send`, { method: 'POST' });
        deps.showToast(`Dispatched: ${res.stats.sent} sent, ${res.stats.skipped} skipped`);
        await refreshEmailView();
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

function renderSuppressions() {
  const box = document.getElementById('email-suppressions-list');
  if (!box) return;
  box.innerHTML =
    state.suppressions
      .map(
        (s) => `<div class="task-item" style="font-size:0.82rem;">
          <span><strong>${esc(s.email)}</strong> <span class="pill pill-red">${esc(s.reason)}</span></span>
          <button type="button" class="btn btn-secondary btn-sm btn-del-sup" data-id="${esc(s.id)}">Remove</button>
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.82rem;">No suppressed addresses.</div>';
  box.querySelectorAll('.btn-del-sup').forEach((btn) =>
    btn.addEventListener('click', async () => {
      await api(`/api/email/suppressions/${btn.dataset.id}`, { method: 'DELETE' });
      await refreshEmailView();
    })
  );
}

function renderSink() {
  const box = document.getElementById('email-sink-list');
  if (!box) return;
  box.innerHTML =
    state.sink
      .map(
        (e) => `<div class="question-editor-box" style="margin-bottom:6px;padding:8px;font-size:0.78rem;">
          <div><strong>${esc(e.subject)}</strong> → ${esc(e.to)} <span class="pill pill-slate">${esc(e.stream)}</span></div>
          <div class="muted">List-Unsubscribe-Post: ${esc(e.headers?.['List-Unsubscribe-Post'] || 'none')}</div>
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.82rem;">Dev sink is empty. Send a test email or campaign (with dev_sink provider) to inspect headers &amp; output.</div>';
}

async function handleCreateDomain(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await api('/api/email/domains', {
      method: 'POST',
      body: JSON.stringify({
        domain: String(fd.get('domain') || '').trim(),
        stream: String(fd.get('stream') || 'marketing'),
        provider: String(fd.get('provider') || 'dev_sink'),
        dailyCap: Number(fd.get('dailyCap') || 250),
      }),
    });
    e.target.reset();
    if (res.domain) {
      emailRefreshSeq++; // discard any earlier in-flight GET snapshot
      state.domains.unshift(res.domain);
      renderDomains();
      renderCampaignFormOptions();
    }
    deps.showToast('Sending domain added — verify SPF/DKIM/DMARC before bulk sends');
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCompilePreview() {
  const form = document.getElementById('email-tpl-form');
  const res = await api('/api/email/templates/compile', {
    method: 'POST',
    body: JSON.stringify({
      subject: form.elements.subject.value || 'Preview',
      physicalAddress: form.elements.physicalAddress.value || '',
      ast: state.ast,
    }),
  });
  const warnBox = document.getElementById('email-spam-warnings');
  if (warnBox) {
    warnBox.innerHTML = (res.warnings || []).length
      ? res.warnings.map((w) => `<div class="pill ${w.severity === 'error' ? 'pill-red' : 'pill-amber'}" style="margin:2px;">${esc(w.message)}</div>`).join('')
      : '<span class="pill pill-green">Clean — zero spam warnings!</span>';
  }
  const frame = document.getElementById('email-preview-iframe');
  if (frame) frame.srcdoc = res.html;
}

async function handleSaveTemplate(e) {
  e.preventDefault();
  const form = e.target;
  const fb = window.__lpFeedback;
  fb?.clearFieldErrors(form);
  const fd = new FormData(form);
  const name = String(fd.get('name') || '').trim();
  const subject = String(fd.get('subject') || '').trim();
  if (!name) { fb?.showFieldError(form.elements.name, 'Enter a template name.'); return; }
  if (!subject) { fb?.showFieldError(form.elements.subject, 'Enter a subject line.'); return; }
  const submitBtn = form.querySelector('button[type="submit"]');
  const run = async () => {
    try {
      const res = await api('/api/email/templates', {
        method: 'POST',
        body: JSON.stringify({
          name,
          subject,
          physicalAddress: String(fd.get('physicalAddress') || '').trim(),
          ast: state.ast,
        }),
      });
      deps.showToast(`Template saved (${(res.warnings || []).length} lint warning(s))`, { type: 'success' });
      await refreshEmailView();
    } catch (err) {
      deps.showToast(err, { type: 'error', context: 'saving email template', retry: run });
    }
  };
  await (fb ? fb.withButtonLoading(submitBtn, 'Saving...', run) : run());
}

async function handleTestSend() {
  const form = document.getElementById('email-tpl-form');
  const to = document.getElementById('email-test-to')?.value.trim();
  if (!to) return deps.showToast('Enter a recipient email for test send');
  try {
    await api('/api/email/templates/test-send', {
      method: 'POST',
      body: JSON.stringify({
        to,
        subject: form.elements.subject.value || 'Test Email',
        physicalAddress: form.elements.physicalAddress.value || '123 Main St, Austin, TX',
        ast: state.ast,
      }),
    });
    const sinkRes = await api('/api/email/sink');
    state.sink = sinkRes.emails || [];
    renderSink();
    deps.showToast(`Test email sent to dev sink (${to})`);
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCreateCampaign(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/email/campaigns', {
      method: 'POST',
      body: JSON.stringify({
        name: String(fd.get('name') || '').trim(),
        emailDomainId: String(fd.get('emailDomainId') || ''),
        templateId: String(fd.get('templateId') || '') || null,
        segmentId: String(fd.get('segmentId') || '') || null,
        subject: String(fd.get('subject') || '').trim(),
        physicalAddress: String(fd.get('physicalAddress') || '').trim(),
        sendInRecipientTz: fd.get('sendInRecipientTz') === 'on',
        doubleOptIn: fd.get('doubleOptIn') === 'on',
      }),
    });
    e.target.reset();
    deps.showToast('Campaign created');
    await refreshEmailView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleAddSuppression(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api('/api/email/suppressions', {
      method: 'POST',
      body: JSON.stringify({ email: String(fd.get('email') || '').trim(), reason: String(fd.get('reason') || 'manual') }),
    });
    e.target.reset();
    await refreshEmailView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}
