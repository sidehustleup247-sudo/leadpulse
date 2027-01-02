// Procedural high-resolution CanvasTexture generators for LeadPulse /welcome
// Zero external images or CDN URLs — runs identically offline, locally, and on Render.

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function seededRand(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function drawLpBadge(ctx, cx, cy, r) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#B45023';
  ctx.fill();
  ctx.clip();
  ctx.translate(cx, cy);
  const k = (r / 50) * 0.9;
  ctx.scale(k, k);
  ctx.translate(-57, -54);
  ctx.fillStyle = '#ffffff';
  const lPath = new Path2D('M23 19h12.5v39c0 3 1.4 4.4 4.2 4.4h1.8v11h-4.6C28.2 73.4 23 68 23 58.6V19Z');
  const pPath = new Path2D('M46 35h12v5.3c3.1-3.9 7.5-6.3 12.9-6.3 11 0 18.9 8.6 18.9 20.6S81.9 75.2 70.9 75.2c-5.2 0-9.5-2-12.5-5.4V112H46V35Zm22 10.4c-5.8 0-9.8 4-9.8 9.2s4 9.2 9.8 9.2 9.6-4 9.6-9.2-3.8-9.2-9.6-9.2Z');
  ctx.fill(lPath);
  ctx.fill(pPath, 'evenodd');
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/**
 * Generates high-detail night Earth albedo, golden city-lights emissive map, and swirling clouds.
 */
export function createEarthTextures(THREE) {
  const W = 2048;
  const H = 1024;
  const rand = seededRand(42077);

  const albedoCanvas = makeCanvas(W, H);
  const aCtx = albedoCanvas.getContext('2d');
  const nightCanvas = makeCanvas(W, H);
  const nCtx = nightCanvas.getContext('2d');

  // Deep ocean gradient
  const ocean = aCtx.createLinearGradient(0, 0, 0, H);
  ocean.addColorStop(0, '#0c1d36');
  ocean.addColorStop(0.25, '#071428');
  ocean.addColorStop(0.5, '#050f20');
  ocean.addColorStop(0.75, '#071428');
  ocean.addColorStop(1, '#0c1d36');
  aCtx.fillStyle = ocean;
  aCtx.fillRect(0, 0, W, H);

  nCtx.fillStyle = '#000000';
  nCtx.fillRect(0, 0, W, H);

  // Stylized continent silhouettes (lat/lon projected roughly to equirectangular)
  const continents = [
    // North America
    [[240, 210], [420, 150], [600, 185], [645, 290], [565, 380], [490, 445], [460, 495], [400, 455], [345, 385], [270, 310]],
    // South America
    [[515, 515], [620, 540], [690, 625], [655, 760], [585, 865], [550, 820], [525, 690], [490, 585]],
    // Europe
    [[940, 210], [1085, 175], [1165, 225], [1145, 320], [1020, 345], [935, 315]],
    // Africa
    [[935, 365], [1095, 360], [1205, 465], [1185, 610], [1110, 770], [1035, 760], [990, 595], [915, 470]],
    // Asia
    [[1145, 165], [1480, 145], [1710, 210], [1690, 365], [1560, 445], [1415, 475], [1305, 440], [1215, 365], [1155, 290]],
    // India & SE Asia peninsula
    [[1335, 405], [1410, 415], [1385, 545], [1345, 515]],
    // Australia
    [[1560, 645], [1715, 635], [1765, 730], [1695, 815], [1565, 775]],
    // Japan / UK / Greenland accents
    [[745, 110], [860, 105], [840, 185], [750, 175]],
    [[1695, 280], [1735, 305], [1710, 370], [1685, 340]],
  ];

  // Fill land masses with rich dark slate/olive-night relief
  for (const pts of continents) {
    aCtx.beginPath();
    pts.forEach(([x, y], i) => (i === 0 ? aCtx.moveTo(x, y) : aCtx.lineTo(x, y)));
    aCtx.closePath();
    const lg = aCtx.createLinearGradient(0, 120, 0, 860);
    lg.addColorStop(0, '#1e2c3a');
    lg.addColorStop(0.5, '#192622');
    lg.addColorStop(1, '#1f2833');
    aCtx.fillStyle = lg;
    aCtx.fill();
    aCtx.strokeStyle = 'rgba(91, 155, 255, 0.22)';
    aCtx.lineWidth = 3;
    aCtx.stroke();
  }

  // Subtle polar ice caps
  const capN = aCtx.createLinearGradient(0, 0, 0, 105);
  capN.addColorStop(0, 'rgba(200, 222, 250, 0.45)');
  capN.addColorStop(1, 'rgba(200, 222, 250, 0)');
  aCtx.fillStyle = capN;
  aCtx.fillRect(0, 0, W, 105);

  // Realistic glowing night city hubs + interconnected golden highway webs
  const hubs = [
    // North America (featured front-facing hemisphere)
    [350, 300, 26], [385, 355, 24], [435, 315, 20], [495, 330, 34], [545, 310, 42],
    [525, 375, 28], [465, 415, 24], [420, 440, 18], [565, 275, 26], [315, 255, 16],
    // Europe
    [965, 265, 36], [1015, 255, 34], [1045, 290, 30], [1085, 245, 26], [1125, 275, 24],
    [995, 310, 22], [1065, 315, 22],
    // Africa & Middle East
    [1135, 405, 26], [1195, 420, 28], [1075, 385, 18], [1065, 735, 16], [1165, 560, 14],
    // South America
    [655, 675, 26], [625, 710, 22], [585, 770, 20], [555, 595, 16],
    // India & Asia
    [1360, 455, 38], [1345, 495, 26], [1395, 435, 32], [1485, 395, 28], [1565, 345, 40],
    [1600, 395, 34], [1645, 310, 30], [1705, 325, 36], [1510, 465, 22],
    // Australia
    [1720, 745, 18], [1690, 775, 14], [1585, 750, 10],
  ];

  // Connect nearby hubs with delicate golden fiber/highway webs
  nCtx.lineWidth = 1.1;
  for (let i = 0; i < hubs.length; i++) {
    for (let j = i + 1; j < hubs.length; j++) {
      const dx = hubs[i][0] - hubs[j][0];
      const dy = hubs[i][1] - hubs[j][1];
      const dist = Math.hypot(dx, dy);
      if (dist < 135) {
        nCtx.strokeStyle = `rgba(255, 194, 110, ${(0.22 * (1 - dist / 135)).toFixed(3)})`;
        nCtx.beginPath();
        nCtx.moveTo(hubs[i][0], hubs[i][1]);
        nCtx.quadraticCurveTo(
          (hubs[i][0] + hubs[j][0]) / 2 + (rand() - 0.5) * 20,
          (hubs[i][1] + hubs[j][1]) / 2 + (rand() - 0.5) * 20,
          hubs[j][0],
          hubs[j][1]
        );
        nCtx.stroke();
      }
    }
  }

  // City glow halos & sparkling micro-clusters
  for (const [hx, hy, radius] of hubs) {
    const glow = nCtx.createRadialGradient(hx, hy, 1, hx, hy, radius * 1.45);
    glow.addColorStop(0, 'rgba(255, 232, 182, 0.92)');
    glow.addColorStop(0.32, 'rgba(255, 193, 104, 0.52)');
    glow.addColorStop(0.7, 'rgba(223, 138, 91, 0.14)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    nCtx.fillStyle = glow;
    nCtx.beginPath();
    nCtx.arc(hx, hy, radius * 1.45, 0, Math.PI * 2);
    nCtx.fill();

    const dots = Math.floor(radius * 2.2);
    for (let k = 0; k < dots; k++) {
      const ang = rand() * Math.PI * 2;
      const dist = Math.pow(rand(), 0.72) * radius * 1.65;
      const px = hx + Math.cos(ang) * dist;
      const py = hy + Math.sin(ang) * dist * 0.72;
      const sz = 0.8 + rand() * 1.8;
      nCtx.fillStyle = rand() > 0.2 ? '#FFD58C' : rand() > 0.5 ? '#DF8A5B' : '#FFF4DC';
      nCtx.globalAlpha = 0.35 + rand() * 0.65;
      nCtx.fillRect(px, py, sz, sz);
    }
    nCtx.globalAlpha = 1;
  }

  // Soft swirling cloud layer
  const cloudCanvas = makeCanvas(1024, 512);
  const cCtx = cloudCanvas.getContext('2d');
  cCtx.clearRect(0, 0, 1024, 512);
  for (let i = 0; i < 140; i++) {
    const cx = rand() * 1024;
    const cy = 48 + rand() * 416;
    const rx = 28 + rand() * 120;
    const ry = 8 + rand() * 28;
    const g = cCtx.createRadialGradient(cx, cy, 2, cx, cy, rx);
    g.addColorStop(0, `rgba(218, 232, 255, ${(0.08 + rand() * 0.17).toFixed(3)})`);
    g.addColorStop(1, 'rgba(218, 232, 255, 0)');
    cCtx.save();
    cCtx.translate(cx, cy);
    cCtx.rotate((rand() - 0.5) * 0.32);
    cCtx.scale(1, ry / rx);
    cCtx.fillStyle = g;
    cCtx.beginPath();
    cCtx.arc(0, 0, rx, 0, Math.PI * 2);
    cCtx.fill();
    cCtx.restore();
  }

  const albedoTex = new THREE.CanvasTexture(albedoCanvas);
  albedoTex.colorSpace = THREE.SRGBColorSpace;
  albedoTex.anisotropy = 4;

  const nightTex = new THREE.CanvasTexture(nightCanvas);
  nightTex.colorSpace = THREE.SRGBColorSpace;
  nightTex.anisotropy = 4;

  const cloudTex = new THREE.CanvasTexture(cloudCanvas);
  cloudTex.colorSpace = THREE.SRGBColorSpace;

  return { albedoTex, nightTex, cloudTex };
}

/**
 * Generates soft circular cloud puff sprite texture for volumetric night cloud dive.
 */
export function createCloudPuffTexture(THREE) {
  const c = makeCanvas(256, 256);
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(128, 120, 10, 128, 128, 122);
  g.addColorStop(0, 'rgba(202, 218, 248, 0.55)');
  g.addColorStop(0.45, 'rgba(84, 104, 148, 0.28)');
  g.addColorStop(0.75, 'rgba(24, 30, 48, 0.1)');
  g.addColorStop(1, 'rgba(10, 12, 20, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates textured dark basalt lunar regolith floor texture.
 */
export function createMoonFloorTexture(THREE) {
  const c = makeCanvas(512, 512);
  const ctx = c.getContext('2d');
  const rand = seededRand(1969);
  ctx.fillStyle = '#181615';
  ctx.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 420; i++) {
    const x = rand() * 512;
    const y = rand() * 512;
    const r = 1 + rand() * 6;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(245, 242, 236, 0.04)' : 'rgba(0,0,0,0.22)';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  // Architectural panel seams
  ctx.strokeStyle = 'rgba(223, 138, 91, 0.09)';
  ctx.lineWidth = 1;
  for (let g = 0; g <= 512; g += 128) {
    ctx.beginPath(); ctx.moveTo(g, 0); ctx.lineTo(g, 512); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, g); ctx.lineTo(512, g); ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates illuminated night skyscraper window facade texture.
 */
export function createSkyscraperFacadeTexture(THREE, seed = 101) {
  const c = makeCanvas(256, 512);
  const ctx = c.getContext('2d');
  const rand = seededRand(seed);
  ctx.fillStyle = '#0c0e13';
  ctx.fillRect(0, 0, 256, 512);

  const cols = 10;
  const rows = 28;
  const cw = 256 / cols;
  const rh = 512 / rows;

  for (let r = 0; r < rows; r++) {
    const bandChance = 0.25 + rand() * 0.45;
    for (let col = 0; col < cols; col++) {
      if (rand() < bandChance) {
        const pick = rand();
        if (pick < 0.62) ctx.fillStyle = `rgba(245, 214, 168, ${(0.25 + rand() * 0.55).toFixed(2)})`;
        else if (pick < 0.85) ctx.fillStyle = `rgba(170, 204, 255, ${(0.18 + rand() * 0.36).toFixed(2)})`;
        else ctx.fillStyle = `rgba(223, 138, 91, ${(0.35 + rand() * 0.5).toFixed(2)})`;
      } else {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.025)';
      }
      ctx.fillRect(col * cw + 4, r * rh + 4, cw - 8, rh - 8);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates glowing golden/copper night city highway & avenue grid texture.
 */
export function createHighwayGridTexture(THREE) {
  const c = makeCanvas(1024, 1024);
  const ctx = c.getContext('2d');
  const rand = seededRand(9001);
  ctx.fillStyle = '#06080d';
  ctx.fillRect(0, 0, 1024, 1024);

  // Subtle blocks
  for (let y = 0; y < 1024; y += 64) {
    for (let x = 0; x < 1024; x += 64) {
      ctx.fillStyle = rand() > 0.45 ? '#0b0e15' : '#080b10';
      ctx.fillRect(x + 4, y + 4, 56, 56);
    }
  }

  // Secondary streets
  ctx.strokeStyle = 'rgba(255, 198, 120, 0.16)';
  ctx.lineWidth = 1.5;
  for (let p = 0; p <= 1024; p += 64) {
    ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, 1024); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(1024, p); ctx.stroke();
  }

  // Major glowing arteries leading toward central LeadPulse tower
  ctx.strokeStyle = 'rgba(223, 138, 91, 0.52)';
  ctx.lineWidth = 4;
  for (const p of [256, 512, 768]) {
    ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, 1024); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(1024, p); ctx.stroke();
  }

  // Streetlight bokeh sparkles
  for (let i = 0; i < 650; i++) {
    const px = Math.round(rand() * 16) * 64 + (rand() - 0.5) * 4;
    const py = rand() * 1024;
    ctx.fillStyle = rand() > 0.25 ? 'rgba(255, 212, 136, 0.85)' : 'rgba(67, 166, 120, 0.55)';
    ctx.beginPath();
    ctx.arc(px, py, 1.2 + rand() * 1.4, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 3);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates crisp real LeadPulse UI screens for Moon laptop & all 7 skyscraper rooms.
 * Accepts optional workspaceName so live user input syncs straight onto 3D CanvasTextures!
 */
export function createLeadPulseScreenCanvas(screenId, opts = {}) {
  const wsTitle = String(opts.workspaceName || 'LeadPulse').trim().slice(0, 22) || 'LeadPulse';
  const W = 1024;
  const H = 640;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');

  // Obsidian Editorial Noir UI Shell
  ctx.fillStyle = '#0E0D0C';
  ctx.fillRect(0, 0, W, H);

  // Sidebar strip
  ctx.fillStyle = '#141210';
  ctx.fillRect(0, 0, 190, H);
  ctx.fillStyle = '#2B2622';
  ctx.fillRect(190, 0, 1, H);
  drawLpBadge(ctx, 36, 36, 16);
  ctx.fillStyle = '#F5F2EC';
  ctx.font = 'bold 18px Inter, Arial, sans-serif';
  ctx.fillText(wsTitle, 60, 42);

  const navItems = ['Home', 'Leads & CRM', 'Funnels', 'Inbox', 'AI Agent', 'Workflows', 'Analytics'];
  navItems.forEach((n, i) => {
    const y = 92 + i * 44;
    const isAct =
      (screenId === 'moon_laptop' && i === 0) ||
      (screenId === 'room_1' && i === 2) ||
      (screenId === 'room_2' && i === 1) ||
      (screenId === 'room_3' && i === 3) ||
      (screenId === 'room_4' && i === 4) ||
      (screenId === 'room_5' && i === 5) ||
      (screenId === 'room_7' && i === 6);
    if (isAct) {
      roundRect(ctx, 14, y - 22, 162, 34, 8);
      ctx.fillStyle = '#1F1C19';
      ctx.fill();
      ctx.fillStyle = '#DF8A5B';
      ctx.fillRect(14, y - 15, 3, 20);
    }
    ctx.fillStyle = isAct ? '#F5F2EC' : '#9E968C';
    ctx.font = `${isAct ? '700' : '500'} 15px Inter, Arial, sans-serif`;
    ctx.fillText(n, 32, y);
  });

  // Topbar
  ctx.fillStyle = '#171513';
  ctx.fillRect(191, 0, W - 191, 64);
  ctx.fillStyle = '#2B2622';
  ctx.fillRect(191, 64, W - 191, 1);

  const px = 224;
  const drawCard = (x, y, w, h, border = '#2B2622') => {
    roundRect(ctx, x, y, w, h, 14);
    ctx.fillStyle = '#171513';
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  };

  if (screenId === 'moon_laptop') {
    ctx.fillStyle = '#F5F2EC';
    ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('Welcome to LeadPulse', px, 40);
    drawCard(px, 92, 764, 150, '#3E3731');
    ctx.fillStyle = '#DF8A5B';
    ctx.font = 'bold 14px Inter, Arial, sans-serif';
    ctx.fillText('GLOBAL REVENUE ENGINE · ALL SYSTEMS LIVE', px + 26, 130);
    ctx.fillStyle = '#F5F2EC';
    ctx.font = '800 32px Inter, Arial, sans-serif';
    ctx.fillText('Ready to launch from Earth to every lead?', px + 26, 174);
    // Glowing "Let's Get Started" CTA button on the laptop screen!
    roundRect(ctx, px + 26, 192, 232, 38, 999);
    ctx.fillStyle = '#DF8A5B';
    ctx.fill();
    ctx.fillStyle = '#0E0D0C';
    ctx.font = '800 15px Inter, Arial, sans-serif';
    ctx.fillText("Let's Get Started →", px + 56, 217);

    // 2x2 At-a-glance cards
    const stats = [
      ['Total Leads', '1,482', '#F5F2EC'],
      ['Active Funnels', '12', '#DF8A5B'],
      ['Booked Calls', '38', '#43A678'],
      ['Revenue (30d)', '$48,900', '#43A678'],
    ];
    stats.forEach(([k, v, col], idx) => {
      const cx = px + (idx % 2) * 392;
      const cy = 272 + Math.floor(idx / 2) * 165;
      drawCard(cx, cy, 372, 145);
      ctx.fillStyle = '#9E968C';
      ctx.font = '600 16px Inter, Arial, sans-serif';
      ctx.fillText(k, cx + 24, cy + 44);
      ctx.fillStyle = col;
      ctx.font = '900 48px Inter, Arial, sans-serif';
      ctx.fillText(v, cx + 24, cy + 106);
    });
  } else if (screenId === 'room_1') {
    ctx.fillStyle = '#F5F2EC';
    ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('Funnel & Website Builder', px, 40);
    drawCard(px, 94, 420, 506);
    ctx.fillStyle = '#DF8A5B';
    ctx.font = '700 13px Inter, Arial, sans-serif';
    ctx.fillText('STEP 1 · QUIZ OPT-IN', px + 24, 134);
    ctx.fillStyle = '#F5F2EC';
    ctx.font = '800 28px Inter, Arial, sans-serif';
    ctx.fillText('Cut Your Solar Bill', px + 24, 180);
    ctx.fillText('in 60 Seconds', px + 24, 214);
    ['Homeowner', 'Commercial Property', 'New Construction'].forEach((opt, i) => {
      roundRect(ctx, px + 24, 250 + i * 68, 372, 54, 10);
      ctx.fillStyle = i === 0 ? 'rgba(223,138,91,0.18)' : '#1F1C19';
      ctx.fill();
      ctx.strokeStyle = i === 0 ? '#DF8A5B' : '#2B2622';
      ctx.stroke();
      ctx.fillStyle = '#F5F2EC';
      ctx.font = '600 18px Inter, Arial, sans-serif';
      ctx.fillText(opt, px + 44, 284 + i * 68);
    });
    drawCard(px + 444, 94, 320, 240);
    ctx.fillStyle = '#9E968C'; ctx.font = '600 15px Inter, Arial, sans-serif';
    ctx.fillText('CONVERSION RATE', px + 468, 138);
    ctx.fillStyle = '#43A678'; ctx.font = '900 58px Inter, Arial, sans-serif';
    ctx.fillText('38.4%', px + 468, 216);
    ctx.fillStyle = '#C7C0B7'; ctx.font = '500 15px Inter, Arial, sans-serif';
    ctx.fillText('A/B Variant B winning', px + 468, 260);
    drawCard(px + 444, 358, 320, 242);
    ctx.fillStyle = '#DF8A5B'; ctx.font = '700 16px Inter, Arial, sans-serif';
    ctx.fillText('Order Bump + OTO Active', px + 468, 404);
    ['+ Audit Blueprint ($47)', '+ Priority Setup ($197)', 'Hosted /f/solar-quiz'].forEach((t, i) => {
      ctx.fillStyle = '#F5F2EC'; ctx.font = '600 16px Inter, Arial, sans-serif';
      ctx.fillText(t, px + 468, 456 + i * 44);
    });
  } else if (screenId === 'room_2') {
    ctx.fillStyle = '#F5F2EC'; ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('CRM Pipeline & B2B Lead Finder Map', px, 40);
    // Night map graphic
    drawCard(px, 94, 764, 268, '#3E3731');
    ctx.strokeStyle = 'rgba(223,138,91,0.22)'; ctx.lineWidth = 2;
    for (let i = 0; i < 12; i++) {
      ctx.beginPath(); ctx.moveTo(px + i * 68, 94); ctx.lineTo(px + i * 68, 362); ctx.stroke();
    }
    for (let j = 0; j < 5; j++) {
      ctx.beginPath(); ctx.moveTo(px, 94 + j * 64); ctx.lineTo(px + 764, 94 + j * 64); ctx.stroke();
    }
    [[310, 180, '#DF8A5B'], [450, 230, '#43A678'], [580, 155, '#DF8A5B'], [720, 270, '#43A678'], [840, 200, '#FFC978']].forEach(([mx, my, col]) => {
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(mx, my, 11, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.4)'; ctx.lineWidth = 2; ctx.stroke();
    });
    // Kanban columns
    ['NEW (14)', 'QUALIFIED (9)', 'WON ($48K)'].forEach((st, i) => {
      const kx = px + i * 260;
      drawCard(kx, 384, 244, 214);
      ctx.fillStyle = i === 2 ? '#43A678' : '#DF8A5B';
      ctx.font = '800 14px Inter, Arial, sans-serif';
      ctx.fillText(st, kx + 18, 418);
      roundRect(ctx, kx + 16, 438, 212, 62, 10);
      ctx.fillStyle = '#1F1C19'; ctx.fill();
      ctx.fillStyle = '#F5F2EC'; ctx.font = '700 15px Inter, Arial, sans-serif';
      ctx.fillText(i === 0 ? 'BrightSmile Dental' : i === 1 ? 'Apex Solar Co' : 'Nova Roofing', kx + 28, 474);
      roundRect(ctx, kx + 16, 514, 212, 62, 10);
      ctx.fillStyle = '#1F1C19'; ctx.fill();
      ctx.fillStyle = '#C7C0B7'; ctx.font = '600 14px Inter, Arial, sans-serif';
      ctx.fillText(i === 0 ? 'Peak HVAC' : i === 1 ? 'Atlas Law' : 'Vanguard Med', kx + 28, 550);
    });
  } else if (screenId === 'room_3') {
    ctx.fillStyle = '#F5F2EC'; ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('Unified Inbox · SMS, WhatsApp, Email & Social DMs', px, 40);
    drawCard(px, 94, 250, 504);
    [['Maya Patel', 'WhatsApp · 2m'], ['Carlos Diaz', 'SMS · 5m'], ['Nina Brooks', 'Instagram · 9m'], ['Liam Ross', 'Email · 14m']].forEach(([n, s], i) => {
      roundRect(ctx, px + 14, 114 + i * 102, 222, 86, 10);
      ctx.fillStyle = i === 0 ? '#1F1C19' : '#141210'; ctx.fill();
      ctx.fillStyle = '#F5F2EC'; ctx.font = '700 16px Inter, Arial, sans-serif'; ctx.fillText(n, px + 28, 150 + i * 102);
      ctx.fillStyle = i === 0 ? '#43A678' : '#DF8A5B'; ctx.font = '600 13px Inter, Arial, sans-serif'; ctx.fillText(s, px + 28, 178 + i * 102);
    });
    drawCard(px + 270, 94, 494, 504);
    // Incoming bubble
    roundRect(ctx, px + 294, 130, 320, 68, 14);
    ctx.fillStyle = '#1F1C19'; ctx.fill();
    ctx.fillStyle = '#F5F2EC'; ctx.font = '500 16px Inter, Arial, sans-serif';
    ctx.fillText('Hi! Can we book a roof quote', px + 314, 160);
    ctx.fillText('for Thursday morning?', px + 314, 184);
    // Yellow internal team note
    roundRect(ctx, px + 294, 224, 380, 60, 12);
    ctx.fillStyle = '#2B2114'; ctx.fill();
    ctx.strokeStyle = '#6B5022'; ctx.stroke();
    ctx.fillStyle = '#F0D294'; ctx.font = '600 14px Inter, Arial, sans-serif';
    ctx.fillText('Team note: VIP lead · score 94 · send link', px + 312, 260);
    // Outgoing reply
    roundRect(ctx, px + 408, 312, 330, 68, 14);
    ctx.fillStyle = '#DF8A5B'; ctx.fill();
    ctx.fillStyle = '#0E0D0C'; ctx.font = '700 16px Inter, Arial, sans-serif';
    ctx.fillText('Absolutely! Here is Thursday', px + 428, 342);
    ctx.fillText('at 10:30 AM — confirm here.', px + 428, 366);
  } else if (screenId === 'room_4') {
    ctx.fillStyle = '#F5F2EC'; ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('24/7 AI Conversation Agent & Voice Receptionist', px, 40);
    drawCard(px, 94, 764, 250, '#43A678');
    ctx.fillStyle = '#43A678'; ctx.font = '800 15px Inter, Arial, sans-serif';
    ctx.fillText('● AI ACTIVE · NIGHT SHIFT GUARDRAILS ON', px + 28, 136);
    // Voice waveform bars
    for (let i = 0; i < 34; i++) {
      const bh = 18 + Math.abs(Math.sin(i * 0.55)) * 84;
      roundRect(ctx, px + 30 + i * 21, 232 - bh / 2, 12, bh, 6);
      ctx.fillStyle = i % 3 === 0 ? '#DF8A5B' : '#43A678';
      ctx.fill();
    }
    drawCard(px, 370, 370, 228);
    ctx.fillStyle = '#9E968C'; ctx.font = '600 15px Inter, Arial, sans-serif'; ctx.fillText('AUTO-BOOKED TONIGHT', px + 26, 412);
    ctx.fillStyle = '#F5F2EC'; ctx.font = '900 58px Inter, Arial, sans-serif'; ctx.fillText('9 Calls', px + 26, 490);
    ctx.fillStyle = '#43A678'; ctx.font = '600 16px Inter, Arial, sans-serif'; ctx.fillText('Zero missed leads', px + 26, 540);
    drawCard(px + 394, 370, 370, 228);
    ctx.fillStyle = '#9E968C'; ctx.font = '600 15px Inter, Arial, sans-serif'; ctx.fillText('AVG REPLY SPEED', px + 420, 412);
    ctx.fillStyle = '#DF8A5B'; ctx.font = '900 58px Inter, Arial, sans-serif'; ctx.fillText('2.4s', px + 420, 490);
    ctx.fillStyle = '#C7C0B7'; ctx.font = '600 16px Inter, Arial, sans-serif'; ctx.fillText('Grounded in your docs', px + 420, 540);
  } else if (screenId === 'room_5') {
    ctx.fillStyle = '#F5F2EC'; ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('Visual Workflows & Booking Calendars', px, 40);
    drawCard(px, 94, 460, 504);
    const nodes = [['Form Submitted', px + 140, 140, '#43A678'], ['Wait 2 Minutes', px + 140, 250, '#C7C0B7'], ['AI Reply + SMS', px + 140, 360, '#DF8A5B'], ['Book Calendar', px + 140, 470, '#43A678']];
    nodes.forEach(([label, nx, ny, col], i) => {
      if (i < nodes.length - 1) {
        ctx.strokeStyle = '#DF8A5B'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(nx + 105, ny + 60); ctx.lineTo(nx + 105, ny + 110); ctx.stroke();
      }
      roundRect(ctx, nx - 20, ny, 250, 62, 12);
      ctx.fillStyle = '#1F1C19'; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = '#F5F2EC'; ctx.font = '700 17px Inter, Arial, sans-serif'; ctx.fillText(label, nx + 16, ny + 38);
    });
    drawCard(px + 484, 94, 280, 504);
    ctx.fillStyle = '#DF8A5B'; ctx.font = '700 15px Inter, Arial, sans-serif'; ctx.fillText('THIS WEEK · DST-SAFE', px + 508, 134);
    ['09:00 AM · Booked', '10:30 AM · Open', '01:00 PM · Booked', '03:30 PM · Booked', '05:00 PM · Open'].forEach((s, i) => {
      roundRect(ctx, px + 506, 166 + i * 78, 236, 60, 10);
      ctx.fillStyle = s.includes('Booked') ? 'rgba(67,166,120,0.18)' : '#1F1C19';
      ctx.fill();
      ctx.fillStyle = s.includes('Booked') ? '#6DC59C' : '#C7C0B7';
      ctx.font = '700 16px Inter, Arial, sans-serif'; ctx.fillText(s, px + 528, 202 + i * 78);
    });
  } else if (screenId === 'room_6') {
    ctx.fillStyle = '#F5F2EC'; ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('Courses, Community & E-Commerce Store', px, 40);
    drawCard(px, 94, 460, 310);
    ctx.fillStyle = '#DF8A5B'; ctx.font = '700 14px Inter, Arial, sans-serif'; ctx.fillText('PROTECTED STREAM · LESSON 4', px + 24, 136);
    roundRect(ctx, px + 24, 158, 412, 188, 12);
    ctx.fillStyle = '#25201B'; ctx.fill();
    ctx.fillStyle = '#F5F2EC'; ctx.beginPath(); ctx.arc(px + 230, 252, 30, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#0E0D0C'; ctx.beginPath(); ctx.moveTo(px + 222, 238); ctx.lineTo(px + 244, 252); ctx.lineTo(px + 222, 266); ctx.fill();
    roundRect(ctx, px + 24, 368, 412, 10, 5); ctx.fillStyle = '#2B2622'; ctx.fill();
    roundRect(ctx, px + 24, 368, 290, 10, 5); ctx.fillStyle = '#43A678'; ctx.fill();
    drawCard(px + 484, 94, 280, 310);
    ctx.fillStyle = '#43A678'; ctx.font = '800 15px Inter, Arial, sans-serif'; ctx.fillText('STORE ORDERS TODAY', px + 508, 136);
    ctx.fillStyle = '#F5F2EC'; ctx.font = '900 54px Inter, Arial, sans-serif'; ctx.fillText('42', px + 508, 210);
    ctx.fillStyle = '#C7C0B7'; ctx.font = '600 16px Inter, Arial, sans-serif'; ctx.fillText('$4,180 revenue', px + 508, 252);
    ctx.fillStyle = '#DF8A5B'; ctx.font = '600 15px Inter, Arial, sans-serif'; ctx.fillText('Affiliates: +$620', px + 508, 296);
    drawCard(px, 428, 764, 170);
    ctx.fillStyle = '#F5F2EC'; ctx.font = '800 18px Inter, Arial, sans-serif'; ctx.fillText('Community Leaderboard · Levels 1–9', px + 26, 472);
    ['#1 Maya P. — 2,480 XP', '#2 Jordan L. — 1,920 XP', '#3 Arjun K. — 1,640 XP'].forEach((t, i) => {
      ctx.fillStyle = i === 0 ? '#DF8A5B' : '#C7C0B7';
      ctx.font = '700 18px Inter, Arial, sans-serif';
      ctx.fillText(t, px + 26 + i * 246, 536);
    });
  } else {
    // room_7 — Analytics, Calls & E-Sign Penthouse
    ctx.fillStyle = '#F5F2EC'; ctx.font = 'bold 20px Inter, Arial, sans-serif';
    ctx.fillText('Analytics, Call Tracking & Sealed E-Sign Penthouse', px, 40);
    drawCard(px, 94, 490, 504);
    ctx.fillStyle = '#9E968C'; ctx.font = '600 15px Inter, Arial, sans-serif'; ctx.fillText('5-MODEL ATTRIBUTED REVENUE', px + 26, 138);
    ctx.fillStyle = '#43A678'; ctx.font = '900 46px Inter, Arial, sans-serif'; ctx.fillText('$142,840', px + 26, 198);
    [110, 165, 140, 225, 200, 290, 330].forEach((bh, i) => {
      roundRect(ctx, px + 36 + i * 62, 540 - bh, 40, bh, 8);
      ctx.fillStyle = i >= 5 ? '#43A678' : i >= 3 ? '#DF8A5B' : '#3E3731';
      ctx.fill();
    });
    drawCard(px + 514, 94, 250, 240, '#43A678');
    ctx.fillStyle = '#43A678'; ctx.font = '800 15px Inter, Arial, sans-serif'; ctx.fillText('✓ PROPOSAL SEALED', px + 536, 142);
    ctx.fillStyle = '#F5F2EC'; ctx.font = '700 22px Inter, Arial, sans-serif'; ctx.fillText('SHA-256 Verified', px + 536, 194);
    ctx.fillStyle = '#C7C0B7'; ctx.font = '500 14px Inter, Arial, sans-serif'; ctx.fillText('Invoice auto-sent', px + 536, 232);
    drawCard(px + 514, 358, 250, 240);
    ctx.fillStyle = '#FFC978'; ctx.font = '800 26px Inter, Arial, sans-serif'; ctx.fillText('★★★★★', px + 536, 412);
    ctx.fillStyle = '#F5F2EC'; ctx.font = '900 44px Inter, Arial, sans-serif'; ctx.fillText('4.9 / 5', px + 536, 480);
    ctx.fillStyle = '#C7C0B7'; ctx.font = '500 15px Inter, Arial, sans-serif'; ctx.fillText('184 verified reviews', px + 536, 526);
  }

  return c;
}

export function createLeadPulseScreenTexture(THREE, screenId, opts = {}) {
  const c = createLeadPulseScreenCanvas(screenId, opts);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}
