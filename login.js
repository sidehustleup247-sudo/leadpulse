// Exact interactive logic for LeadPulse /login (CursorWidgets + real /api/auth/* wiring)

const THEME_STORAGE_KEY = 'lp_theme_mode';

function applyTheme(mode) {
  const safe = mode === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', safe);
  document.documentElement.setAttribute('data-theme-mode', safe);
  document.documentElement.classList.toggle('dark', safe === 'dark');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', safe === 'dark' ? '#121110' : '#B45023');
  try {
    localStorage.setItem(THEME_STORAGE_KEY, safe);
    localStorage.setItem('leadpulse-theme', safe);
  } catch {}
  const moon = document.getElementById('lp-theme-icon-moon');
  const sun = document.getElementById('lp-theme-icon-sun');
  const label = document.getElementById('lp-theme-label');
  const btn = document.getElementById('lp-login-theme-btn');
  const isDark = safe === 'dark';
  moon?.classList.toggle('hidden', isDark);
  sun?.classList.toggle('hidden', !isDark);
  if (label) label.textContent = isDark ? 'Light' : 'Dark';
  if (btn) {
    btn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
    btn.title = isDark ? 'Switch to Light mode' : 'Switch to Dark mode';
  }
}

function initTheme() {
  let saved = 'light';
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY) || localStorage.getItem('leadpulse-theme');
    if (val === 'dark' || val === 'light') saved = val;
  } catch {}
  applyTheme(saved);
  document.getElementById('lp-login-theme-btn')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function initAuthForm() {
  const params = new URLSearchParams(window.location.search);
  let mode = params.get('mode') === 'signup' ? 'signup' : 'login';
  const rawNext = params.get('next') || '/';
  const safeNext = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';
  const prefillWorkspace = (params.get('workspace') || '').trim();
  const prefillEmail = (params.get('email') || '').trim();

  const heading = document.getElementById('lp-auth-heading');
  const subheading = document.getElementById('lp-auth-subheading');
  const signupFields = document.getElementById('lp-signup-fields');
  const forgotBtn = document.getElementById('lp-forgot-btn');
  const googleBtn = document.getElementById('lp-google-btn');
  const googleIcon = document.getElementById('lp-google-icon');
  const googleSpinner = document.getElementById('lp-google-spinner');
  const googleLabel = document.getElementById('lp-google-label');
  const submitLabel = document.getElementById('lp-submit-label');
  const submitSpinner = document.getElementById('lp-submit-spinner');
  const submitBtn = document.getElementById('lp-submit-btn');
  const switchPrompt = document.getElementById('lp-switch-prompt');
  const switchBtn = document.getElementById('lp-mode-switch-btn');
  const errorBox = document.getElementById('lp-login-error');
  const msgBox = document.getElementById('lp-login-message');
  const emailInput = document.getElementById('lp-email');
  const pwInput = document.getElementById('lp-password');
  const fullNameInput = document.getElementById('lp-fullname');
  const wsInput = document.getElementById('lp-workspace');
  const emailErr = document.getElementById('lp-email-err');
  const pwErr = document.getElementById('lp-password-err');
  const form = document.getElementById('lp-login-form');

  let emailTouched = false;
  let pwTouched = false;

  function showError(msg) {
    if (!msg) {
      errorBox.classList.add('hidden');
      errorBox.textContent = '';
      return;
    }
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  }

  function showMessage(msg) {
    if (!msg) {
      msgBox.classList.add('hidden');
      msgBox.textContent = '';
      return;
    }
    msgBox.textContent = msg;
    msgBox.classList.remove('hidden');
  }

  function renderMode() {
    const isSignup = mode === 'signup';
    heading.textContent = isSignup ? 'Create your workspace' : 'Log in to LeadPulse';
    subheading.textContent = isSignup
      ? 'Launch isolated funnels, waterfall enrichment, and CRM in minutes.'
      : 'Enter your work email or Gmail to open your workspace.';
    signupFields.classList.toggle('hidden', !isSignup);
    forgotBtn?.classList.toggle('hidden', isSignup);
    if (googleLabel) googleLabel.textContent = isSignup ? 'Sign up with Google' : 'Continue with Google';
    pwInput.setAttribute('autocomplete', isSignup ? 'new-password' : 'current-password');
    submitLabel.textContent = isSignup ? 'Create workspace' : 'Log in';
    switchPrompt.textContent = isSignup ? 'Already have a workspace?' : 'New to LeadPulse?';
    switchBtn.textContent = isSignup ? 'Log in' : 'Sign up free';
    showError('');
    showMessage('');
  }

  function validateEmail() {
    const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInput.value.trim());
    emailErr.classList.toggle('hidden', !(emailTouched && !ok));
    return ok;
  }

  function validatePw() {
    const ok = pwInput.value.length >= 8;
    pwErr.classList.toggle('hidden', !(pwTouched && !ok));
    return ok;
  }

  emailInput.addEventListener('blur', () => {
    emailTouched = true;
    validateEmail();
  });
  emailInput.addEventListener('input', () => {
    if (emailTouched) validateEmail();
  });
  pwInput.addEventListener('blur', () => {
    pwTouched = true;
    validatePw();
  });
  pwInput.addEventListener('input', () => {
    if (pwTouched) validatePw();
  });

  document.getElementById('lp-pw-toggle')?.addEventListener('click', () => {
    const showing = pwInput.type === 'text';
    pwInput.type = showing ? 'password' : 'text';
    document.getElementById('lp-eye-open')?.classList.toggle('hidden', !showing);
    document.getElementById('lp-eye-off')?.classList.toggle('hidden', showing);
    document.getElementById('lp-pw-toggle')?.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  });

  switchBtn.addEventListener('click', () => {
    mode = mode === 'signup' ? 'login' : 'signup';
    const nextUrl = mode === 'signup' ? '/login?mode=signup' : '/login';
    window.history.replaceState({}, '', nextUrl);
    renderMode();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    emailTouched = true;
    pwTouched = true;
    const okEmail = validateEmail();
    const okPw = validatePw();
    if (!okEmail || !okPw) return;

    showError('');
    showMessage('');
    submitBtn.disabled = true;
    submitSpinner.classList.remove('hidden');
    submitLabel.textContent = mode === 'signup' ? 'Creating workspace...' : 'Signing in...';

    try {
      const endpoint = mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const email = emailInput.value.trim();
      const body =
        mode === 'signup'
          ? {
              email,
              password: pwInput.value,
              fullName: fullNameInput.value.trim() || email.split('@')[0],
              workspaceName:
                wsInput.value.trim() ||
                `${fullNameInput.value.trim() || email.split('@')[0]}'s Workspace`,
            }
          : { email, password: pwInput.value };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        showError(json.error || 'Authentication failed. Please try again.');
        return;
      }
      window.location.assign(safeNext);
    } catch {
      showError('Network error while connecting. Please try again.');
    } finally {
      submitBtn.disabled = false;
      submitSpinner.classList.add('hidden');
      submitLabel.textContent = mode === 'signup' ? 'Create workspace' : 'Log in';
    }
  });

  // Check if user already has an active session
  fetch('/api/auth/me', { credentials: 'include', cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data?.user?.email) {
        const emailSpan = document.getElementById('lp-session-email');
        const banner = document.getElementById('lp-login-session-banner');
        if (emailSpan && banner) {
          emailSpan.textContent = data.user.email;
          banner.classList.remove('hidden');
        }
      }
    })
    .catch(() => undefined);

  // Google OAuth button (checks /api/auth/providers for honest status, then launches real PKCE OAuth)
  googleBtn?.addEventListener('click', async () => {
    showError('');
    showMessage('');
    googleBtn.disabled = true;
    googleIcon?.classList.add('hidden');
    googleSpinner?.classList.remove('hidden');
    try {
      const res = await fetch('/api/auth/providers', { cache: 'no-store' });
      const cfg = res.ok ? await res.json().catch(() => null) : null;
      if (cfg && cfg.google === false) {
        const uri = cfg.googleRedirectUri || `${window.location.origin}/api/auth/google/callback`;
        showError(
          `Google sign-in is not configured yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Render (authorized redirect URI: ${uri}), or sign in with your email and password below.`
        );
        return;
      }
      window.location.assign(`/api/auth/google/start?next=${encodeURIComponent(safeNext)}`);
    } catch {
      showError('Could not start Google sign-in. Please use email and password.');
    } finally {
      googleBtn.disabled = false;
      googleIcon?.classList.remove('hidden');
      googleSpinner?.classList.add('hidden');
    }
  });

  // Forgot password button
  forgotBtn?.addEventListener('click', async () => {
    emailTouched = true;
    showError('');
    showMessage('');
    if (!validateEmail()) {
      showError('Enter your email address first so we can send a reset link.');
      return;
    }
    forgotBtn.disabled = true;
    forgotBtn.textContent = 'Sending...';
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emailInput.value.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) showError(json.error || 'Could not send password reset email.');
      else showMessage(json.message || 'If an account exists for that email, a password reset link is on the way.');
    } catch {
      showError('Network error while sending reset email.');
    } finally {
      forgotBtn.disabled = false;
      forgotBtn.textContent = 'Forgot password?';
    }
  });

  // Show any error or message passed back from OAuth callback query string
  renderMode();
  if (prefillWorkspace && wsInput) wsInput.value = prefillWorkspace;
  if (prefillEmail && emailInput) emailInput.value = prefillEmail;
  const initialError = params.get('error');
  const initialMessage = params.get('message');
  if (initialError) showError(initialError);
  if (initialMessage) showMessage(initialMessage);
}

