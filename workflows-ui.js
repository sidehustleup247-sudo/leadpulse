const NODE_COLORS = {
  trigger: '#059669',
  if_else: '#d97706',
  ab_split: '#d97706',
  wait: '#64748b',
  goal: '#7c3aed',
  exit_workflow: '#dc2626',
};

let wfCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const wfState = {
  workflowsPaused: false,
  triggerTypes: [],
  nodeTypes: [],
  workflows: [],
  selectedWorkflowId: null,
  draftGraph: { nodes: [], edges: [] },
  selectedNodeId: null,
  enrollments: [],
  selectedEnrollmentLogs: [],
  selectedEnrollmentId: null,
  refreshSeq: 0,
};

async function wfApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function getSelectedWorkflow() {
  return wfState.workflows.find((w) => w.id === wfState.selectedWorkflowId) || wfState.workflows[0] || null;
}

function renderWorkflowsView() {
  const esc = wfCtx.escapeHtml;
  const authNote = document.getElementById('wf-auth-notice');
  const content = document.getElementById('wf-workspace-content');
  if (!authNote || !content) return;

  if (!wfCtx.store?.session) {
    authNote.classList.remove('hidden');
    content.classList.add('hidden');
    return;
  }
  authNote.classList.add('hidden');
  content.classList.remove('hidden');

  const killBtn = document.getElementById('btn-wf-kill-switch');
  if (killBtn) {
    killBtn.textContent = wfState.workflowsPaused ? 'Resume All Workflows' : 'Emergency Pause All';
    killBtn.className = wfState.workflowsPaused ? 'btn btn-primary btn-sm' : 'btn btn-danger btn-sm';
  }
  const killBanner = document.getElementById('wf-paused-banner');
  killBanner?.classList.toggle('hidden', !wfState.workflowsPaused);

  const select = document.getElementById('wf-select');
  if (select) {
    select.innerHTML = wfState.workflows.length
      ? wfState.workflows
          .map(
            (w) =>
              `<option value="${esc(w.id)}" ${w.id === wfState.selectedWorkflowId ? 'selected' : ''}>${esc(w.name)} (${esc(w.status)}${w.versions?.length ? ` · v${w.versions[0].versionNumber}` : ''})</option>`
          )
          .join('')
      : `<option value="">No workflows yet</option>`;
  }

  const wf = getSelectedWorkflow();
  const statusPill = document.getElementById('wf-status-pill');
  if (statusPill) {
    if (!wf) {
      statusPill.textContent = 'None';
      statusPill.className = 'pill pill-amber';
    } else {
      const ver = wf.versions?.[0]?.versionNumber;
      statusPill.textContent = `${wf.status}${ver ? ` · v${ver}` : ''}`;
      statusPill.className = wf.status === 'published' ? 'pill pill-green' : 'pill pill-amber';
    }
  }

  renderCanvas();
  renderInspector();
  renderEnrollments();
}

