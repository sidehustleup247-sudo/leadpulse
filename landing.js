// LeadPulse /welcome — Decoupled Timeline Controller for Moon-to-Earth 3D Journey
// Modular engine: swap createJourneyWorld() with a pre-rendered video/frame scrubber anytime.

import * as THREE from '/vendor/three/three.module.js';
import { createLeadPulseScreenCanvas } from './landing-textures.js';
import { createJourneyWorld } from './landing-world.js';

const REDUCED_MOTION =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const ROOMS = [
  {
    floor: 'FLOOR 01 / 07',
    title: 'Funnels & Websites',
    desc: 'Build high-converting funnels, surveys & sites in minutes — no extra tools.',
    replaces: 'ClickFunnels · Leadpages · Wix',
    accent: '#DF8A5B',
    progress: 0.50,
    screenId: 'room_1',
    tel: 'FLOOR 01 · FUNNELS & SITES',
  },
  {
    floor: 'FLOOR 02 / 07',
    title: 'CRM & B2B Lead Finder',
    desc: 'Find local B2B prospects on a live map, score leads & close deals in one pipeline.',
    replaces: 'HubSpot · ActiveCampaign · Apollo',
    accent: '#43A678',
    progress: 0.571,
    screenId: 'room_2',
    tel: 'FLOOR 02 · CRM & MAP FINDER',
  },
  {
    floor: 'FLOOR 03 / 07',
    title: 'Unified Inbox & Social DMs',
    desc: 'Every text, email, WhatsApp & DM together in one calm real-time inbox.',
    replaces: 'Podium · Skipio · Mailchimp',
    accent: '#DF8A5B',
    progress: 0.643,
    screenId: 'room_3',
    tel: 'FLOOR 03 · UNIFIED INBOX',
  },
  {
    floor: 'FLOOR 04 / 07',
    title: '24/7 AI Agent & Voice Receptionist',
    desc: 'AI answers chats & phone calls 24/7 and books qualified leads while you sleep.',
    replaces: '24/7 Receptionist · Call Bots',
    accent: '#43A678',
    progress: 0.714,
    screenId: 'room_4',
    tel: 'FLOOR 04 · AI NIGHT SHIFT',
  },
  {
    floor: 'FLOOR 05 / 07',
    title: 'Workflows & Calendars',
    desc: 'Connect calendars and drag-and-drop automations so every follow-up fires on time.',
    replaces: 'Calendly · Keap · Zapier',
    accent: '#DF8A5B',
    progress: 0.786,
    screenId: 'room_5',
    tel: 'FLOOR 05 · WORKFLOWS & CAL',
  },
  {
    floor: 'FLOOR 06 / 07',
    title: 'Courses, Community & Store',
    desc: 'Sell courses, run thriving communities & ship products from one branded portal.',
    replaces: 'Kajabi · Skool · Shopify',
    accent: '#43A678',
    progress: 0.857,
    screenId: 'room_6',
    tel: 'FLOOR 06 · PORTAL & STORE',
  },
  {
    floor: 'FLOOR 07 / 07',
    title: 'Analytics, Calls & E-Sign Penthouse',
    desc: 'Track every ad dollar, automate reviews, sign contracts & prove ROI in real time.',
    replaces: 'AgencyAnalytics · CallRail · DocuSign · Birdeye',
    accent: '#FFC978',
    progress: 0.929,
    screenId: 'room_7',
    tel: 'FLOOR 07 · PENTHOUSE SUITE',
  },
];

// Dots map: 0 = Moon, 1..7 = Floors 1..7, 8 = Finale
const DOT_PROGRESS = [0, 0.50, 0.571, 0.643, 0.714, 0.786, 0.857, 0.929, 1.0];

function hashSerial(str) {
  let h = 482;
  const s = String(str || '').trim().toUpperCase();
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 99999;
  return `LP-${String(Math.max(100, h)).padStart(5, '0')}`;
}

