// Lightweight standalone LeadPulse Forms & Surveys Renderer (ZERO admin code!)
// Supports: Classic form, Typeform-style one-question Quiz (keyboard shortcuts + progress bar),
// Multi-page Survey with conditional branching + {{answer.key}} piping, 15 field types,
// hidden UTM/click-ID capture, partial autosave, Turnstile, presigned uploads & auto-resize postMessage.

const HIDDEN_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
];

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function interpolatePiping(tpl, answers = {}, hidden = {}) {
  if (!tpl || !String(tpl).includes('{{')) return String(tpl ?? '');
  return String(tpl).replace(/\{\{\s*(answer|utm|hidden)\.([a-zA-Z0-9_]+)\s*\}\}/g, (_m, ns, key) => {
    const src = ns === 'answer' ? answers : hidden;
    const raw = src?.[key];
    if (raw === null || raw === undefined) return '';
    if (Array.isArray(raw)) return raw.map(String).join(', ');
    if (typeof raw === 'object') return String(raw.filename || raw.url || '');
    return String(raw);
  });
}

function captureHiddenFields() {
  const out = {};
  const params = new URLSearchParams(window.location.search);
  for (const k of HIDDEN_KEYS) {
    const v = params.get(k);
    if (v) out[k] = v.slice(0, 500);
  }
  if (document.referrer) out.referrer = document.referrer.slice(0, 500);
  out.landing_url = window.location.href.slice(0, 500);
  return out;
}

function evalCond(c, answers) {
  const raw = answers[c.fieldKey];
  const str = Array.isArray(raw) ? raw.join(', ') : raw && typeof raw === 'object' ? String(raw.filename || '') : String(raw ?? '');
  const t = String(c.value ?? '').trim();
  const l = str.trim().toLowerCase();
  const tl = t.toLowerCase();
  const n = Number(str);
  const tn = Number(t);
  switch (c.op) {
    case 'is_empty': return l.length === 0;
    case 'not_empty': return l.length > 0;
    case 'eq': return l === tl;
    case 'neq': return l !== tl;
    case 'contains': return Array.isArray(raw) ? raw.some((x) => String(x).toLowerCase().includes(tl)) : l.includes(tl);
    case 'gt': return Number.isFinite(n) && Number.isFinite(tn) && n > tn;
    case 'lt': return Number.isFinite(n) && Number.isFinite(tn) && n < tn;
    case 'gte': return Number.isFinite(n) && Number.isFinite(tn) && n >= tn;
    case 'lte': return Number.isFinite(n) && Number.isFinite(tn) && n <= tn;
    default: return false;
  }
}

function evaluateRules(rules, answers, fromFieldKey) {
  for (const rule of rules || []) {
    if (fromFieldKey && rule.fromFieldKey && rule.fromFieldKey !== fromFieldKey) continue;
    const checks = (rule.conditions || []).map((c) => evalCond(c, answers));
    const matched = rule.logic === 'OR' ? checks.some(Boolean) : checks.every(Boolean);
    if (!matched) continue;
    if (rule.action === 'disqualify') return { action: 'disqualify', outcomeKey: rule.target || 'disqualified' };
    if (rule.action === 'outcome') return { action: 'outcome', outcomeKey: rule.target || 'default' };
    if (rule.action === 'jump_to' && rule.target) return { action: 'jump_to', target: rule.target };
  }
  return { action: 'next' };
}

function randomToken() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'lp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function loadTurnstileScript() {
  if (document.querySelector('script[data-lp-turnstile="1"]')) return;
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
  s.async = true;
  s.defer = true;
  s.setAttribute('data-lp-turnstile', '1');
  document.head.appendChild(s);
}

