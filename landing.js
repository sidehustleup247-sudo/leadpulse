// LeadPulse /welcome — WebLove-matched Moon-to-Earth 3D Journey Controller
// Features: Tear-to-Enter w/ amber sparks & optional Web Audio, Altitude telemetry + anamorphic flare,
// Cobalt atmosphere wash, radial city speed-line warp, architectural wireframe snap, live miniature progress stub,
// dynamic CanvasTexture workspace sync, Floor 07 climax glow, and flippable iridescent holographic foil Access Pass.

import * as THREE from '/vendor/three/three.module.js';
import { createLeadPulseScreenCanvas, createLeadPulseScreenTexture } from './landing-textures.js';
import { createJourneyWorld } from './landing-world.js';

const REDUCED_MOTION =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const ROOMS = [
  { floor: 'FLOOR 01 / 07', short: 'FL 01', wm: 'FLOOR 01', title: 'Funnels & Websites', desc: 'Build high-converting funnels, surveys & sites in minutes — no extra tools.', replaces: 'ClickFunnels · Leadpages · Wix', accent: '#DF8A5B', progress: 0.50, screenId: 'room_1', tel: 'FLOOR 01 · FUNNELS & SITES' },
  { floor: 'FLOOR 02 / 07', short: 'FL 02', wm: 'FLOOR 02', title: 'CRM & B2B Lead Finder', desc: 'Find local B2B prospects on a live map, score leads & close deals in one pipeline.', replaces: 'HubSpot · ActiveCampaign · Apollo', accent: '#43A678', progress: 0.571, screenId: 'room_2', tel: 'FLOOR 02 · CRM & MAP FINDER' },
  { floor: 'FLOOR 03 / 07', short: 'FL 03', wm: 'FLOOR 03', title: 'Unified Inbox & Social DMs', desc: 'Every text, email, WhatsApp & DM together in one calm real-time inbox.', replaces: 'Podium · Skipio · Mailchimp', accent: '#DF8A5B', progress: 0.643, screenId: 'room_3', tel: 'FLOOR 03 · UNIFIED INBOX' },
  { floor: 'FLOOR 04 / 07', short: 'FL 04', wm: 'FLOOR 04', title: '24/7 AI Agent & Voice Receptionist', desc: 'AI answers chats & phone calls 24/7 and books qualified leads while you sleep.', replaces: '24/7 Receptionist · Call Bots', accent: '#43A678', progress: 0.714, screenId: 'room_4', tel: 'FLOOR 04 · AI NIGHT SHIFT' },
  { floor: 'FLOOR 05 / 07', short: 'FL 05', wm: 'FLOOR 05', title: 'Workflows & Calendars', desc: 'Connect calendars and drag-and-drop automations so every follow-up fires on time.', replaces: 'Calendly · Keap · Zapier', accent: '#DF8A5B', progress: 0.786, screenId: 'room_5', tel: 'FLOOR 05 · WORKFLOWS & CAL' },
  { floor: 'FLOOR 06 / 07', short: 'FL 06', wm: 'FLOOR 06', title: 'Courses, Community & Store', desc: 'Sell courses, run thriving communities & ship products from one branded portal.', replaces: 'Kajabi · Skool · Shopify', accent: '#43A678', progress: 0.857, screenId: 'room_6', tel: 'FLOOR 06 · PORTAL & STORE' },
  { floor: 'FLOOR 07 / 07', short: 'FL 07', wm: 'FLOOR 07', title: 'Analytics, Calls & E-Sign Penthouse', desc: 'Track every ad dollar, automate reviews, sign contracts & prove ROI in real time.', replaces: 'AgencyAnalytics · CallRail · DocuSign · Birdeye', accent: '#FFC978', progress: 0.929, screenId: 'room_7', tel: 'FLOOR 07 · PENTHOUSE SUITE' },
];

const DOT_PROGRESS = [0, 0.50, 0.571, 0.643, 0.714, 0.786, 0.857, 0.929, 1.0];

function hashSerial(str) {
  let h = 482;
  const s = String(str || '').trim().toUpperCase();
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 99999;
  return `LP-${String(Math.max(100, h)).padStart(5, '0')}`;
}

