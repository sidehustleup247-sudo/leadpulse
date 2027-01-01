// LeadPulse /welcome — 3-Act Scroll-Driven 3D Marketing Engine
// Zero external CDN dependencies | 60fps GPU-friendly | Full prefers-reduced-motion support

const REDUCED_MOTION =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const MODULES = [
  {
    id: 'funnels',
    num: '01',
    group: 'GROWTH',
    edge: '#DF8A5B',
    label: 'Funnels & Sites',
    hudTitle: 'FUNNELS',
    copy: 'Build high-converting opt-ins, quizzes, order bumps, and one-click upsells with split testing and instant CRM sync.',
    replaces: 'ClickFunnels · Typeform · Leadpages',
    stack: '$197–$397/mo',
    links: [1, 3, 7],
  },
  {
    id: 'crm',
    num: '02',
    group: 'GROWTH',
    edge: '#43A678',
    label: 'CRM & Pipeline',
    hudTitle: 'CRM',
    copy: 'Deduplicated contacts, Smart Lists, deal Kanban boards, lead scoring rules, and a complete activity timeline in one place.',
    replaces: 'HubSpot · Pipedrive · Airtable',
    stack: '$150–$450/mo',
    links: [2, 6, 8],
  },
  {
    id: 'finder',
    num: '03',
    group: 'GROWTH',
    edge: '#43A678',
    label: 'B2B Map Finder',
    hudTitle: 'MAP FINDER',
    copy: 'Search local businesses on an interactive map, verify emails non-destructively, and save qualified prospects in one click.',
    replaces: 'Apollo · Outscraper · Hunter',
    stack: '$99–$249/mo',
    links: [1, 5, 9],
  },
  {
    id: 'inbox',
    num: '04',
    group: 'ENGAGE',
    edge: '#DF8A5B',
    label: 'Unified Inbox',
    hudTitle: 'INBOX',
    copy: 'Every web chat, email, SMS, call, and review flows into one real-time inbox with team notes, snippets, and SLA timers.',
    replaces: 'Intercom · Front · Help Scout',
    stack: '$99–$299/mo',
    links: [4, 5, 6],
  },
  {
    id: 'social',
    num: '05',
    group: 'ENGAGE',
    edge: '#DF8A5B',
    label: 'WhatsApp & Social',
    hudTitle: 'SOCIAL DMs',
    copy: 'Reply to WhatsApp Cloud API, Instagram DMs, and Messenger inside your Inbox — plus comment-to-DM automation.',
    replaces: 'ManyChat · Wati · Sprout Social',
    stack: '$79–$249/mo',
    links: [3, 6, 8],
  },
  {
    id: 'email',
    num: '06',
    group: 'ENGAGE',
    edge: '#C7C0B7',
    label: 'Email & SMS',
    hudTitle: 'EMAIL & SMS',
    copy: 'Send campaigns with domain verification, multi-inbox cold rotation, A2P/DLT compliance, and live GSM/Unicode segment counts.',
    replaces: 'Mailchimp · Instantly · Twilio Studio',
    stack: '$89–$259/mo',
    links: [3, 8, 14],
  },
  {
    id: 'ai',
    num: '07',
    group: 'AI',
    edge: '#43A678',
    label: 'AI Agent & Voice',
    hudTitle: 'AI AGENT',
    copy: 'A 24/7 assistant grounded in your own docs that drafts replies, answers phone calls, books slots, and escalates safely.',
    replaces: 'Synthflow · Intercom Fin · Bland AI',
    stack: '$199–$499/mo',
    links: [3, 7, 1],
  },
  {
    id: 'calendars',
    num: '08',
    group: 'AI',
    edge: '#43A678',
    label: 'Calendars',
    hudTitle: 'CALENDARS',
    copy: 'DST-safe 1:1, round-robin, collective, and class calendars with Google/Outlook sync, intake forms, and deposits.',
    replaces: 'Calendly · Acuity · Cal.com',
    stack: '$20–$89/mo',
    links: [1, 6, 8],
  },
  {
    id: 'workflows',
    num: '09',
    group: 'AI',
    edge: '#DF8A5B',
    label: 'Workflows',
    hudTitle: 'WORKFLOWS',
    copy: 'Visual automations triggered by form fills, missed calls, payments, or replies — with smart delays, A/B splits, and retries.',
    replaces: 'Zapier · Make · Customer.io',
    stack: '$99–$299/mo',
    links: [0, 1, 6],
  },
  {
    id: 'calls',
    num: '10',
    group: 'ENGAGE',
    edge: '#C7C0B7',
    label: 'Call Tracking',
    hudTitle: 'CALLS',
    copy: 'Dynamic tracking pools, browser softphone, power dialer with DNC/quiet-hours protection, recording disclosures, and missed-call SMS.',
    replaces: 'CallRail · Aircall · Kixie',
    stack: '$95–$245/mo',
    links: [2, 3, 8],
  },
  {
    id: 'reviews',
    num: '11',
    group: 'GROWTH',
    edge: '#C7C0B7',
    label: 'Reviews',
    hudTitle: 'REVIEWS',
    copy: 'Collect honest customer reviews with QR cards, AI reply drafts, local NAP listing checklists, and embeddable widgets.',
    replaces: 'Podium · Birdeye · NiceJob',
    stack: '$149–$399/mo',
    links: [1, 3, 14],
  },
  {
    id: 'docs',
    num: '12',
    group: 'REVENUE',
    edge: '#DF8A5B',
    label: 'Docs & E-Sign',
    hudTitle: 'DOCUMENTS',
    copy: 'Send proposals with pricing tables, multi-signer ESIGN flows, SHA-256 audit seals, and instant proposal-to-invoice handoff.',
    replaces: 'PandaDoc · DocuSign · FreshBooks',
    stack: '$49–$159/mo',
    links: [1, 13, 14],
  },
  {
    id: 'courses',
    num: '13',
    group: 'REVENUE',
    edge: '#43A678',
    label: 'Courses & Community',
    hudTitle: 'COURSES',
    copy: 'Host protected-video courses, quizzes, certificates, live webinars, and gamified member spaces with offer-gated unlocks.',
    replaces: 'Skool · Kajabi · Teachable',
    stack: '$99–$199/mo',
    links: [0, 13, 14],
  },
  {
    id: 'storefront',
    num: '14',
    group: 'REVENUE',
    edge: '#DF8A5B',
    label: 'Storefront',
    hudTitle: 'STOREFRONT',
    copy: 'Sell physical and digital products with variants, atomic stock locks, multi-gateway checkout, shipping rates, and affiliate links.',
    replaces: 'Shopify · Gumroad · Rewardful',
    stack: '$79–$299/mo',
    links: [0, 11, 14],
  },
  {
    id: 'analytics',
    num: '15',
    group: 'REVENUE',
    edge: '#43A678',
    label: 'Analytics & Reports',
    hudTitle: 'ANALYTICS',
    copy: 'First-party <10 KB pixel, 5 revenue attribution models, live Google/Meta/Stripe ETL sync, and white-label PDF reports.',
    replaces: 'Triple Whale · Looker Studio · AgencyAnalytics',
    stack: '$149–$399/mo',
    links: [0, 1, 13],
  },
];