function renderCanvas() {
  const esc = wfCtx.escapeHtml;
  const stage = document.getElementById('wf-canvas-stage');
  if (!stage) return;
  const { nodes = [], edges = [] } = wfState.draftGraph || {};

  if (!nodes.length) {
    stage.innerHTML = `<div class="muted" style="padding:40px;text-align:center;">Create a workflow above or add a node to start building your visual automation DAG.</div>`;
    return;
  }

  const nodeW = 190;
  const nodeH = 68;
  const maxX = Math.max(940, ...nodes.map((n) => (Number(n.x) || 60) + nodeW + 60));
  const maxY = Math.max(360, ...nodes.map((n) => (Number(n.y) || 60) + nodeH + 60));
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  const svgPaths = edges
    .map((e) => {
      const s = nodeMap.get(e.source);
      const t = nodeMap.get(e.target);
      if (!s || !t) return '';
      const x1 = Number(s.x) + nodeW;
      const y1 = Number(s.y) + nodeH / 2;
      const x2 = Number(t.x);
      const y2 = Number(t.y) + nodeH / 2;
      const dx = Math.max(40, Math.abs(x2 - x1) * 0.45);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 - 8;
      const lbl = e.label || (e.branch && e.branch !== 'default' ? e.branch.toUpperCase() : '');
      return `<path d="${d}" fill="none" stroke="#64748b" stroke-width="2" marker-end="url(#wf-arrow)" />${
        lbl
          ? `<text x="${mx}" y="${my}" font-size="10" font-weight="700" fill="#334155" text-anchor="middle">${esc(lbl)}</text>`
          : ''
      }`;
    })
    .join('');

  const nodesHtml = nodes
    .map((n) => {
      const color = NODE_COLORS[n.type] || '#2563eb';
      const selected = n.id === wfState.selectedNodeId;
      const sub =
        n.type === 'trigger'
          ? n.config?.eventType || 'select event'
          : n.type === 'add_tag' || n.type === 'remove_tag'
          ? n.config?.tagName || 'tag'
          : n.type === 'wait'
          ? `${n.config?.durationSeconds || 0}s${n.config?.waitEventType ? ` / ${n.config.waitEventType}` : ''}`
          : n.type === 'goal'
          ? n.config?.eventType || 'goal event'
          : n.type === 'webhook'
          ? n.config?.url || 'https://...'
          : n.type;
      return `
        <div class="wf-node ${selected ? 'selected' : ''}" data-node-id="${esc(n.id)}" style="left:${Number(n.x) || 40}px;top:${Number(n.y) || 40}px;width:${nodeW}px;">
          <div class="wf-node-head" style="background:${color};">
            <span>${esc(n.type.replace(/_/g, ' '))}</span>
            <span style="opacity:.8;font-size:0.65rem;">${esc(n.id)}</span>
          </div>
          <div class="wf-node-body">
            <strong>${esc(n.label)}</strong>
            <div class="muted" style="font-size:0.72rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(sub)}</div>
          </div>
        </div>`;
    })
    .join('');

  stage.innerHTML = `
    <div class="wf-canvas-inner" style="width:${maxX}px;height:${maxY}px;">
      <svg class="wf-canvas-svg" width="${maxX}" height="${maxY}">
        <defs>
          <marker id="wf-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#64748b" />
          </marker>
        </defs>
        ${svgPaths}
      </svg>
      ${nodesHtml}
    </div>`;

  // Click to select + drag to reposition!
  stage.querySelectorAll('.wf-node').forEach((el) => {
    el.addEventListener('pointerdown', (ev) => {
      const nodeId = el.dataset.nodeId;
      const node = wfState.draftGraph.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      wfState.selectedNodeId = nodeId;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const origX = Number(node.x) || 0;
      const origY = Number(node.y) || 0;
      let moved = false;

      const onMove = (mv) => {
        const dx = mv.clientX - startX;
        const dy = mv.clientY - startY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
        node.x = Math.max(10, Math.round(origX + dx));
        node.y = Math.max(10, Math.round(origY + dy));
        el.style.left = `${node.x}px`;
        el.style.top = `${node.y}px`;
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (moved) renderCanvas();
        renderInspector();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  });
}

function renderInspector() {
  const esc = wfCtx.escapeHtml;
  const el = document.getElementById('wf-node-inspector');
  if (!el) return;
  const node = (wfState.draftGraph.nodes || []).find((n) => n.id === wfState.selectedNodeId);
  if (!node) {
    el.innerHTML = `<div class="muted" style="font-size:0.84rem;">Click any node on the canvas to configure its properties or connect edges.</div>`;
    return;
  }

  const others = wfState.draftGraph.nodes.filter((n) => n.id !== node.id);
  const outEdges = wfState.draftGraph.edges.filter((e) => e.source === node.id);
  const cfg = node.config || {};

  let extraFields = '';
  if (node.type === 'trigger' || node.type === 'goal') {
    extraFields = `
      <div class="field"><label>Event Type</label>
        <select id="wf-cfg-event">${wfState.triggerTypes.map((t) => `<option value="${esc(t)}" ${cfg.eventType === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
      </div>`;
  } else if (node.type === 'add_tag' || node.type === 'remove_tag') {
    extraFields = `<div class="field"><label>Tag Name</label><input id="wf-cfg-tag" value="${esc(cfg.tagName || '')}" placeholder="Quiz Lead" /></div>`;
  } else if (node.type === 'send_sms' || node.type === 'internal_notification' || node.type === 'add_note') {
    extraFields = `<div class="field"><label>Message Body</label><textarea id="wf-cfg-msg" rows="2">${esc(cfg.body || cfg.message || '')}</textarea></div>`;
  } else if (node.type === 'send_email') {
    extraFields = `
      <div class="field"><label>Subject</label><input id="wf-cfg-subject" value="${esc(cfg.subject || '')}" /></div>
      <div class="field"><label>Body</label><textarea id="wf-cfg-msg" rows="2">${esc(cfg.body || '')}</textarea></div>`;
  } else if (node.type === 'webhook') {
    extraFields = `<div class="field"><label>HTTPS Webhook URL</label><input id="wf-cfg-url" value="${esc(cfg.url || '')}" placeholder="https://..." /></div>`;
  } else if (node.type === 'wait') {
    extraFields = `
      <div class="field"><label>Wait Duration (seconds)</label><input type="number" id="wf-cfg-wait-sec" value="${Number(cfg.durationSeconds || 0)}" min="0" /></div>
      <div class="field"><label>Or Resume Early on Event</label><input id="wf-cfg-wait-evt" value="${esc(cfg.waitEventType || '')}" placeholder="booking.created" /></div>`;
  } else if (node.type === 'create_opportunity') {
    extraFields = `
      <div class="field"><label>Deal Title</label><input id="wf-cfg-title" value="${esc(cfg.title || '')}" /></div>
      <div class="field"><label>Value (cents)</label><input type="number" id="wf-cfg-val" value="${Number(cfg.valueCents || 0)}" min="0" /></div>`;
  } else if (node.type === 'create_task') {
    extraFields = `<div class="field"><label>Task Title</label><input id="wf-cfg-title" value="${esc(cfg.title || '')}" /></div>`;
  }

  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <strong>${esc(node.type.replace(/_/g, ' '))}</strong>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-wf-del-node">Delete Node</button>
    </div>
    <div class="field"><label>Node Label</label><input id="wf-cfg-label" value="${esc(node.label)}" /></div>
    ${extraFields}
    <button type="button" class="btn btn-primary btn-sm" id="btn-wf-apply-node" style="width:100%;margin-bottom:10px;">Apply Node Changes</button>
    <div style="border-top:1px solid var(--border);padding-top:10px;">
      <div class="muted" style="font-size:0.78rem;font-weight:700;margin-bottom:6px;">Outgoing Edges</div>
      ${outEdges
        .map(
          (e) => `<div class="row-inline" style="justify-content:space-between;font-size:0.78rem;margin-bottom:4px;">
            <span>→ <strong>${esc(e.target)}</strong> (${esc(e.branch)})</span>
            <button type="button" class="btn btn-secondary btn-sm" data-del-edge="${esc(e.id)}">✕</button>
          </div>`
        )
        .join('') || '<div class="muted" style="font-size:0.76rem;margin-bottom:6px;">No outgoing edges.</div>'}
      <div class="row-inline" style="gap:4px;margin-top:6px;">
        <select id="wf-edge-target" style="flex:1;padding:4px 6px;">${others.map((o) => `<option value="${esc(o.id)}">${esc(o.label)} (${esc(o.id)})</option>`).join('')}</select>
        <input id="wf-edge-branch" value="default" style="width:70px;padding:4px 6px;" title="branch (default/yes/no/a/b)" />
        <button type="button" class="btn btn-secondary btn-sm" id="btn-wf-add-edge">+ Edge</button>
      </div>
    </div>`;

  document.getElementById('btn-wf-apply-node')?.addEventListener('click', () => {
    node.label = document.getElementById('wf-cfg-label')?.value.trim() || node.label;
    node.config = { ...(node.config || {}) };
    const ev = document.getElementById('wf-cfg-event');
    if (ev) node.config.eventType = ev.value;
    const tag = document.getElementById('wf-cfg-tag');
    if (tag) node.config.tagName = tag.value.trim();
    const msg = document.getElementById('wf-cfg-msg');
    if (msg) {
      if (node.type === 'internal_notification' || node.type === 'add_note') node.config.message = msg.value;
      else node.config.body = msg.value;
    }
    const subj = document.getElementById('wf-cfg-subject');
    if (subj) node.config.subject = subj.value;
    const url = document.getElementById('wf-cfg-url');
    if (url) node.config.url = url.value.trim();
    const ws = document.getElementById('wf-cfg-wait-sec');
    if (ws) node.config.durationSeconds = Number(ws.value || 0);
    const we = document.getElementById('wf-cfg-wait-evt');
    if (we) node.config.waitEventType = we.value.trim() || null;
    const title = document.getElementById('wf-cfg-title');
    if (title) node.config.title = title.value;
    const val = document.getElementById('wf-cfg-val');
    if (val) node.config.valueCents = Number(val.value || 0);
    renderCanvas();
    wfCtx.showToast('Node updated — click Save Draft to persist.');
  });

  document.getElementById('btn-wf-del-node')?.addEventListener('click', () => {
    wfState.draftGraph.nodes = wfState.draftGraph.nodes.filter((n) => n.id !== node.id);
    wfState.draftGraph.edges = wfState.draftGraph.edges.filter((e) => e.source !== node.id && e.target !== node.id);
    wfState.selectedNodeId = null;
    renderCanvas();
    renderInspector();
  });

  document.getElementById('btn-wf-add-edge')?.addEventListener('click', () => {
    const target = document.getElementById('wf-edge-target')?.value;
    if (!target) return;
    const branch = document.getElementById('wf-edge-branch')?.value.trim() || 'default';
    wfState.draftGraph.edges.push({
      id: `e_${Date.now().toString(36)}`,
      source: node.id,
      target,
      branch,
      label: branch === 'default' ? '' : branch.toUpperCase(),
    });
    renderCanvas();
    renderInspector();
  });

  el.querySelectorAll('[data-del-edge]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const eid = btn.getAttribute('data-del-edge');
      wfState.draftGraph.edges = wfState.draftGraph.edges.filter((e) => e.id !== eid);
      renderCanvas();
      renderInspector();
    });
  });
}

function renderEnrollments() {
  const esc = wfCtx.escapeHtml;
  const tbody = document.getElementById('wf-enrollments-tbody');
  if (tbody) {
    if (!wfState.enrollments.length) {
      tbody.innerHTML = `<tr><td colspan="5">${
      window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No workflow enrollments yet',
            body: 'Publish this workflow and trigger an event (or run Test Enroll) to trace execution logs.',
          })
        : 'No enrollments yet.'
    }</td></tr>`;
    } else {
      tbody.innerHTML = wfState.enrollments
        .map((e) => {
          const pill =
            e.status === 'completed' || e.status === 'goal_exited'
              ? 'pill-green'
              : e.status === 'failed'
              ? 'pill-amber'
              : 'pill-blue';
          return `
            <tr>
              <td><code>${esc(e.id.slice(0, 8))}</code> · v${esc(e.versionNumber)}</td>
              <td>${esc(e.triggerEventType)}</td>
              <td><span class="pill ${pill}">${esc(e.status)}</span>${e.lastError ? `<div class="muted" style="font-size:0.72rem;">${esc(e.lastError)}</div>` : ''}</td>
              <td>${esc(e.stepsExecuted)}</td>
              <td>
                <div class="row-inline" style="gap:4px;">
                  <button type="button" class="btn btn-secondary btn-sm" data-wf-logs="${esc(e.id)}">Logs</button>
                  ${e.status === 'failed' ? `<button type="button" class="btn btn-primary btn-sm" data-wf-retry="${esc(e.id)}">Retry Step</button>` : ''}
                </div>
              </td>
            </tr>`;
        })
        .join('');

      tbody.querySelectorAll('[data-wf-logs]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const enrId = btn.getAttribute('data-wf-logs');
          try {
            const data = await wfApi(`/api/workflows/enrollments/${enrId}/logs`);
            wfState.selectedEnrollmentId = enrId;
            wfState.selectedEnrollmentLogs = data.logs || [];
            renderEnrollments();
          } catch (err) {
            wfCtx.showToast(err, { type: 'error' });
          }
        });
      });

      tbody.querySelectorAll('[data-wf-retry]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const enrId = btn.getAttribute('data-wf-retry');
          try {
            await wfApi(`/api/workflows/enrollments/${enrId}/retry`, { method: 'POST' });
            wfCtx.showToast('Retried failed workflow step!');
            await loadEnrollments();
          } catch (err) {
            wfCtx.showToast(err, { type: 'error' });
          }
        });
      });
    }
  }

  const logBox = document.getElementById('wf-step-logs-box');
  if (logBox) {
    if (!wfState.selectedEnrollmentId) {
      logBox.innerHTML = `<div class="muted" style="font-size:0.8rem;">Click "Logs" on any enrollment to inspect per-step input/output JSON.</div>`;
    } else if (!wfState.selectedEnrollmentLogs.length) {
      logBox.innerHTML = `<div class="muted" style="font-size:0.8rem;">No step logs recorded yet.</div>`;
    } else {
      logBox.innerHTML = wfState.selectedEnrollmentLogs
        .map(
          (l) => `
          <div style="border-bottom:1px solid var(--border);padding:6px 0;font-size:0.78rem;">
            <strong>${esc(l.nodeLabel || l.nodeId)}</strong> (${esc(l.nodeType)}) —
            <span class="pill ${l.status === 'succeeded' ? 'pill-green' : l.status === 'failed' ? 'pill-amber' : 'pill-blue'}">${esc(l.status)}</span>
            <span class="muted">${esc(l.durationMs)}ms</span>
            ${l.errorMessage ? `<div style="color:#dc2626;">Error: ${esc(l.errorMessage)}</div>` : ''}
            <pre style="margin:4px 0 0;background:var(--surface-muted);padding:4px 6px;border-radius:6px;overflow-x:auto;">${esc(JSON.stringify(l.outputJson))}</pre>
          </div>`
        )
        .join('');
    }
  }
}