// Gentle optional Web Audio dive chime (only unlocked by user gesture / Sound button)
let audioCtx = null;
let soundEnabled = false;
function playCue(freq = 260, dur = 0.28, slideTo = 120) {
  if (!soundEnabled) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(slideTo, audioCtx.currentTime + dur);
    gain.gain.setValueAtTime(0.05, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + dur + 0.02);
  } catch {}
}

function drawInsetSnapshot(canvasEl) {
  if (!canvasEl) return;
  const ctx = canvasEl.getContext('2d');
  if (!ctx) return;
  const src = createLeadPulseScreenCanvas('room_7');
  ctx.drawImage(src, 0, 0, canvasEl.width, canvasEl.height);
}

function initAccessPass(onWorkspaceChange) {
  const ticket = document.getElementById('lpj-ticket');
  const flipper = document.getElementById('lpj-ticket-flipper');
  const flipBtn = document.getElementById('lpj-flip-ticket');
  const form = document.getElementById('lpj-pass-form');
  const bizInput = document.getElementById('lpj-input-biz');
  const emailInput = document.getElementById('lpj-input-email');
  const holderOut = document.getElementById('lpj-pass-holder');
  const emailOut = document.getElementById('lpj-pass-email-out');
  const editionOut = document.getElementById('lpj-pass-edition-tag');
  const serialOut = document.getElementById('lpj-pass-serial');
  const stubOut = document.getElementById('lpj-stub-serial');
  const bgWord = document.getElementById('lpj-bg-word');
  const editionBtns = Array.from(document.querySelectorAll('.lpj-edition-card'));

  drawInsetSnapshot(document.getElementById('lpj-ticket-inset'));

  let wsTimer = null;
  const sync = () => {
    const biz = (bizInput?.value || '').trim();
    const em = (emailInput?.value || '').trim();
    const serial = hashSerial(biz || em || 'LeadPulse');
    if (holderOut) holderOut.textContent = biz ? biz.toUpperCase() : 'YOUR WORKSPACE';
    if (emailOut) emailOut.textContent = em || 'you@company.com';
    if (serialOut) serialOut.textContent = `#${serial}`;
    if (stubOut) stubOut.textContent = serial;
    if (typeof onWorkspaceChange === 'function') {
      clearTimeout(wsTimer);
      wsTimer = setTimeout(() => onWorkspaceChange(biz || 'LeadPulse'), 240);
    }
  };
  bizInput?.addEventListener('input', sync);
  emailInput?.addEventListener('input', sync);
  sync();

  // Edition cards (mirror WebLove Mobile / Paper / Collector selector!)
  editionBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      editionBtns.forEach((b) => {
        const sel = b === btn;
        b.classList.toggle('is-selected', sel);
        b.setAttribute('aria-checked', sel ? 'true' : 'false');
      });
      if (editionOut) editionOut.textContent = btn.dataset.editionLabel || 'GROWTH EDITION · 7 FLOORS';
      if (bgWord) bgWord.textContent = btn.dataset.edition || 'ALL-ACCESS';
      playCue(420, 0.14, 540);
    });
  });

  // 3D Flip ("Turn it over")
  flipBtn?.addEventListener('click', () => {
    const flipped = flipper?.classList.toggle('is-flipped');
    if (flipBtn) flipBtn.textContent = flipped ? '↻ Front of pass' : '↻ Turn it over';
    playCue(310, 0.18, 220);
  });

  // Mouse-tilt foil + iridescent rainbow seal tracking
  if (ticket && !REDUCED_MOTION) {
    let raf = null;
    let st = { rx: 0, ry: 0, mx: 50, my: 40 };
    const apply = () => {
      ticket.style.setProperty('--rx', `${st.rx.toFixed(2)}deg`);
      ticket.style.setProperty('--ry', `${st.ry.toFixed(2)}deg`);
      ticket.style.setProperty('--mx', `${st.mx.toFixed(1)}%`);
      ticket.style.setProperty('--my', `${st.my.toFixed(1)}%`);
      const seal = document.getElementById('lpj-holo-seal');
      if (seal) seal.style.setProperty('--holo-angle', `${(st.mx * 3.6).toFixed(1)}deg`);
      raf = null;
    };
    ticket.addEventListener('pointermove', (e) => {
      const r = ticket.getBoundingClientRect();
      const px = (e.clientX - r.left) / Math.max(1, r.width);
      const py = (e.clientY - r.top) / Math.max(1, r.height);
      st = { rx: -(py - 0.5) * 10, ry: (px - 0.5) * 12, mx: px * 100, my: py * 100 };
      if (!raf) raf = window.requestAnimationFrame(apply);
    });
    ticket.addEventListener('pointerleave', () => {
      st = { rx: 0, ry: 0, mx: 50, my: 40 };
      if (!raf) raf = window.requestAnimationFrame(apply);
    });
  }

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

