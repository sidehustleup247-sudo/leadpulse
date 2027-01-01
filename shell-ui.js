// Design Pass 1: App Shell Controller (Grouped Sidebar, Collapse Rail, Mobile Drawer, Command Palette)
// Zero external dependencies; preserves all existing element IDs and module contracts.

const SIDEBAR_STORAGE_KEY = 'lp_sidebar_collapsed';
const MORE_TOOLS_STORAGE_KEY = 'lp_more_tools_open';
const THEME_STORAGE_KEY = 'lp_theme_mode';

function workspaceInitials(name) {
  const words = String(name || 'LeadPulse')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] || 'LP').slice(0, 2).toUpperCase();
}

function resolveTheme(mode) {
  return mode === 'dark' ? 'dark' : 'light';
}

function applyThemeMode(mode) {
  const safeMode = mode === 'dark' ? 'dark' : 'light';
  const resolved = resolveTheme(safeMode);
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.setAttribute('data-theme-mode', safeMode);
  document.documentElement.classList.toggle('dark', resolved === 'dark');
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', resolved === 'dark' ? '#121110' : '#B45023');
  const cycleBtn = document.getElementById('btn-theme-cycle');
  if (cycleBtn) {
    cycleBtn.title = resolved === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    cycleBtn.setAttribute('aria-label', cycleBtn.title);
  }
  try {
    localStorage.setItem(THEME_STORAGE_KEY, safeMode);
    localStorage.setItem('leadpulse-theme', safeMode);
  } catch {}
  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    const active = btn.getAttribute('data-theme-choice') === safeMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  window.dispatchEvent(new Event('leadpulse-theme-change'));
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
  home: { group: '', title: 'Welcome to LeadPulse', subtitle: '· Everything you need to capture and close leads', navTab: 'home', subnav: null },
  crm: { group: 'Leads & CRM', title: 'Contacts', navTab: 'crm', subnav: 'crm' },
  finder: { group: 'Leads & CRM', title: 'B2B Lead Finder', navTab: 'crm', subnav: 'crm' },
  builder: { group: 'Funnels & Sites', title: 'Funnel Builder', navTab: 'builder', subnav: 'funnels' },
  live: { group: 'Funnels & Sites', title: 'Live Preview', navTab: 'builder', subnav: 'funnels' },
  sites: { group: 'Funnels & Sites', title: 'Websites & Blog', navTab: 'builder', subnav: 'funnels' },
  'social-planner': { group: 'Funnels & Sites', title: 'Social Planner', navTab: 'builder', subnav: 'funnels' },
  affiliates: { group: 'Funnels & Sites', title: 'Affiliates', navTab: 'builder', subnav: 'funnels' },
  store: { group: 'Funnels & Sites', title: 'Store', navTab: 'builder', subnav: 'funnels' },
  inbox: { group: 'Inbox', title: 'Messages', navTab: 'inbox', subnav: 'inbox' },
  email: { group: 'Inbox', title: 'Email Marketing', navTab: 'inbox', subnav: 'inbox' },
  calls: { group: 'Inbox', title: 'Calls & Tracking', navTab: 'inbox', subnav: 'inbox' },
  reviews: { group: 'Inbox', title: 'Reviews & Reputation', navTab: 'inbox', subnav: 'inbox' },
  ai: { group: 'Inbox', title: 'AI Agent', navTab: 'inbox', subnav: 'inbox' },
  calendars: { group: 'Workspace', title: 'Calendar', navTab: 'calendars', subnav: null },
  workflows: { group: 'Workspace', title: 'Automations', navTab: 'workflows', subnav: null },
  analytics: { group: 'More Tools', title: 'Analytics & Reports', navTab: 'analytics', subnav: null },
  docs: { group: 'More Tools', title: 'Docs & Invoices', navTab: 'docs', subnav: null },
  courses: { group: 'Courses & Community', title: 'Courses', navTab: 'courses', subnav: 'learn' },
  communities: { group: 'Courses & Community', title: 'Communities', navTab: 'courses', subnav: 'learn' },
  webinars: { group: 'Courses & Community', title: 'Webinars', navTab: 'courses', subnav: 'learn' },
  helpdesk: { group: 'More Tools', title: 'Helpdesk', navTab: 'helpdesk', subnav: null },
  kb: { group: 'More Tools', title: 'Help Center', navTab: 'kb', subnav: null },
  platform: { group: 'Settings', title: 'Platform & Settings', navTab: 'platform', subnav: null },
};