// ==========================================
// CURSOR-STYLE INTERACTIVE WIDGETS
// ==========================================

const AGENT_PRESETS = [
  {
    id: 'score',
    label: 'Score lead',
    prompt: 'Score inquiry from BrightSmile Dental — 12 missed calls/wk',
    lines: [
      { key: 'score', value: '89 / 100  (Hot)', accent: true },
      { key: 'est_roi', value: '$12,400 / mo  (12 × 28% × $3,690)' },
      { key: 'timezone', value: 'America/Chicago · Good time to call' },
      { key: 'next_step', value: 'Unlock booking link + Slack alert' },
    ],
    summary: 'Saved consent wording, UTM attribution, and answer breakdown.',
  },
  {
    id: 'verify',
    label: 'Verify email',
    prompt: 'Verify dr.chen@brightsmile.example before outreach',
    lines: [
      { key: 'syntax', value: 'valid (business domain)' },
      { key: 'disposable', value: 'false' },
      { key: 'role_check', value: 'false (direct inbox)' },
      { key: 'mx_lookup', value: 'PASS · smtp.google.com', accent: true },
    ],
    summary: 'Ready for verified-only Instantly CSV export.',
  },
  {
    id: 'sms',
    label: 'Draft alert',
    prompt: 'Draft 60-second Hot lead SMS + owner alert',
    lines: [
      { key: 'window', value: '8am–9pm CST check: PASS', accent: true },
      { key: 'channel', value: 'SMS + Email + Slack' },
      { key: 'tcpa_voice', value: 'blocked (awaiting express consent)' },
      { key: 'reply', value: '"Hi Dr. Chen — got your 12-call audit..."' },
    ],
    summary: 'STOP opt-out keyword sync enabled automatically.',
  },
];

