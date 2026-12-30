// Design Pass 1: App Shell Controller (Grouped Sidebar, Collapse Rail, Mobile Drawer, Command Palette)
// Zero external dependencies; preserves all existing element IDs and module contracts.

const SIDEBAR_STORAGE_KEY = 'lp_sidebar_collapsed';
const THEME_STORAGE_KEY = 'lp_theme_mode';

function resolveTheme(mode) {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyThemeMode(mode) {
  const safeMode = mode === 'light' || mode === 'dark' || mode === 'system' ? mode : 'system';
  const resolved = resolveTheme(safeMode);
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.setAttribute('data-theme-mode', safeMode);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', resolved === 'dark' ? '#111827' : '#2563eb');
  try {
    localStorage.setItem(THEME_STORAGE_KEY, safeMode);
  } catch {}
  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    const active = btn.getAttribute('data-theme-choice') === safeMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

export function emptyStateHtml({ icon = '', title, body, ctaHtml = '' }) {
  const iconSvg =
    icon ||
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 9h6"/><path d="M9 13h6"/><path d="M9 17h4"/></svg>';
  return `<div class="empty-state">
    <div class="empty-state-icon" aria-hidden="true">${iconSvg}</div>
    <div class="empty-state-title">${title}</div>
    <p class="empty-state-body">${body}</p>
    ${ctaHtml ? `<div class="empty-state-cta">${ctaHtml}</div>` : ''}
  </div>`;
}
window.__lpEmptyState = emptyStateHtml;

export const VIEW_META = {
  analytics: { group: 'Overview', title: 'Analytics & Reports' },
  builder: { group: 'Growth', title: 'Funnel Builder' },
  live: { group: 'Growth', title: 'Live Funnel' },
  sites: { group: 'Growth', title: 'Websites & Blog' },
  finder: { group: 'Sales', title: 'B2B Lead Finder' },
  crm: { group: 'Sales', title: 'Leads CRM' },
  calendars: { group: 'Sales', title: 'Calendars' },
  inbox: { group: 'Engage', title: 'Inbox' },
  email: { group: 'Engage', title: 'Email Marketing' },
  calls: { group: 'Engage', title: 'Calls & Tracking' },
  reviews: { group: 'Engage', title: 'Reviews & Reputation' },
  workflows: { group: 'Automate', title: 'Workflows' },
  docs: { group: 'Automate', title: 'Docs & Invoices' },
  courses: { group: 'Learn', title: 'Courses' },
  communities: { group: 'Learn', title: 'Communities' },
  platform: { group: 'Settings', title: 'Platform & Settings' },
};

export const STATS_VISIBLE_TABS = new Set(['analytics', 'builder', 'crm', 'finder']);

function svgIcon(paths) {
  return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

const ICONS = {
  nav: svgIcon('<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>'),
  subtab: svgIcon('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>'),
  action: svgIcon('<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>'),
};

function fuzzyScore(query, target) {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return 200 - idx;
  // Require every whitespace-separated token to appear as a substring or tight single-word subsequence
  const tokens = q.split(/\s+/).filter(Boolean);
  const words = t.split(/[^a-z0-9]+/).filter(Boolean);
  let total = 0;
  for (const tok of tokens) {
    const wIdx = t.indexOf(tok);
    if (wIdx >= 0) {
      total += 80 - Math.min(40, wIdx);
      continue;
    }
    const tightWordMatch = words.some((w) => {
      let qi = 0;
      for (let wi = 0; wi < w.length && qi < tok.length; wi++) {
        if (w[wi] === tok[qi]) qi += 1;
      }
      return qi === tok.length && w.length <= tok.length * 2 + 2;
    });
    if (!tightWordMatch) return -1;
    total += 20;
  }
  return total;
}

export function syncShellChrome(tabName) {
  const meta = VIEW_META[tabName] || { group: 'Workspace', title: 'LeadPulse' };
  const grpEl = document.getElementById('topbar-group');
  const titleEl = document.getElementById('topbar-title');
  if (grpEl) grpEl.textContent = meta.group;
  if (titleEl) titleEl.textContent = meta.title;

  // Contextual global KPI cards (#stats-row)
  document.getElementById('stats-row')?.classList.toggle('hidden', !STATS_VISIBLE_TABS.has(tabName));

  // Sidebar active + aria-current="page"
  document.querySelectorAll('.sidebar-item[data-tab]').forEach((btn) => {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle('active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  // Mobile bottom nav active sync
  document.querySelectorAll('#mobile-bottom-nav [data-mob-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-mob-tab') === tabName);
  });
}

export function syncSidebarAuthMirror(session) {
  const dot = document.getElementById('sidebar-ws-dot');
  const label = document.getElementById('sidebar-ws-label');
  const sub = document.getElementById('sidebar-ws-sub');
  if (!dot || !label || !sub) return;
  if (!session) {
    dot.classList.remove('online');
    label.textContent = 'Sign In';
    sub.textContent = 'Account & Workspace';
    return;
  }
  dot.classList.add('online');
  label.textContent = session.activeWorkspace?.name || 'Workspace';
  sub.textContent = session.user?.email || session.activeWorkspace?.role || 'Signed in';
}

export function initAppShell({ switchTab, escapeHtml }) {
  const shell = document.querySelector('.app-shell');
  const sidebar = document.getElementById('app-sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  const collapseBtn = document.getElementById('btn-sidebar-collapse');
  const menuBtn = document.getElementById('btn-mobile-menu');
  const moreBtn = document.getElementById('btn-mob-more');
  const drawerCloseBtn = document.getElementById('btn-sidebar-close');
  const sidebarAuthBtn = document.getElementById('sidebar-auth-trigger');

  // 1. Persisted desktop rail collapse state
  function applyCollapsed(collapsed) {
    if (!shell) return;
    shell.classList.toggle('sidebar-collapsed', collapsed);
    if (collapseBtn) {
      collapseBtn.setAttribute('aria-expanded', String(!collapsed));
      collapseBtn.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
      collapseBtn.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    }
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {}
  }

  try {
    applyCollapsed(localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1');
  } catch {
    applyCollapsed(false);
  }

  collapseBtn?.addEventListener('click', () => {
    const next = !shell?.classList.contains('sidebar-collapsed');
    applyCollapsed(next);
  });

  // 1b. Light / Dark / System Theme Switcher (persisted + respects prefers-color-scheme)
  let currentThemeMode = 'system';
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'system') currentThemeMode = savedTheme;
  } catch {}
  applyThemeMode(currentThemeMode);

  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentThemeMode = btn.getAttribute('data-theme-choice') || 'system';
      applyThemeMode(currentThemeMode);
    });
  });

  document.getElementById('btn-theme-cycle')?.addEventListener('click', () => {
    const order = ['light', 'dark', 'system'];
    const idx = order.indexOf(currentThemeMode);
    currentThemeMode = order[(idx + 1) % order.length];
    applyThemeMode(currentThemeMode);
  });

  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onMqChange = () => {
      if (currentThemeMode === 'system') applyThemeMode('system');
    };
    if (mq.addEventListener) mq.addEventListener('change', onMqChange);
    else if (mq.addListener) mq.addListener(onMqChange);
  }

  // 2. Mobile slide-over drawer (<= 820px)
  let drawerOpener = null;
  function setDrawerOpen(open, opener = null) {
    if (!sidebar || !backdrop) return;
    sidebar.classList.toggle('drawer-open', open);
    backdrop.classList.toggle('hidden', !open);
    menuBtn?.setAttribute('aria-expanded', String(open));
    moreBtn?.setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('drawer-lock', open);
    if (open) {
      drawerOpener = opener || document.activeElement;
      const activeItem = sidebar.querySelector('.sidebar-item.active') || sidebar.querySelector('.sidebar-item');
      activeItem?.focus();
    } else if (drawerOpener && typeof drawerOpener.focus === 'function') {
      drawerOpener.focus();
      drawerOpener = null;
    }
  }

  menuBtn?.addEventListener('click', () => setDrawerOpen(!sidebar?.classList.contains('drawer-open'), menuBtn));
  moreBtn?.addEventListener('click', () => setDrawerOpen(!sidebar?.classList.contains('drawer-open'), moreBtn));
  drawerCloseBtn?.addEventListener('click', () => setDrawerOpen(false));
  backdrop?.addEventListener('click', () => setDrawerOpen(false));

  // Close drawer when selecting a nav item on mobile
  sidebar?.querySelectorAll('.sidebar-item[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (window.innerWidth <= 820) setDrawerOpen(false);
    });
  });

  // Sidebar footer auth button delegates to topbar #btn-open-auth-modal
  sidebarAuthBtn?.addEventListener('click', () => {
    if (window.innerWidth <= 820) setDrawerOpen(false);
    document.getElementById('btn-open-auth-modal')?.click();
  });

  // 3. Keyboard Command Palette (Ctrl+K / Cmd+K + click trigger)
  const cmdkModal = document.getElementById('cmdk-modal');
  const cmdkInput = document.getElementById('cmdk-input');
  const cmdkList = document.getElementById('cmdk-results');
  const cmdkTrigger = document.getElementById('btn-open-cmdk');
  let cmdkOpener = null;
  let cmdkIndex = 0;
  let filteredItems = [];

  const goCrmSubtab = (sub) => {
    switchTab('crm');
    document.querySelector(`.crm-subtab[data-crm-tab="${sub}"]`)?.click();
  };

  const COMMANDS = [
    ...Object.entries(VIEW_META).map(([tab, m]) => ({
      id: `nav-${tab}`,
      kind: 'nav',
      group: m.group,
      label: m.title,
      hint: `Go to ${m.group}`,
      keywords: `${tab} ${m.group} ${m.title}`,
      run: () => switchTab(tab),
    })),
    {
      id: 'crm-contacts',
      kind: 'subtab',
      group: 'CRM View',
      label: 'CRM: Contacts Table',
      hint: 'Leads CRM',
      keywords: 'crm contacts table list leads smart lists',
      run: () => goCrmSubtab('contacts'),
    },
    {
      id: 'crm-pipeline',
      kind: 'subtab',
      group: 'CRM View',
      label: 'CRM: Pipeline Kanban',
      hint: 'Leads CRM',
      keywords: 'crm pipeline kanban board deals opportunities stages',
      run: () => goCrmSubtab('pipeline'),
    },
    {
      id: 'crm-companies',
      kind: 'subtab',
      group: 'CRM View',
      label: 'CRM: Companies',
      hint: 'Leads CRM',
      keywords: 'crm companies accounts organizations',
      run: () => goCrmSubtab('companies'),
    },
    {
      id: 'crm-settings',
      kind: 'subtab',
      group: 'CRM View',
      label: 'CRM: Tags, Fields & Scoring',
      hint: 'Leads CRM',
      keywords: 'crm tags custom fields scoring rules settings',
      run: () => goCrmSubtab('settings'),
    },
    {
      id: 'act-live',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Live Funnel',
      hint: 'Action',
      keywords: 'preview live funnel test quiz',
      run: () => switchTab('live'),
    },
    {
      id: 'act-new-contact',
      kind: 'action',
      group: 'Quick Action',
      label: 'New Contact',
      hint: 'Action',
      keywords: 'add create new contact lead crm',
      run: () => {
        switchTab('crm');
        document.getElementById('btn-crm-new-contact')?.click();
      },
    },
    {
      id: 'act-calls',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Calls & Tracking',
      hint: 'Action',
      keywords: 'calls softphone dni tracking phone',
      run: () => switchTab('calls'),
    },
    {
      id: 'act-reviews',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Reviews & Reputation',
      hint: 'Action',
      keywords: 'reviews reputation gbp qr ratings',
      run: () => switchTab('reviews'),
    },
    {
      id: 'act-platform',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Platform & Settings',
      hint: 'Action',
      keywords: 'platform snapshots rebilling gdpr dpdp dlq settings',
      run: () => switchTab('platform'),
    },
    {
      id: 'act-workspace',
      kind: 'action',
      group: 'Quick Action',
      label: 'Switch Workspace / Account',
      hint: 'Action',
      keywords: 'workspace account sign in login logout switch',
      run: () => document.getElementById('btn-open-auth-modal')?.click(),
    },
    {
      id: 'act-sidebar',
      kind: 'action',
      group: 'Quick Action',
      label: 'Toggle Sidebar Collapse',
      hint: 'Action',
      keywords: 'sidebar rail collapse expand navigation width',
      run: () => applyCollapsed(!shell?.classList.contains('sidebar-collapsed')),
    },
    {
      id: 'act-theme-light',
      kind: 'action',
      group: 'Theme',
      label: 'Theme: Light',
      hint: 'Appearance',
      keywords: 'theme light mode appearance bright',
      run: () => { currentThemeMode = 'light'; applyThemeMode('light'); },
    },
    {
      id: 'act-theme-dark',
      kind: 'action',
      group: 'Theme',
      label: 'Theme: Dark',
      hint: 'Appearance',
      keywords: 'theme dark mode appearance slate night',
      run: () => { currentThemeMode = 'dark'; applyThemeMode('dark'); },
    },
    {
      id: 'act-theme-system',
      kind: 'action',
      group: 'Theme',
      label: 'Theme: System',
      hint: 'Appearance',
      keywords: 'theme system auto os preference',
      run: () => { currentThemeMode = 'system'; applyThemeMode('system'); },
    },
  ];

  function renderCmdk() {
    if (!cmdkList || !cmdkInput) return;
    const q = cmdkInput.value || '';
    filteredItems = COMMANDS.map((cmd) => ({ cmd, score: fuzzyScore(q, `${cmd.label} ${cmd.group} ${cmd.keywords}`) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.cmd);

    if (cmdkIndex >= filteredItems.length) cmdkIndex = 0;

    if (!filteredItems.length) {
      cmdkList.innerHTML = `<div class="cmdk-empty">No matching views or actions.</div>`;
      return;
    }

    cmdkList.innerHTML = filteredItems
      .map(
        (cmd, idx) => `
        <button type="button" role="option" aria-selected="${idx === cmdkIndex}" class="cmdk-item ${idx === cmdkIndex ? 'active' : ''}" data-cmdk-idx="${idx}">
          <span class="cmdk-item-icon">${ICONS[cmd.kind] || ICONS.nav}</span>
          <span class="cmdk-item-label">${escapeHtml(cmd.label)}</span>
          <span class="cmdk-item-hint">${escapeHtml(cmd.hint)}</span>
        </button>`
      )
      .join('');

    cmdkList.querySelectorAll('[data-cmdk-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-cmdk-idx'));
        runCmdkIndex(idx);
      });
      btn.addEventListener('mouseenter', () => {
        cmdkIndex = Number(btn.getAttribute('data-cmdk-idx'));
        highlightCmdk();
      });
    });
  }

  function highlightCmdk() {
    if (!cmdkList) return;
    cmdkList.querySelectorAll('[data-cmdk-idx]').forEach((btn, idx) => {
      const active = idx === cmdkIndex;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      if (active) btn.scrollIntoView({ block: 'nearest' });
    });
  }

  function openCmdk() {
    if (!cmdkModal || !cmdkInput) return;
    cmdkOpener = document.activeElement;
    cmdkModal.classList.remove('hidden');
    cmdkInput.value = '';
    cmdkIndex = 0;
    renderCmdk();
    cmdkInput.focus();
  }

  function closeCmdk(restoreFocus = true) {
    if (!cmdkModal || cmdkModal.classList.contains('hidden')) return;
    cmdkModal.classList.add('hidden');
    if (restoreFocus && cmdkOpener && typeof cmdkOpener.focus === 'function') {
      cmdkOpener.focus();
    }
    cmdkOpener = null;
  }

  function runCmdkIndex(idx) {
    const item = filteredItems[idx];
    if (!item) return;
    closeCmdk(false);
    item.run();
  }

  cmdkTrigger?.addEventListener('click', openCmdk);
  cmdkModal?.addEventListener('click', (e) => {
    if (e.target === cmdkModal) closeCmdk(true);
  });
  cmdkInput?.addEventListener('input', () => {
    cmdkIndex = 0;
    renderCmdk();
  });
  cmdkInput?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredItems.length) {
        cmdkIndex = (cmdkIndex + 1) % filteredItems.length;
        highlightCmdk();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredItems.length) {
        cmdkIndex = (cmdkIndex - 1 + filteredItems.length) % filteredItems.length;
        highlightCmdk();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runCmdkIndex(cmdkIndex);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCmdk(true);
    }
  });

  // Global keyboard shortcuts: Ctrl/Cmd+K & Escape to close drawer / palette
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdkModal?.classList.contains('hidden')) openCmdk();
      else closeCmdk(true);
      return;
    }
    if (e.key === 'Escape') {
      if (cmdkModal && !cmdkModal.classList.contains('hidden')) {
        e.preventDefault();
        closeCmdk(true);
      } else if (sidebar?.classList.contains('drawer-open')) {
        e.preventDefault();
        setDrawerOpen(false);
      }
    }
  });

  // Public helper for mobile-bottom-nav "More" button / external listeners
  window.__lpToggleMobileDrawer = (force) => {
    const isOpen = sidebar?.classList.contains('drawer-open');
    setDrawerOpen(typeof force === 'boolean' ? force : !isOpen, moreBtn || menuBtn);
  };
}