function renderStaticFallback() {
  document.querySelector('.lpj-stage-wrap')?.classList.add('hidden');
  document.getElementById('lpj-scroll-runway')?.classList.add('hidden');
  document.getElementById('lpj-skip-intro')?.classList.add('hidden');
  document.getElementById('lpj-sound-btn')?.classList.add('hidden');
  const wrap = document.getElementById('lpj-static-mode');
  const grid = document.getElementById('lpj-static-rooms');
  if (!wrap || !grid) return;
  wrap.classList.remove('hidden');
  grid.innerHTML = '';
  for (const r of ROOMS) {
    const card = document.createElement('article');
    card.className = 'lpj-static-card';
    const screen = createLeadPulseScreenCanvas(r.screenId);
    const body = document.createElement('div');
    body.className = 'lpj-static-body';
    body.innerHTML = `
      <span class="lpj-floor-badge" style="color:${r.accent};">${r.floor}</span>
      <h3>${r.title}</h3>
      <p>${r.desc}</p>
      <div class="lpj-replaces-pill">Replaces: ${r.replaces}</div>
      <div style="margin-top:8px;"><a href="/login" class="lpj-btn lpj-btn-copper">Try this feature →</a></div>
    `;
    card.appendChild(screen);
    card.appendChild(body);
    grid.appendChild(card);
  }
}