const PROVIDERS = [
  { id: 'prospeo', name: 'Prospeo', stage: 'Discovery', latency: '240ms', result: 'found dr.chen@...', enabled: true },
  { id: 'hunter', name: 'Hunter.io', stage: 'Fallback', latency: '310ms', result: 'skipped (hit #1)', enabled: true },
  { id: 'dns_mx', name: 'DNS / MX Guard', stage: 'Free Hygiene', latency: '42ms', result: 'MX active', enabled: true },
  { id: 'zerobounce', name: 'ZeroBounce', stage: 'Live Verify', latency: '190ms', result: 'valid · 96%', enabled: true },
];

const CHECK_ICON = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
const CIRCLE_CHECK_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`;

function initCursorWidgets() {
  // Tab switching
  const tabBtns = document.querySelectorAll('[data-cw-tab]');
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-cw-tab');
      tabBtns.forEach((b) => {
        const active = b.getAttribute('data-cw-tab') === target;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      });
      ['agent', 'waterfall', 'webhook'].forEach((id) => {
        document.getElementById(`lp-cw-panel-${id}`)?.classList.toggle('hidden', id !== target);
      });
    });
  });

  // Panel 1: Agent
  let presetIdx = 0;
  let timers = [];
  const agentInput = document.getElementById('lp-cw-agent-input');
  const agentChips = document.getElementById('lp-cw-agent-chips');
  const agentOut = document.getElementById('lp-cw-agent-output');

  function renderAgentChips() {
    agentChips.innerHTML = AGENT_PRESETS.map(
      (p, i) => `<button type="button" data-idx="${i}" class="lp-cw-chip${i === presetIdx ? ' is-active' : ''}">${escapeHtml(p.label)}</button>`
    ).join('');
    agentChips.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => runAgent(Number(b.dataset.idx)));
    });
  }

  function renderAgentLines(count) {
    const preset = AGENT_PRESETS[presetIdx];
    const rows = preset.lines
      .slice(0, count)
      .map(
        (l) => `<div class="lp-cw-line"><span class="lp-cw-line-key">${escapeHtml(l.key)}</span><span class="lp-cw-line-val${l.accent ? ' is-accent' : ''}">${escapeHtml(l.value)}</span></div>`
      )
      .join('');
    const summary =
      count >= preset.lines.length
        ? `<div class="lp-cw-summary">${CIRCLE_CHECK_ICON}<span>${escapeHtml(preset.summary)}</span></div>`
        : '';
    agentOut.innerHTML = rows + summary;
  }

  function runAgent(idx, customPrompt) {
    timers.forEach(clearTimeout);
    timers = [];
    presetIdx = idx;
    if (agentInput) agentInput.value = customPrompt ?? AGENT_PRESETS[idx].prompt;
    renderAgentChips();
    renderAgentLines(0);
    for (let i = 0; i < AGENT_PRESETS[idx].lines.length; i++) {
      timers.push(setTimeout(() => renderAgentLines(i + 1), 60 + i * 190));
    }
  }

  document.getElementById('lp-cw-agent-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    runAgent(presetIdx, agentInput?.value);
  });

  renderAgentChips();
  renderAgentLines(AGENT_PRESETS[0].lines.length);

  // Panel 2: Waterfall
  let traceStep = PROVIDERS.length;
  let running = false;
  const wfList = document.getElementById('lp-cw-wf-list');
  const confEl = document.getElementById('lp-cw-confidence');
  const runBtn = document.getElementById('lp-cw-run-trace');
  const runLabel = document.getElementById('lp-cw-run-label');

  function calcConfidence() {
    const mxOn = PROVIDERS.find((p) => p.id === 'dns_mx')?.enabled;
    const zbOn = PROVIDERS.find((p) => p.id === 'zerobounce')?.enabled;
    const discOn = PROVIDERS.some((p) => (p.id === 'prospeo' || p.id === 'hunter') && p.enabled);
    if (zbOn && mxOn && discOn) return 96;
    if (mxOn && discOn) return 82;
    if (mxOn) return 70;
    if (discOn) return 60;
    return 0;
  }

  function renderWaterfall() {
    if (confEl) confEl.textContent = `${calcConfidence()}%`;
    wfList.innerHTML = PROVIDERS.map((p, idx) => {
      const done = idx < traceStep;
      const statusHtml = !p.enabled
        ? `<span class="lp-cw-wf-status is-dim">disabled</span>`
        : done
          ? `<span class="lp-cw-wf-status is-done">${escapeHtml(p.result)} · ${escapeHtml(p.latency)}</span>`
          : `<span class="lp-cw-wf-status is-run">running…</span>`;
      return `<li class="lp-cw-wf-item">
        <button type="button" class="lp-cw-wf-toggle" data-pid="${p.id}">
          <span class="lp-cw-checkbox${p.enabled ? ' is-on' : ''}">${p.enabled ? CHECK_ICON : ''}</span>
          <span>
            <span class="lp-cw-wf-name">${escapeHtml(p.name)}</span>
            <span class="lp-cw-wf-stage">${escapeHtml(p.stage)}</span>
          </span>
        </button>
        ${statusHtml}
      </li>`;
    }).join('');
    wfList.querySelectorAll('.lp-cw-wf-toggle').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = PROVIDERS.find((x) => x.id === btn.dataset.pid);
        if (target) target.enabled = !target.enabled;
        renderWaterfall();
      });
    });
  }

  runBtn?.addEventListener('click', () => {
    if (running) return;
    running = true;
    runBtn.disabled = true;
    if (runLabel) runLabel.textContent = 'Running…';
    traceStep = 0;
    renderWaterfall();
    const iv = setInterval(() => {
      traceStep += 1;
      renderWaterfall();
      if (traceStep >= PROVIDERS.length) {
        clearInterval(iv);
        running = false;
        runBtn.disabled = false;
        if (runLabel) runLabel.textContent = 'Run Test';
      }
    }, 320);
  });

  renderWaterfall();

  // Panel 3: Webhook
  const stages = ['New', 'Contacted', 'Booked', 'Won'];
  let activeStage = 'Booked';
  const stageChips = document.getElementById('lp-cw-stage-chips');
  const whPre = document.getElementById('lp-cw-wh-pre');
  const copyBtn = document.getElementById('lp-cw-copy-wh');
  const copyLabel = document.getElementById('lp-cw-copy-label');

  function getPayload() {
    return JSON.stringify(
      {
        event: activeStage === 'New' ? 'lead.created' : 'lead.stage_changed',
        lead: {
          id: 'lead_01j9x...',
          name: 'Maya Chen',
          stage: activeStage,
          score: 89,
          temperature: 'Hot',
          roi_estimate: 12400,
        },
        signature: 'sha256=8f4c19a7e0b2...d941',
      },
      null,
      2
    );
  }

  function renderWebhook() {
    stageChips.innerHTML = stages
      .map(
        (st) => `<button type="button" data-st="${st}" class="lp-cw-chip${st === activeStage ? ' is-stage-active' : ''}">${st}</button>`
      )
      .join('');
    stageChips.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeStage = btn.dataset.st;
        renderWebhook();
      });
    });
    if (whPre) whPre.textContent = getPayload();
  }

  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(getPayload());
      if (copyLabel) copyLabel.textContent = 'Copied';
      setTimeout(() => {
        if (copyLabel) copyLabel.textContent = 'Copy';
      }, 1600);
    } catch {}
  });

  renderWebhook();
}

initTheme();
initAuthForm();
initCursorWidgets();