// ==========================================
// DESIGN PASS 4: Real-Data Workspace Setup Checklist
// (Zeigarnik Effect + Goal-Gradient Progress — zero fake checkmarks)
// ==========================================

function checklistStorageKey(wsId) {
  return `lp_checklist_state:${wsId || 'local'}`;
}

function readChecklistPrefs(wsId) {
  try {
    return JSON.parse(localStorage.getItem(checklistStorageKey(wsId)) || '{}') || {};
  } catch {
    return {};
  }
}

function writeChecklistPrefs(wsId, prefs) {
  try {
    localStorage.setItem(checklistStorageKey(wsId), JSON.stringify(prefs));
  } catch {}
}

async function safeJsonCount(url, extract) {
  try {
    const r = await fetch(url, { credentials: 'include', cache: 'no-store' });
    if (!r.ok) return 0;
    const d = await r.json();
    return Number(extract(d) || 0);
  } catch {
    return 0;
  }
}

export async function refreshSetupChecklist({ store, switchTab, escapeHtml }) {
  const mount = document.getElementById('setup-checklist-mount');
  if (!mount) return;
  const wsId = store?.session?.activeWorkspace?.id || 'local';
  const prefs = readChecklistPrefs(wsId);
  if (prefs.dismissed) {
    mount.innerHTML = '';
    return;
  }

  const funnels = store?.getFunnels ? store.getFunnels() : [];
  const leads = store?.getLeads ? store.getLeads() : [];

  let hasFunnel = funnels.length > 4;
  let hasLead = leads.some((l) => !String(l.id || '').startsWith('sample-'));
  let hasPipelineOrProspect = false;
  let hasCalOrEmail = false;
  let hasWfOrSite = false;
  let hasOptionalChannel = false;

  if (store?.session) {
    const [fnCnt, ctCnt, dealsCnt, finderCnt, calCnt, domCnt, wfCnt, siteCnt, revCnt, callCnt, prodCnt] =
      await Promise.all([
        safeJsonCount('/api/funnels', (d) => (d.funnels || []).length),
        safeJsonCount('/api/contacts?limit=1', (d) => d.total ?? (d.contacts || []).length),
        safeJsonCount('/api/pipelines', (d) => (d.pipelines || []).reduce((acc, p) => acc + (p.opportunityCount || 0), 0)),
        safeJsonCount('/api/finder/jobs', (d) => (d.jobs || []).length),
        safeJsonCount('/api/calendars', (d) => (d.calendars || []).length),
        safeJsonCount('/api/email/domains', (d) => (d.domains || []).length),
        safeJsonCount('/api/workflows', (d) => (d.workflows || []).filter((w) => w.status === 'published').length),
        safeJsonCount('/api/sites', (d) => (d.sites || []).length),
        safeJsonCount('/api/reviews/overview', (d) => (d.connections || []).length),
        safeJsonCount('/api/calls/overview', (d) => (d.pools || []).length),
        safeJsonCount('/api/funnels/products', (d) => (d.products || []).length),
      ]);
    hasFunnel = hasFunnel || fnCnt > 0;
    hasLead = hasLead || ctCnt > 0;
    hasPipelineOrProspect = dealsCnt > 0 || finderCnt > 0;
    hasCalOrEmail = calCnt > 0 || domCnt > 0;
    hasWfOrSite = wfCnt > 0 || siteCnt > 0;
    hasOptionalChannel = revCnt > 0 || callCnt > 0 || prodCnt > 0;
  }

  const items = [
    { id: 'funnel', title: 'Create or customize a funnel', desc: 'Launch your first lead-capture quiz or multi-step sales funnel.', done: hasFunnel, tab: 'builder', cta: 'Open Builder' },
    { id: 'lead', title: 'Capture or import your first lead', desc: 'Submit a test lead or import contacts from CSV.', done: hasLead, tab: 'crm', cta: 'Open CRM' },
    { id: 'pipeline', title: 'Set up a pipeline deal or B2B prospect', desc: 'Run a Lead Finder search or add an opportunity.', done: hasPipelineOrProspect, tab: 'finder', cta: 'Find Leads' },
    { id: 'cal-email', title: 'Configure a booking calendar or email domain', desc: 'Add /book availability or verify SPF/DKIM/DMARC.', done: hasCalOrEmail, tab: 'calendars', cta: 'Open Calendars' },
    { id: 'wf-site', title: 'Publish a workflow automation or website page', desc: 'Automate follow-ups or publish a landing site.', done: hasWfOrSite, tab: 'workflows', cta: 'Open Workflows' },
    { id: 'optional', title: 'Optional: connect Stripe, SMS/Calls, or Reviews', desc: 'Add live provider credentials when ready to go live.', done: hasOptionalChannel, tab: 'platform', cta: 'Open Settings', optional: true },
  ];

  const doneCount = items.filter((i) => i.done).length;
  const pct = Math.round((doneCount / items.length) * 100);
  const allDone = doneCount === items.length;
  const collapsed = Boolean(prefs.collapsed);
  const esc = escapeHtml || ((s) => String(s ?? ''));

  const checkSvg =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  mount.innerHTML = `
    <div class="setup-checklist-card" id="setup-checklist-card">
      <div class="setup-checklist-head">
        <div>
          <h2 class="setup-checklist-title">
            <span>Get Started with LeadPulse</span>
            ${allDone ? '<span class="pill pill-green check-pop">All set</span>' : ''}
          </h2>
          <div class="setup-progress-meta">${doneCount} of ${items.length} complete · ${pct}%${store?.session ? '' : ' (sign in for full workspace sync)'}</div>
        </div>
        <div class="row-inline" style="gap:6px;">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-checklist-toggle" aria-expanded="${!collapsed}">${collapsed ? 'Expand' : 'Collapse'}</button>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-checklist-dismiss">${allDone ? 'Hide permanently' : 'Dismiss'}</button>
        </div>
      </div>
      <div class="setup-progress-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Workspace setup progress">
        <div class="setup-progress-fill${allDone ? ' is-complete' : ''}" style="width:${pct}%;"></div>
      </div>
      ${
        collapsed
          ? ''
          : `<div class="setup-checklist-items">
              ${items
                .map(
                  (it) => `
                  <div class="setup-item${it.done ? ' is-done' : ''}">
                    <span class="setup-check-circle" aria-hidden="true">${it.done ? checkSvg : ''}</span>
                    <div class="setup-item-copy">
                      <div class="setup-item-title">${esc(it.title)}${it.optional ? ' <span class="pill pill-slate">Optional</span>' : ''}</div>
                      <div class="setup-item-desc">${esc(it.desc)}</div>
                    </div>
                    ${it.done ? '<span class="pill pill-green">Done</span>' : `<button type="button" class="btn btn-secondary btn-sm" data-setup-tab="${esc(it.tab)}">${esc(it.cta)}</button>`}
                  </div>`
                )
                .join('')}
            </div>`
      }
    </div>`;

  mount.querySelector('#btn-checklist-toggle')?.addEventListener('click', () => {
    writeChecklistPrefs(wsId, { ...prefs, collapsed: !collapsed });
    void refreshSetupChecklist({ store, switchTab, escapeHtml });
  });
  mount.querySelector('#btn-checklist-dismiss')?.addEventListener('click', () => {
    writeChecklistPrefs(wsId, { ...prefs, dismissed: true });
    mount.innerHTML = '';
  });
  mount.querySelectorAll('[data-setup-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-setup-tab')));
  });
}