export function mountDynamicForm(container, formDef, options = {}) {
  if (!container || !formDef) return;
  const isLiveApi = Boolean(options.liveApi && formDef.slug);
  const schema = formDef.schema || { fields: [], rules: [], outcomes: [] };
  const fields = Array.isArray(schema.fields) ? schema.fields : [];
  const rules = Array.isArray(schema.rules) ? schema.rules : [];
  const outcomes = Array.isArray(schema.outcomes) ? schema.outcomes : [];
  const mode = formDef.mode || 'quiz'; // classic | quiz | survey
  const accent = formDef.accentColor || '#2563eb';
  const sessionToken = options.sessionToken || randomToken();
  const hiddenFields = captureHiddenFields();
  const answers = {};
  let turnstileToken = '';
  let errorMsg = '';
  let submitting = false;
  let completedOutcome = null;
  let currentStep = 0; // quiz: field index; survey: page index
  let navDir = 'fwd';
  let hasNavigated = false;
  const historyStack = [];
  let partialTimer = null;

  // Build ordered pages for survey mode
  const pageNums = [...new Set(fields.map((f) => Number(f.page || 1)))].sort((a, b) => a - b);
  const pages = pageNums.length > 0 ? pageNums.map((num) => fields.filter((f) => Number(f.page || 1) === num)) : [fields];

  function notifyResize() {
    if (window.parent && window.parent !== window) {
      const h = container.scrollHeight || document.body.scrollHeight;
      window.parent.postMessage({ type: 'lp-form-resize', slug: formDef.slug || '', height: h }, '*');
    }
  }

  function schedulePartialSave(stepKey, stepIdx) {
    if (!isLiveApi) return;
    clearTimeout(partialTimer);
    partialTimer = setTimeout(() => {
      fetch(`/api/public/forms/${encodeURIComponent(formDef.slug)}/partial`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken,
          currentStepKey: stepKey || `step_${stepIdx + 1}`,
          currentStepIndex: stepIdx,
          answers,
          hiddenFields,
        }),
      }).catch(() => undefined);
    }, 350);
  }

  function renderFieldHtml(f) {
    const val = answers[f.key];
    const labelText = esc(interpolatePiping(f.label, answers, hiddenFields));
    const reqMark = f.required ? ' <span class="lp-req">*</span>' : '';
    const opts = Array.isArray(f.options) ? f.options : [];
    const letters = 'ABCDEFGHIJKLMNOP';

    let control = '';
    switch (f.type) {
      case 'long_text':
        control = `<textarea class="lp-textarea lp-bind" data-key="${esc(f.key)}" rows="3" placeholder="${esc(f.placeholder || '')}">${esc(val ?? '')}</textarea>`;
        break;
      case 'email':
        control = `<input type="email" class="lp-input lp-bind" data-key="${esc(f.key)}" value="${esc(val ?? '')}" placeholder="${esc(f.placeholder || 'you@company.com')}" />`;
        break;
      case 'phone':
        control = `<input type="tel" class="lp-input lp-bind" data-key="${esc(f.key)}" value="${esc(val ?? '')}" placeholder="${esc(f.placeholder || '(555) 123-4567')}" />`;
        break;
      case 'number':
        control = `<input type="number" class="lp-input lp-bind" data-key="${esc(f.key)}" value="${esc(val ?? '')}" placeholder="${esc(f.placeholder || '')}" />`;
        break;
      case 'date_time':
        control = `<input type="datetime-local" class="lp-input lp-bind" data-key="${esc(f.key)}" value="${esc(val ?? '')}" />`;
        break;
      case 'dropdown':
        control = `<select class="lp-select lp-bind" data-key="${esc(f.key)}">
          <option value="">Select an option...</option>
          ${opts.map((o) => {
            const ov = o.value || o.label;
            return `<option value="${esc(ov)}" ${String(val ?? '') === String(ov) ? 'selected' : ''}>${esc(o.label)}</option>`;
          }).join('')}
        </select>`;
        break;
      case 'radio':
        control = `<div class="lp-choice-list">
          ${opts.map((o, idx) => {
            const ov = o.value || o.label;
            const sel = String(val ?? '') === String(ov);
            return `<button type="button" class="lp-choice-btn lp-radio-opt ${sel ? 'selected' : ''}" data-key="${esc(f.key)}" data-val="${esc(ov)}" data-shortcut="${letters[idx] || ''}">
              <span><span class="lp-key-hint">${letters[idx] || idx + 1}</span>${esc(o.label)}</span>
              <span>${sel ? '✓' : '→'}</span>
            </button>`;
          }).join('')}
        </div>`;
        break;
      case 'checkbox': {
        const picked = Array.isArray(val) ? val : [];
        control = `<div class="lp-choice-list">
          ${opts.map((o) => {
            const ov = o.value || o.label;
            const checked = picked.includes(ov);
            return `<label class="lp-choice-btn ${checked ? 'selected' : ''}" style="cursor:pointer;">
              <span><input type="checkbox" class="lp-chk-opt" data-key="${esc(f.key)}" value="${esc(ov)}" ${checked ? 'checked' : ''} style="margin-right:8px;" />${esc(o.label)}</span>
            </label>`;
          }).join('')}
        </div>`;
        break;
      }
      case 'image_choice':
        control = `<div class="lp-img-grid">
          ${opts.map((o) => {
            const ov = o.value || o.label;
            const sel = String(val ?? '') === String(ov);
            const img = o.imageUrl
              ? `<img src="${esc(o.imageUrl)}" alt="${esc(o.label)}" />`
              : `<div style="height:76px;display:grid;place-items:center;background:#e2e8f0;font-weight:800;color:#475569;">${esc(o.label.slice(0, 2).toUpperCase())}</div>`;
            return `<button type="button" class="lp-img-card lp-radio-opt ${sel ? 'selected' : ''}" data-key="${esc(f.key)}" data-val="${esc(ov)}">${img}<span>${esc(o.label)}</span></button>`;
          }).join('')}
        </div>`;
        break;
      case 'linear_scale': {
        const min = Number.isFinite(Number(f.min)) ? Number(f.min) : 1;
        const max = Number.isFinite(Number(f.max)) ? Number(f.max) : 5;
        const btns = [];
        for (let n = min; n <= max; n++) {
          btns.push(`<button type="button" class="lp-scale-btn lp-radio-opt ${Number(val) === n && val !== undefined && val !== '' ? 'selected' : ''}" data-key="${esc(f.key)}" data-val="${n}">${n}</button>`);
        }
        control = `<div class="lp-scale-row">${btns.join('')}</div>`;
        break;
      }
      case 'nps': {
        const btns = [];
        for (let n = 0; n <= 10; n++) {
          btns.push(`<button type="button" class="lp-scale-btn lp-radio-opt ${val !== undefined && val !== '' && Number(val) === n ? 'selected' : ''}" data-key="${esc(f.key)}" data-val="${n}">${n}</button>`);
        }
        control = `<div class="lp-scale-row">${btns.join('')}</div><div class="lp-hint">0 = Not likely • 10 = Extremely likely</div>`;
        break;
      }
      case 'star_rating': {
        const stars = [1, 2, 3, 4, 5].map((n) => `<button type="button" class="lp-star-btn ${Number(val) >= n ? 'active' : ''}" data-key="${esc(f.key)}" data-val="${n}" aria-label="${n} star">★</button>`).join('');
        control = `<div>${stars}</div>`;
        break;
      }
      case 'file_upload': {
        const attached = val && typeof val === 'object' ? val.filename : '';
        control = `<input type="file" class="lp-input lp-file-input" data-key="${esc(f.key)}" accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.csv" />
          ${attached ? `<div class="lp-hint" style="color:var(--lp-success);font-weight:700;">Uploaded: ${esc(attached)}</div>` : '<div class="lp-hint">Stored securely in private bucket (PNG, JPG, PDF, CSV up to 10 MB).</div>'}`;
        break;
      }
      case 'signature':
        control = `<div class="lp-sig-wrap">
          <canvas class="lp-sig-canvas" width="540" height="120" data-key="${esc(f.key)}"></canvas>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px;">
            <span class="lp-hint" style="margin:0;">${val ? 'Signature captured ✓' : 'Sign above with mouse or finger'}</span>
            <button type="button" class="lp-btn lp-btn-secondary lp-sig-clear" data-key="${esc(f.key)}" style="padding:4px 10px;font-size:0.76rem;">Clear</button>
          </div>
        </div>`;
        break;
      default:
        control = `<input type="text" class="lp-input lp-bind" data-key="${esc(f.key)}" value="${esc(val ?? '')}" placeholder="${esc(f.placeholder || '')}" />`;
    }

    return `<div class="lp-field" data-field-key="${esc(f.key)}"><label class="lp-label">${labelText}${reqMark}</label>${control}</div>`;
  }

  function validateFields(list) {
    for (const f of list) {
      if (!f.required) continue;
      const v = answers[f.key];
      const empty =
        v === undefined ||
        v === null ||
        v === '' ||
        (Array.isArray(v) && v.length === 0);
      if (empty) return `Please complete "${f.label}" before continuing.`;
    }
    return '';
  }

  async function submitAll() {
    const allErr = validateFields(fields);
    if (allErr && mode === 'classic') {
      errorMsg = allErr;
      render();
      return;
    }
    if (formDef.turnstileEnabled && formDef.turnstileSiteKey && !turnstileToken) {
      errorMsg = 'Please complete the bot verification check.';
      render();
      return;
    }
    submitting = true;
    errorMsg = '';
    render();

    try {
      if (isLiveApi) {
        const res = await fetch(`/api/public/forms/${encodeURIComponent(formDef.slug)}/submit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionToken, answers, hiddenFields, turnstileToken }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Submission failed.');
        }
        completedOutcome = data.outcome || { key: 'default', title: 'Thank You!', message: 'We received your submission.' };
        if (options.onSubmitted) options.onSubmitted(data, answers, hiddenFields);
      } else {
        const branch = evaluateRules(rules, answers);
        const key = branch.outcomeKey || 'default';
        completedOutcome = outcomes.find((o) => o.key === key) || {
          key,
          title: 'Thank You! (Preview Mode)',
          message: 'Your test submission has been recorded.',
        };
        if (options.onSubmitted) options.onSubmitted({ preview: true, outcome: completedOutcome }, answers, hiddenFields);
      }
    } catch (err) {
      errorMsg = err.message || 'Could not submit form.';
    } finally {
      submitting = false;
      render();
    }
  }

  function advanceFromFields(stepFields, fromKey) {
    const err = validateFields(stepFields);
    if (err) {
      errorMsg = err;
      render();
      return;
    }
    errorMsg = '';
    navDir = 'fwd';
    hasNavigated = true;
    const branch = evaluateRules(rules, answers, fromKey);
    if (branch.action === 'disqualify' || branch.action === 'outcome') {
      schedulePartialSave(fromKey || 'branch_end', currentStep);
      completedOutcome = outcomes.find((o) => o.key === branch.outcomeKey) || {
        key: branch.outcomeKey,
        title: branch.action === 'disqualify' ? 'Thanks for Reaching Out' : 'Thank You!',
        message: 'We received your response.',
      };
      if (isLiveApi) void submitAll();
      else render();
      return;
    }
    if (branch.action === 'jump_to' && branch.target) {
      historyStack.push(currentStep);
      if (mode === 'quiz') {
        const idx = fields.findIndex((f) => f.key === branch.target);
        if (idx >= 0) {
          currentStep = idx;
          schedulePartialSave(fields[currentStep].key, currentStep);
          render();
          return;
        }
      } else if (mode === 'survey') {
        const pIdx = pages.findIndex((pg) => pg.some((f) => f.key === branch.target || `page_${f.page}` === branch.target));
        if (pIdx >= 0) {
          currentStep = pIdx;
          schedulePartialSave(pages[currentStep][0]?.key || '', currentStep);
          render();
          return;
        }
      }
    }

    const maxIdx = mode === 'quiz' ? fields.length - 1 : pages.length - 1;
    if (currentStep >= maxIdx) {
      void submitAll();
    } else {
      historyStack.push(currentStep);
      currentStep += 1;
      const nextKey = mode === 'quiz' ? fields[currentStep]?.key : pages[currentStep]?.[0]?.key;
      schedulePartialSave(nextKey || '', currentStep);
      render();
    }
  }

  function wireControls() {
    container.querySelectorAll('.lp-bind').forEach((el) => {
      const evt = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evt, () => {
        answers[el.dataset.key] = el.value;
        schedulePartialSave(el.dataset.key, currentStep);
      });
    });

    container.querySelectorAll('.lp-radio-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        answers[key] = btn.dataset.val;
        const field = fields.find((f) => f.key === key);
        schedulePartialSave(key, currentStep);
        if (mode === 'quiz' && field) {
          advanceFromFields([field], key);
        } else {
          render();
        }
      });
    });

    container.querySelectorAll('.lp-chk-opt').forEach((chk) => {
      chk.addEventListener('change', () => {
        const key = chk.dataset.key;
        const cur = Array.isArray(answers[key]) ? [...answers[key]] : [];
        if (chk.checked && !cur.includes(chk.value)) cur.push(chk.value);
        else if (!chk.checked) cur.splice(cur.indexOf(chk.value), 1);
        answers[key] = cur;
        schedulePartialSave(key, currentStep);
        render();
      });
    });

    container.querySelectorAll('.lp-star-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        answers[btn.dataset.key] = Number(btn.dataset.val);
        schedulePartialSave(btn.dataset.key, currentStep);
        render();
      });
    });

    container.querySelectorAll('.lp-file-input').forEach((inp) => {
      inp.addEventListener('change', async () => {
        const file = inp.files?.[0];
        if (!file) return;
        const key = inp.dataset.key;
        if (!isLiveApi) {
          answers[key] = { filename: file.name, previewOnly: true };
          render();
          return;
        }
        try {
          const signRes = await fetch(`/api/public/forms/${encodeURIComponent(formDef.slug)}/upload-url`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: file.name, mimeType: file.type || 'application/octet-stream', sizeBytes: file.size }),
          });
          const signData = await signRes.json();
          if (!signRes.ok) throw new Error(signData.error || 'Upload URL failed');
          const putRes = await fetch(signData.uploadUrl, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
          if (!putRes.ok) throw new Error('File upload failed');
          answers[key] = { objectKey: signData.objectKey, filename: file.name, mimeType: file.type };
          render();
        } catch (err) {
          errorMsg = err.message;
          render();
        }
      });
    });

    container.querySelectorAll('.lp-sig-canvas').forEach((canvas) => {
      const ctx = canvas.getContext('2d');
      const key = canvas.dataset.key;
      let drawing = false;
      ctx.lineWidth = 2.2;
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#0f172a';
      const pos = (ev) => {
        const rect = canvas.getBoundingClientRect();
        const pt = ev.touches ? ev.touches[0] : ev;
        return {
          x: ((pt.clientX - rect.left) / rect.width) * canvas.width,
          y: ((pt.clientY - rect.top) / rect.height) * canvas.height,
        };
      };
      const start = (ev) => { drawing = true; const p = pos(ev); ctx.beginPath(); ctx.moveTo(p.x, p.y); ev.preventDefault(); };
      const move = (ev) => { if (!drawing) return; const p = pos(ev); ctx.lineTo(p.x, p.y); ctx.stroke(); ev.preventDefault(); };
      const end = () => { if (!drawing) return; drawing = false; answers[key] = canvas.toDataURL('image/png'); schedulePartialSave(key, currentStep); };
      canvas.addEventListener('mousedown', start);
      canvas.addEventListener('mousemove', move);
      window.addEventListener('mouseup', end);
      canvas.addEventListener('touchstart', start, { passive: false });
      canvas.addEventListener('touchmove', move, { passive: false });
      canvas.addEventListener('touchend', end);
    });

    container.querySelectorAll('.lp-sig-clear').forEach((btn) => {
      btn.addEventListener('click', () => {
        delete answers[btn.dataset.key];
        render();
      });
    });

    container.querySelector('#lp-prev-btn')?.addEventListener('click', () => {
      errorMsg = '';
      navDir = 'back';
      hasNavigated = true;
      currentStep = historyStack.length > 0 ? historyStack.pop() : Math.max(0, currentStep - 1);
      render();
    });

    container.querySelector('#lp-next-btn')?.addEventListener('click', () => {
      navDir = 'fwd';
      hasNavigated = true;
      if (mode === 'quiz') {
        const f = fields[currentStep];
        advanceFromFields(f ? [f] : [], f?.key);
      } else if (mode === 'survey') {
        const pg = pages[currentStep] || [];
        advanceFromFields(pg, pg[pg.length - 1]?.key);
      } else {
        void submitAll();
      }
    });

    container.querySelector('#lp-restart-btn')?.addEventListener('click', () => {
      Object.keys(answers).forEach((k) => delete answers[k]);
      completedOutcome = null;
      currentStep = 0;
      historyStack.length = 0;
      errorMsg = '';
      render();
    });

    // Turnstile widget mount
    const tsBox = container.querySelector('#lp-turnstile-box');
    if (tsBox && formDef.turnstileEnabled && formDef.turnstileSiteKey) {
      loadTurnstileScript();
      const tryRender = () => {
        if (window.turnstile && typeof window.turnstile.render === 'function') {
          window.turnstile.render(tsBox, {
            sitekey: formDef.turnstileSiteKey,
            callback: (tok) => { turnstileToken = tok; },
          });
        } else {
          setTimeout(tryRender, 250);
        }
      };
      tryRender();
    }
  }

  function onKeyDown(ev) {
    if (mode !== 'quiz' || completedOutcome) return;
    const tag = ev.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (ev.key === 'Enter' && tag !== 'TEXTAREA') {
        ev.preventDefault();
        const f = fields[currentStep];
        advanceFromFields(f ? [f] : [], f?.key);
      }
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (ev.shiftKey) {
        currentStep = historyStack.length > 0 ? historyStack.pop() : Math.max(0, currentStep - 1);
        render();
      } else {
        const f = fields[currentStep];
        advanceFromFields(f ? [f] : [], f?.key);
      }
      return;
    }
    const upper = ev.key.toUpperCase();
    const match = container.querySelector(`.lp-radio-opt[data-shortcut="${upper}"]`);
    if (match) match.click();
  }

  if (mode === 'quiz' && !container._lpKeyWired) {
    container._lpKeyWired = true;
    document.addEventListener('keydown', onKeyDown);
  }

  function render() {
    if (completedOutcome) {
      const title = interpolatePiping(completedOutcome.title || 'Thank You!', answers, hiddenFields);
      const msg = interpolatePiping(completedOutcome.message || '', answers, hiddenFields);
      container.innerHTML = `<div class="lp-form-card lp-step-in-fwd" style="text-align:center;padding:36px 28px;">
        <div class="lp-complete-check" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></div>
        <div class="lp-badge" style="background:${esc(accent)}18;color:${esc(accent)};">Confirmed</div>
        <h2 class="lp-h1">${esc(title)}</h2>
        <p class="lp-sub">${esc(msg)}</p>
        <button type="button" class="lp-btn lp-btn-secondary" id="lp-restart-btn">Start Another Response</button>
      </div>`;
      wireControls();
      notifyResize();
      return;
    }

    const total = mode === 'quiz' ? Math.max(1, fields.length) : mode === 'survey' ? Math.max(1, pages.length) : 1;
    const pct = mode === 'classic' ? 100 : Math.min(100, Math.round(((currentStep + 1) / total) * 100));
    const visibleFields = mode === 'quiz' ? (fields[currentStep] ? [fields[currentStep]] : []) : mode === 'survey' ? (pages[currentStep] || []) : fields;
    const isLast = mode === 'classic' || currentStep >= total - 1;
    const stepAnimClass = hasNavigated ? (navDir === 'back' ? ' lp-step-in-back' : ' lp-step-in-fwd') : '';

    container.innerHTML = `<div class="lp-form-card${stepAnimClass}" style="--lp-accent:${esc(accent)};">
      <div class="lp-form-top">
        <span>${esc(formDef.brandName || 'LeadPulse')}</span>
        <span>${mode === 'classic' ? 'Form' : `Step ${currentStep + 1} of ${total}`}</span>
      </div>
      ${mode !== 'classic' ? `<div class="lp-progress"><div class="lp-progress-bar" style="width:${pct}%;background:${esc(accent)};"></div></div>` : ''}
      ${formDef.offerBadge ? `<div class="lp-badge" style="background:${esc(accent)}18;color:${esc(accent)};">${esc(interpolatePiping(formDef.offerBadge, answers, hiddenFields))}</div>` : ''}
      ${currentStep === 0 || mode === 'classic' ? `<h1 class="lp-h1">${esc(interpolatePiping(formDef.headline || '', answers, hiddenFields))}</h1>` : ''}
      ${currentStep === 0 || mode === 'classic' ? `<p class="lp-sub">${esc(interpolatePiping(formDef.subheadline || '', answers, hiddenFields))}</p>` : ''}

      <div>${visibleFields.map(renderFieldHtml).join('')}</div>

      ${isLast && formDef.turnstileEnabled ? (formDef.turnstileSiteKey ? `<div id="lp-turnstile-box" style="margin-top:12px;"></div>` : `<div class="lp-hint">Turnstile enabled (configure <code>TURNSTILE_SITE_KEY</code> / <code>TURNSTILE_SECRET_KEY</code> for live widget).</div>`) : ''}
      ${errorMsg ? `<div class="lp-error">${esc(errorMsg)}</div>` : ''}

      <div class="lp-actions">
        ${mode !== 'classic' && currentStep > 0 ? `<button type="button" class="lp-btn lp-btn-secondary" id="lp-prev-btn">← Back</button>` : '<span></span>'}
        <button type="button" class="lp-btn lp-btn-primary" id="lp-next-btn" style="background:${esc(accent)};" ${submitting ? 'disabled' : ''}>
          ${submitting ? 'Submitting...' : isLast ? esc(formDef.ctaText || 'Submit') : 'Next →'}
        </button>
      </div>
      ${isLast || visibleFields.some((f) => f.type === 'email' || f.type === 'phone') ? `<div class="lp-trust-note"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg><span>No spam · Takes about 60 seconds · Your details stay private</span></div>` : ''}
      ${mode === 'quiz' ? `<div class="lp-hint">Tip: Press <strong>A–F</strong> to pick an option, <strong>Enter</strong> to continue, <strong>Shift+Enter</strong> to go back.</div>` : ''}
    </div>`;
    wireControls();
    if (hasNavigated && window.self === window.top) {
      const firstInput = container.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea');
      firstInput?.focus();
    }
    notifyResize();
  }

  render();
}

// Auto-bootstrap when loaded inside standalone /f/:slug page
const autoMount = document.getElementById('lp-public-form-mount');
if (autoMount && autoMount.dataset.formSlug) {
  const slug = autoMount.dataset.formSlug;
  fetch(`/api/public/forms/${encodeURIComponent(slug)}`, { cache: 'no-store' })
    .then((r) => {
      if (!r.ok) throw new Error('Form not available');
      return r.json();
    })
    .then((def) => mountDynamicForm(autoMount, def, { liveApi: true }))
    .catch((err) => {
      autoMount.innerHTML = `<div class="lp-form-card"><p class="lp-error">${esc(err.message)}</p></div>`;
    });
}