function initExperience() {
  const soundBtn = document.getElementById('lpj-sound-btn');
  soundBtn?.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    soundBtn.setAttribute('aria-pressed', soundEnabled ? 'true' : 'false');
    soundBtn.textContent = soundEnabled ? 'Sound On' : 'Sound Off';
    if (soundEnabled) playCue(520, 0.16, 660);
  });

  if (REDUCED_MOTION) {
    initAccessPass();
    renderStaticFallback();
    return;
  }

  const canvas = document.getElementById('lpj-canvas');
  const runway = document.getElementById('lpj-scroll-runway');
  const nav = document.getElementById('lpj-nav');
  const progressFill = document.getElementById('lpj-progress-fill');
  const telLabel = document.getElementById('lpj-tel-label');
  const heroOverlay = document.getElementById('lpj-beat-hero');
  const transitOverlay = document.getElementById('lpj-beat-transit');
  const transitPill = document.getElementById('lpj-transit-pill');
  const transitTitle = document.getElementById('lpj-transit-title');
  const transitCopy = document.getElementById('lpj-transit-copy');
  const roomHud = document.getElementById('lpj-room-hud');
  const roomFloor = document.getElementById('lpj-room-floor');
  const roomDot = document.getElementById('lpj-room-dot');
  const roomTitle = document.getElementById('lpj-room-title');
  const roomDesc = document.getElementById('lpj-room-desc');
  const roomReplaces = document.getElementById('lpj-room-replaces');
  const climaxBadge = document.getElementById('lpj-climax-badge');
  const finaleOverlay = document.getElementById('lpj-beat-finale');
  const flashEl = document.getElementById('lpj-pulse-flash');
  const atmosWash = document.getElementById('lpj-atmos-wash');
  const flareEl = document.getElementById('lpj-flare');
  const crosshairs = document.getElementById('lpj-crosshairs');
  const altWrap = document.getElementById('lpj-altitude');
  const altKm = document.getElementById('lpj-alt-km');
  const blueprintWm = document.getElementById('lpj-blueprint-wm');
  const msFloor = document.getElementById('lpj-ms-floor');
  const msPass = document.getElementById('lpj-ms-pass');
  const skipBtn = document.getElementById('lpj-skip-intro');
  const tearTicket = document.getElementById('lpj-tear-ticket');
  const tearBtn = document.getElementById('lpj-tear-btn');
  const dots = Array.from(document.querySelectorAll('.lpj-dot'));

  let renderer = null;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  } catch {
    initAccessPass();
    renderStaticFallback();
    return;
  }

  const isMobile = window.innerWidth < 820;
  let pixelRatio = Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2);
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.18;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#05070B');
  scene.fog = new THREE.FogExp2('#07090d', 0.0028);

  const camera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 0.2, 650);
  const world = createJourneyWorld(THREE, scene, isMobile ? 'low' : 'high');

  // Dynamic diegetic CanvasTexture repaint whenever visitor types their business name!
  let lastSyncedWs = 'LeadPulse';
  const repaintWorldScreens = (wsName) => {
    const clean = (wsName || 'LeadPulse').trim();
    if (clean === lastSyncedWs) return;
    lastSyncedWs = clean;
    if (world.animated.laptopScreenMat) {
      world.animated.laptopScreenMat.map?.dispose();
      world.animated.laptopScreenMat.map = createLeadPulseScreenTexture(THREE, 'moon_laptop', { workspaceName: clean });
      world.animated.laptopScreenMat.needsUpdate = true;
    }
    world.animated.roomScreenMats.forEach((entry) => {
      entry.mat.map?.dispose();
      entry.mat.map = createLeadPulseScreenTexture(THREE, entry.screenId, { workspaceName: clean });
      entry.mat.needsUpdate = true;
    });
  };
  initAccessPass(repaintWorldScreens);

  let targetProgress = 0;
  let currentProgress = 0;
  let autoFlying = false;
  let autoStart = 0;
  let autoFrom = 0;
  let autoTo = 0.50;
  let autoDur = 3100;
  let activeRoomIdx = -1;
  let activeDotIdx = 0;
  let mouseX = 0;
  let mouseY = 0;
  let isHidden = document.hidden;
  let clockT = 0;
  let wireframeFlash = 0;
  let frameTimes = [];
  let qualityDropped = false;

  const scrollToProgress = (p, instant = false) => {
    const clamped = Math.max(0, Math.min(1, p));
    const maxScroll = Math.max(1, (runway?.offsetHeight || 1000) - window.innerHeight);
    window.scrollTo({ top: clamped * maxScroll, behavior: instant ? 'instant' : 'smooth' });
    if (instant) { targetProgress = clamped; currentProgress = clamped; }
  };

  function flashBlueprint(label) {
    wireframeFlash = 1.0;
    if (blueprintWm) {
      blueprintWm.textContent = label;
      blueprintWm.classList.remove('hidden');
      blueprintWm.classList.add('is-flash');
      setTimeout(() => blueprintWm.classList.remove('is-flash'), 280);
      setTimeout(() => { if (wireframeFlash < 0.08) blueprintWm.classList.add('hidden'); }, 620);
    }
  }

  function triggerLaunchDive() {
    tearTicket?.classList.add('is-tearing');
    if (flashEl) {
      flashEl.classList.add('is-flashing');
      setTimeout(() => flashEl.classList.remove('is-flashing'), 340);
    }
    if (world.animated.laptopPulseLight) {
      world.animated.laptopPulseLight.intensity = 11;
      setTimeout(() => { if (world.animated.laptopPulseLight) world.animated.laptopPulseLight.intensity = 2.4; }, 450);
    }
    playCue(190, 0.55, 68);
    setTimeout(() => {
      autoFlying = true;
      autoStart = performance.now();
      autoFrom = currentProgress;
      autoTo = 0.50;
      autoDur = 3200;
    }, 260);
  }

  function syncHud(p) {
    if (progressFill) progressFill.style.width = `${(p * 100).toFixed(2)}%`;
    nav?.classList.toggle('is-scrolled', p > 0.03);
    skipBtn?.classList.toggle('hidden', p >= 0.48);

    const isHero = p < 0.11;
    const isTransit = p >= 0.11 && p < 0.46;
    const isRooms = p >= 0.46 && p < 0.96;
    const isFinale = p >= 0.96;

    heroOverlay?.classList.toggle('hidden', !isHero);
    transitOverlay?.classList.toggle('hidden', !isTransit);
    roomHud?.classList.toggle('hidden', !isRooms);
    finaleOverlay?.classList.toggle('hidden', !isFinale);

    // WebLove Beat 2–3 overlays: Altitude scale, Anamorphic Flare, Crosshairs & Cobalt Atmosphere Wash
    const showAlt = p >= 0.10 && p < 0.44;
    altWrap?.classList.toggle('hidden', !showAlt);
    crosshairs?.classList.toggle('hidden', !(p >= 0.14 && p < 0.30));
    if (showAlt && altKm) {
      const altT = (p - 0.10) / 0.34;
      const kmVal = Math.max(0.2, Math.round(4383 * Math.pow(1 - Math.min(1, altT), 1.85)));
      altKm.textContent = kmVal.toLocaleString();
    }
    if (flareEl) {
      const flOp = p >= 0.12 && p < 0.32 ? Math.sin(((p - 0.12) / 0.20) * Math.PI) * 0.85 : 0;
      flareEl.style.opacity = flOp.toFixed(2);
    }
    if (atmosWash) {
      // Brief saturated cobalt-blue wash masking the cloud-to-city seam around p=0.35
      const wash = p >= 0.31 && p <= 0.39 ? Math.sin(((p - 0.31) / 0.08) * Math.PI) * 0.72 : 0;
      atmosWash.style.opacity = wash.toFixed(2);
    }

    // Persistent Miniature White Progress Stub updates live!
    if (isHero) {
      tearTicket?.classList.remove('is-tearing');
      if (telLabel) telLabel.textContent = 'MOON SHELTER · ORBIT 00';
      if (msFloor) { msFloor.textContent = 'FL —'; msFloor.classList.remove('is-done'); }
      if (msPass) msPass.classList.remove('is-done');
      setActiveDot(0);
    } else if (isTransit) {
      if (p < 0.27) {
        if (transitPill) transitPill.textContent = 'BEAT 02 · ORBITAL LOCK-ON';
        if (transitTitle) transitTitle.textContent = 'ACCELERATING TOWARD EARTH';
        if (transitCopy) transitCopy.textContent = 'Gliding past the lunar window toward glittering night city clusters.';
        if (telLabel) telLabel.textContent = 'DESCENT · LOCKING TARGET';
      } else if (p < 0.40) {
        if (transitPill) transitPill.textContent = 'BEAT 03 · ATMOSPHERE & CLOUDS';
        if (transitTitle) transitTitle.textContent = 'DIVING THROUGH NIGHT CLOUDS';
        if (transitCopy) transitCopy.textContent = 'Bursting through cloud cover into radial street-light warp.';
        if (telLabel) telLabel.textContent = 'ENTRY · CLOUD LAYER';
      } else {
        if (transitPill) transitPill.textContent = 'BEAT 04 · SKYSCRAPER APPROACH';
        if (transitTitle) transitTitle.textContent = '7 ILLUMINATED FLOORS';
        if (transitCopy) transitCopy.textContent = 'Every tool wired into one tower — entering Floor 01 now.';
        if (telLabel) telLabel.textContent = 'APPROACH · LEADPULSE TOWER';
      }
      setActiveDot(0);
    } else if (isRooms) {
      const idx = Math.max(0, Math.min(ROOMS.length - 1, Math.floor(((p - 0.46) / 0.50) * ROOMS.length)));
      if (idx !== activeRoomIdx) {
        const hadPrev = activeRoomIdx !== -1;
        activeRoomIdx = idx;
        const r = ROOMS[idx];
        if (roomFloor) { roomFloor.textContent = r.floor; roomFloor.style.color = r.accent; }
        if (roomDot) { roomDot.style.background = r.accent; roomDot.style.color = r.accent; }
        if (roomTitle) roomTitle.textContent = r.title;
        if (roomDesc) roomDesc.textContent = r.desc;
        if (roomReplaces) roomReplaces.textContent = `Replaces: ${r.replaces}`;
        if (telLabel) telLabel.textContent = r.tel;
        if (climaxBadge) climaxBadge.classList.toggle('hidden', idx !== 6);
        if (msFloor) { msFloor.textContent = r.short; msFloor.classList.add('is-done'); }
        if (msPass) msPass.classList.remove('is-done');
        if (hadPrev) flashBlueprint(r.wm);
        playCue(idx === 6 ? 520 : 280 + idx * 24, 0.14, idx === 6 ? 660 : 320 + idx * 20);
      }
      setActiveDot(idx + 1);
    } else {
      activeRoomIdx = -1;
      if (telLabel) telLabel.textContent = 'FINALE · ALL 7 FLOORS LIVE';
      if (msFloor) { msFloor.textContent = 'FL 07'; msFloor.classList.add('is-done'); }
      if (msPass) msPass.classList.add('is-done');
      setActiveDot(8);
    }
  }

  function setActiveDot(idx) {
    if (idx === activeDotIdx) return;
    activeDotIdx = idx;
    dots.forEach((d, i) => d.classList.toggle('is-active', i === idx));
  }

  function renderFrame(p) {
    const pos = world.camCurve.getPoint(Math.max(0, Math.min(1, p)));
    const look = world.lookCurve.getPoint(Math.max(0, Math.min(1, p)));
    const paraAmp = p < 0.12 ? 0.35 : p > 0.94 ? 1.4 : 0.24;
    camera.position.set(pos.x + mouseX * paraAmp, pos.y - mouseY * paraAmp * 0.5, pos.z);
    camera.lookAt(look);

    // Dynamic speed FOV widening
    let targetFov = 48;
    if (p > 0.10 && p < 0.44) {
      targetFov = 48 + Math.sin(((p - 0.10) / 0.34) * Math.PI) * 18;
    }
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * 0.12;
      camera.updateProjectionMatrix();
    }

    // Star streaks (Beat 2) + radial golden city warp tunnel (Beat 3 -> 4)
    if (world.animated.streakLines) {
      world.animated.streakLines.material.opacity =
        p > 0.11 && p < 0.31 ? Math.sin(((p - 0.11) / 0.20) * Math.PI) * 0.72 : 0;
    }
    if (world.animated.cityWarpLines) {
      world.animated.cityWarpLines.material.opacity =
        p > 0.34 && p < 0.46 ? Math.sin(((p - 0.34) / 0.12) * Math.PI) * 0.75 : 0;
    }

    // Architectural wireframe shell fade-out on room transitions
    if (world.animated.wireframeShell) {
      wireframeFlash = Math.max(0, wireframeFlash - 0.045);
      world.animated.wireframeShell.material.opacity = wireframeFlash * 0.65;
    }

    // Rooftop crown shifts to sage emerald on Floor 07 climax!
    if (world.animated.crownRing) {
      world.animated.crownRing.material.color.set(p >= 0.88 ? '#43A678' : '#5B9BFF');
      world.animated.crownRing.rotation.z = clockT * 0.45;
    }

    if (world.animated.earthMesh) world.animated.earthMesh.rotation.y = -0.35 + clockT * 0.018;
    if (world.animated.cloudSphere) world.animated.cloudSphere.rotation.y = 0.4 + clockT * 0.032;
    if (world.animated.aiOrb) {
      world.animated.aiOrb.position.y = world.floorCenters[3] + 0.05 + Math.sin(clockT * 2.2) * 0.16;
      world.animated.aiRings.forEach((ring, i) => {
        ring.rotation.z = clockT * (i === 0 ? 0.9 : -0.7);
        ring.rotation.y = clockT * 0.55;
      });
    }
    world.animated.dataPulses.forEach((dp) => {
      const u = (clockT * dp.speed + dp.offset) % 1;
      dp.mesh.position.set(dp.x, world.constants.BASE_Y + u * world.constants.totalH, dp.z);
    });
    world.animated.humans.forEach((h, i) => {
      if (h.userData.arm) h.userData.arm.rotation.x = Math.PI * 0.34 + Math.sin(clockT * 2.2 + i) * 0.08;
    });
    if (world.animated.towerBeacon) world.animated.towerBeacon.scale.setScalar(0.9 + Math.sin(clockT * 3.0) * 0.18);

    renderer.render(scene, camera);
  }

  let lastTs = performance.now();
  function animate(now) {
    if (isHidden) return;
    const dt = Math.min(0.08, (now - lastTs) / 1000);
    lastTs = now;
    clockT += dt;

    if (!qualityDropped && dt > 0 && frameTimes.length < 70) {
      frameTimes.push(dt);
      if (frameTimes.length === 70) {
        const avg = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
        if (avg > 0.036 && pixelRatio > 1) { pixelRatio = 1; renderer.setPixelRatio(1); qualityDropped = true; }
      }
    }

    if (autoFlying) {
      const u = Math.min(1, (now - autoStart) / autoDur);
      const eased = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
      targetProgress = autoFrom + (autoTo - autoFrom) * eased;
      currentProgress = targetProgress;
      scrollToProgress(targetProgress, true);
      if (u >= 1) autoFlying = false;
    } else {
      currentProgress += (targetProgress - currentProgress) * 0.095;
    }

    syncHud(currentProgress);
    renderFrame(currentProgress);
    window.requestAnimationFrame(animate);
  }

  window.addEventListener('scroll', () => {
    if (autoFlying) return;
    const maxScroll = Math.max(1, (runway?.offsetHeight || 1000) - window.innerHeight);
    targetProgress = Math.max(0, Math.min(1, window.scrollY / maxScroll));
  }, { passive: true });
  window.addEventListener('pointermove', (e) => {
    mouseX = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
    mouseY = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
  }, { passive: true });
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    isHidden = document.hidden;
    if (!isHidden) { lastTs = performance.now(); window.requestAnimationFrame(animate); }
  });

  // Wire Tear-to-Enter stub (click OR drag right!) + "Let's Get Started" button
  let dragStartX = null;
  tearBtn?.addEventListener('pointerdown', (e) => { dragStartX = e.clientX; });
  window.addEventListener('pointermove', (e) => {
    if (dragStartX == null) return;
    if (e.clientX - dragStartX > 36) { dragStartX = null; triggerLaunchDive(); }
  });
  window.addEventListener('pointerup', () => { dragStartX = null; });
  tearBtn?.addEventListener('click', triggerLaunchDive);
  document.getElementById('lpj-btn-get-started')?.addEventListener('click', triggerLaunchDive);

  document.getElementById('lpj-scroll-hint')?.addEventListener('click', () => scrollToProgress(0.22));
  document.getElementById('lpj-skip-intro')?.addEventListener('click', () => { autoFlying = false; scrollToProgress(0.50); });
  document.getElementById('lpj-back-to-moon')?.addEventListener('click', () => { autoFlying = false; scrollToProgress(0); });
  document.getElementById('lpj-mini-stub')?.addEventListener('click', () => { autoFlying = false; scrollToProgress(1.0); });
  document.getElementById('lpj-brand-top')?.addEventListener('click', (e) => { e.preventDefault(); autoFlying = false; scrollToProgress(0); });

  document.querySelectorAll('[data-jump-progress]').forEach((el) => {
    el.addEventListener('click', () => { autoFlying = false; scrollToProgress(Number(el.dataset.jumpProgress || 0)); });
  });
  dots.forEach((dot) => {
    dot.addEventListener('click', () => { autoFlying = false; scrollToProgress(DOT_PROGRESS[Number(dot.dataset.dotIdx || 0)] ?? 0); });
  });

  const stepRoom = (dir) => {
    autoFlying = false;
    const next = Math.max(0, Math.min(ROOMS.length - 1, (activeRoomIdx < 0 ? 0 : activeRoomIdx) + dir));
    scrollToProgress(ROOMS[next].progress);
  };
  document.getElementById('lpj-room-prev')?.addEventListener('click', () => stepRoom(-1));
  document.getElementById('lpj-room-next')?.addEventListener('click', () => stepRoom(1));
  window.addEventListener('keydown', (e) => {
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    if (e.key === 'ArrowRight') { e.preventDefault(); stepRoom(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); stepRoom(-1); }
  });

  window.__lpJourney = {
    getProgress: () => currentProgress,
    setProgress: (p) => {
      autoFlying = false;
      const clamped = Math.max(0, Math.min(1, Number(p) || 0));
      scrollToProgress(clamped, true);
      targetProgress = clamped;
      currentProgress = clamped;
      syncHud(clamped);
      renderFrame(clamped);
    },
    rooms: ROOMS,
  };

  syncHud(0);
  renderFrame(0);
  window.requestAnimationFrame(animate);
}

initExperience();
