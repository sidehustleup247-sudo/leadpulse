// Design Pass 3: Client Feedback, Error Translation, Button Locks, Skeletons,
// Inline Field Errors, Workspace-Scoped Draft Guards & Offline Banner.
// Zero external dependencies; strictly uses Pass 2 semantic CSS tokens (Light & Dark).

const MAX_TOASTS = 4;
const TOAST_TIMINGS = { success: 3500, info: 4000, warning: 6000, error: 0 };
const activeButtons = new WeakSet();
const dirtyGuards = new Set();
let unloadBound = false;

const TOAST_ICONS = {
  success: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>',
  info: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>',
  warning: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
  error: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>',
};

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeRaw(raw) {
  if (!raw) return '';
  return String(raw).replace(/\s+at\s+\S+\([^)]*\)/g, '').slice(0, 600).trim();
}

export function translateError(err, context = '') {
  const status = Number(err?.status || err?.statusCode || 0);
  const rawMsg = typeof err === 'string' ? err : String(err?.message || err || '');
  const lower = rawMsg.toLowerCase();
  const ctx = context ? ` while ${context}` : '';

  const build = (message) => ({ message, raw: rawMsg && rawMsg !== message ? sanitizeRaw(rawMsg) : '' });

  // Network / abort / offline
  if (lower.includes('aborterror') || lower.includes('aborted') || lower.includes('timed out') || lower.includes('timeout')) {
    return build(`That request timed out${ctx}. Check your connection and try again.`);
  }
  if (lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('load failed') || lower.includes('enotfound') || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return build(`Unable to reach the server${ctx}. Check your internet connection — your typed drafts stay saved locally.`);
  }

  // Domain-specific errors
  if (lower.includes('insufficient') && (lower.includes('wallet') || lower.includes('balance') || lower.includes('credit'))) {
    return build('Your prepaid wallet balance is too low for this action. Top up credits in Platform & Settings or SMS Wallet and retry.');
  }
  if (lower.includes('stripe')) {
    return build(`Payment provider couldn't finish that request${ctx}. Verify your Stripe keys in settings and try again.`);
  }
  if (lower.includes('twilio') || lower.includes('a2p') || lower.includes('dlt')) {
    return build(`Messaging/voice provider rejected that request${ctx}. Check your Twilio credentials and registration status, then retry.`);
  }
  if (lower.includes('dns') || lower.includes('spf') || lower.includes('dkim') || lower.includes('dmarc')) {
    return build('Domain verification is incomplete. Double-check the SPF, DKIM, and DMARC records at your DNS host and re-run Verify.');
  }
  if (lower.includes('oauth') || lower.includes('token expired') || lower.includes('invalid_grant')) {
    return build(`Your connected account needs to be re-authorized${ctx}. Reconnect it in settings and try again.`);
  }
  if (lower.includes('duplicate') || lower.includes('unique constraint') || lower.includes('already exists')) {
    return build(`A record with that name, email, or slug already exists${ctx}. Try a different value or update the existing record.`);
  }
  if (lower.includes('row-level security') || lower.includes('permission denied') || lower.includes('rls')) {
    return build('Your active workspace does not have permission for this item. Confirm you selected the right workspace and try again.');
  }
  if (lower.includes('relation ') && lower.includes('does not exist')) {
    return build('The database schema looks out of date. Run migrations or contact your workspace admin.');
  }
  if (lower.includes('invalid') && lower.includes('json')) {
    return build(`The server sent an unreadable response${ctx}. Refresh the page and try again.`);
  }

  // HTTP status mapping
  if (status === 400 || lower.includes('request failed (400)')) {
    return build(`Please double-check the highlighted fields${ctx} and try again.`);
  }
  if (status === 401 || lower.includes('sign in') || lower.includes('unauthorized') || lower.includes('request failed (401)')) {
    return build(`Please sign in to your workspace to continue${ctx}.`);
  }
  if (status === 403 || lower.includes('forbidden') || lower.includes('request failed (403)')) {
    return build(`You don't have permission for that action${ctx}. Ask a workspace owner or admin for access.`);
  }
  if (status === 404 || lower.includes('not found') || lower.includes('request failed (404)')) {
    return build(`We couldn't find that item${ctx}. It may have been moved or deleted — refresh to see the latest list.`);
  }
  if (status === 409 || lower.includes('conflict') || lower.includes('request failed (409)')) {
    return build(`That change conflicted with another update${ctx}. Refresh the page and try again.`);
  }
  if (status === 422 || lower.includes('validation') || lower.includes('request failed (422)')) {
    return build(`Some fields need a quick fix${ctx}. Review your entries and submit again.`);
  }
  if (status === 429 || lower.includes('too many') || lower.includes('rate limit') || lower.includes('request failed (429)')) {
    return build(`Too many requests right now${ctx}. Wait a few seconds and try again.`);
  }
  if (status === 502 || status === 503 || status === 504 || /request failed \(50[234]\)/.test(lower)) {
    return build(`The service is temporarily unavailable${ctx}. Wait a moment and click Retry.`);
  }
  if (status >= 500 || lower.includes('request failed (500)') || lower.includes('internal server')) {
    return build(`Something went wrong on our end${ctx}. Try again in a moment — your data was not lost.`);
  }

  // Friendly clean pass-through if already short & human-readable (strip raw JSON / stack traces)
  if (!rawMsg) return build(`Something unexpected happened${ctx}. Please try again.`);
  if (/^\s*[\[{]/.test(rawMsg) || rawMsg.includes('\n    at ') || rawMsg.includes('ECONN')) {
    return build(`Something went wrong${ctx}. Please try again in a moment.`);
  }
  return { message: rawMsg.length > 180 ? `${rawMsg.slice(0, 177)}...` : rawMsg, raw: rawMsg.length > 180 ? sanitizeRaw(rawMsg) : '' };
}

function detectSeverity(msg) {
  const s = String(msg || '').toLowerCase();
  if (/fail|error|cannot|could not|couldn't|unable|invalid|denied|expired|missing|reject|conflict|forbidden|unavailable|wrong|timeout|timed out/.test(s)) {
    return 'error';
  }
  if (/warn|offline|limit|sign in|please |insufficient|paused|no exact|not configured|already saved/.test(s)) {
    return 'warning';
  }
  if (/saved|created|sent|copied|updated|switched|published|promoted|exported|installed|connected|verified|deleted|restored|synced|generated|logged|minted|ready|queued|seeded|drafted|assigned|dispatched/.test(s)) {
    return 'success';
  }
  return 'info';
}

function ensureToastContainers() {
  let polite = document.getElementById('toast-stack');
  if (!polite) {
    polite = document.createElement('div');
    polite.id = 'toast-stack';
    polite.className = 'toast-stack';
    polite.setAttribute('aria-live', 'polite');
    polite.setAttribute('aria-atomic', 'false');
    document.body.appendChild(polite);
  }
  let assertive = document.getElementById('toast-alert-stack');
  if (!assertive) {
    assertive = document.createElement('div');
    assertive.id = 'toast-alert-stack';
    assertive.className = 'toast-stack toast-stack-alert';
    assertive.setAttribute('role', 'alert');
    assertive.setAttribute('aria-live', 'assertive');
    assertive.setAttribute('aria-atomic', 'true');
    document.body.appendChild(assertive);
  }
  return { polite, assertive };
}

function trimToasts(max = MAX_TOASTS) {
  const all = Array.from(document.querySelectorAll('.toast-item'));
  while (all.length >= max) {
    const oldest = all.shift();
    oldest?.remove();
  }
}

export function showToast(input, opts = {}) {
  const isErrorObj = input instanceof Error || (typeof input === 'object' && input !== null && 'message' in input);
  let type = opts.type || (isErrorObj ? 'error' : detectSeverity(input));
  if (!TOAST_TIMINGS.hasOwnProperty(type)) type = 'info';

  let text = typeof input === 'string' ? input : String(input?.message || '');
  let rawDetails = opts.details ? sanitizeRaw(opts.details) : '';

  if (type === 'error' || isErrorObj) {
    const translated = translateError(input, opts.context || '');
    text = translated.message;
    rawDetails = rawDetails || translated.raw;
  }

  const { polite, assertive } = ensureToastContainers();
  trimToasts(MAX_TOASTS);

  const el = document.createElement('div');
  el.className = `toast-item toast-${type}`;
  el.innerHTML = `
    <span class="toast-icon" aria-hidden="true">${TOAST_ICONS[type]}</span>
    <div class="toast-body">
      <div class="toast-msg">${escHtml(text)}</div>
      <div class="toast-actions hidden"></div>
      <pre class="toast-raw hidden"></pre>
    </div>
    <button type="button" class="toast-dismiss" aria-label="Dismiss notification">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
    </button>`;

  const actionsRow = el.querySelector('.toast-actions');
  const rawEl = el.querySelector('.toast-raw');

  if (typeof opts.retry === 'function') {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'toast-action-btn';
    retryBtn.textContent = opts.retryLabel || 'Retry';
    retryBtn.addEventListener('click', () => {
      dismiss();
      void opts.retry();
    });
    actionsRow.appendChild(retryBtn);
    actionsRow.classList.remove('hidden');
  }

  if (rawDetails) {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'toast-action-btn toast-action-muted';
    copyBtn.textContent = 'Copy details';
    copyBtn.addEventListener('click', async () => {
      rawEl.textContent = rawDetails;
      rawEl.classList.remove('hidden');
      try {
        await navigator.clipboard.writeText(rawDetails);
        copyBtn.textContent = 'Copied';
      } catch {
        copyBtn.textContent = 'Shown below';
      }
    });
    actionsRow.appendChild(copyBtn);
    actionsRow.classList.remove('hidden');
  }

  let timer = null;
  const dismiss = () => {
    if (timer) clearTimeout(timer);
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 160);
  };
  el.querySelector('.toast-dismiss')?.addEventListener('click', dismiss);

  const host = type === 'error' ? assertive : polite;
  host.appendChild(el);
  requestAnimationFrame(() => el.classList.add('visible'));

  const duration = typeof opts.duration === 'number' ? opts.duration : TOAST_TIMINGS[type];
  if (duration > 0) timer = setTimeout(dismiss, duration);

  return { dismiss, el };
}

export async function withButtonLoading(btn, label, fn) {
  if (!btn) return fn();
  if (activeButtons.has(btn)) return undefined;
  activeButtons.add(btn);

  const prevDisabled = btn.disabled;
  const prevHtml = btn.innerHTML;
  const prevBusy = btn.getAttribute('aria-busy');

  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  btn.classList.add('is-loading');
  btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${escHtml(label || 'Working...')}</span>`;

  try {
    return await fn();
  } finally {
    activeButtons.delete(btn);
    btn.classList.remove('is-loading');
    btn.innerHTML = prevHtml;
    btn.disabled = prevDisabled;
    if (prevBusy === null) btn.removeAttribute('aria-busy');
    else btn.setAttribute('aria-busy', prevBusy);
  }
}

export function showFieldError(inputOrId, message) {
  const input = typeof inputOrId === 'string' ? document.getElementById(inputOrId) : inputOrId;
  if (!input) return;
  const fieldId = input.id || input.name || `f-${Math.random().toString(36).slice(2, 7)}`;
  const errId = `err-${fieldId}`;
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', errId);
  input.classList.add('input-invalid');

  let errEl = document.getElementById(errId);
  if (!errEl) {
    errEl = document.createElement('div');
    errEl.id = errId;
    errEl.className = 'field-error';
    errEl.setAttribute('role', 'alert');
    input.insertAdjacentElement('afterend', errEl);
  }
  errEl.textContent = message;
}

export function clearFieldErrors(container) {
  const root = typeof container === 'string' ? document.getElementById(container) : container || document;
  if (!root) return;
  root.querySelectorAll('.input-invalid').forEach((el) => {
    el.classList.remove('input-invalid');
    el.removeAttribute('aria-invalid');
    el.removeAttribute('aria-describedby');
  });
  root.querySelectorAll('.field-error').forEach((el) => el.remove());
}

export function skeletonHtml(kind = 'table', count = 4) {
  if (kind === 'kanban') {
    return `<div class="skeleton-kanban" aria-busy="true" aria-label="Loading pipeline">${Array.from({ length: 4 })
      .map(
        () => `<div class="skeleton-col">
          <div class="skeleton skeleton-line" style="width:60%;height:14px;margin-bottom:10px;"></div>
          <div class="skeleton skeleton-card" style="height:74px;margin-bottom:8px;"></div>
          <div class="skeleton skeleton-card" style="height:74px;"></div>
        </div>`
      )
      .join('')}</div>`;
  }
  if (kind === 'threads') {
    return `<div class="skeleton-stack" aria-busy="true" aria-label="Loading conversations">${Array.from({ length: count })
      .map(
        () => `<div class="skeleton-thread">
          <div class="skeleton skeleton-line" style="width:55%;height:13px;"></div>
          <div class="skeleton skeleton-line" style="width:88%;height:11px;margin-top:6px;"></div>
        </div>`
      )
      .join('')}</div>`;
  }
  if (kind === 'cards' || kind === 'grid') {
    return `<div class="skeleton-grid" aria-busy="true" aria-label="Loading cards">${Array.from({ length: count })
      .map(
        () => `<div class="skeleton-card-wrap">
          <div class="skeleton skeleton-line" style="width:45%;height:12px;"></div>
          <div class="skeleton skeleton-line" style="width:65%;height:24px;margin-top:10px;"></div>
        </div>`
      )
      .join('')}</div>`;
  }
  // table rows
  return `<div class="skeleton-table" aria-busy="true" aria-label="Loading rows">${Array.from({ length: count })
    .map(
      () => `<div class="skeleton-row">
        <div class="skeleton skeleton-line" style="width:24%;height:13px;"></div>
        <div class="skeleton skeleton-line" style="width:18%;height:13px;"></div>
        <div class="skeleton skeleton-line" style="width:22%;height:13px;"></div>
        <div class="skeleton skeleton-line" style="width:12%;height:13px;"></div>
      </div>`
    )
    .join('')}</div>`;
}

function getWorkspaceScope() {
  return window.__lpActiveWorkspaceId || 'local';
}

function relativeTimeLabel(ts) {
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const m = Math.round(diffSec / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

function bindBeforeUnload() {
  if (unloadBound) return;
  unloadBound = true;
  window.addEventListener('beforeunload', (e) => {
    if (dirtyGuards.size > 0) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

export function createDraftGuard(key, getter, setter, statusEl, opts = {}) {
  bindBeforeUnload();
  let timer = null;
  let lastSavedAt = 0;
  let isDirty = false;
  let bannerEl = null;

  const storageKey = () => `lp_draft:${opts.workspaceId || getWorkspaceScope()}:${key}`;
  const setStatus = (text, tone = '') => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.className = `draft-status${tone ? ` draft-${tone}` : ''}`;
  };

  const guard = {
    isDirty: () => isDirty,
    markDirty() {
      isDirty = true;
      dirtyGuards.add(guard);
      setStatus('Unsaved changes', 'unsaved');
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const data = getter();
          localStorage.setItem(storageKey(), JSON.stringify({ data, savedAt: Date.now() }));
          lastSavedAt = Date.now();
          setStatus(`Saved locally · ${relativeTimeLabel(lastSavedAt)}`, 'local');
        } catch {}
      }, opts.debounceMs || 450);
    },
    markSynced() {
      if (timer) clearTimeout(timer);
      isDirty = false;
      dirtyGuards.delete(guard);
      try {
        localStorage.removeItem(storageKey());
      } catch {}
      bannerEl?.remove();
      bannerEl = null;
      setStatus('Synced', 'synced');
    },
    clear() {
      if (timer) clearTimeout(timer);
      isDirty = false;
      dirtyGuards.delete(guard);
      try {
        localStorage.removeItem(storageKey());
      } catch {}
      bannerEl?.remove();
      bannerEl = null;
      setStatus('', '');
    },
    checkRestore(anchorEl) {
      let parsed = null;
      try {
        const raw = localStorage.getItem(storageKey());
        if (raw) parsed = JSON.parse(raw);
      } catch {}
      if (!parsed || !parsed.data || !anchorEl) return false;
      bannerEl?.remove();
      bannerEl = document.createElement('div');
      bannerEl.className = 'draft-restore-banner';
      bannerEl.innerHTML = `
        <span>Restore unsaved draft from ${escHtml(relativeTimeLabel(parsed.savedAt || Date.now()))}?</span>
        <div class="row-inline" style="gap:6px;">
          <button type="button" class="btn btn-primary btn-sm" data-draft-act="restore">Restore</button>
          <button type="button" class="btn btn-secondary btn-sm" data-draft-act="discard">Discard</button>
        </div>`;
      bannerEl.querySelector('[data-draft-act="restore"]').addEventListener('click', () => {
        setter(parsed.data);
        bannerEl?.remove();
        bannerEl = null;
        isDirty = true;
        dirtyGuards.add(guard);
        setStatus('Draft restored — unsaved', 'unsaved');
      });
      bannerEl.querySelector('[data-draft-act="discard"]').addEventListener('click', () => {
        guard.clear();
      });
      anchorEl.insertAdjacentElement('beforebegin', bannerEl);
      return true;
    },
  };

  return guard;
}

export function initOfflineBanner() {
  let banner = document.getElementById('offline-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'offline-banner';
    banner.className = 'offline-banner hidden';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    document.body.prepend(banner);
  }

  let hideTimer = null;
  const setOffline = () => {
    if (hideTimer) clearTimeout(hideTimer);
    banner.className = 'offline-banner is-offline';
    banner.textContent = "You're offline — edits are saved locally until you reconnect.";
  };
  const setOnline = () => {
    if (hideTimer) clearTimeout(hideTimer);
    banner.className = 'offline-banner is-online';
    banner.textContent = 'Back online — synced.';
    hideTimer = setTimeout(() => banner.classList.add('hidden'), 2800);
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) setOffline();
  window.addEventListener('offline', setOffline);
  window.addEventListener('online', setOnline);
}

export function pulseStatValue(el, nextValue) {
  if (!el) return;
  const nextStr = String(nextValue);
  const prevStr = el.textContent;
  el.textContent = nextStr;
  if (prevStr !== '' && prevStr !== nextStr && el.dataset.lpSeeded === '1') {
    el.classList.remove('stat-pulse');
    void el.offsetWidth;
    el.classList.add('stat-pulse');
  }
  el.dataset.lpSeeded = '1';
}

export function showPeakCompletion({
  title = 'Milestone complete',
  summary = '',
  steps = [],
  trustNote = '',
  primaryLabel = 'Continue',
  onPrimary = null,
  secondaryLabel = '',
  onSecondary = null,
} = {}) {
  document.getElementById('lp-peak-modal')?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = 'lp-peak-modal';
  backdrop.className = 'lp-peak-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'lp-peak-title');

  const stepsHtml = Array.isArray(steps) && steps.length
    ? `<ol class="lp-peak-steps">${steps
        .map((s, idx) => `<li><span class="lp-peak-step-dot" aria-hidden="true">${idx + 1}</span><span>${escHtml(s)}</span></li>`)
        .join('')}</ol>`
    : '';

  backdrop.innerHTML = `
    <div class="lp-peak-card">
      <div class="lp-peak-ring" aria-hidden="true">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      </div>
      <h3 id="lp-peak-title">${escHtml(title)}</h3>
      ${summary ? `<p class="lp-peak-summary">${escHtml(summary)}</p>` : ''}
      ${stepsHtml}
      ${trustNote ? `<p class="lp-peak-trust">${escHtml(trustNote)}</p>` : ''}
      <div class="lp-peak-actions">
        <button type="button" class="btn btn-primary btn-sm" id="lp-peak-primary">${escHtml(primaryLabel)}</button>
        ${secondaryLabel ? `<button type="button" class="btn btn-secondary btn-sm" id="lp-peak-secondary">${escHtml(secondaryLabel)}</button>` : ''}
      </div>
    </div>`;

  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector('#lp-peak-primary')?.addEventListener('click', () => {
    close();
    if (typeof onPrimary === 'function') onPrimary();
  });
  backdrop.querySelector('#lp-peak-secondary')?.addEventListener('click', () => {
    close();
    if (typeof onSecondary === 'function') onSecondary();
  });
  document.body.appendChild(backdrop);
  backdrop.querySelector('#lp-peak-primary')?.focus();
  return { close };
}

export const feedbackApi = {
  translateError,
  showToast,
  withButtonLoading,
  showFieldError,
  clearFieldErrors,
  skeletonHtml,
  createDraftGuard,
  initOfflineBanner,
  pulseStatValue,
  showPeakCompletion,
};

if (typeof window !== 'undefined') {
  window.__lpFeedback = feedbackApi;
  window.__lpPeak = showPeakCompletion;
}
