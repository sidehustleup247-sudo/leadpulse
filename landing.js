(() => {
  'use strict';

  const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const THEME_KEY = 'lp_theme_mode';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const fmtUsd = (n) => '$' + Math.round(n).toLocaleString('en-US');

  // --- Theme toggle (syncs with theme-init.js, /login, and app workspace) ---
  function applyTheme(mode) {
    document.documentElement.setAttribute('data-theme', mode);
    document.documentElement.setAttribute('data-theme-mode', mode);
    document.documentElement.classList.toggle('dark', mode === 'dark');
    const meta = $('#lpw-theme-meta');
    if (meta) meta.setAttribute('content', mode === 'dark' ? '#0E0D0C' : '#F4F3F0');
    const btn = $('#lpw-theme-btn');
    if (btn) btn.setAttribute('aria-label', mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    try { localStorage.setItem(THEME_KEY, mode); } catch {}
  }

  $('#lpw-theme-btn')?.addEventListener('click', () => {
    const curr = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    applyTheme(curr === 'dark' ? 'light' : 'dark');
  });

  // --- Sticky header hairline + gentle scroll-linked workbench settle ---
  const nav = $('#lpw-nav');
  const wb = $('#lpw-workbench');
  let scrollRaf = false;

  function onScrollFrame() {
    scrollRaf = false;
    const y = window.scrollY || 0;
    nav?.classList.toggle('is-scrolled', y > 8);
    if (wb && !REDUCED_MOTION) {
      const progress = Math.max(0, Math.min(1, y / 650));
      const rx = (1 - progress) * 2.0;
      const ty = (1 - progress) * 10;
      wb.style.setProperty('--wb-rx', `${rx.toFixed(2)}deg`);
      wb.style.setProperty('--wb-ty', `${ty.toFixed(1)}px`);
    }
  }
  window.addEventListener('scroll', () => {
    if (!scrollRaf) { scrollRaf = true; window.requestAnimationFrame(onScrollFrame); }
  }, { passive: true });
  onScrollFrame();

  // --- Hero Sculpted Revenue Snapshot (interactive period switch) ---
  const HV_DATA = {
    month: {
      total: '$48,900',
      delta: '4 deals closed',
      bars: [
        { lbl: 'M', pct: 38 },
        { lbl: 'T', pct: 52 },
        { lbl: 'W', pct: 46 },
        { lbl: 'T', pct: 74 },
        { lbl: 'F', pct: 92, peak: true },
        { lbl: 'S', pct: 34 },
        { lbl: 'S', pct: 28 },
      ],
      rows: [
        { title: 'Harbor Dental Group', sub: 'Proposal signed · SHA-256 verified', val: '$4,200', sage: false },
        { title: 'Solstice Roofing', sub: 'Discovery call booked · Thu 2:00 PM', val: 'Scheduled', sage: false },
        { title: 'Crestline HVAC', sub: 'Invoice paid · Stripe', val: '$18,400', sage: true },
      ],
    },
    quarter: {
      total: '$136,400',
      delta: '11 deals closed',
      bars: [
        { lbl: 'W1', pct: 44 },
        { lbl: 'W2', pct: 62 },
        { lbl: 'W3', pct: 58 },
        { lbl: 'W4', pct: 80 },
        { lbl: 'W5', pct: 72 },
        { lbl: 'W6', pct: 96, peak: true },
        { lbl: 'W7', pct: 68 },
      ],
      rows: [
        { title: 'Beacon Legal LLP', sub: 'Retainer invoice paid · Stripe', val: '$14,500', sage: true },
        { title: 'Alder Med Spa', sub: 'Signed & attributed · Linear', val: '$14,000', sage: true },
        { title: 'Northgate Physio', sub: 'AI reply booked follow-up', val: 'Active', sage: false },
      ],
    },
  };

  function renderHeroVisual(period) {
    const d = HV_DATA[period] || HV_DATA.month;
    const total = $('#lpw-hv-total');
    const delta = $('#lpw-hv-delta');
    const chart = $('#lpw-hv-chart');
    const list = $('#lpw-hv-list');
    if (total) total.textContent = d.total;
    if (delta) delta.textContent = d.delta;
    if (chart) {
      chart.innerHTML = d.bars.map((b) => `
        <div class="lpw-hv-bar-wrap">
          <div class="lpw-hv-bar${b.peak ? ' is-peak' : ''}" style="height:${b.pct}%;"></div>
          <span class="lpw-hv-bar-lbl">${b.lbl}</span>
        </div>
      `).join('');
    }
    if (list) {
      list.innerHTML = d.rows.map((r) => `
        <div class="lpw-hv-row">
          <div><strong>${r.title}</strong><span>${r.sub}</span></div>
          <b class="${r.sage ? 'is-sage' : ''}">${r.val}</b>
        </div>
      `).join('');
    }
  }
  $$('[data-hv-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-hv-period');
      $$('[data-hv-period]').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderHeroVisual(p);
    });
  });
  renderHeroVisual('month');

  // --- Workbench Tab Switching (top bar + sidebar stay in sync) ---
  function activateWbTab(tabId) {
    $$('[data-wb-tab]').forEach((btn) => {
      const active = btn.getAttribute('data-wb-tab') === tabId;
      btn.classList.toggle('is-active', active);
      if (btn.getAttribute('role') === 'tab') btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('[data-wb-panel]').forEach((panel) => {
      const active = panel.getAttribute('data-wb-panel') === tabId;
      panel.hidden = !active;
      panel.classList.toggle('is-active', active);
    });
  }
  $$('[data-wb-tab]').forEach((btn) => {
    btn.addEventListener('click', () => activateWbTab(btn.getAttribute('data-wb-tab')));
  });

  // Jump links (hero directory + 12-module strip) scroll to #product and switch to that exact tab
  $$('[data-jump-wb]').forEach((el) => {
    el.addEventListener('click', (e) => {
      const targetTab = el.getAttribute('data-jump-wb');
      if (!targetTab) return;
      e.preventDefault();
      activateWbTab(targetTab);
      document.getElementById('product')?.scrollIntoView({ behavior: REDUCED_MOTION ? 'instant' : 'smooth' });
    });
  });

  // --- 1. Interactive CRM Pipeline ---
  const STAGES = [
    { id: 'new', label: 'New' },
    { id: 'qualified', label: 'Qualified' },
    { id: 'proposal', label: 'Proposal' },
    { id: 'won', label: 'Won' },
  ];
  const INITIAL_DEALS = [
    { id: 'd1', name: 'Harbor Dental Group', contact: 'Maya Patel', value: 4200, stage: 'new' },
    { id: 'd2', name: 'Solstice Roofing', contact: 'Daniel Kim', value: 8600, stage: 'qualified' },
    { id: 'd3', name: 'Northgate Physio', contact: 'Priya Nair', value: 5800, stage: 'qualified' },
    { id: 'd4', name: 'Beacon Legal LLP', contact: 'Hannah Ortiz', value: 14500, stage: 'proposal' },
    { id: 'd5', name: 'Crestline HVAC', contact: 'Omar Hassan', value: 18400, stage: 'won' },
    { id: 'd6', name: 'Alder Med Spa', contact: 'Rachel Lin', value: 14000, stage: 'won' },
  ];
  let deals = INITIAL_DEALS.map((d) => ({ ...d }));

  function renderPipeline() {
    const root = $('#lpw-kanban');
    if (!root) return;
    root.innerHTML = '';
    for (const st of STAGES) {
      const items = deals.filter((d) => d.stage === st.id);
      const col = document.createElement('div');
      col.className = 'lpw-col';
      const head = document.createElement('div');
      head.className = 'lpw-col-head';
      head.innerHTML = `<span>${st.label}</span><em>${items.length}</em>`;
      col.appendChild(head);

      for (const d of items) {
        const nextIdx = STAGES.findIndex((s) => s.id === d.stage) + 1;
        const nextStage = STAGES[nextIdx];
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'lpw-deal' + (d.stage === 'won' ? ' is-won' : '');
        card.innerHTML = `
          <strong>${d.name}</strong>
          <span class="lpw-deal-meta"><span>${d.contact}</span><b>${fmtUsd(d.value)}</b></span>
          ${nextStage ? `<span class="lpw-deal-hint">Move to ${nextStage.label} →</span>` : '<span class="lpw-deal-hint" style="color:var(--success-text);">Closed won</span>'}
        `;
        card.addEventListener('click', () => {
          if (!nextStage) return;
          d.stage = nextStage.id;
          renderPipeline();
        });
        col.appendChild(card);
      }
      root.appendChild(col);
    }
    const won = deals.filter((d) => d.stage === 'won').reduce((sum, d) => sum + d.value, 0);
    const totalEl = $('#lpw-wb-won-total');
    if (totalEl) totalEl.textContent = fmtUsd(won);
  }
  $('#lpw-reset-pipeline')?.addEventListener('click', () => {
    deals = INITIAL_DEALS.map((d) => ({ ...d }));
    renderPipeline();
  });
  renderPipeline();

  // --- 2. Interactive Unified Inbox & AI Draft ---
  const THREADS = [
    {
      id: 't1', name: 'Maya Patel', channel: 'WhatsApp', time: '2m ago',
      messages: [
        { out: false, text: 'Hi — can we book a quick call Thursday afternoon to walk through pricing?' },
      ],
      aiDraft: 'Hi Maya, Thursday works well. I have 2:00 PM or 4:15 PM open — which fits your schedule better?',
    },
    {
      id: 't2', name: 'Daniel Kim', channel: 'SMS', time: '14m ago',
      messages: [
        { out: false, text: 'Got the proposal link. Does it include the automated missed-call text-back?' },
      ],
      aiDraft: 'Yes, missed-call text-back is included right out of the box with no extra plugin needed. Happy to activate it once you sign.',
    },
    {
      id: 't3', name: 'Priya Nair', channel: 'Instagram DM', time: '41m ago',
      messages: [
        { out: false, text: 'Commented "GUIDE" on your reel — can you send over the local SEO checklist?' },
        { out: true, text: 'Sent you the checklist link right here. Want to review your clinic listing together?' },
      ],
      aiDraft: 'No rush at all — whenever you have five minutes, let me know your clinic city and I will prepare a quick snapshot.',
    },
  ];
  let activeThreadId = 't1';
  let aiPaused = false;
  let draftTimer = null;

  function renderInbox() {
    const listEl = $('#lpw-thread-list');
    const headEl = $('#lpw-thread-head');
    const msgEl = $('#lpw-messages');
    if (!listEl || !headEl || !msgEl) return;
    listEl.innerHTML = '';
    for (const t of THREADS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lpw-thread-btn' + (t.id === activeThreadId ? ' is-active' : '');
      const last = t.messages[t.messages.length - 1];
      btn.innerHTML = `<strong>${t.name}</strong><span>${t.channel} · ${t.time}</span><small>${last ? last.text : ''}</small>`;
      btn.addEventListener('click', () => {
        activeThreadId = t.id;
        $('#lpw-reply-input').value = '';
        renderInbox();
      });
      listEl.appendChild(btn);
    }
    const curr = THREADS.find((t) => t.id === activeThreadId) || THREADS[0];
    headEl.innerHTML = `<strong>${curr.name}</strong><span>${curr.channel} · ${aiPaused ? 'Human takeover' : 'AI assist ready'}</span>`;
    msgEl.innerHTML = '';
    for (const m of curr.messages) {
      const bubble = document.createElement('div');
      bubble.className = 'lpw-msg ' + (m.out ? 'is-out' : 'is-in');
      bubble.textContent = m.text;
      msgEl.appendChild(bubble);
    }
    msgEl.scrollTop = msgEl.scrollHeight;
  }

  $('#lpw-ai-pause-btn')?.addEventListener('click', (e) => {
    aiPaused = !aiPaused;
    e.currentTarget.textContent = aiPaused ? 'AI paused' : 'AI active';
    e.currentTarget.setAttribute('aria-pressed', aiPaused ? 'true' : 'false');
    renderInbox();
  });

  $('#lpw-draft-ai-btn')?.addEventListener('click', () => {
    const input = $('#lpw-reply-input');
    const curr = THREADS.find((t) => t.id === activeThreadId) || THREADS[0];
    if (!input) return;
    window.clearInterval(draftTimer);
    if (REDUCED_MOTION) { input.value = curr.aiDraft; return; }
    let i = 0;
    input.value = '';
    draftTimer = window.setInterval(() => {
      i += 4;
      input.value = curr.aiDraft.slice(0, i);
      if (i >= curr.aiDraft.length) window.clearInterval(draftTimer);
    }, 18);
  });

  $('#lpw-send-reply-btn')?.addEventListener('click', () => {
    const input = $('#lpw-reply-input');
    const txt = (input?.value || '').trim();
    if (!txt) return;
    const curr = THREADS.find((t) => t.id === activeThreadId) || THREADS[0];
    curr.messages.push({ out: true, text: txt });
    curr.time = 'Just now';
    aiPaused = true;
    const pauseBtn = $('#lpw-ai-pause-btn');
    if (pauseBtn) { pauseBtn.textContent = 'AI paused'; pauseBtn.setAttribute('aria-pressed', 'true'); }
    input.value = '';
    renderInbox();
  });
  renderInbox();

  // --- 3. Interactive B2B Map ---
  const PINS = [
    { id: 'p1', name: 'Harbor Dental', cat: 'Dentistry', rating: '4.9', email: 'Verified', city: 'Downtown', x: 26, y: 38, saved: true },
    { id: 'p2', name: 'Oakwood Roofing', cat: 'Home Services', rating: '4.8', email: 'Verified', city: 'Westside', x: 54, y: 29, saved: false },
    { id: 'p3', name: 'Alder Physio', cat: 'Healthcare', rating: '4.7', email: 'MX check', city: 'Midtown', x: 74, y: 55, saved: false },
    { id: 'p4', name: 'Kestrel Studio', cat: 'Architecture', rating: '5.0', email: 'Verified', city: 'Riverfront', x: 39, y: 69, saved: false },
  ];
  let activePinId = 'p2';

  function renderMap() {
    const pinsEl = $('#lpw-map-pins');
    const cardEl = $('#lpw-map-card');
    const countEl = $('#lpw-map-saved-count');
    if (!pinsEl || !cardEl) return;
    pinsEl.innerHTML = '';
    for (const p of PINS) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'lpw-pin' + (p.id === activePinId ? ' is-active' : '') + (p.saved ? ' is-saved' : '');
      el.style.left = `${p.x}%`;
      el.style.top = `${p.y}%`;
      el.textContent = p.name;
      el.addEventListener('click', () => { activePinId = p.id; renderMap(); });
      pinsEl.appendChild(el);
    }
    const curr = PINS.find((p) => p.id === activePinId) || PINS[0];
    cardEl.innerHTML = `
      <div>
        <h4>${curr.name}</h4>
        <p>${curr.cat} · ${curr.city}</p>
        <div class="lpw-map-kv">
          <div><span>Public rating</span><strong>${curr.rating} / 5</strong></div>
          <div><span>Email check</span><strong>${curr.email}</strong></div>
          <div><span>CRM status</span><strong>${curr.saved ? 'Saved' : 'Not saved'}</strong></div>
        </div>
      </div>
      <button type="button" class="lpw-btn ${curr.saved ? 'lpw-btn-secondary' : 'lpw-btn-primary'} lpw-btn-full" id="lpw-save-pin-btn">
        ${curr.saved ? 'Saved in CRM' : 'Save to CRM'}
      </button>
    `;
    $('#lpw-save-pin-btn')?.addEventListener('click', () => {
      curr.saved = true;
      renderMap();
    });
    const savedCount = PINS.filter((p) => p.saved).length;
    if (countEl) countEl.textContent = `${savedCount} saved to CRM`;
  }
  renderMap();

  // --- 4. Interactive Funnel Quiz ---
  let funnelStep = 0;
  let funnelGoal = '';
  let funnelTeam = '';
  const FUNNEL_STEPS = [
    { q: 'What is your top priority this quarter?', opts: ['Generate inbound leads', 'Speed up inbox replies', 'Replace scattered tools'] },
    { q: 'How many people handle follow-up?', opts: ['Just me', '2 to 5 teammates', '6 or more'] },
  ];

  function renderFunnel() {
    const root = $('#lpw-funnel-demo');
    if (!root) return;
    const pct = funnelStep === 0 ? 35 : funnelStep === 1 ? 70 : 100;
    if (funnelStep >= 2) {
      root.innerHTML = `
        <div class="lpw-funnel-progress"><span style="width:100%"></span></div>
        <h4 class="lpw-funnel-q">Lead qualified and routed automatically.</h4>
        <p class="lpw-body-copy" style="margin-top:0;">Selected priority: <strong>${funnelGoal}</strong> · Team size: <strong>${funnelTeam}</strong>. In the real app, this triggers SMS/email follow-up and offers open booking times immediately.</p>
        <div><a href="/login?mode=signup" class="lpw-btn lpw-btn-primary">Build a real funnel</a></div>
      `;
      return;
    }
    const curr = FUNNEL_STEPS[funnelStep];
    root.innerHTML = `
      <div class="lpw-funnel-progress"><span style="width:${pct}%"></span></div>
      <h4 class="lpw-funnel-q">${curr.q}</h4>
      <div class="lpw-funnel-opts"></div>
    `;
    const optsWrap = $('.lpw-funnel-opts', root);
    curr.opts.forEach((label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lpw-funnel-opt';
      b.textContent = label;
      b.addEventListener('click', () => {
        if (funnelStep === 0) funnelGoal = label;
        else funnelTeam = label;
        funnelStep += 1;
        renderFunnel();
      });
      optsWrap.appendChild(b);
    });
  }
  $('#lpw-funnel-reset')?.addEventListener('click', () => { funnelStep = 0; funnelGoal = ''; funnelTeam = ''; renderFunnel(); });
  renderFunnel();

  // --- 5. Five-Model Attribution (each model reconciles to exact 100% = $48,900) ---
  const TOTAL_REV = 48900;
  const ATTR_MODELS = {
    'First-Touch':    { 'Google Ads': 42, 'Meta Ads': 28, 'Organic Search': 20, 'Email & SMS': 10 },
    'Last-Touch':     { 'Google Ads': 24, 'Meta Ads': 16, 'Organic Search': 18, 'Email & SMS': 42 },
    'Linear':         { 'Google Ads': 28, 'Meta Ads': 24, 'Organic Search': 22, 'Email & SMS': 26 },
    'Time-Decay':     { 'Google Ads': 20, 'Meta Ads': 18, 'Organic Search': 24, 'Email & SMS': 38 },
    'Position 40/20/40': { 'Google Ads': 36, 'Meta Ads': 22, 'Organic Search': 16, 'Email & SMS': 26 },
  };
  let activeModel = 'Position 40/20/40';

  function renderAttribution() {
    const ctrl = $('#lpw-attr-controls');
    const bars = $('#lpw-attr-bars');
    if (!ctrl || !bars) return;
    ctrl.innerHTML = '';
    Object.keys(ATTR_MODELS).forEach((name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lpw-btn lpw-btn-sm lpw-btn-secondary' + (name === activeModel ? ' is-selected' : '');
      b.textContent = name;
      b.addEventListener('click', () => { activeModel = name; renderAttribution(); });
      ctrl.appendChild(b);
    });
    const dist = ATTR_MODELS[activeModel];
    bars.innerHTML = '';
    Object.entries(dist).forEach(([channel, pct]) => {
      const amount = (TOTAL_REV * pct) / 100;
      const row = document.createElement('div');
      row.className = 'lpw-attr-row';
      row.innerHTML = `
        <span>${channel}</span>
        <div class="lpw-attr-track"><div class="lpw-attr-fill" style="width:${pct}%"></div></div>
        <span class="lpw-attr-val">${fmtUsd(amount)}<small>${pct}%</small></span>
      `;
      bars.appendChild(row);
    });
  }
  renderAttribution();

  // --- Interactive Contact Timeline (synced with Capture / Respond / Close tabs) ---
  const TL_STAGES = {
    capture: { status: 'New lead', statusClass: '', footRight: '2 events logged automatically' },
    respond: { status: 'Call booked', statusClass: 'is-risky', footRight: 'Reply + calendar synced in 3 min' },
    close:   { status: 'Paid · $4,200', statusClass: 'is-valid', footRight: '1 contact ID · 5 models reconciled' },
  };
  const TL_EVENTS = [
    {
      stage: 'capture',
      title: 'Quiz funnel submitted',
      meta: 'Google Ads · dental_q1 campaign stitched to contact',
      time: '09:14',
      icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    },
    {
      stage: 'capture',
      title: 'Contact enriched & verified',
      meta: 'Email MX valid · Lead score 94 · Pipeline card created',
      time: '09:14',
      icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
    },
    {
      stage: 'respond',
      title: 'WhatsApp inquiry received',
      meta: '“Can we walk through pricing Thursday afternoon?”',
      time: '09:16',
      icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    },
    {
      stage: 'respond',
      title: 'AI draft sent & call booked',
      meta: 'Thu 2:00 PM · Google Meet link added · AI paused',
      time: '09:19',
      icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>',
    },
    {
      stage: 'close',
      title: 'Proposal signed & sealed',
      meta: 'Q1 Growth Retainer · SHA-256 verification saved',
      time: '11:42',
      icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m9 15 2 2 4-4"/></svg>',
    },
    {
      stage: 'close',
      paid: true,
      title: 'Invoice paid & attributed',
      meta: '$4,200 collected via Stripe · First-Touch & Linear updated',
      time: '11:45',
      icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    },
  ];

  const TL_ORDER = ['capture', 'respond', 'close'];
  let activeTlStage = 'capture';

  function selectTimelineStage(stage) {
    activeTlStage = TL_ORDER.includes(stage) ? stage : 'capture';
    $$('[data-lc]').forEach((el) => {
      const active = el.getAttribute('data-lc') === activeTlStage;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    renderTimeline(activeTlStage);
  }

  function renderTimeline(activeStage) {
    const panel = $('#lpw-timeline-panel');
    if (!panel) return;
    const meta = TL_STAGES[activeStage] || TL_STAGES.capture;
    const chipClass = meta.statusClass ? `lpw-status-chip ${meta.statusClass}` : 'lpw-pill-neutral';
    const nextIdx = (TL_ORDER.indexOf(activeStage) + 1) % TL_ORDER.length;
    const nextLabel = activeStage === 'close' ? 'Replay from start' : 'Next stage →';
    panel.innerHTML = `
      <div class="lpw-tl-head">
        <div class="lpw-tl-person">
          <div class="lpw-tl-avatar" aria-hidden="true">MP</div>
          <div>
            <strong>Maya Patel · Harbor Dental</strong>
            <span>Sample contact · Click any event to explore</span>
          </div>
        </div>
        <span class="${chipClass}">${meta.status}</span>
      </div>
      <ol class="lpw-tl-list">
        ${TL_EVENTS.map((ev) => {
          const isMatch = ev.stage === activeStage;
          const cls = `lpw-tl-row ${isMatch ? 'is-active' : 'is-dim'}${ev.paid && isMatch ? ' is-paid' : ''}`;
          return `
            <li>
              <button type="button" class="${cls}" data-tl-stage="${ev.stage}">
                <span class="lpw-tl-node">${ev.icon}</span>
                <div class="lpw-tl-body">
                  <strong>${ev.title}</strong>
                  <span>${ev.meta}</span>
                </div>
                <time class="lpw-tl-time">${ev.time}</time>
              </button>
            </li>
          `;
        }).join('')}
      </ol>
      <div class="lpw-tl-foot">
        <span>${meta.footRight}</span>
        <div class="lpw-tl-actions">
          <button type="button" class="lpw-btn lpw-btn-sm lpw-btn-secondary" id="lpw-tl-next">${nextLabel}</button>
        </div>
      </div>
    `;
    $$('[data-tl-stage]', panel).forEach((rowBtn) => {
      rowBtn.addEventListener('click', () => selectTimelineStage(rowBtn.getAttribute('data-tl-stage')));
    });
    $('#lpw-tl-next', panel)?.addEventListener('click', () => selectTimelineStage(TL_ORDER[nextIdx]));
  }

  $$('[data-lc]').forEach((btn, idx) => {
    btn.addEventListener('click', () => selectTimelineStage(btn.getAttribute('data-lc')));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        const next = TL_ORDER[(idx + 1) % TL_ORDER.length];
        selectTimelineStage(next);
        $(`[data-lc="${next}"]`)?.focus();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const prev = TL_ORDER[(idx - 1 + TL_ORDER.length) % TL_ORDER.length];
        selectTimelineStage(prev);
        $(`[data-lc="${prev}"]`)?.focus();
      }
    });
  });
  renderTimeline('capture');

  // --- Deep Dive A: Enrichment Table Filter ---
  const PROSPECTS = [
    { company: 'Harbor Dental Group', contact: 'maya@harbordental.example', status: 'valid', label: 'Valid', score: 94 },
    { company: 'Solstice Roofing', contact: 'ops@solsticeroof.example', status: 'valid', label: 'Valid', score: 89 },
    { company: 'Alder Physio Clinic', contact: 'hello@alderphysio.example', status: 'risky', label: 'Catch-all', score: 62 },
    { company: 'Beacon Legal LLP', contact: 'intake@beaconlegal.example', status: 'valid', label: 'Valid', score: 91 },
    { company: 'Crestline HVAC', contact: 'dispatch@crestline.example', status: 'risky', label: 'MX retry', score: 58 },
  ];
  let enrichFilter = 'all';

  function renderEnrichment() {
    const body = $('#lpw-enrich-body');
    if (!body) return;
    const rows = enrichFilter === 'all' ? PROSPECTS : PROSPECTS.filter((p) => p.status === enrichFilter);
    body.innerHTML = rows.map((p) => `
      <tr>
        <td><strong>${p.company}</strong></td>
        <td style="color:var(--text-subtle);">${p.contact}</td>
        <td><span class="lpw-status-chip ${p.status === 'valid' ? 'is-valid' : 'is-risky'}">${p.label}</span></td>
        <td class="is-num">${p.score}</td>
      </tr>
    `).join('');
  }
  $$('[data-enrich-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      enrichFilter = btn.getAttribute('data-enrich-filter');
      $$('[data-enrich-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderEnrichment();
    });
  });
  renderEnrichment();

  // --- Deep Dive C: Proposal -> Sealed -> Invoice Paid ---
  const DEAL_STATES = [
    {
      title: 'Q1 Growth Retainer — Proposal',
      sub: 'Awaiting client signature · Sequential signers',
      badge: 'Sent',
      badgeClass: 'is-risky',
      footLeft: 'Verification',
      footRight: 'Single-use link ready',
    },
    {
      title: 'Q1 Growth Retainer — Signed Agreement',
      sub: 'Audit trail recorded · PDF hash verified',
      badge: 'SHA-256 sealed',
      badgeClass: 'is-valid',
      footLeft: 'Next action',
      footRight: 'Invoice created automatically',
    },
    {
      title: 'Invoice #1042 — Collected',
      sub: 'Stripe · Razorpay · PayPal gateways supported',
      badge: 'Paid',
      badgeClass: 'is-valid',
      footLeft: 'Workflows fired',
      footRight: 'Receipt sent · Revenue attributed',
    },
  ];
  function renderClosing(idx) {
    const card = $('#lpw-closing-card');
    if (!card) return;
    const s = DEAL_STATES[idx] || DEAL_STATES[0];
    card.innerHTML = `
      <div class="lpw-doc-head">
        <div><strong>${s.title}</strong><span>${s.sub}</span></div>
        <span class="lpw-status-chip ${s.badgeClass}">${s.badge}</span>
      </div>
      <div class="lpw-doc-lines">
        <div class="lpw-doc-line"><span>Funnel &amp; CRM setup</span><span>$1,800</span></div>
        <div class="lpw-doc-line"><span>Multi-channel automation</span><span>$1,400</span></div>
        <div class="lpw-doc-line"><span>Monthly reporting &amp; support</span><span>$900</span></div>
        <div class="lpw-doc-line is-total"><span>Total</span><span>$4,100</span></div>
      </div>
      <div class="lpw-doc-foot">
        <span>${s.footLeft}</span>
        <strong>${s.footRight}</strong>
      </div>
    `;
  }
  $$('[data-deal-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-deal-step') || '0');
      $$('[data-deal-step]').forEach((b) => b.classList.toggle('is-selected', b === btn));
      renderClosing(idx);
    });
  });
  renderClosing(0);

  // --- Stack Consolidation Estimator ---
  const STACK_TOOLS = [
    { id: 'funnels', name: 'Funnel builder', est: 147, on: true },
    { id: 'crm', name: 'CRM & pipeline', est: 90, on: true },
    { id: 'email', name: 'Email & SMS', est: 99, on: true },
    { id: 'inbox', name: 'WhatsApp & DM inbox', est: 79, on: true },
    { id: 'cal', name: 'Booking calendar', est: 24, on: true },
    { id: 'calls', name: 'Call tracking', est: 45, on: false },
    { id: 'ai', name: 'AI chat & voice', est: 99, on: false },
    { id: 'esign', name: 'Docs & e-sign', est: 40, on: false },
    { id: 'lms', name: 'Courses & store', est: 119, on: false },
  ];
  const CHECK_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  function renderCalc() {
    const list = $('#lpw-calc-list');
    const monthlyEl = $('#lpw-calc-monthly');
    const annualEl = $('#lpw-calc-annual');
    if (!list || !monthlyEl || !annualEl) return;
    list.innerHTML = '';
    for (const item of STACK_TOOLS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lpw-calc-item' + (item.on ? ' is-selected' : '');
      b.setAttribute('aria-pressed', item.on ? 'true' : 'false');
      b.innerHTML = `
        <div class="lpw-calc-item-top">
          <strong>${item.name}</strong>
          <span class="lpw-calc-check">${item.on ? CHECK_SVG : ''}</span>
        </div>
        <span>~${fmtUsd(item.est)}/mo typical</span>
      `;
      b.addEventListener('click', () => { item.on = !item.on; renderCalc(); });
      list.appendChild(b);
    }
    const active = STACK_TOOLS.filter((i) => i.on);
    const total = active.reduce((s, i) => s + i.est, 0);
    monthlyEl.innerHTML = `${fmtUsd(total)}<span>/mo</span>`;
    annualEl.textContent = `${fmtUsd(total * 12)} estimated per year across ${active.length} tool${active.length === 1 ? '' : 's'}`;
  }
  renderCalc();

  // --- Final Workspace Launch Handoff ---
  $('#lpw-final-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const qs = new URLSearchParams({ mode: 'signup', trial: '7d' });
    const ws = ($('#lpw-ws-input')?.value || '').trim();
    if (ws) qs.set('workspace', ws);
    window.location.href = `/login?${qs.toString()}`;
  });
})();