async function loadEnrollments() {
  const wf = getSelectedWorkflow();
  if (!wf || !wfCtx.store?.session) {
    wfState.enrollments = [];
    renderEnrollments();
    return;
  }
  const data = await wfApi(`/api/workflows/${wf.id}/enrollments`);
  wfState.enrollments = data.enrollments || [];
  renderEnrollments();
}

export async function refreshWorkflowsView() {
  if (!wfCtx.store?.session) {
    wfState.workflows = [];
    renderWorkflowsView();
    return;
  }
  const seq = ++wfState.refreshSeq;
  try {
    const data = await wfApi('/api/workflows');
    if (seq !== wfState.refreshSeq) return;
    wfState.workflowsPaused = Boolean(data.workflowsPaused);
    wfState.triggerTypes = data.triggerTypes || [];
    wfState.nodeTypes = data.nodeTypes || [];
    wfState.workflows = data.workflows || [];
    const chosen =
      wfState.workflows.find((w) => w.id === wfState.selectedWorkflowId) ||
      wfState.workflows[0] ||
      null;
    wfState.selectedWorkflowId = chosen?.id || null;
    wfState.draftGraph = chosen
      ? JSON.parse(JSON.stringify(chosen.draftGraphJson || { nodes: [], edges: [] }))
      : { nodes: [], edges: [] };
    renderWorkflowsView();
    if (chosen) await loadEnrollments();
  } catch (err) {
    if (seq === wfState.refreshSeq) wfCtx.showToast(err, { type: 'error' });
  }
}