// ==========================================
// ACT 1: GPU-FRIENDLY 3D PARTICLE VORTEX CORE
// ==========================================
function initVortexCanvas() {
  const canvas = document.getElementById('lpl-vortex-canvas');
  const hero = document.getElementById('hero');
  if (!canvas || !hero) return;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  let width = 0;
  let height = 0;
  let dpr = 1;
  let rafId = null;
  let isVisible = true;
  let isHidden = document.hidden;
  let time = 0;

  let mouseX = 0;
  let mouseY = 0;
  let smoothX = 0;
  let smoothY = 0;
  let scrollRatio = 0;
  let smoothScroll = 0;

  const isSmall = window.innerWidth < 768;
  const PARTICLE_COUNT = REDUCED_MOTION ? 220 : isSmall ? 460 : 1080;
  const PALETTE = [
    '#F5F2EC', '#F5F2EC', '#F5F2EC', '#F5F2EC', // warm ivory majority
    '#DF8A5B', '#DF8A5B', '#E89D73',            // luminous copper sparks
    '#43A678',                                   // occasional sage revenue spark
  ];

  const particles = [];
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    // Mix of orbital torus shell + deep incoming stream particles
    const arm = i % 3;
    const t = Math.random();
    const radiusBase = 80 + Math.pow(t, 0.72) * 560;
    const angle = (arm * ((Math.PI * 2) / 3)) + Math.random() * Math.PI * 2;
    const heightSpread = (Math.random() - 0.5) * (160 + radiusBase * 0.42);
    particles.push({
      radius: radiusBase,
      angle,
      y: heightSpread,
      speed: (0.0022 + (1 - t) * 0.0055) * (i % 2 === 0 ? 1 : 0.8),
      size: 0.9 + Math.random() * 2.1,
      color: PALETTE[i % PALETTE.length],
      alpha: 0.25 + Math.random() * 0.72,
      zShift: Math.random() * 1.4,
    });
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = hero.clientWidth || window.innerWidth;
    height = Math.min(window.innerHeight, 1080);
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (REDUCED_MOTION) drawFrame();
  }

  function drawFrame() {
    ctx.clearRect(0, 0, width, height);

    const cx = width * (width >= 900 ? 0.57 : 0.5) + smoothX * 26;
    const cy = height * (width >= 900 ? 0.46 : 0.36) + smoothY * 18;
    const pulse = 1 + Math.sin(time * 1.6) * 0.045;
    const burstScale = 1 + smoothScroll * 2.35; // explosive forward rush into Act 2
    const fov = 620;

    // Central Lead Pulse Core radial glow
    const coreRadius = Math.max(140, Math.min(width, height) * 0.34) * pulse * (1 + smoothScroll * 0.6);
    const coreGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, coreRadius);
    coreGrad.addColorStop(0, `rgba(245, 242, 236, ${0.22 - smoothScroll * 0.12})`);
    coreGrad.addColorStop(0.24, `rgba(223, 138, 91, ${0.28 - smoothScroll * 0.1})`);
    coreGrad.addColorStop(0.58, 'rgba(67, 166, 120, 0.06)');
    coreGrad.addColorStop(1, 'rgba(14, 13, 12, 0)');
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, coreRadius, 0, Math.PI * 2);
    ctx.fill();

    // Subtle thin orbital wireframe rings for architectural 3D feel
    ctx.save();
    ctx.strokeStyle = `rgba(223, 138, 91, ${Math.max(0.03, 0.13 - smoothScroll * 0.08)})`;
    ctx.lineWidth = 1;
    for (let r = 0; r < 3; r++) {
      ctx.beginPath();
      const rx = (130 + r * 92) * burstScale * pulse;
      const ry = rx * (0.28 + r * 0.06);
      const tilt = -0.24 + r * 0.19 + smoothX * 0.06;
      ctx.ellipse(cx, cy, rx, ry, tilt, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Project and render 3D particles
    const tiltX = 0.34 + smoothY * 0.24;
    const cosTilt = Math.cos(tiltX);
    const sinTilt = Math.sin(tiltX);
    const rotY = smoothX * 0.36;
    const cosRot = Math.cos(rotY);
    const sinRot = Math.sin(rotY);

    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (!REDUCED_MOTION) {
        p.angle += p.speed * (1 + smoothScroll * 2.2);
      }

      const r = p.radius * burstScale;
      const px0 = Math.cos(p.angle) * r;
      const pz0 = Math.sin(p.angle) * r;
      const py0 = p.y * (1 + smoothScroll * 0.65);

      // Camera rotation around Y and X
      const px = px0 * cosRot - pz0 * sinRot;
      const pz1 = px0 * sinRot + pz0 * cosRot;
      const py = py0 * cosTilt - pz1 * sinTilt;
      const pz = py0 * sinTilt + pz1 * cosTilt + 680 - smoothScroll * 420;

      if (pz < 40) continue;
      const scale = fov / pz;
      const sx = cx + px * scale;
      const sy = cy + py * scale;

      if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) continue;

      const depthFade = Math.max(0.08, Math.min(1, scale * 0.92));
      const radius = Math.max(0.65, p.size * scale);

      ctx.globalAlpha = p.alpha * depthFade * Math.max(0.18, 1 - smoothScroll * 0.55);
      ctx.fillStyle = p.color;

      // Subtle motion streak during scroll burst
      if (smoothScroll > 0.08 && !REDUCED_MOTION) {
        const stretch = 1 + smoothScroll * 6.5;
        const dx = (sx - cx) * 0.015 * stretch;
        const dy = (sy - cy) * 0.015 * stretch;
        ctx.strokeStyle = p.color;
        ctx.lineWidth = radius * 1.15;
        ctx.beginPath();
        ctx.moveTo(sx - dx, sy - dy);
        ctx.lineTo(sx, sy);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(sx, sy, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    // Bright center pulse orb
    const innerCore = 5 + Math.sin(time * 2.2) * 1.5;
    ctx.fillStyle = 'rgba(245, 242, 236, 0.85)';
    ctx.beginPath();
    ctx.arc(cx, cy, innerCore, 0, Math.PI * 2);
    ctx.fill();
  }

  function tick() {
    if (isHidden || !isVisible || REDUCED_MOTION) {
      rafId = null;
      return;
    }
    time += 0.016;
    smoothX += (mouseX - smoothX) * 0.06;
    smoothY += (mouseY - smoothY) * 0.06;
    smoothScroll += (scrollRatio - smoothScroll) * 0.1;
    drawFrame();
    rafId = window.requestAnimationFrame(tick);
  }

  function startLoop() {
    if (REDUCED_MOTION) {
      drawFrame();
      return;
    }
    if (!rafId && !isHidden && isVisible) {
      rafId = window.requestAnimationFrame(tick);
    }
  }

  function updateScroll() {
    const rect = hero.getBoundingClientRect();
    const max = Math.max(1, hero.offsetHeight - window.innerHeight * 0.4);
    scrollRatio = Math.max(0, Math.min(1, -rect.top / max));
  }

  window.addEventListener('resize', resize, { passive: true });
  window.addEventListener('scroll', updateScroll, { passive: true });
  window.addEventListener('pointermove', (e) => {
    mouseX = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
    mouseY = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
  }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    isHidden = document.hidden;
    if (!isHidden) startLoop();
  });

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      isVisible = Boolean(entries[0]?.isIntersecting);
      if (isVisible) startLoop();
    }, { threshold: 0.01 });
    io.observe(hero);
  }

  resize();
  updateScroll();
  startLoop();
}