// Show legacy #stats-row only on Analytics so Home and operational views stay calm and uncluttered.
export const STATS_VISIBLE_TABS = new Set(['analytics']);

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

export function syncGroupSubnavActive(tabName, crmSubTab = null) {
  const activeCrm = crmSubTab || document.querySelector('.crm-subtab.active')?.getAttribute('data-crm-tab') || 'contacts';
  document.querySelectorAll('.group-subnav-btn').forEach((btn) => {
    const tgt = btn.getAttribute('data-group-target');
    const cSub = btn.getAttribute('data-group-crm-tab');
    const isAct = cSub ? tabName === 'crm' && activeCrm === cSub : tgt === tabName;
    btn.classList.toggle('active', isAct);
    if (isAct) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
}

export function syncShellChrome(tabName) {
  const meta = VIEW_META[tabName] || { group: 'Workspace', title: 'LeadPulse', navTab: tabName, subnav: null };
  const isHome = tabName === 'home';
  const grpEl = document.getElementById('topbar-group');
  const sepEl = document.getElementById('topbar-sep');
  const titleEl = document.getElementById('topbar-title');
  const subEl = document.getElementById('topbar-subtitle');
  const homeActions = document.getElementById('topbar-home-actions');
  const authTrigger = document.getElementById('btn-open-auth-modal');

  if (grpEl) {
    grpEl.textContent = meta.group || '';
    grpEl.classList.toggle('hidden', !meta.group || isHome);
  }
  if (sepEl) sepEl.classList.toggle('hidden', !meta.group || isHome);
  if (titleEl) {
    if (tabName === 'crm') {
      const sub = document.querySelector('.crm-subtab.active')?.getAttribute('data-crm-tab') || 'contacts';
      const labels = { contacts: 'Contacts', pipeline: 'Pipeline Kanban', companies: 'Companies', settings: 'Settings' };
      titleEl.textContent = labels[sub] || 'Contacts';
    } else {
      titleEl.textContent = meta.title;
    }
  }
  if (subEl) {
    subEl.textContent = meta.subtitle || '';
    subEl.classList.toggle('hidden', !meta.subtitle);
  }
  if (homeActions) homeActions.classList.toggle('hidden', !isHome);
  if (authTrigger) authTrigger.classList.toggle('hidden', isHome);

  // Contextual global KPI cards (#stats-row)
  document.getElementById('stats-row')?.classList.toggle('hidden', !STATS_VISIBLE_TABS.has(tabName));

  // Shared group sub-navigation bars
  document.querySelectorAll('.group-subnav').forEach((nav) => {
    const id = nav.id.replace('group-subnav-', '');
    nav.classList.toggle('hidden', meta.subnav !== id);
  });
  syncGroupSubnavActive(tabName);

  // Auto-expand "More Tools" accordion whenever user navigates inside it
  if (meta.group === 'More Tools') {
    const moreToggle = document.getElementById('btn-more-tools-toggle');
    const morePanel = document.getElementById('more-tools-panel');
    if (moreToggle && morePanel && morePanel.classList.contains('hidden')) {
      moreToggle.setAttribute('aria-expanded', 'true');
      morePanel.classList.remove('hidden');
      try { localStorage.setItem(MORE_TOOLS_STORAGE_KEY, '1'); } catch {}
    }
  }

  // Sidebar active + aria-current="page" (maps grouped sub-pages to parent row)
  const navTab = meta.navTab || tabName;
  document.querySelectorAll('.sidebar-item[data-tab], .sidebar-footer-icon-btn[data-tab]').forEach((btn) => {
    const isActive = btn.dataset.tab === navTab;
    btn.classList.toggle('active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  // Mobile bottom nav active sync
  const mobMatch = navTab === 'finder' ? 'crm' : navTab;
  document.querySelectorAll('#mobile-bottom-nav [data-mob-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-mob-tab') === mobMatch);
  });
}

export function syncSidebarAuthMirror(session) {
  const dot = document.getElementById('sidebar-ws-dot');
  const initialsEl = document.getElementById('sidebar-ws-initials');
  const label = document.getElementById('sidebar-ws-label');
  const subText = document.querySelector('#sidebar-ws-sub span');
  const chevron = document.querySelector('#sidebar-ws-sub svg');
  if (!label) return;
  if (!session) {
    dot?.classList.remove('online');
    if (initialsEl) initialsEl.textContent = 'LP';
    label.textContent = 'Sign in';
    if (subText) subText.textContent = 'Sign in to sync';
    chevron?.classList.add('hidden');
    return;
  }
  const wsName = session.activeWorkspace?.name || 'Workspace';
  dot?.classList.add('online');
  if (initialsEl) initialsEl.textContent = workspaceInitials(wsName);
  label.textContent = wsName;
  if (subText) subText.textContent = 'Switch workspace';
  chevron?.classList.remove('hidden');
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

  // 1a. Collapsible "More Tools" accordion (persisted in localStorage)
  const moreToggle = document.getElementById('btn-more-tools-toggle');
  const morePanel = document.getElementById('more-tools-panel');
  function applyMoreOpen(open) {
    if (!moreToggle || !morePanel) return;
    moreToggle.setAttribute('aria-expanded', String(open));
    morePanel.classList.toggle('hidden', !open);
    try {
      localStorage.setItem(MORE_TOOLS_STORAGE_KEY, open ? '1' : '0');
    } catch {}
  }
  try {
    const storedMore = localStorage.getItem(MORE_TOOLS_STORAGE_KEY);
    if (storedMore === '0' || storedMore === '1') {
      applyMoreOpen(storedMore === '1');
    } else {
      // Collapse "More Tools" by default for first-time visitors (6 calm everyday items instead of 11)
      applyMoreOpen(false);
    }
  } catch {
    applyMoreOpen(false);
  }
  moreToggle?.addEventListener('click', () => {
    const isOpen = moreToggle.getAttribute('aria-expanded') === 'true';
    applyMoreOpen(!isOpen);
  });

  // 1b. Light / Dark Theme Switcher
  let currentThemeMode = 'light';
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY) || localStorage.getItem('leadpulse-theme');
    if (savedTheme === 'light' || savedTheme === 'dark') currentThemeMode = savedTheme;
  } catch {}
  applyThemeMode(currentThemeMode);

  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentThemeMode = btn.getAttribute('data-theme-choice') === 'dark' ? 'dark' : 'light';
      applyThemeMode(currentThemeMode);
    });
  });

  document.getElementById('btn-theme-cycle')?.addEventListener('click', () => {
    currentThemeMode = currentThemeMode === 'dark' ? 'light' : 'dark';
    applyThemeMode(currentThemeMode);
  });

  // 1c. Shared contextual group sub-navigation bars
  document.querySelectorAll('.group-subnav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-group-target');
      const crmSub = btn.getAttribute('data-group-crm-tab');
      if (target === 'crm' && crmSub) {
        switchTab('crm');
        document.querySelector(`.crm-subtab[data-crm-tab="${crmSub}"]`)?.click();
        syncGroupSubnavActive('crm', crmSub);
        const titleEl = document.getElementById('topbar-title');
        const labels = { contacts: 'Contacts', pipeline: 'Pipeline Kanban', companies: 'Companies', settings: 'Settings' };
        if (titleEl) titleEl.textContent = labels[crmSub] || 'Contacts';
      } else if (target) {
        switchTab(target);
      }
    });
  });

  // Keep shared strip synced if something clicks an inner .crm-subtab directly
  document.querySelectorAll('.crm-subtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sub = btn.getAttribute('data-crm-tab');
      if (sub) {
        syncGroupSubnavActive('crm', sub);
        const titleEl = document.getElementById('topbar-title');
        const labels = { contacts: 'Contacts', pipeline: 'Pipeline Kanban', companies: 'Companies', settings: 'Settings' };
        if (titleEl && !document.getElementById('view-crm')?.classList.contains('hidden')) {
          titleEl.textContent = labels[sub] || 'Contacts';
        }
      }
    });
  });

  // 1d. Home Topbar Quick Actions & Action Cards
  document.getElementById('btn-home-find-leads')?.addEventListener('click', () => switchTab('finder'));
  document.getElementById('btn-home-new-funnel')?.addEventListener('click', () => {
    switchTab('builder');
    setTimeout(() => document.getElementById('quick-category-input')?.focus(), 60);
  });
  document.querySelectorAll('[data-home-go]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-home-go');
      const crmSub = btn.getAttribute('data-home-crm-tab');
      if (target === 'crm' && crmSub) {
        switchTab('crm');
        document.querySelector(`.crm-subtab[data-crm-tab="${crmSub}"]`)?.click();
        syncGroupSubnavActive('crm', crmSub);
      } else if (target) {
        switchTab(target);
      }
    });
  });

  // 1e. Funnel Builder 5-tab editor + Desktop/Mobile preview stage toggle
  document.querySelectorAll('.builder-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-builder-tab');
      document.querySelectorAll('.builder-tab-btn').forEach((b) => {
        const act = b === btn;
        b.classList.toggle('active', act);
        b.setAttribute('aria-selected', String(act));
      });
      document.querySelectorAll('.builder-tab-pane').forEach((p) => {
        p.classList.toggle('hidden', p.getAttribute('data-builder-pane') !== tab);
      });
    });
  });

  document.querySelectorAll('[data-builder-vp]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const vp = btn.getAttribute('data-builder-vp');
      const viewport = document.getElementById('builder-preview-viewport');
      document.querySelectorAll('[data-builder-vp]').forEach((b) => {
        const act = b === btn;
        b.classList.toggle('active', act);
        b.setAttribute('aria-pressed', String(act));
      });
      if (viewport) {
        viewport.classList.toggle('is-mobile', vp === 'mobile');
        viewport.classList.toggle('is-desktop', vp !== 'mobile');
      }
    });
  });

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
  const cmdkMobileTrigger = document.getElementById('btn-open-cmdk-mobile');
  const homeViewAllBtn = document.getElementById('btn-home-view-all');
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
      id: 'act-ai-agent',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open AI Conversation Agent',
      hint: 'Action',
      keywords: 'ai agent bot employee rag openai gemini anthropic suggest auto reply',
      run: () => switchTab('ai'),
    },
    {
      id: 'act-social-planner',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Social Planner & Scheduler',
      hint: 'Action',
      keywords: 'social media planner calendar scheduler facebook instagram linkedin twitter x youtube tiktok',
      run: () => switchTab('social-planner'),
    },
    {
      id: 'act-affiliates',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Affiliate & Referral Manager',
      hint: 'Action',
      keywords: 'affiliate referral partner commissions payouts tier csv',
      run: () => switchTab('affiliates'),
    },
    {
      id: 'act-store',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open E-Commerce Storefront',
      hint: 'Action',
      keywords: 'store ecommerce shop products variants cart shipping orders fulfillment packing slip',
      run: () => switchTab('store'),
    },
    {
      id: 'act-webinars',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Live & Evergreen Webinars',
      hint: 'Action',
      keywords: 'webinar live evergreen replay qa chat offers livekit daily mux',
      run: () => switchTab('webinars'),
    },
    {
      id: 'act-helpdesk',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Helpdesk & Support Tickets',
      hint: 'Action',
      keywords: 'helpdesk support ticket sla breach csat inbox',
      run: () => switchTab('helpdesk'),
    },
    {
      id: 'act-kb',
      kind: 'action',
      group: 'Quick Action',
      label: 'Open Knowledge Base (Help Center)',
      hint: 'Action',
      keywords: 'knowledge base help center docs articles faq ai index',
      run: () => switchTab('kb'),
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
  cmdkMobileTrigger?.addEventListener('click', openCmdk);
  homeViewAllBtn?.addEventListener('click', openCmdk);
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

export async function refreshHomeView({ store, switchTab, escapeHtml }) {
  const esc = escapeHtml || ((s) => String(s ?? ''));
  const wsId = store?.session?.activeWorkspace?.id || 'local';
  const funnels = store?.getFunnels ? store.getFunnels() : [];
  const leads = store?.getLeads ? store.getLeads() : [];
  const realLeads = leads.filter((l) => !String(l.id || '').startsWith('sample-'));

  let totalLeads = leads.length;
  let openDeals = 0;
  let unreadReplies = Number(document.getElementById('inbox-unread-badge')?.textContent || 0);
  let activeFunnels = funnels.length;
  let hasFunnelOrProspect = funnels.length > 4 || realLeads.length > 0;
  let hasFollowUps = false;
  let recentItems = realLeads.slice(0, 4).map((l) => ({
    title: l.name || l.company || 'New lead',
    meta: `${l.source || 'Lead'} · ${l.category || 'General'}`,
    badge: l.status || 'New',
  }));

  if (store?.session) {
    const [fnCnt, ctCnt, dealsCnt, finderCnt, calCnt, domCnt, wfCnt, convRes] = await Promise.all([
      safeJsonCount('/api/funnels', (d) => (d.funnels || []).length),
      safeJsonCount('/api/contacts?limit=1', (d) => d.total ?? (d.contacts || []).length),
      safeJsonCount('/api/pipelines', (d) => (d.pipelines || []).reduce((acc, p) => acc + (p.opportunityCount || 0), 0)),
      safeJsonCount('/api/finder/jobs', (d) => (d.jobs || []).length),
      safeJsonCount('/api/calendars', (d) => (d.calendars || []).length),
      safeJsonCount('/api/email/domains', (d) => (d.domains || []).length),
      safeJsonCount('/api/workflows', (d) => (d.workflows || []).filter((w) => w.status === 'published').length),
      fetch('/api/inbox/conversations?filter=all', { credentials: 'include', cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    if (ctCnt > 0) totalLeads = ctCnt;
    openDeals = dealsCnt;
    if (fnCnt > 0) activeFunnels = Math.max(activeFunnels, fnCnt);
    if (convRes && Array.isArray(convRes.conversations)) {
      unreadReplies = convRes.conversations.reduce((acc, c) => acc + (c.unreadCount || 0), 0);
      const badge = document.getElementById('inbox-unread-badge');
      if (badge) {
        badge.textContent = String(unreadReplies);
        badge.classList.toggle('is-zero', unreadReplies <= 0);
      }
      if (recentItems.length === 0 && convRes.conversations.length > 0) {
        recentItems = convRes.conversations.slice(0, 4).map((c) => ({
          title: c.contact?.fullName || c.subject || 'Visitor message',
          meta: c.lastMessagePreview || c.channel || 'Inbox',
          badge: c.unreadCount > 0 ? `${c.unreadCount} unread` : c.channel || 'Chat',
        }));
      }
    }
    hasFunnelOrProspect = hasFunnelOrProspect || fnCnt > 0 || finderCnt > 0 || ctCnt > 0;
    hasFollowUps = calCnt > 0 || domCnt > 0 || wfCnt > 0;
  }

  // Update At-a-glance 2x2 cards with live stat pulse & honest zero-state copy
  const setStat = (valEl, hintEl, nextVal, positiveHint, zeroHint) => {
    if (valEl) {
      if (window.__lpFeedback?.pulseStatValue) window.__lpFeedback.pulseStatValue(valEl, nextVal);
      else valEl.textContent = String(nextVal);
    }
    if (hintEl) hintEl.textContent = nextVal > 0 ? positiveHint : zeroHint;
  };
  setStat(document.getElementById('home-stat-leads'), document.getElementById('home-stat-leads-hint'), totalLeads, 'Saved in CRM', 'No leads yet');
  setStat(document.getElementById('home-stat-deals'), document.getElementById('home-stat-deals-hint'), openDeals, 'In pipeline', 'No open deals yet');
  setStat(document.getElementById('home-stat-unread'), document.getElementById('home-stat-unread-hint'), unreadReplies, 'Waiting in Inbox', 'All caught up');
  setStat(document.getElementById('home-stat-funnels'), document.getElementById('home-stat-funnels-hint'), activeFunnels, activeFunnels === 1 ? 'Draft ready' : 'Ready to share', 'None published yet');

  // Update Recent Activity feed
  const feedEl = document.getElementById('home-recent-activity');
  if (feedEl) {
    if (recentItems.length === 0) {
      feedEl.innerHTML = `<div class="home-activity-empty">
        <strong>Your recent activity will appear here</strong>
        <span>As soon as a lead fills out a form, replies to a text, or books a call, you'll see it live in this feed.</span>
      </div>`;
    } else {
      feedEl.innerHTML = `<div class="home-activity-list">${recentItems
        .map(
          (item) => `<div class="home-activity-row">
            <div class="home-activity-copy">
              <strong>${esc(item.title)}</strong>
              <span>${esc(item.meta)}</span>
            </div>
            <span class="pill pill-slate">${esc(item.badge)}</span>
          </div>`
        )
        .join('')}</div>`;
    }
  }

  // Render 3-Step Quick Start Card (real data — zero fake checkmarks)
  const mount = document.getElementById('home-quickstart-mount');
  if (!mount) return;
  const prefs = readChecklistPrefs(wsId);
  if (prefs.homeDismissed) {
    mount.innerHTML = '';
    return;
  }

  const steps = [
    {
      num: 1,
      title: 'Workspace ready',
      desc: store?.session ? 'Your account, branding, and CRM pipeline are live.' : 'Sign in to sync your account, branding, and CRM.',
      done: Boolean(store?.session),
      ctaLabel: 'Sign in →',
      onClick: () => document.getElementById('btn-open-auth-modal')?.click(),
    },
    {
      num: 2,
      title: 'Launch a funnel or find leads',
      desc: 'Pick a ready-made template or search real local businesses in seconds.',
      done: hasFunnelOrProspect,
      ctaLabel: 'Open Funnels & Sites →',
      onClick: () => switchTab('builder'),
    },
    {
      num: 3,
      title: 'Turn on follow-ups',
      desc: 'Connect your email, SMS, or booking calendar so no lead slips away.',
      done: hasFollowUps,
      ctaLabel: 'Open Inbox & Settings →',
      onClick: () => switchTab('inbox'),
    },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  const nextIdx = steps.findIndex((s) => !s.done);
  const pct = Math.round((doneCount / steps.length) * 100);
  const checkSvg =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  mount.innerHTML = `
    <div class="card home-qs-card" id="home-quickstart-card">
      <div class="home-qs-head">
        <div>
          <h2>Get your first lead in 3 simple steps</h2>
          <p>You can hide this checklist anytime once you're set up.</p>
        </div>
        <div class="home-qs-progress">
          <span class="home-qs-count">${doneCount} of 3 done</span>
          <div class="home-qs-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Quick start progress">
            <div class="home-qs-fill${doneCount === 3 ? ' is-complete' : ''}" style="width:${pct}%;"></div>
          </div>
          ${doneCount === 3 ? '<button type="button" class="btn btn-ghost btn-sm" id="btn-home-qs-hide">Hide</button>' : ''}
        </div>
      </div>
      <div class="home-qs-grid">
        ${steps
          .map(
            (s, idx) => `
          <div class="home-qs-step${s.done ? ' is-done' : ''}${idx === nextIdx ? ' is-next' : ''}">
            <div class="home-qs-step-top">
              <span class="home-qs-num" aria-hidden="true">${s.done ? checkSvg : s.num}</span>
              <strong>${esc(s.title)}</strong>
            </div>
            <p>${esc(s.desc)}</p>
            ${
              s.done
                ? '<span class="home-qs-done-label">Completed</span>'
                : `<button type="button" class="home-qs-link" data-qs-step="${idx}">${esc(s.ctaLabel)}</button>`
            }
          </div>`
          )
          .join('')}
      </div>
    </div>`;

  mount.querySelector('#btn-home-qs-hide')?.addEventListener('click', () => {
    writeChecklistPrefs(wsId, { ...prefs, homeDismissed: true });
    mount.innerHTML = '';
    if (doneCount === 3 && window.__lpPeak) {
      window.__lpPeak({
        title: 'Your workspace is ready to grow',
        summary: 'You completed all 3 quick-start milestones.',
        steps: ['Share your first funnel or start a Lead Finder search', 'Watch incoming leads appear live in your Inbox', 'Track conversions and revenue in Analytics'],
        trustNote: 'You can re-open any tool anytime with Ctrl+K.',
        primaryLabel: 'Explore Analytics',
        onPrimary: () => switchTab('analytics'),
        secondaryLabel: 'Stay on Home',
      });
    }
  });
  mount.querySelectorAll('[data-qs-step]').forEach((btn) => {
    btn.addEventListener('click', () => steps[Number(btn.getAttribute('data-qs-step'))]?.onClick());
  });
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
