// LeadPulse /welcome — Modular Three.js Nighttime World Builder
// Coordinates:
//   Beat 1 (Moon Shelter):    (0, 120, 0) looking toward -Z
//   Beat 2 (Earth in Space):  (0, 114, -76), radius 24
//   Beat 3 (Clouds & City):   clouds at (0, 50, -112); ground y = 0, skyline centered z = -152
//   Beat 4–11 (Hero Tower):   7 warm illuminated cutaway floors at (0, 4..39, -152)

import {
  createCloudPuffTexture,
  createEarthTextures,
  createHighwayGridTexture,
  createLeadPulseScreenTexture,
  createMoonFloorTexture,
  createSkyscraperFacadeTexture,
} from './landing-textures.js';

function makeStyledHuman(THREE, { x, y, z, rotY = 0, seated = false, accent = '#DF8A5B' }) {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: '#1b1816', roughness: 0.72, metalness: 0.1 });
  const rimMat = new THREE.MeshStandardMaterial({ color: '#2a2420', roughness: 0.5, metalness: 0.15, emissive: accent, emissiveIntensity: 0.08 });

  if (seated) {
    // Torso
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.55, 6, 12), bodyMat);
    torso.position.set(0, 1.05, 0);
    g.add(torso);
    // Head
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.19, 16, 16), rimMat);
    head.position.set(0, 1.62, 0.02);
    g.add(head);
    // Forearms reaching forward to desk/laptop
    const armL = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.42, 4, 8), bodyMat);
    armL.position.set(-0.24, 1.02, -0.28);
    armL.rotation.x = Math.PI * 0.42;
    g.add(armL);
    const armR = armL.clone();
    armR.position.x = 0.24;
    g.add(armR);
    // Legs seated
    const thigh = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.18, 0.52), bodyMat);
    thigh.position.set(0, 0.56, -0.18);
    g.add(thigh);
  } else {
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.62, 6, 12), bodyMat);
    torso.position.set(0, 1.28, 0);
    g.add(torso);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 14, 14), rimMat);
    head.position.set(0, 1.82, 0);
    g.add(head);
    const legL = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.07, 0.88, 8), bodyMat);
    legL.position.set(-0.11, 0.44, 0);
    g.add(legL);
    const legR = legL.clone();
    legR.position.x = 0.11;
    g.add(legR);
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.44, 4, 8), bodyMat);
    arm.position.set(0.28, 1.32, -0.18);
    arm.rotation.x = Math.PI * 0.34;
    g.add(arm);
    g.userData.arm = arm;
  }

  g.position.set(x, y, z);
  g.rotation.y = rotY;
  return g;
}

function makePlant(THREE, x, y, z) {
  const g = new THREE.Group();
  const pot = new THREE.Mesh(
    new THREE.CylinderGeometry(0.22, 0.16, 0.42, 10),
    new THREE.MeshStandardMaterial({ color: '#3b2e26', roughness: 0.8 })
  );
  pot.position.y = 0.21;
  g.add(pot);
  const leafMat = new THREE.MeshStandardMaterial({ color: '#275942', emissive: '#143023', roughness: 0.7 });
  for (let i = 0; i < 4; i++) {
    const leaf = new THREE.Mesh(new THREE.ConeGeometry(0.19, 0.56, 6), leafMat);
    leaf.position.set(Math.cos(i * 1.57) * 0.1, 0.58 + (i % 2) * 0.12, Math.sin(i * 1.57) * 0.1);
    leaf.rotation.z = Math.cos(i * 1.57) * 0.28;
    leaf.rotation.x = Math.sin(i * 1.57) * 0.25;
    g.add(leaf);
  }
  g.position.set(x, y, z);
  return g;
}