function initAccessPass() {
  const ticket = document.getElementById('lpj-ticket');
  const form = document.getElementById('lpj-pass-form');
  const bizInput = document.getElementById('lpj-input-biz');
  const emailInput = document.getElementById('lpj-input-email');
  const holderOut = document.getElementById('lpj-pass-holder');
  const emailOut = document.getElementById('lpj-pass-email-out');
  const serialOut = document.getElementById('lpj-pass-serial');
  const stubOut = document.getElementById('lpj-stub-serial');

  const sync = () => {
    const biz = (bizInput?.value || '').trim();
    const em = (emailInput?.value || '').trim();
    const serial = hashSerial(biz || em || 'LeadPulse');
    if (holderOut) holderOut.textContent = biz ? biz.toUpperCase() : 'YOUR WORKSPACE';
    if (emailOut) emailOut.textContent = em || 'you@company.com';
    if (serialOut) serialOut.textContent = `#${serial}`;
    if (stubOut) stubOut.textContent = serial;
  };
  bizInput?.addEventListener('input', sync);
  emailInput?.addEventListener('input', sync);
  sync();

  if (ticket && !REDUCED_MOTION) {
    let raf = null;
    let state = { rx: 0, ry: 0, mx: 50, my: 40 };
    const apply = () => {
      ticket.style.setProperty('--rx', `${state.rx.toFixed(2)}deg`);
      ticket.style.setProperty('--ry', `${state.ry.toFixed(2)}deg`);
      ticket.style.setProperty('--mx', `${state.mx.toFixed(1)}%`);
      ticket.style.setProperty('--my', `${state.my.toFixed(1)}%`);
      raf = null;
    };
    ticket.addEventListener('pointermove', (e) => {
      const r = ticket.getBoundingClientRect();
      const px = (e.clientX - r.left) / Math.max(1, r.width);
      const py = (e.clientY - r.top) / Math.max(1, r.height);
      state = { rx: -(py - 0.5) * 11, ry: (px - 0.5) * 14, mx: px * 100, my: py * 100 };
      if (!raf) raf = window.requestAnimationFrame(apply);
    });
    ticket.addEventListener('pointerleave', () => {
      state = { rx: 0, ry: 0, mx: 50, my: 40 };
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
  document.getElementById('lpj-stage-wrap')?.classList.add('hidden');
  document.querySelector('.lpj-stage-wrap')?.classList.add('hidden');
  document.getElementById('lpj-scroll-runway')?.classList.add('hidden');
  document.getElementById('lpj-skip-intro')?.classList.add('hidden');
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
  initAccessPass();

  if (REDUCED_MOTION) {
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
  const finaleOverlay = document.getElementById('lpj-beat-finale');
  const flashEl = document.getElementById('lpj-pulse-flash');
  const skipBtn = document.getElementById('lpj-skip-intro');
  const dots = Array.from(document.querySelectorAll('.lpj-dot'));

  // Probe WebGL2/WebGL gracefully — fall back to static storyboard if disabled
  let renderer = null;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  } catch {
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

  // State
  let targetProgress = 0;
  let currentProgress = 0;
  let autoFlying = false;
  let autoStart = 0;
  let autoFrom = 0;
  let autoTo = 0.50;
  let autoDur = 2800;
  let activeRoomIdx = -1;
  let activeDotIdx = 0;
  let mouseX = 0;
  let mouseY = 0;
  let isHidden = document.hidden;
  let clockT = 0;
  let frameTimes = [];
  let qualityDropped = false;

  const scrollToProgress = (p, instant = false) => {
    const clamped = Math.max(0, Math.min(1, p));
    const maxScroll = Math.max(1, (runway?.offsetHeight || 1000) - window.innerHeight);
    window.scrollTo({ top: clamped * maxScroll, behavior: instant ? 'instant' : 'smooth' });
    if (instant) {
      targetProgress = clamped;
      currentProgress = clamped;
    }
  };

  function syncHud(p) {
    if (progressFill) progressFill.style.width = `${(p * 100).toFixed(2)}%`;
    nav?.classList.toggle('is-scrolled', p > 0.03);
    skipBtn?.classList.toggle('hidden', p >= 0.48);

    const isHero = p < 0.12;
    const isTransit = p >= 0.12 && p < 0.46;
    const isRooms = p >= 0.46 && p < 0.96;
    const isFinale = p >= 0.96;

    heroOverlay?.classList.toggle('hidden', !isHero);
    transitOverlay?.classList.toggle('hidden', !isTransit);
    roomHud?.classList.toggle('hidden', !isRooms);
    finaleOverlay?.classList.toggle('hidden', !isFinale);

    if (isHero) {
      if (telLabel) telLabel.textContent = 'MOON SHELTER · ORBIT 00';
      setActiveDot(0);
    } else if (isTransit) {
      if (p < 0.28) {
        if (transitPill) transitPill.textContent = 'BEAT 02 · MOON → EARTH PLUNGE';
        if (transitTitle) transitTitle.textContent = 'ACCELERATING TOWARD EARTH';
        if (transitCopy) transitCopy.textContent = 'Gliding past the lunar window through deep space toward glittering night cities.';
        if (telLabel) telLabel.textContent = 'DESCENT · 384,400 KM → EARTH';
      } else if (p < 0.41) {
        if (transitPill) transitPill.textContent = 'BEAT 03 · ATMOSPHERE & CLOUDS';
        if (transitTitle) transitTitle.textContent = 'DIVING THROUGH NIGHT CLOUDS';
        if (transitCopy) transitCopy.textContent = 'Locking onto glowing continental networks, highways, and the skyline below.';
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
        activeRoomIdx = idx;
        const r = ROOMS[idx];
        if (roomFloor) { roomFloor.textContent = r.floor; roomFloor.style.color = r.accent; }
        if (roomDot) { roomDot.style.background = r.accent; roomDot.style.color = r.accent; }
        if (roomTitle) roomTitle.textContent = r.title;
        if (roomDesc) roomDesc.textContent = r.desc;
        if (roomReplaces) roomReplaces.textContent = `Replaces: ${r.replaces}`;
        if (telLabel) telLabel.textContent = r.tel;
      }
      setActiveDot(idx + 1);
    } else {
      if (telLabel) telLabel.textContent = 'FINALE · ALL 7 FLOORS LIVE';
      setActiveDot(8);
    }
  }

  function setActiveDot(idx) {
    if (idx === activeDotIdx) return;
    activeDotIdx = idx;
    dots.forEach((d, i) => d.classList.toggle('is-active', i === idx));
  }

  function renderFrame(p) {
    // Smooth CatmullRomCurve3 camera & lookAt
    const pos = world.camCurve.getPoint(Math.max(0, Math.min(1, p)));
    const look = world.lookCurve.getPoint(Math.max(0, Math.min(1, p)));

    // Gentle mouse parallax (calm inside rooms, subtle on Moon & Finale)
    const paraAmp = p < 0.14 ? 0.35 : p > 0.94 ? 1.4 : 0.25;
    camera.position.set(pos.x + mouseX * paraAmp, pos.y - mouseY * paraAmp * 0.5, pos.z);
    camera.lookAt(look);

    // Dynamic FOV speed sensation during Beat 2–3 plunge!
    let targetFov = 48;
    if (p > 0.10 && p < 0.44) {
      const mid = Math.sin(((p - 0.10) / 0.34) * Math.PI);
      targetFov = 48 + mid * 18;
    }
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * 0.12;
      camera.updateProjectionMatrix();
    }

    // Animate speed-streak lines during Moon -> Earth plunge
    if (world.animated.streakLines) {
      const showStreak = p > 0.11 && p < 0.34 ? Math.sin(((p - 0.11) / 0.23) * Math.PI) : 0;
      world.animated.streakLines.material.opacity = showStreak * 0.72;
    }

    // Ambient living motion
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
      h.position.y += Math.sin(clockT * 1.4 + i) * 0.0005;
      if (h.userData.arm) h.userData.arm.rotation.x = Math.PI * 0.34 + Math.sin(clockT * 2.2 + i) * 0.08;
    });
    if (world.animated.towerBeacon) {
      world.animated.towerBeacon.scale.setScalar(0.9 + Math.sin(clockT * 3.0) * 0.18);
    }

    renderer.render(scene, camera);
  }

  let lastTs = performance.now();
  function animate(now) {
    if (isHidden) return;
    const dt = Math.min(0.08, (now - lastTs) / 1000);
    lastTs = now;
    clockT += dt;

    // Auto-scale pixel ratio down cleanly if weak GPU averages < 28fps
    if (!qualityDropped && dt > 0 && frameTimes.length < 70) {
      frameTimes.push(dt);
      if (frameTimes.length === 70) {
        const avg = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
        if (avg > 0.036 && pixelRatio > 1) {
          pixelRatio = 1;
          renderer.setPixelRatio(1);
          qualityDropped = true;
        }
      }
    }

    if (autoFlying) {
      const elapsed = now - autoStart;
      const u = Math.min(1, elapsed / autoDur);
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

  // Events
  const onScroll = () => {
    if (autoFlying) return;
    const maxScroll = Math.max(1, (runway?.offsetHeight || 1000) - window.innerHeight);
    targetProgress = Math.max(0, Math.min(1, window.scrollY / maxScroll));
  };
  window.addEventListener('scroll', onScroll, { passive: true });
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

  // Opening cinematic click: cursor flash + emerald/copper pulse + auto-dive flight!
  document.getElementById('lpj-btn-get-started')?.addEventListener('click', () => {
    if (flashEl) {
      flashEl.classList.add('is-flashing');
      setTimeout(() => flashEl.classList.remove('is-flashing'), 340);
    }
    if (world.animated.laptopPulseLight) {
      world.animated.laptopPulseLight.intensity = 10;
      setTimeout(() => { if (world.animated.laptopPulseLight) world.animated.laptopPulseLight.intensity = 2.4; }, 450);
    }
    autoFlying = true;
    autoStart = performance.now();
    autoFrom = currentProgress;
    autoTo = 0.50;
    autoDur = 3100;
  });

  document.getElementById('lpj-scroll-hint')?.addEventListener('click', () => scrollToProgress(0.22));
  document.getElementById('lpj-skip-intro')?.addEventListener('click', () => { autoFlying = false; scrollToProgress(0.50); });
  document.getElementById('lpj-back-to-moon')?.addEventListener('click', () => { autoFlying = false; scrollToProgress(0); });
  document.getElementById('lpj-brand-top')?.addEventListener('click', (e) => { e.preventDefault(); autoFlying = false; scrollToProgress(0); });

  document.querySelectorAll('[data-jump-progress]').forEach((el) => {
    el.addEventListener('click', () => {
      autoFlying = false;
      scrollToProgress(Number(el.dataset.jumpProgress || 0));
    });
  });

  dots.forEach((dot) => {
    dot.addEventListener('click', () => {
      autoFlying = false;
      scrollToProgress(DOT_PROGRESS[Number(dot.dataset.dotIdx || 0)] ?? 0);
    });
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

  // Expose deterministic inspection hook for automated visual checks / future Blender scrubber swap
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

  onScroll();
  syncHud(0);
  renderFrame(0);
  window.requestAnimationFrame(animate);
}

initExperience();