export function initWorkflowsModule(ctx) {
  wfCtx = ctx;

  document.getElementById('wf-select')?.addEventListener('change', (e) => {
    wfState.selectedWorkflowId = e.target.value;
    const chosen = getSelectedWorkflow();
    wfState.draftGraph = chosen
      ? JSON.parse(JSON.stringify(chosen.draftGraphJson || { nodes: [], edges: [] }))
      : { nodes: [], edges: [] };
    wfState.selectedNodeId = null;
    wfState.selectedEnrollmentId = null;
    renderWorkflowsView();
    void loadEnrollments();
  });

  document.getElementById('wf-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      const res = await wfApi('/api/workflows', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          template: f.template.value,
        }),
      });
      f.reset();
      const created = { ...res.workflow, stats: {}, versions: [] };
      wfState.workflows = [created, ...wfState.workflows];
      wfState.selectedWorkflowId = created.id;
      wfState.draftGraph = JSON.parse(JSON.stringify(created.draftGraphJson));
      renderWorkflowsView();
      wfCtx.showToast(`Created workflow "${created.name}"!`);
    } catch (err) {
      wfCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-wf-add-node')?.addEventListener('click', () => {
    const type = document.getElementById('wf-add-node-type')?.value || 'add_tag';
    const id = `${type.slice(0, 4)}_${Math.random().toString(36).slice(2, 6)}`;
    wfState.draftGraph.nodes.push({
      id,
      type,
      label: type.replace(/_/g, ' '),
      x: 120 + (wfState.draftGraph.nodes.length % 4) * 140,
      y: 80 + Math.floor(wfState.draftGraph.nodes.length / 4) * 95,
      config: type === 'trigger' || type === 'goal' ? { eventType: 'contact.created' } : {},
    });
    wfState.selectedNodeId = id;
    renderCanvas();
    renderInspector();
  });

  document.getElementById('btn-wf-validate')?.addEventListener('click', async () => {
    const wf = getSelectedWorkflow();
    if (!wf) return;
    try {
      const res = await wfApi(`/api/workflows/${wf.id}/validate`, {
        method: 'POST',
        body: JSON.stringify({ graph: wfState.draftGraph }),
      });
      const v = res.validation;
      const box = document.getElementById('wf-validation-box');
      if (box) {
        box.className = v.valid ? 'status-banner ok' : 'status-banner warn';
        box.textContent = v.valid
          ? `Valid DAG! Triggers: ${v.triggerTypes.join(', ')}${v.warnings.length ? ` · Warnings: ${v.warnings.join('; ')}` : ''}`
          : `Errors: ${v.errors.join(' | ')}`;
        box.classList.remove('hidden');
      }
    } catch (err) {
      wfCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-wf-save')?.addEventListener('click', async (e) => {
    const wf = getSelectedWorkflow();
    if (!wf) return;
    const btn = e.currentTarget;
    const fb = window.__lpFeedback;
    const run = async () => {
      try {
        const res = await wfApi(`/api/workflows/${wf.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ graph: wfState.draftGraph }),
        });
        wf.draftGraphJson = res.workflow.draftGraphJson;
        wfCtx.showToast('Workflow draft saved!', { type: 'success' });
      } catch (err) {
        wfCtx.showToast(err, { type: 'error', context: 'saving workflow draft', retry: run });
      }
    };
    await (fb ? fb.withButtonLoading(btn, 'Saving...', run) : run());
  });

  document.getElementById('btn-wf-publish')?.addEventListener('click', async () => {
    const wf = getSelectedWorkflow();
    if (!wf) return;
    try {
      await wfApi(`/api/workflows/${wf.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ graph: wfState.draftGraph }),
      });
      const res = await wfApi(`/api/workflows/${wf.id}/publish`, {
        method: 'POST',
        body: JSON.stringify({ changeNote: 'Published from visual canvas' }),
      });
      wfCtx.showToast(`Published immutable version v${res.version.versionNumber}!`);
      await refreshWorkflowsView();
    } catch (err) {
      const box = document.getElementById('wf-validation-box');
      if (box) {
        box.className = 'status-banner warn';
        box.textContent = err.message;
        box.classList.remove('hidden');
      }
      wfCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-wf-enroll-test')?.addEventListener('click', async () => {
    const wf = getSelectedWorkflow();
    if (!wf) return;
    try {
      await wfApi(`/api/workflows/${wf.id}/enroll`, {
        method: 'POST',
        body: JSON.stringify({ payload: { source: 'manual-ui-test' } }),
      });
      wfCtx.showToast('Triggered manual test enrollment!');
      await loadEnrollments();
    } catch (err) {
      wfCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-wf-kill-switch')?.addEventListener('click', async () => {
    try {
      const res = await wfApi('/api/workflows/kill-switch', {
        method: 'POST',
        body: JSON.stringify({ paused: !wfState.workflowsPaused }),
      });
      wfState.workflowsPaused = res.workflowsPaused;
      renderWorkflowsView();
      wfCtx.showToast(res.workflowsPaused ? 'All workflows paused!' : 'Workflows resumed!');
    } catch (err) {
      wfCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-wf-refresh')?.addEventListener('click', () => {
    void refreshWorkflowsView();
  });

  renderWorkflowsView();
}