export function createJourneyWorld(THREE, scene, quality = 'high') {
  const animated = {
    earthMesh: null,
    cloudSphere: null,
    streakLines: null,
    cityWarpLines: null,
    wireframeShell: null,
    aiOrb: null,
    aiRings: [],
    dataPulses: [],
    humans: [],
    laptopScreenMat: null,
    laptopPulseLight: null,
    roomScreenMats: [],
    towerBeacon: null,
    crownRing: null,
    cloudPuffs: [],
  };

  // ==========================================
  // DEEP-SPACE STARFIELD + FAINT MILKY WAY
  // ==========================================
  const starCount = quality === 'low' ? 1400 : 3200;
  const starPos = new Float32Array(starCount * 3);
  const starCol = new Float32Array(starCount * 3);
  for (let i = 0; i < starCount; i++) {
    const r = 190 + Math.random() * 210;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = 100 + r * Math.cos(phi) * 0.85;
    starPos[i * 3 + 2] = -60 + r * Math.sin(phi) * Math.sin(theta);

    const tint = Math.random();
    if (tint < 0.72) { starCol[i * 3] = 0.96; starCol[i * 3 + 1] = 0.95; starCol[i * 3 + 2] = 0.92; }
    else if (tint < 0.88) { starCol[i * 3] = 0.65; starCol[i * 3 + 1] = 0.82; starCol[i * 3 + 2] = 1.0; }
    else { starCol[i * 3] = 0.95; starCol[i * 3 + 1] = 0.72; starCol[i * 3 + 2] = 0.48; }
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  starGeo.setAttribute('color', new THREE.BufferAttribute(starCol, 3));
  const starMat = new THREE.PointsMaterial({
    size: 1.05,
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
  });
  scene.add(new THREE.Points(starGeo, starMat));

  // Global soft nighttime ambient + key moonlight
  scene.add(new THREE.AmbientLight('#8da6cc', 0.62));
  const moonSun = new THREE.DirectionalLight('#cde0ff', 1.45);
  moonSun.position.set(42, 148, 65);
  scene.add(moonSun);

  // ==========================================
  // BEAT 1: INSIDE THE MOON SHELTER (y=120, z=0)
  // ==========================================
  const shelter = new THREE.Group();
  shelter.position.set(0, 117.0, -2.0);
  scene.add(shelter);

  // Regolith architectural lunar floor
  const moonFloorTex = createMoonFloorTexture(THREE);
  const sFloor = new THREE.Mesh(
    new THREE.CircleGeometry(9.6, 48),
    new THREE.MeshStandardMaterial({ map: moonFloorTex, roughness: 0.9, metalness: 0.12 })
  );
  sFloor.rotation.x = -Math.PI / 2;
  shelter.add(sFloor);

  // Subtle curved copper floor strip
  const floorRim = new THREE.Mesh(
    new THREE.TorusGeometry(6.8, 0.04, 8, 64),
    new THREE.MeshBasicMaterial({ color: '#DF8A5B', transparent: true, opacity: 0.5 })
  );
  floorRim.rotation.x = Math.PI / 2;
  floorRim.position.y = 0.04;
  shelter.add(floorRim);

  // Minimalist geodesic/ribbed alloy shelter arches overhead (open window straight toward -Z!)
  const ribMat = new THREE.MeshStandardMaterial({ color: '#1b1816', roughness: 0.48, metalness: 0.65 });
  const ribAngles = [-0.95, -0.45, 0, 0.45, 0.95];
  for (const ang of ribAngles) {
    const arch = new THREE.Mesh(new THREE.TorusGeometry(7.2, 0.16, 10, 48, Math.PI), ribMat);
    arch.rotation.y = ang * 0.42;
    arch.position.set(0, 0, 1.4 + Math.abs(ang) * 0.4);
    shelter.add(arch);
  }
  // Horizontal curved window frame crossbars framing Earth
  const winBar = new THREE.Mesh(new THREE.TorusGeometry(7.0, 0.09, 8, 60, Math.PI * 0.9), ribMat);
  winBar.rotation.x = Math.PI / 2;
  winBar.rotation.z = -Math.PI * 0.95;
  winBar.position.set(0, 5.1, 0.8);
  shelter.add(winBar);

  // Subtle glass reflection sheen pane facing Earth (-Z)
  const glassPane = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 9),
    new THREE.MeshPhysicalMaterial({
      color: '#5B9BFF',
      transparent: true,
      opacity: 0.055,
      roughness: 0.08,
      metalness: 0.1,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
  );
  glassPane.position.set(0, 3.6, -5.2);
  shelter.add(glassPane);

  // Warm tungsten lamp glow + interior desk
  const deskMat = new THREE.MeshStandardMaterial({ color: '#241c17', roughness: 0.58, metalness: 0.2 });
  const desk = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.12, 1.35), deskMat);
  desk.position.set(0.15, 1.32, -1.25);
  shelter.add(desk);
  const legMat = new THREE.MeshStandardMaterial({ color: '#141210', roughness: 0.4, metalness: 0.7 });
  for (const lx of [-1.55, 1.85]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.08, 1.32, 1.05), legMat);
    leg.position.set(lx, 0.66, -1.25);
    shelter.add(leg);
  }

  // Warm architectural desk lamp
  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.06, 16), legMat);
  lampBase.position.set(1.55, 1.41, -1.35);
  shelter.add(lampBase);
  const lampArm = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.9, 8), legMat);
  lampArm.position.set(1.52, 1.85, -1.3);
  lampArm.rotation.z = 0.18;
  shelter.add(lampArm);
  const lampShade = new THREE.Mesh(
    new THREE.ConeGeometry(0.24, 0.22, 16, 1, true),
    new THREE.MeshStandardMaterial({ color: '#2a221d', emissive: '#F5D6A8', emissiveIntensity: 0.65, side: THREE.DoubleSide })
  );
  lampShade.position.set(1.36, 2.22, -1.22);
  lampShade.rotation.z = 0.3;
  shelter.add(lampShade);

  const shelterWarm = new THREE.PointLight('#F5D6A8', 9.5, 13, 1.5);
  shelterWarm.position.set(1.2, 2.3, -0.8);
  shelter.add(shelterWarm);
  const shelterCopperRim = new THREE.PointLight('#DF8A5B', 4.5, 12, 1.6);
  shelterCopperRim.position.set(-2.2, 2.6, 0.5);
  shelter.add(shelterCopperRim);

  // Open glowing laptop displaying real LeadPulse UI + "Let's Get Started" CTA!
  const laptop = new THREE.Group();
  laptop.position.set(0.18, 1.39, -1.2);
  laptop.rotation.y = -0.14;
  const lapBase = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.035, 0.78), new THREE.MeshStandardMaterial({ color: '#2e2a27', metalness: 0.75, roughness: 0.3 }));
  laptop.add(lapBase);

  const laptopTex = createLeadPulseScreenTexture(THREE, 'moon_laptop');
  const laptopScreenMat = new THREE.MeshBasicMaterial({ map: laptopTex });
  animated.laptopScreenMat = laptopScreenMat;

  const lapLid = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.74, 0.03), new THREE.MeshStandardMaterial({ color: '#1b1816', metalness: 0.75, roughness: 0.3 }));
  lapLid.position.set(0, 0.36, -0.37);
  lapLid.rotation.x = -0.16;
  laptop.add(lapLid);

  const lapScreen = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 0.67), laptopScreenMat);
  lapScreen.position.set(0, 0.36, -0.348);
  lapScreen.rotation.x = -0.16;
  laptop.add(lapScreen);

  const laptopPulseLight = new THREE.PointLight('#DF8A5B', 2.4, 5);
  laptopPulseLight.position.set(0, 0.55, 0.25);
  laptop.add(laptopPulseLight);
  animated.laptopPulseLight = laptopPulseLight;
  shelter.add(laptop);

  // Silhouetted rim-lit operator facing laptop & Earth
  const moonMan = makeStyledHuman(THREE, { x: -0.62, y: 0.02, z: -0.1, rotY: -0.22, seated: true, accent: '#DF8A5B' });
  shelter.add(moonMan);
  animated.humans.push(moonMan);

  // ==========================================
  // BEAT 2: EARTH AT NIGHT + SOFT FRESNEL ATMOSPHERE
  // ==========================================
  const earthGroup = new THREE.Group();
  earthGroup.position.set(2.5, 117.5, -96);
  scene.add(earthGroup);

  const { albedoTex, nightTex, cloudTex } = createEarthTextures(THREE);
  const earthGeo = new THREE.SphereGeometry(24, 64, 48);
  const earthMat = new THREE.MeshStandardMaterial({
    map: albedoTex,
    emissive: '#FFC978',
    emissiveMap: nightTex,
    emissiveIntensity: 1.85,
    roughness: 0.62,
    metalness: 0.12,
  });
  const earthMesh = new THREE.Mesh(earthGeo, earthMat);
  // Rotate so North America + Europe golden webs face directly toward the Moon shelter window!
  earthMesh.rotation.y = -0.35;
  earthMesh.rotation.x = 0.25;
  earthGroup.add(earthMesh);
  animated.earthMesh = earthMesh;

  const cloudSphere = new THREE.Mesh(
    new THREE.SphereGeometry(24.58, 48, 36),
    new THREE.MeshBasicMaterial({ map: cloudTex, transparent: true, opacity: 0.5, depthWrite: false })
  );
  earthGroup.add(cloudSphere);
  animated.cloudSphere = cloudSphere;

  // Soft calibrated Fresnel atmospheric rim glow (smooth outer falloff, never a hard blue ring)
  const atmosMat = new THREE.ShaderMaterial({
    uniforms: {
      uColorBlue: { value: new THREE.Color('#5B9BFF') },
      uColorGold: { value: new THREE.Color('#FFC978') },
    },
    vertexShader: `
      varying vec3 vNormal;
      varying vec3 vViewPos;
      void main() {
        vNormal = normalize(normalMatrix * normal);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPos.xyz;
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uColorBlue;
      uniform vec3 uColorGold;
      varying vec3 vNormal;
      varying vec3 vViewPos;
      void main() {
        vec3 n = normalize(vNormal);
        vec3 v = normalize(vViewPos);
        float d = clamp(abs(dot(n, v)), 0.0, 1.0);
        float glow = pow(d, 3.2) * 0.95;
        vec3 col = mix(uColorBlue, uColorGold, smoothstep(0.55, 0.95, d) * 0.18);
        gl_FragColor = vec4(col, glow * 0.55);
      }
    `,
    blending: THREE.AdditiveBlending,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
  });
  earthGroup.add(new THREE.Mesh(new THREE.SphereGeometry(29.5, 48, 36), atmosMat));

  // Parallax star speed-streak lines for Beat 2 Moon -> Earth plunge
  const streakCount = quality === 'low' ? 70 : 180;
  const streakVerts = new Float32Array(streakCount * 6);
  for (let i = 0; i < streakCount; i++) {
    const rad = 5 + Math.random() * 28;
    const ang = Math.random() * Math.PI * 2;
    const z0 = -12 - Math.random() * 90;
    const x = Math.cos(ang) * rad;
    const y = 116 + Math.sin(ang) * rad * 0.72;
    streakVerts[i * 6] = x;
    streakVerts[i * 6 + 1] = y;
    streakVerts[i * 6 + 2] = z0;
    streakVerts[i * 6 + 3] = x;
    streakVerts[i * 6 + 4] = y;
    streakVerts[i * 6 + 5] = z0 - (5 + Math.random() * 10);
  }
  const streakGeo = new THREE.BufferGeometry();
  streakGeo.setAttribute('position', new THREE.BufferAttribute(streakVerts, 3));
  const streakMat = new THREE.LineBasicMaterial({
    color: '#F5F2EC',
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const streakLines = new THREE.LineSegments(streakGeo, streakMat);
  scene.add(streakLines);
  animated.streakLines = streakLines;

  // ==========================================
  // BEAT 3: LAYERED NIGHT CLOUDS & CITY SKYLINE
  // ==========================================
  const cloudPuffTex = createCloudPuffTexture(THREE);
  const puffCount = quality === 'low' ? 14 : 26;
  for (let i = 0; i < puffCount; i++) {
    const sp = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: cloudPuffTex,
        transparent: true,
        opacity: 0.26 + Math.random() * 0.16,
        depthWrite: false,
      })
    );
    sp.position.set(
      (Math.random() - 0.5) * 90,
      46 + Math.random() * 18,
      -96 - Math.random() * 34
    );
    const sc = 24 + Math.random() * 32;
    sp.scale.set(sc * 1.6, sc * 0.8, 1);
    scene.add(sp);
    animated.cloudPuffs.push(sp);
  }

  // Night city ground with glowing highway grid
  const highwayTex = createHighwayGridTexture(THREE);
  const cityGround = new THREE.Mesh(
    new THREE.PlaneGeometry(360, 360),
    new THREE.MeshStandardMaterial({
      map: highwayTex,
      emissive: '#FFC978',
      emissiveMap: highwayTex,
      emissiveIntensity: 0.72,
      roughness: 0.85,
    })
  );
  cityGround.rotation.x = -Math.PI / 2;
  cityGround.position.set(0, 0, -155);
  scene.add(cityGround);

  // Surrounding illuminated skyscrapers
  const facadeTexA = createSkyscraperFacadeTexture(THREE, 101);
  const facadeTexB = createSkyscraperFacadeTexture(THREE, 202);
  const bldgMatA = new THREE.MeshStandardMaterial({
    map: facadeTexA,
    emissive: '#F5D6A8',
    emissiveMap: facadeTexA,
    emissiveIntensity: 0.9,
    roughness: 0.4,
    metalness: 0.45,
  });
  const bldgMatB = new THREE.MeshStandardMaterial({
    map: facadeTexB,
    emissive: '#AFC8F5',
    emissiveMap: facadeTexB,
    emissiveIntensity: 0.75,
    roughness: 0.4,
    metalness: 0.5,
  });

  const cityGroup = new THREE.Group();
  const towerPositions = [];
  const totalTowers = quality === 'low' ? 46 : 86;
  for (let i = 0; i < totalTowers; i++) {
    const ang = Math.random() * Math.PI * 2;
    const rad = 24 + Math.random() * 92;
    const tx = Math.cos(ang) * rad;
    const tz = -152 + Math.sin(ang) * rad;
    // Keep front approach corridor clear for the camera and hero skyscraper!
    if (Math.abs(tx) < 18 && tz > -152 && tz < -85) continue;
    const w = 4.2 + Math.random() * 7.2;
    const d = 4.2 + Math.random() * 7.2;
    const h = 10 + Math.random() * 44;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), i % 2 === 0 ? bldgMatA : bldgMatB);
    mesh.position.set(tx, h / 2, tz);
    cityGroup.add(mesh);
    towerPositions.push([tx, h, tz]);
  }
  scene.add(cityGroup);

  // Converging radial golden-copper street-light speed-line tunnel into Hero Tower (Beat 3 -> 4)
  const warpCount = quality === 'low' ? 48 : 110;
  const warpVerts = new Float32Array(warpCount * 6);
  for (let i = 0; i < warpCount; i++) {
    const ang = (i / warpCount) * Math.PI * 2 + Math.random() * 0.2;
    const rNear = 10 + Math.random() * 24;
    const y0 = 18 + Math.random() * 48;
    const z0 = -100 - Math.random() * 38;
    warpVerts[i * 6] = Math.cos(ang) * rNear;
    warpVerts[i * 6 + 1] = y0 + Math.sin(ang) * rNear * 0.35;
    warpVerts[i * 6 + 2] = z0;
    warpVerts[i * 6 + 3] = Math.cos(ang) * (rNear * 0.52);
    warpVerts[i * 6 + 4] = y0 - 8 + Math.sin(ang) * rNear * 0.2;
    warpVerts[i * 6 + 5] = z0 - 16;
  }
  const warpGeo = new THREE.BufferGeometry();
  warpGeo.setAttribute('position', new THREE.BufferAttribute(warpVerts, 3));
  const cityWarpLines = new THREE.LineSegments(
    warpGeo,
    new THREE.LineBasicMaterial({ color: '#FFC978', transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false })
  );
  scene.add(cityWarpLines);
  animated.cityWarpLines = cityWarpLines;

  // Soft city rim ambient glow
  const cityGlow = new THREE.PointLight('#DF8A5B', 26, 140, 1.25);
  cityGlow.position.set(0, 34, -124);
  scene.add(cityGlow);

  // ==========================================
  // BEAT 4–11: HERO LEADPULSE SKYSCRAPER (7 CUTAWAY ROOMS)
  // ==========================================
  const tower = new THREE.Group();
  tower.position.set(0, 0, -152);
  scene.add(tower);

  const TW = 20;
  const TD = 12;
  const FLOOR_H = 5.2;
  const NUM_FLOORS = 7;
  const BASE_Y = 3.2;

  const steelMat = new THREE.MeshStandardMaterial({ color: '#171513', roughness: 0.35, metalness: 0.78 });
  const copperEdgeMat = new THREE.MeshStandardMaterial({ color: '#DF8A5B', emissive: '#B45023', emissiveIntensity: 0.45, roughness: 0.3, metalness: 0.8 });

  // Lobby podium
  const lobby = new THREE.Mesh(new THREE.BoxGeometry(TW + 2.4, BASE_Y, TD + 2.4), steelMat);
  lobby.position.set(0, BASE_Y / 2, 0);
  tower.add(lobby);

  // Side walls & back wall (front +Z is panoramic open cutaway glass!)
  const totalH = NUM_FLOORS * FLOOR_H;
  const backWall = new THREE.Mesh(new THREE.BoxGeometry(TW, totalH, 0.4), new THREE.MeshStandardMaterial({ color: '#1c1815', roughness: 0.85 }));
  backWall.position.set(0, BASE_Y + totalH / 2, -TD / 2);
  tower.add(backWall);
  for (const sx of [-TW / 2, TW / 2]) {
    const sideWall = new THREE.Mesh(new THREE.BoxGeometry(0.4, totalH, TD), steelMat);
    sideWall.position.set(sx, BASE_Y + totalH / 2, 0);
    tower.add(sideWall);
    // Copper architectural vertical corner fin
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.28, totalH + BASE_Y + 2, 0.35), copperEdgeMat);
    fin.position.set(sx + (sx > 0 ? 0.14 : -0.14), (totalH + BASE_Y) / 2 + 1, TD / 2);
    tower.add(fin);
  }

  // Rooftop crown + concentric LED arena halo + pulsing beacon
  const roof = new THREE.Mesh(new THREE.BoxGeometry(TW + 1.4, 1.4, TD + 1.4), steelMat);
  roof.position.set(0, BASE_Y + totalH + 0.7, 0);
  tower.add(roof);
  const crownRing = new THREE.Mesh(
    new THREE.TorusGeometry(8.5, 0.14, 10, 64),
    new THREE.MeshBasicMaterial({ color: '#5B9BFF', transparent: true, opacity: 0.75 })
  );
  crownRing.rotation.x = Math.PI / 2;
  crownRing.position.set(0, BASE_Y + totalH + 1.55, 0);
  tower.add(crownRing);
  animated.crownRing = crownRing;
  const beaconMat = new THREE.MeshBasicMaterial({ color: '#DF8A5B' });
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.48, 12, 12), beaconMat);
  beacon.position.set(0, BASE_Y + totalH + 2.3, 0);
  tower.add(beacon);
  animated.towerBeacon = beacon;

  // Architectural Blueprint Wireframe Shell (flashes briefly during room snap transitions!)
  const wireMat = new THREE.LineBasicMaterial({ color: '#5B9BFF', transparent: true, opacity: 0, depthWrite: false });
  const wireframeShell = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(TW + 0.8, totalH + 0.8, TD + 0.8)),
    wireMat
  );
  wireframeShell.position.set(0, BASE_Y + totalH / 2, 0);
  tower.add(wireframeShell);
  animated.wireframeShell = wireframeShell;

  // Build 7 Warm Illuminated Cutaway Floors
  const roomColors = ['#DF8A5B', '#43A678', '#DF8A5B', '#43A678', '#DF8A5B', '#43A678', '#FFC978'];
  const floorCenters = [];

  for (let f = 0; f < NUM_FLOORS; f++) {
    const fy = BASE_Y + f * FLOOR_H;
    floorCenters.push(fy + FLOOR_H * 0.46);
    const accentHex = roomColors[f];

    // Floor slab + copper hairline edge facing camera
    const slab = new THREE.Mesh(new THREE.BoxGeometry(TW, 0.32, TD), new THREE.MeshStandardMaterial({ color: '#241e19', roughness: 0.65 }));
    slab.position.set(0, fy, 0);
    tower.add(slab);
    const trim = new THREE.Mesh(new THREE.BoxGeometry(TW + 0.1, 0.14, 0.18), new THREE.MeshBasicMaterial({ color: accentHex }));
    trim.position.set(0, fy + 0.08, TD / 2 + 0.06);
    tower.add(trim);

    // Warm interior ceiling strip light
    const strip = new THREE.Mesh(new THREE.BoxGeometry(TW - 3.5, 0.08, 0.45), new THREE.MeshBasicMaterial({ color: '#F5D6A8' }));
    strip.position.set(0, fy + FLOOR_H - 0.36, 0);
    tower.add(strip);

    // Warm point light per floor so every room glows richly at night!
    const roomLight = new THREE.PointLight(f === 3 ? '#c9f0df' : '#F5D6A8', 11.5, 19, 1.35);
    roomLight.position.set(1.5, fy + 3.4, 2.5);
    tower.add(roomLight);

    // Giant glowing LeadPulse monitor displaying this room's exact module CanvasTexture!
    const screenTex = createLeadPulseScreenTexture(THREE, `room_${f + 1}`);
    const screenMat = new THREE.MeshBasicMaterial({ map: screenTex });
    animated.roomScreenMats.push({ screenId: `room_${f + 1}`, mat: screenMat });
    const monitorFrame = new THREE.Mesh(new THREE.BoxGeometry(9.4, 3.65, 0.18), steelMat);
    monitorFrame.position.set(1.6, fy + 2.55, -TD / 2 + 0.85);
    tower.add(monitorFrame);
    const monitor = new THREE.Mesh(new THREE.PlaneGeometry(9.05, 3.4), screenMat);
    monitor.position.set(1.6, fy + 2.55, -TD / 2 + 0.96);
    tower.add(monitor);

    // Desk & subtle architectural props
    const rDesk = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.14, 1.4), deskMat);
    rDesk.position.set(2.0, fy + 1.05, -0.2);
    tower.add(rDesk);
    tower.add(makePlant(THREE, 8.2, fy + 0.16, -2.2));
    tower.add(makePlant(THREE, -7.8, fy + 0.16, -1.8));

    if (f === 3) {
      // Room 4 — 24/7 AI Agent: Unattended glowing desk + floating animated AI Pulse Orb positioned cleanly beside monitor!
      const orbGroup = new THREE.Group();
      orbGroup.position.set(7.4, fy + 2.35, 0.9);
      const orbCore = new THREE.Mesh(
        new THREE.SphereGeometry(0.55, 24, 24),
        new THREE.MeshBasicMaterial({ color: '#43A678' })
      );
      orbGroup.add(orbCore);
      for (let r = 0; r < 2; r++) {
        const ring = new THREE.Mesh(
          new THREE.TorusGeometry(0.92 + r * 0.28, 0.035, 8, 48),
          new THREE.MeshBasicMaterial({ color: r === 0 ? '#DF8A5B' : '#F5D6A8', transparent: true, opacity: 0.78 })
        );
        ring.rotation.x = Math.PI * (0.3 + r * 0.25);
        orbGroup.add(ring);
        animated.aiRings.push(ring);
      }
      tower.add(orbGroup);
      animated.aiOrb = orbGroup;
    } else {
      // Stylized animated character(s) interacting with the room
      const person = makeStyledHuman(THREE, {
        x: f % 2 === 0 ? -1.4 : 4.2,
        y: fy + 0.16,
        z: 0.9,
        rotY: f % 2 === 0 ? -0.35 : 0.35,
        seated: false,
        accent: accentHex,
      });
      tower.add(person);
      animated.humans.push(person);
    }

    // Subtle glass reflection front pane (very low opacity so monitors stay crystal clear!)
    const frontGlass = new THREE.Mesh(
      new THREE.PlaneGeometry(TW - 0.6, FLOOR_H - 0.35),
      new THREE.MeshBasicMaterial({ color: '#a5c8ff', transparent: true, opacity: 0.04, depthWrite: false })
    );
    frontGlass.position.set(0, fy + FLOOR_H / 2, TD / 2 + 0.02);
    tower.add(frontGlass);
  }

  // Pulsing copper & sage data light-threads climbing vertically between all 7 floors!
  const spinePositions = [-9.6, 9.6];
  for (let s = 0; s < spinePositions.length; s++) {
    const sx = spinePositions[s];
    const pts = [];
    for (let i = 0; i <= 12; i++) {
      pts.push(new THREE.Vector3(sx, BASE_Y + (i / 12) * totalH, TD / 2 + 0.55));
    }
    const curve = new THREE.CatmullRomCurve3(pts);
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, 36, 0.045, 6, false),
      new THREE.MeshBasicMaterial({ color: s === 0 ? '#DF8A5B' : '#43A678', transparent: true, opacity: 0.55 })
    );
    tower.add(tube);

    for (let p = 0; p < 3; p++) {
      const pulse = new THREE.Mesh(
        new THREE.SphereGeometry(0.18, 10, 10),
        new THREE.MeshBasicMaterial({ color: s === 0 ? '#FFC978' : '#6DC59C' })
      );
      tower.add(pulse);
      animated.dataPulses.push({ mesh: pulse, x: sx, z: TD / 2 + 0.55, offset: p / 3 + s * 0.25, speed: 0.22 + s * 0.04 });
    }
  }

  // ==========================================
  // CONTINUOUS 8-BEAT CAMERA & LOOKAT CURVES
  // ==========================================
  const camCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.35, 118.95, 2.35),  // 0.00 Moon Shelter hero over shoulder
    new THREE.Vector3(0.05, 118.7, -3.5),    // 0.10 Passing laptop toward window
    new THREE.Vector3(0.8, 121.0, -32),      // 0.20 Earth plunge (full lit continent framing!)
    new THREE.Vector3(4.5, 108, -60),        // 0.29 Arcing cleanly over Earth's glowing limb
    new THREE.Vector3(2.8, 66, -90),         // 0.37 Cloud dive entry
    new THREE.Vector3(0.8, 36, -114),        // 0.44 Emerging into night skyline
    new THREE.Vector3(-4.5, 18, -121),       // 0.48 Building approach (all 7 floors lit!)
    new THREE.Vector3(-3.6, floorCenters[0] + 0.3, -137.0), // 0.54 Room 1
    new THREE.Vector3(-3.6, floorCenters[1] + 0.3, -137.0), // 0.60 Room 2
    new THREE.Vector3(-3.6, floorCenters[2] + 0.3, -137.0), // 0.66 Room 3
    new THREE.Vector3(-3.6, floorCenters[3] + 0.3, -137.0), // 0.72 Room 4
    new THREE.Vector3(-3.6, floorCenters[4] + 0.3, -137.0), // 0.78 Room 5
    new THREE.Vector3(-3.6, floorCenters[5] + 0.3, -137.0), // 0.84 Room 6
    new THREE.Vector3(-3.6, floorCenters[6] + 0.3, -137.0), // 0.90 Room 7
    new THREE.Vector3(14, 29, -86),          // 1.00 Night skyline finale framing full tower
  ]);

  const lookCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.35, 118.4, -46),     // 0.00 Moon laptop + Earth centered in window
    new THREE.Vector3(1.2, 117.5, -90),      // 0.10 Looking through glass at Earth
    new THREE.Vector3(2.5, 117.5, -96),      // 0.20 Locked on Earth core
    new THREE.Vector3(1.5, 78, -104),        // 0.29 Arcing toward clouds
    new THREE.Vector3(0, 32, -135),          // 0.37 Night highway & skyline
    new THREE.Vector3(0, 22, -152),          // 0.44 Locked on hero tower
    new THREE.Vector3(0, 21, -152),          // 0.48 All 7 floors framed
    new THREE.Vector3(-1.4, floorCenters[0], -155), // 0.54 Room 1 (shifted right for left HUD!)
    new THREE.Vector3(-1.4, floorCenters[1], -155), // 0.60 Room 2
    new THREE.Vector3(-1.4, floorCenters[2], -155), // 0.66 Room 3
    new THREE.Vector3(-1.4, floorCenters[3], -155), // 0.72 Room 4
    new THREE.Vector3(-1.4, floorCenters[4], -155), // 0.78 Room 5
    new THREE.Vector3(-1.4, floorCenters[5], -155), // 0.84 Room 6
    new THREE.Vector3(-1.4, floorCenters[6], -155), // 0.90 Room 7
    new THREE.Vector3(0, 20.5, -152),        // 1.00 Finale full skyscraper
  ]);

  return {
    animated,
    camCurve,
    lookCurve,
    floorCenters,
    constants: { BASE_Y, totalH },
  };
}