// ==========================================
// ACT 2: SCROLL-ZOOM INTERACTIVE "SYSTEM ARENA"
// ==========================================
function initSystemArena() {
  const track = document.getElementById('arena');
  const grid = document.getElementById('lpl-arena-grid');
  const arcsSvg = document.getElementById('lpl-arena-arcs');
  const camera = document.getElementById('lpl-arena-camera');
  const hudIndex = document.getElementById('lpl-hud-index');
  const hudReplaces = document.getElementById('lpl-hud-replaces');
  const hudTitle = document.getElementById('lpl-hud-title');
  const hudCopy = document.getElementById('lpl-hud-copy');
  const hudStack = document.getElementById('lpl-hud-stack');
  const prevBtn = document.getElementById('lpl-arena-prev');
  const nextBtn = document.getElementById('lpl-arena-next');
  if (!track || !grid || !hudTitle) return;

  let activeIdx = 0;
  let activeGroup = 'ALL';
  let userLocked = false;
  let lockTimer = null;

  // Build 15 interactive stadium blocks
  grid.innerHTML = MODULES.map((m, idx) => `
    <button
      type="button"
      role="option"
      aria-selected="${idx === 0 ? 'true' : 'false'}"
      class="lpl-arena-cell${idx === 0 ? ' is-active' : ''}"
      data-mod-idx="${idx}"
      data-mod-group="${m.group}"
      style="--cell-edge:${m.edge};"
    >
      <span class="lpl-cell-num">${m.num}</span>
      <span class="lpl-cell-name">${m.label}</span>
      <span class="lpl-cell-tag">${m.group}</span>
    </button>
  `).join('');

  const cells = Array.from(grid.querySelectorAll('.lpl-arena-cell'));

  function drawArcs(idx) {
    if (!arcsSvg || !camera) return;
    if (window.innerWidth <= 1040) {
      arcsSvg.innerHTML = '';
      return;
    }
    // Use un-transformed layout offsets so SVG paths stay locked dead-center under 3D rotateX/rotateZ
    const cw = camera.offsetWidth || 1;
    const ch = camera.offsetHeight || 1;
    const gx = grid.offsetLeft || 0;
    const gy = grid.offsetTop || 0;
    const centerOf = (el) => ({
      x: ((gx + el.offsetLeft + el.offsetWidth / 2) / cw) * 600,
      y: ((gy + el.offsetTop + el.offsetHeight / 2) / ch) * 420,
    });
    const srcEl = cells[idx];
    if (!srcEl) return;
    const src = centerOf(srcEl);
    const mod = MODULES[idx];

    arcsSvg.innerHTML = (mod.links || [])
      .map((targetIdx) => {
        const tgtEl = cells[targetIdx];
        if (!tgtEl) return '';
        const tgt = centerOf(tgtEl);
        const mx = (src.x + tgt.x) / 2;
        const my = (src.y + tgt.y) / 2 - 28;
        return `<path class="lpl-arc-path" d="M ${src.x.toFixed(1)} ${src.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${tgt.x.toFixed(1)} ${tgt.y.toFixed(1)}" />`;
      })
      .join('');
  }

  function setActive(idx, fromUser = false) {
    const wrapped = (idx + MODULES.length) % MODULES.length;
    if (fromUser) {
      userLocked = true;
      clearTimeout(lockTimer);
      lockTimer = setTimeout(() => { userLocked = false; }, 6000);
    }
    if (wrapped === activeIdx && !fromUser) return;
    activeIdx = wrapped;
    const m = MODULES[activeIdx];
    const linked = new Set(m.links || []);

    cells.forEach((cell, i) => {
      const inGroup = activeGroup === 'ALL' || MODULES[i].group === activeGroup;
      const isAct = i === activeIdx;
      cell.classList.toggle('is-active', isAct);
      cell.classList.toggle('is-linked', !isAct && linked.has(i));
      cell.classList.toggle('is-dim', !isAct && !linked.has(i) && !inGroup);
      cell.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });

    if (hudIndex) hudIndex.textContent = `${m.group} · ${m.num} / ${MODULES.length}`;
    if (hudReplaces) hudReplaces.textContent = `Replaces: ${m.replaces}`;
    if (hudCopy) hudCopy.textContent = m.copy;
    if (hudStack) hudStack.innerHTML = `Typical stack replaced: <strong class="lpl-tabular">${m.stack}</strong>`;

    hudTitle.classList.add('is-swap');
    window.requestAnimationFrame(() => {
      hudTitle.textContent = m.hudTitle;
      window.requestAnimationFrame(() => hudTitle.classList.remove('is-swap'));
    });

    drawArcs(activeIdx);
  }

  function setGroup(group) {
    activeGroup = group;
    document.querySelectorAll('.lpl-group-chip').forEach((chip) => {
      chip.classList.toggle('is-active', chip.dataset.group === group);
    });
    if (group !== 'ALL') {
      const first = MODULES.findIndex((m) => m.group === group);
      if (first >= 0) setActive(first, true);
    } else {
      setActive(activeIdx, true);
    }
  }

  cells.forEach((cell) => {
    cell.addEventListener('click', () => setActive(Number(cell.dataset.modIdx), true));
  });
  prevBtn?.addEventListener('click', () => setActive(activeIdx - 1, true));
  nextBtn?.addEventListener('click', () => setActive(activeIdx + 1, true));
  document.querySelectorAll('.lpl-group-chip').forEach((chip) => {
    chip.addEventListener('click', () => setGroup(chip.dataset.group || 'ALL'));
  });
  document.querySelectorAll('[data-jump-group]').forEach((a) => {
    a.addEventListener('click', () => setGroup(a.dataset.jumpGroup || 'AI'));
  });

  // Keyboard support (ArrowLeft / ArrowRight when Arena is visible)
  window.addEventListener('keydown', (e) => {
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    const rect = track.getBoundingClientRect();
    const inView = rect.top < window.innerHeight * 0.7 && rect.bottom > window.innerHeight * 0.3;
    if (!inView) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActive(activeIdx + 1, true);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActive(activeIdx - 1, true);
    }
  });

  // Scroll-zoom camera + scroll-driven module spotlight
  function onScroll() {
    const rect = track.getBoundingClientRect();
    const scrollable = Math.max(1, track.offsetHeight - window.innerHeight);
    const progress = Math.max(0, Math.min(1, -rect.top / scrollable));

    if (!REDUCED_MOTION && camera && window.innerWidth > 1040) {
      const rx = 22 - progress * 14;       // aerial -> crisp direct view
      const rz = -5 + progress * 5;        // subtle straighten
      const sc = 0.91 + progress * 0.12;   // seamless zoom-in
      camera.style.transform = `rotateX(${rx.toFixed(2)}deg) rotateZ(${rz.toFixed(2)}deg) scale(${sc.toFixed(3)})`;
    }

    if (!userLocked && rect.top <= 40 && rect.bottom >= window.innerHeight * 0.4) {
      const idx = Math.min(MODULES.length - 1, Math.floor(progress * MODULES.length));
      if (idx !== activeIdx) setActive(idx, false);
    }
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', () => {
    drawArcs(activeIdx);
    onScroll();
  }, { passive: true });

  setActive(0, false);
  window.setTimeout(() => drawArcs(0), 120);
}

// ==========================================
// ACT 3: 3D HOLOGRAPHIC TICKET PASS & LIVE STUB SYNC
// ==========================================
function hashSerial(str) {
  let h = 482;
  const s = String(str || '').trim().toUpperCase();
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) % 99999;
  }
  return `LP-${String(Math.max(100, h)).padStart(5, '0')}`;
}

function initAccessPass() {
  const ticket = document.getElementById('lpl-ticket');
  const form = document.getElementById('lpl-pass-form');
  const bizInput = document.getElementById('lpl-input-business');
  const emailInput = document.getElementById('lpl-input-email');
  const holderOut = document.getElementById('lpl-pass-holder');
  const emailOut = document.getElementById('lpl-pass-email-out');
  const serialOut = document.getElementById('lpl-pass-serial');
  const stubSerialOut = document.getElementById('lpl-stub-serial');

  function syncStub() {
    const biz = (bizInput?.value || '').trim();
    const em = (emailInput?.value || '').trim();
    const serial = hashSerial(biz || em || 'LeadPulse');
    if (holderOut) holderOut.textContent = biz ? biz.toUpperCase() : 'YOUR BUSINESS';
    if (emailOut) emailOut.textContent = em || 'you@company.com';
    if (serialOut) serialOut.textContent = `#${serial}`;
    if (stubSerialOut) stubSerialOut.textContent = serial;
  }

  bizInput?.addEventListener('input', syncStub);
  emailInput?.addEventListener('input', syncStub);
  syncStub();

  // Tactile 3D mouse-tilt foil glare
  if (ticket && !REDUCED_MOTION) {
    let rxTarget = 0;
    let ryTarget = 0;
    let mxTarget = 50;
    let myTarget = 40;
    let raf = null;

    const applyTilt = () => {
      ticket.style.setProperty('--rx', `${rxTarget.toFixed(2)}deg`);
      ticket.style.setProperty('--ry', `${ryTarget.toFixed(2)}deg`);
      ticket.style.setProperty('--mx', `${mxTarget.toFixed(1)}%`);
      ticket.style.setProperty('--my', `${myTarget.toFixed(1)}%`);
      raf = null;
    };

    ticket.addEventListener('pointermove', (e) => {
      const r = ticket.getBoundingClientRect();
      const px = (e.clientX - r.left) / Math.max(1, r.width);
      const py = (e.clientY - r.top) / Math.max(1, r.height);
      ryTarget = (px - 0.5) * 14;
      rxTarget = -(py - 0.5) * 11;
      mxTarget = px * 100;
      myTarget = py * 100;
      if (!raf) raf = window.requestAnimationFrame(applyTilt);
    });

    ticket.addEventListener('pointerleave', () => {
      rxTarget = 0;
      ryTarget = 0;
      mxTarget = 50;
      myTarget = 40;
      if (!raf) raf = window.requestAnimationFrame(applyTilt);
    });
  }

  // Real safe handoff to /login?mode=signup&workspace=...&email=...
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const qs = new URLSearchParams({ mode: 'signup' });
    const biz = (bizInput?.value || '').trim();
    const em = (emailInput?.value || '').trim();
    if (biz) qs.set('workspace', biz);
    if (em) qs.set('email', em);
    window.location.href = `/login?${qs.toString()}`;
  });
}

// ==========================================
// GLOBAL SCROLL PROGRESS & NAV GLASS BLUR
// ==========================================
function initScrollChrome() {
  const nav = document.getElementById('lpl-nav');
  const bar = document.getElementById('lpl-scroll-bar');
  const update = () => {
    const y = window.scrollY || 0;
    nav?.classList.toggle('is-scrolled', y > 36);
    if (bar) {
      const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      bar.style.width = `${Math.min(100, (y / max) * 100).toFixed(1)}%`;
    }
  };
  window.addEventListener('scroll', update, { passive: true });
  update();
}

initScrollChrome();
initVortexCanvas();
initSystemArena();
initAccessPass();
