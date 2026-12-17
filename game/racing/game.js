/* global THREE, io */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const el = {
    scene: $('scene'),
    hud: $('hud'),
    overlay: $('overlay'),
    overlayTitle: $('overlayTitle'),
    overlayText: $('overlayText'),
    overlaySpinner: $('overlaySpinner'),
    btnExit: $('btnExit'),
    result: $('result'),
    resultBrand: $('resultBrand'),
    resultTitle: $('resultTitle'),
    resultList: $('resultList'),
    resultHint: $('resultHint'),
    btnWatch: $('btnWatch'),
    btnResultExit: $('btnResultExit'),
    countdown: $('countdown'),
    flash: $('flash'),
    message: $('message'),
    toast: $('toast'),
    position: $('hudPosition'),
    lap: $('hudLap'),
    laps: $('hudLaps'),
    speed: $('hudSpeed'),
    modeBadge: $('modeBadge'),
    controls: $('controls'),
    standings: $('standings'),
    minimap: $('minimap'),
    btnLeft: $('btnLeft'),
    btnRight: $('btnRight'),
    btnGas: $('btnGas'),
    btnBrake: $('btnBrake'),
    btnHudExit: $('btnHudExit'),
    combatPanel: $('combatPanel'),
    hpFill: $('hpFill'),
    hpText: $('hpText'),
    ammoText: $('ammoText'),
    shieldPill: $('shieldPill'),
    invBar: $('invBar'),
  };
  const minimapCtx = el.minimap.getContext('2d');

  const S = {
    token: null,
    tournamentId: null,
    userId: null,
    socket: null,
    connected: false,
    race: null,
    track: null,
    roster: [],
    views: new Map(),
    snapA: null,
    snapB: null,
    timeA: 0,
    timeB: 0,
    ownRacerId: null,
    ownEntry: null,
    controls: { left: false, right: false, gas: false, brake: false },
    local: { active: false, init: false, distance: 0, lateral: 0, speed: 0, finished: false },
    serverOffset: 0,
    lastInputAt: 0,
    lastInputSignature: '',
    lastStatus: 'idle',
    countdownValue: null,
    goUntil: 0,
    hudLast: 0,
    resultOpen: false,
    eliminated: false,
    finished: false,
    scene: null,
    camera: null,
    renderer: null,
    playerLight: null,
    trackGroup: null,
    carGroup: null,
    minimapBase: null,
    lastFrame: performance.now(),
    lastMessageTimer: null,
    adaptive: { frames: 0, elapsed: 0, lowered: false },
    started: false,
    fps: 60,
    // Course à la mort : blindage, objets et décors.
    combat: false,
    environment: null,
    groundMesh: null,
    gridMesh: null,
    entityGroup: null,
    pickups: new Map(),
    traps: new Map(),
    projectiles: new Map(),
    particles: [],
    ownHp: null,
    ownAmmo: 0,
    ownInventory: {},
    ownShieldMs: 0,
    ownEliminated: false,
    invSignature: '',
    lastActionAt: 0,
  };

  // ---------------------------------------------------------------- Utils

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const lerp = (a, b, t) => a + (b - a) * t;
  const wrapDistance = (distance, length) => ((distance % length) + length) % length;

  function formatTime(ms) {
    if (ms === null || ms === undefined) return '—';
    const total = Math.max(0, ms) / 1000;
    const minutes = Math.floor(total / 60);
    const seconds = total - minutes * 60;
    return `${minutes}:${seconds.toFixed(3).padStart(6, '0')}`;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function random() {
      a += 0x6d2b79f5;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function disposeObject(object) {
    if (!object) return;
    object.traverse((child) => {
      if (child.geometry) child.geometry.dispose();
      if (child.material) {
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        for (const material of materials) {
          if (material.map) material.map.dispose();
          material.dispose();
        }
      }
    });
    if (object.parent) object.parent.remove(object);
  }

  function showToast(text, duration = 2200) {
    el.toast.textContent = text;
    el.toast.classList.remove('hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.toast.classList.add('hidden'), duration);
  }

  function showMessage(text, duration = 1800) {
    el.message.textContent = text;
    el.message.classList.remove('hidden');
    clearTimeout(S.lastMessageTimer);
    S.lastMessageTimer = setTimeout(() => el.message.classList.add('hidden'), duration);
  }

  function flashScreen() {
    el.flash.classList.add('on');
    setTimeout(() => el.flash.classList.remove('on'), 120);
  }

  function showOverlay(title, text, spinner = true, showExit = false) {
    el.overlayTitle.textContent = title;
    el.overlayText.textContent = text;
    el.overlaySpinner.classList.toggle('hidden', !spinner);
    el.btnExit.classList.toggle('hidden', !showExit);
    el.overlay.classList.remove('hidden');
  }

  function hideOverlay() {
    el.overlay.classList.add('hidden');
  }

  // ------------------------------------------------------------- Three.js

  // Quatre ambiances post-apocalyptiques tirées au sort à chaque manche.
  const ENV_PALETTES = {
    terre_battue: {
      sky: 0x241708,
      fog: 0x5a421f,
      fogDensity: 0.0034,
      ground: 0x58401f,
      grid: 0x8a6a3a,
      gridOpacity: 0.16,
      road: 0x43301a,
      shoulder: 0x4e3a1f,
      stripLeft: [0xe0b060, 0x5a4022],
      stripRight: [0xc98a3d, 0x4a3419],
      edge: [0xd8b878, 0xc9a05a],
      dash: 0xc9a05a,
      wall: 0x2e2413,
      neonA: 0xe0b060,
      neonB: 0xc98a3d,
    },
    ville_conakry: {
      sky: 0x06030a,
      fog: 0x08050f,
      fogDensity: 0.0021,
      ground: 0x08050e,
      grid: 0x2b1c40,
      gridOpacity: 0.42,
      road: 0x1b1424,
      shoulder: 0x100a18,
      stripLeft: [0xe9c46a, 0x3a2a55],
      stripRight: [0x8c6bff, 0x2a1d3e],
      edge: [0xe9c46a, 0x8c6bff],
      dash: 0xe9c46a,
      wall: 0x0e0916,
      neonA: 0xe9c46a,
      neonB: 0x8c6bff,
    },
    foret: {
      sky: 0x07130b,
      fog: 0x0f2717,
      fogDensity: 0.0044,
      ground: 0x12291a,
      grid: 0x1f4a2c,
      gridOpacity: 0.14,
      road: 0x2b2a1c,
      shoulder: 0x1d2b1a,
      stripLeft: [0x9ad06a, 0x24401f],
      stripRight: [0x6fbf58, 0x1e3a22],
      edge: [0xa8d888, 0x8fc46f],
      dash: 0x8fc46f,
      wall: 0x15231a,
      neonA: 0x9ad06a,
      neonB: 0x6fbf58,
    },
    montagnes: {
      sky: 0x0b1420,
      fog: 0x33465c,
      fogDensity: 0.0027,
      ground: 0x333d48,
      grid: 0x51637a,
      gridOpacity: 0.2,
      road: 0x232932,
      shoulder: 0x2c333d,
      stripLeft: [0xbfd4ea, 0x3a4452],
      stripRight: [0x8fb8dd, 0x333c48],
      edge: [0xd7e4f2, 0xb9cde2],
      dash: 0xb9cde2,
      wall: 0x1c222b,
      neonA: 0xbfd4ea,
      neonB: 0x8fb8dd,
    },
  };

  function envPalette(environment) {
    return ENV_PALETTES[environment] ?? ENV_PALETTES.ville_conakry;
  }

  /** Recolore le ciel, le brouillard, le sol et la grille selon le décor. */
  function applyEnvironment(environment) {
    const env = envPalette(environment);
    if (S.scene?.background?.setHex) S.scene.background.setHex(env.sky);
    if (S.scene?.fog) {
      S.scene.fog.color.setHex(env.fog);
      S.scene.fog.density = env.fogDensity;
    }
    if (S.groundMesh) S.groundMesh.material.color.setHex(env.ground);
    if (S.gridMesh) {
      S.gridMesh.material.color.setHex(env.grid);
      S.gridMesh.material.opacity = env.gridOpacity;
    }
  }

  function initThree() {
    if (S.renderer) return;
    if (!window.THREE) throw new Error('Le moteur 3D WebGL n’a pas pu être chargé.');
    S.renderer = new THREE.WebGLRenderer({
      canvas: el.scene,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    S.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.8));
    S.renderer.setSize(window.innerWidth, window.innerHeight, false);
    S.renderer.setClearColor(0x06030a, 1);

    S.scene = new THREE.Scene();
    S.scene.background = new THREE.Color(0x06030a);
    S.scene.fog = new THREE.FogExp2(0x08050f, 0.0021);

    S.camera = new THREE.PerspectiveCamera(
      60,
      window.innerWidth / Math.max(1, window.innerHeight),
      0.1,
      900,
    );
    S.camera.position.set(0, 45, 90);

    S.scene.add(new THREE.HemisphereLight(0x6f4fa3, 0x07040c, 1.05));
    const moonLight = new THREE.DirectionalLight(0xffe6b8, 0.8);
    moonLight.position.set(-180, 240, -120);
    S.scene.add(moonLight);
    S.playerLight = new THREE.PointLight(0xffe9c4, 1.05, 36, 2);
    S.scene.add(S.playerLight);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(2400, 2400),
      new THREE.MeshLambertMaterial({ color: 0x08050e }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.07;
    S.scene.add(ground);
    S.groundMesh = ground;

    const grid = new THREE.GridHelper(1600, 80, 0x2b1c40, 0x150e21);
    grid.position.y = -0.04;
    grid.material.transparent = true;
    grid.material.opacity = 0.42;
    S.scene.add(grid);
    S.gridMesh = grid;

    addStars();
    addMoon();
    window.addEventListener('resize', onResize);
    requestAnimationFrame(frame);
  }

  function addStars() {
    const geometry = new THREE.BufferGeometry();
    const positions = [];
    const random = mulberry32(99);
    for (let i = 0; i < 650; i += 1) {
      const angle = random() * Math.PI * 2;
      const radius = 280 + random() * 380;
      const height = 50 + random() * 260;
      positions.push(Math.cos(angle) * radius, height, Math.sin(angle) * radius);
    }
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({
      color: 0xf6df9b,
      size: 1.15,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      fog: false,
    });
    S.scene.add(new THREE.Points(geometry, material));
  }

  function addMoon() {
    const moon = new THREE.Mesh(
      new THREE.SphereGeometry(22, 24, 18),
      new THREE.MeshBasicMaterial({ color: 0xf3e4bd, fog: false }),
    );
    moon.position.set(-210, 135, -320);
    S.scene.add(moon);
    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(32, 24, 18),
      new THREE.MeshBasicMaterial({
        color: 0xe9c46a,
        transparent: true,
        opacity: 0.1,
        fog: false,
      }),
    );
    halo.position.copy(moon.position);
    S.scene.add(halo);
  }

  function onResize() {
    if (!S.renderer) return;
    S.renderer.setSize(window.innerWidth, window.innerHeight, false);
    S.camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    S.camera.updateProjectionMatrix();
  }

  // ------------------------------------------------------------ Track data

  function prepareTrack(data) {
    const points = data.points.map((point) => ({ x: point.x, z: point.z }));
    const n = points.length;
    const cumulative = [0];
    for (let i = 1; i < n; i += 1) {
      cumulative[i] =
        cumulative[i - 1] +
        Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z);
    }
    const closeLength = Math.hypot(
      points[0].x - points[n - 1].x,
      points[0].z - points[n - 1].z,
    );
    const length = cumulative[n - 1] + closeLength;
    const headings = points.map((point, index) => {
      const next = points[(index + 1) % n];
      return Math.atan2(next.x - point.x, next.z - point.z);
    });
    const curve = headings.map((heading, index) => {
      const next = headings[(index + 1) % n];
      let delta = next - heading;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      const a = points[index];
      const b = points[(index + 1) % n];
      const segment = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      return delta / segment;
    });
    return {
      ...data,
      points,
      cumulative,
      closeLength,
      length,
      headings,
      curve,
      n,
      half: data.width / 2,
    };
  }

  function sampleAt(track, distance) {
    const target = wrapDistance(distance, track.length);
    let low = 0;
    let high = track.n - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (track.cumulative[mid] <= target) low = mid;
      else high = mid - 1;
    }
    const index = low;
    const next = (index + 1) % track.n;
    const a = track.points[index];
    const b = track.points[next];
    const segmentLength =
      index === track.n - 1
        ? track.closeLength
        : track.cumulative[index + 1] - track.cumulative[index];
    const t =
      segmentLength > 0
        ? clamp((target - track.cumulative[index]) / segmentLength, 0, 1)
        : 0;
    return {
      x: a.x + (b.x - a.x) * t,
      z: a.z + (b.z - a.z) * t,
      heading: track.headings[index],
    };
  }

  function offsetSample(sample, lateral) {
    return {
      x: sample.x + Math.cos(sample.heading) * lateral,
      z: sample.z - Math.sin(sample.heading) * lateral,
    };
  }

  function curveAt(track, distance) {
    if (!track.curve?.length) return 0;
    const target = wrapDistance(distance, track.length);
    let low = 0;
    let high = track.n - 1;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      if (track.cumulative[mid] <= target) low = mid;
      else high = mid;
    }
    return track.curve[low] ?? 0;
  }

  function ensureTrack(trackData, environment) {
    const env = environment ?? null;
    if (S.track && S.track.id === trackData.id && S.environment === env) return;
    if (S.trackGroup) disposeObject(S.trackGroup);
    S.track = prepareTrack(trackData);
    S.environment = env;
    S.trackGroup = buildTrackGroup(S.track, env);
    S.scene.add(S.trackGroup);
    applyEnvironment(env);
    buildMinimapBase(S.track);
  }

  // --------------------------------------------------------- Track geometry

  function ribbonGeometry(track, from, to, y) {
    const positions = [];
    const indices = [];
    for (let i = 0; i < track.n; i += 1) {
      const point = track.points[i];
      const heading = track.headings[i];
      const rightX = Math.cos(heading);
      const rightZ = -Math.sin(heading);
      positions.push(
        point.x + rightX * from,
        y,
        point.z + rightZ * from,
        point.x + rightX * to,
        y,
        point.z + rightZ * to,
      );
    }
    for (let i = 0; i < track.n; i += 1) {
      const next = (i + 1) % track.n;
      const a = i * 2;
      const b = a + 1;
      const c = next * 2;
      const d = c + 1;
      indices.push(a, b, c, c, b, d);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return geometry;
  }

  function colouredStrip(track, from, to, y, colors) {
    const positions = [];
    const vertexColors = [];
    const indices = [];
    const colour = new THREE.Color();
    for (let i = 0; i < track.n; i += 1) {
      const next = (i + 1) % track.n;
      const point = track.points[i];
      const nextPoint = track.points[next];
      const heading = track.headings[i];
      const nextHeading = track.headings[next];
      const rightX = Math.cos(heading);
      const rightZ = -Math.sin(heading);
      const nextRightX = Math.cos(nextHeading);
      const nextRightZ = -Math.sin(nextHeading);
      const a = {
        x: point.x + rightX * from,
        z: point.z + rightZ * from,
      };
      const b = {
        x: point.x + rightX * to,
        z: point.z + rightZ * to,
      };
      const c = {
        x: nextPoint.x + nextRightX * from,
        z: nextPoint.z + nextRightZ * from,
      };
      const d = {
        x: nextPoint.x + nextRightX * to,
        z: nextPoint.z + nextRightZ * to,
      };
      colour.set(colors[Math.floor(i / 3) % colors.length]);
      const base = positions.length / 3;
      positions.push(a.x, y, a.z, b.x, y, b.z, c.x, y, c.z, d.x, y, d.z);
      for (let k = 0; k < 4; k += 1) vertexColors.push(colour.r, colour.g, colour.b);
      indices.push(base, base + 1, base + 2, base + 2, base + 1, base + 3);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(vertexColors, 3));
    geometry.setIndex(indices);
    return new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        side: THREE.DoubleSide,
      }),
    );
  }

  function flatStrip(track, from, to, y, color, opacity = 0.95) {
    const mesh = new THREE.Mesh(
      ribbonGeometry(track, from, to, y),
      new THREE.MeshBasicMaterial({
        color,
        transparent: opacity < 1,
        opacity,
        side: THREE.DoubleSide,
        depthWrite: opacity >= 0.95,
      }),
    );
    return mesh;
  }

  function wallGeometry(track, lateral, height) {
    const positions = [];
    const indices = [];
    for (let i = 0; i < track.n; i += 1) {
      const point = track.points[i];
      const heading = track.headings[i];
      const x = point.x + Math.cos(heading) * lateral;
      const z = point.z - Math.sin(heading) * lateral;
      positions.push(x, 0, z, x, height, z);
    }
    for (let i = 0; i < track.n; i += 1) {
      const next = (i + 1) % track.n;
      const a = i * 2;
      const b = a + 1;
      const c = next * 2;
      const d = c + 1;
      indices.push(a, b, c, c, b, d);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return geometry;
  }

  function makeSignTexture(title, subtitle, accent) {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 384;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#120c1d';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 10;
    ctx.strokeRect(12, 12, canvas.width - 24, canvas.height - 24);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#f9f4e8';
    ctx.font = '900 128px Segoe UI, sans-serif';
    ctx.fillText(title, canvas.width / 2, 190);
    ctx.fillStyle = accent;
    ctx.font = '800 52px Segoe UI, sans-serif';
    ctx.fillText(subtitle, canvas.width / 2, 280);
    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    return texture;
  }

  function addBillboard(group, track, distance, side, title, subtitle, accent) {
    const sample = sampleAt(track, distance);
    const lateral = side * (track.half + 13);
    const position = offsetSample(sample, lateral);
    const texture = makeSignTexture(title, subtitle, accent);
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(17, 6.4),
      new THREE.MeshBasicMaterial({
        map: texture,
        side: THREE.DoubleSide,
        transparent: true,
      }),
    );
    sign.position.set(position.x, 8.2, position.z);
    sign.rotation.y = sample.heading + Math.PI / 2;
    group.add(sign);
    const frame = new THREE.Mesh(
      new THREE.BoxGeometry(17.8, 7.2, 0.5),
      new THREE.MeshLambertMaterial({ color: 0x120c1b }),
    );
    frame.position.set(position.x, 8.2, position.z);
    frame.rotation.y = sample.heading + Math.PI / 2;
    frame.position.x -= Math.sin(sample.heading) * side * 0.4;
    frame.position.z -= Math.cos(sample.heading) * side * 0.4;
    group.add(frame);
    const postMaterial = new THREE.MeshLambertMaterial({ color: 0x1d1428 });
    for (const signSide of [-1, 1]) {
      const post = new THREE.Mesh(
        new THREE.BoxGeometry(0.6, 8.2, 0.6),
        postMaterial,
      );
      const offset = offsetSample(sample, lateral + signSide * 7.5);
      post.position.set(offset.x, 4.1, offset.z);
      group.add(post);
    }
  }

  function addArch(group, track, distance, accent) {
    const sample = sampleAt(track, distance);
    const material = new THREE.MeshBasicMaterial({ color: accent });
    const dark = new THREE.MeshLambertMaterial({ color: 0x140e1f });
    for (const side of [-1, 1]) {
      const point = offsetSample(sample, side * (track.half + 2.4));
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.8, 9, 0.8), dark);
      post.position.set(point.x, 4.5, point.z);
      group.add(post);
      const neon = new THREE.Mesh(new THREE.BoxGeometry(0.34, 8.2, 0.34), material);
      neon.position.set(point.x, 4.4, point.z);
      group.add(neon);
    }
    const beam = new THREE.Mesh(
      new THREE.BoxGeometry(track.width + 7, 0.7, 0.9),
      dark,
    );
    beam.position.set(sample.x, 8.6, sample.z);
    beam.rotation.y = sample.heading + Math.PI / 2;
    group.add(beam);
    const glow = new THREE.Mesh(
      new THREE.BoxGeometry(track.width + 7, 0.22, 1.1),
      material,
    );
    glow.position.set(sample.x, 8.2, sample.z);
    glow.rotation.y = sample.heading + Math.PI / 2;
    group.add(glow);
  }

  function addStartGantry(group, track) {
    const sample = sampleAt(track, 0);
    const dark = new THREE.MeshLambertMaterial({ color: 0x171021 });
    const gold = new THREE.MeshBasicMaterial({ color: 0xe9c46a });
    for (const side of [-1, 1]) {
      const point = offsetSample(sample, side * (track.half + 3));
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.9, 10, 0.9), dark);
      post.position.set(point.x, 5, point.z);
      group.add(post);
      const strip = new THREE.Mesh(new THREE.BoxGeometry(0.3, 9.4, 0.3), gold);
      strip.position.set(point.x, 4.7, point.z);
      group.add(strip);
    }
    const beam = new THREE.Mesh(
      new THREE.BoxGeometry(track.width + 8, 1.2, 1.1),
      dark,
    );
    beam.position.set(sample.x, 9.6, sample.z);
    beam.rotation.y = sample.heading + Math.PI / 2;
    group.add(beam);
    const texture = makeSignTexture('WINNERLIFE', 'NIGHT CHAMPIONSHIP', '#e9c46a');
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(18, 6.75),
      new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide }),
    );
    sign.position.set(sample.x, 9.6, sample.z);
    sign.rotation.y = sample.heading + Math.PI / 2;
    group.add(sign);
  }

  /** Graine déterministe : le décor dépend du circuit et du tirage au sort. */
  function sceneryRandom(environment, trackId) {
    const key = `${environment ?? 'ville_conakry'}|${trackId}`;
    let seed = 2166136261;
    for (let i = 0; i < key.length; i += 1) {
      seed ^= key.charCodeAt(i);
      seed = Math.imul(seed, 16777619);
    }
    return mulberry32(seed >>> 0);
  }

  /** Placement aléatoire le long du circuit, hors des murets. */
  function makeScatter(track, random) {
    return (minLateral, maxLateral) => {
      const index = Math.floor(random() * track.n);
      const sample = sampleAt(track, track.length * (index / track.n));
      const side = random() < 0.5 ? -1 : 1;
      const lateral =
        side * (track.half + minLateral + random() * (maxLateral - minLateral));
      return offsetSample(sample, lateral);
    };
  }

  function finishInstances(...meshes) {
    for (const mesh of meshes) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  /** Épaves, bidons en feu et piles de pneus : l’ambiance morte de la course. */
  function addDeathDebris(group, scatter, random) {
    const wreckMat = new THREE.MeshLambertMaterial({ color: 0x4a4038 });
    const rustMat = new THREE.MeshLambertMaterial({ color: 0x6b3f22 });
    const darkMat = new THREE.MeshLambertMaterial({ color: 0x17141a });
    const flameMat = new THREE.MeshBasicMaterial({ color: 0xff8a3d });

    for (let i = 0; i < 16; i += 1) {
      const point = scatter(3.2, 16);
      const holder = new THREE.Group();
      const kind = i % 3;
      if (kind === 0) {
        const body = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.9, 4.4), wreckMat);
        body.position.y = 0.55;
        holder.add(body);
        const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.8, 1.9), rustMat);
        cabin.position.set(0.1, 1.3, -0.3);
        cabin.rotation.z = 0.08;
        holder.add(cabin);
        for (const side of [-1, 1]) {
          const wheel = new THREE.Mesh(
            new THREE.CylinderGeometry(0.45, 0.45, 0.3, 8),
            darkMat,
          );
          wheel.rotation.z = Math.PI / 2;
          wheel.position.set(side * 1.05, 0.4, 1.3);
          holder.add(wheel);
        }
      } else if (kind === 1) {
        for (let barrel = 0; barrel < 3; barrel += 1) {
          const lit = barrel === 0 && i % 2 === 0;
          const drum = new THREE.Mesh(
            new THREE.CylinderGeometry(0.42, 0.42, 1.1, 8),
            lit ? flameMat : rustMat,
          );
          drum.position.set((random() - 0.5) * 1.7, 0.55, (random() - 0.5) * 1.7);
          holder.add(drum);
        }
      } else {
        for (let tyre = 0; tyre < 4; tyre += 1) {
          const stack = new THREE.Mesh(new THREE.TorusGeometry(0.5, 0.18, 6, 12), darkMat);
          stack.rotation.x = Math.PI / 2;
          stack.position.y = 0.2 + tyre * 0.34;
          holder.add(stack);
        }
      }
      holder.position.set(point.x, 0, point.z);
      holder.rotation.y = random() * Math.PI * 2;
      group.add(holder);
    }
  }

  /** Décor complet selon l’environnement tiré au sort de la manche. */
  function addScenery(group, track, environment) {
    const env = environment ?? 'ville_conakry';
    const random = sceneryRandom(env, track.id);
    const scatter = makeScatter(track, random);
    const white = () => new THREE.MeshLambertMaterial({ color: 0xffffff });
    const dummy = new THREE.Object3D();
    const colour = new THREE.Color();

    if (env === 'foret') {
      // Forêt dense : troncs et cimes jusqu’au muret.
      const count = 150;
      const trunks = new THREE.InstancedMesh(
        new THREE.CylinderGeometry(0.32, 0.5, 4, 5),
        white(),
        count,
      );
      const crowns = new THREE.InstancedMesh(
        new THREE.ConeGeometry(2.5, 7, 6),
        white(),
        count,
      );
      for (let i = 0; i < count; i += 1) {
        const point = scatter(3, 60);
        const scale = 0.7 + random() * 1.2;
        dummy.position.set(point.x, 2 * scale, point.z);
        dummy.rotation.y = random() * Math.PI;
        dummy.scale.set(scale, scale, scale);
        dummy.updateMatrix();
        trunks.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.27 + random() * 0.06, 0.3, 0.09 + random() * 0.07);
        trunks.setColorAt(i, colour);
        dummy.position.y = 7.4 * scale;
        dummy.updateMatrix();
        crowns.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.29 + random() * 0.07, 0.45, 0.13 + random() * 0.12);
        crowns.setColorAt(i, colour);
      }
      finishInstances(trunks, crowns);
      group.add(trunks);
      group.add(crowns);
    } else if (env === 'montagnes') {
      // Chaîne de montagnes enneigées et rochers de basalte.
      const count = 48;
      const peaks = new THREE.InstancedMesh(new THREE.ConeGeometry(1, 1, 7), white(), count);
      const caps = new THREE.InstancedMesh(new THREE.ConeGeometry(1, 1, 7), white(), count);
      const rocks = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), white(), 60);
      for (let i = 0; i < count; i += 1) {
        const point = scatter(170, 460);
        const height = 34 + random() * 66;
        const width = 36 + random() * 64;
        dummy.position.set(point.x, height / 2 - 5, point.z);
        dummy.rotation.y = random() * Math.PI;
        dummy.scale.set(width, height, width);
        dummy.updateMatrix();
        peaks.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.58 + random() * 0.05, 0.16, 0.14 + random() * 0.1);
        peaks.setColorAt(i, colour);
        dummy.position.y = height - height * 0.16 - 5;
        dummy.scale.set(width * 0.3, height * 0.32, width * 0.3);
        dummy.updateMatrix();
        caps.setMatrixAt(i, dummy.matrix);
        colour.setRGB(0.86, 0.9, 0.96);
        caps.setColorAt(i, colour);
      }
      for (let i = 0; i < 60; i += 1) {
        const point = scatter(3, 30);
        const scale = 0.8 + random() * 3;
        dummy.position.set(point.x, scale * 0.4, point.z);
        dummy.rotation.set(random(), random() * Math.PI, random());
        dummy.scale.set(scale, scale * 0.8, scale);
        dummy.updateMatrix();
        rocks.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.58, 0.1, 0.16 + random() * 0.12);
        rocks.setColorAt(i, colour);
      }
      finishInstances(peaks, caps, rocks);
      group.add(peaks);
      group.add(caps);
      group.add(rocks);
    } else if (env === 'terre_battue') {
      // Poussière : rochers, buissons morts et collines au loin.
      const rocks = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), white(), 70);
      const bushes = new THREE.InstancedMesh(new THREE.ConeGeometry(1, 1.7, 5), white(), 60);
      const hills = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 7, 5), white(), 26);
      for (let i = 0; i < 70; i += 1) {
        const point = scatter(3, 32);
        const scale = 0.7 + random() * 3;
        dummy.position.set(point.x, scale * 0.45, point.z);
        dummy.rotation.set(random(), random() * Math.PI, random());
        dummy.scale.set(scale, scale * 0.85, scale);
        dummy.updateMatrix();
        rocks.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.08 + random() * 0.04, 0.28, 0.17 + random() * 0.12);
        rocks.setColorAt(i, colour);
      }
      for (let i = 0; i < 60; i += 1) {
        const point = scatter(2.6, 22);
        const scale = 0.5 + random() * 1.1;
        dummy.position.set(point.x, 0.8 * scale, point.z);
        dummy.rotation.y = random() * Math.PI;
        dummy.scale.set(scale, scale, scale);
        dummy.updateMatrix();
        bushes.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.11, 0.4, 0.16 + random() * 0.14);
        bushes.setColorAt(i, colour);
      }
      for (let i = 0; i < 26; i += 1) {
        const point = scatter(140, 430);
        const width = 34 + random() * 60;
        dummy.position.set(point.x, -3, point.z);
        dummy.rotation.y = random() * Math.PI;
        dummy.scale.set(width, 9 + random() * 12, width);
        dummy.updateMatrix();
        hills.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.09, 0.34, 0.13 + random() * 0.06);
        hills.setColorAt(i, colour);
      }
      finishInstances(rocks, bushes, hills);
      group.add(rocks);
      group.add(bushes);
      group.add(hills);
    } else {
      // Ville de Conakry : immeubles en ruine et lumières du port.
      const buildings = new THREE.InstancedMesh(
        new THREE.BoxGeometry(1, 1, 1),
        white(),
        85,
      );
      const lightPositions = [];
      const lightColours = [];
      const palette = [0xe9c46a, 0x8c6bff, 0x4adea0, 0xff8a3d];
      for (let i = 0; i < 85; i += 1) {
        const point = scatter(22, 100);
        const width = 4 + random() * 12;
        const depth = 4 + random() * 14;
        const height = 6 + random() * 38;
        dummy.position.set(point.x, height / 2 - 0.1, point.z);
        dummy.rotation.y = random() * Math.PI;
        dummy.scale.set(width, height, depth);
        dummy.updateMatrix();
        buildings.setMatrixAt(i, dummy.matrix);
        colour.setHSL(0.69 + random() * 0.09, 0.38, 0.035 + random() * 0.05);
        buildings.setColorAt(i, colour);
        if (i % 5 === 0) {
          lightPositions.push(point.x, height + 0.6, point.z);
          const light = new THREE.Color(palette[i % palette.length]);
          lightColours.push(light.r, light.g, light.b);
        }
      }
      finishInstances(buildings);
      group.add(buildings);

      const cityGeometry = new THREE.BufferGeometry();
      cityGeometry.setAttribute(
        'position',
        new THREE.Float32BufferAttribute(lightPositions, 3),
      );
      cityGeometry.setAttribute('color', new THREE.Float32BufferAttribute(lightColours, 3));
      group.add(
        new THREE.Points(
          cityGeometry,
          new THREE.PointsMaterial({
            size: 2.1,
            vertexColors: true,
            transparent: true,
            opacity: 0.9,
            depthWrite: false,
            fog: false,
          }),
        ),
      );
    }

    addDeathDebris(group, scatter, random);
  }

  function buildTrackGroup(track, environment) {
    const env = envPalette(environment);
    const group = new THREE.Group();
    group.name = 'circuit';

    const road = new THREE.Mesh(
      ribbonGeometry(track, -track.half, track.half, 0.01),
      new THREE.MeshLambertMaterial({
        color: env.road,
        emissive: 0x05030a,
        side: THREE.DoubleSide,
      }),
    );
    group.add(road);

    const shoulder = new THREE.Mesh(
      ribbonGeometry(track, -track.half - 2.6, track.half + 2.6, -0.02),
      new THREE.MeshLambertMaterial({ color: env.shoulder, side: THREE.DoubleSide }),
    );
    group.add(shoulder);

    group.add(
      colouredStrip(track, -track.half - 1.25, -track.half, 0.035, env.stripLeft),
    );
    group.add(
      colouredStrip(track, track.half, track.half + 1.25, 0.035, env.stripRight),
    );

    group.add(
      flatStrip(track, -track.half - 0.28, -track.half - 0.06, 0.06, env.edge[0], 0.9),
    );
    group.add(
      flatStrip(track, track.half + 0.06, track.half + 0.28, 0.06, env.edge[1], 0.9),
    );

    // Ligne centrale discontinue.
    const dashPositions = [];
    const dashIndices = [];
    for (let i = 0; i < track.n; i += 3) {
      const next = (i + 1) % track.n;
      const point = track.points[i];
      const nextPoint = track.points[next];
      const heading = track.headings[i];
      const rightX = Math.cos(heading) * 0.11;
      const rightZ = -Math.sin(heading) * 0.11;
      const base = dashPositions.length / 3;
      dashPositions.push(
        point.x - rightX, 0.045, point.z - rightZ,
        point.x + rightX, 0.045, point.z + rightZ,
        nextPoint.x - rightX, 0.045, nextPoint.z - rightZ,
        nextPoint.x + rightX, 0.045, nextPoint.z + rightZ,
      );
      dashIndices.push(base, base + 1, base + 2, base + 2, base + 1, base + 3);
    }
    const dashGeometry = new THREE.BufferGeometry();
    dashGeometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(dashPositions, 3),
    );
    dashGeometry.setIndex(dashIndices);
    group.add(
      new THREE.Mesh(
        dashGeometry,
        new THREE.MeshBasicMaterial({
          color: env.dash,
          transparent: true,
          opacity: 0.4,
          side: THREE.DoubleSide,
        }),
      ),
    );

    // Murets et néons de bord.
    const wallMaterial = new THREE.MeshLambertMaterial({
      color: env.wall,
      side: THREE.DoubleSide,
    });
    for (const side of [-1, 1]) {
      const wall = new THREE.Mesh(wallGeometry(track, side * (track.half + 1.55), 0.8), wallMaterial);
      group.add(wall);
      group.add(
        flatStrip(
          track,
          side * (track.half + 1.45),
          side * (track.half + 1.68),
          0.84,
          side < 0 ? env.neonA : env.neonB,
          0.98,
        ),
      );
    }

    // Ligne de départ en damier.
    const checker = document.createElement('canvas');
    checker.width = 256;
    checker.height = 32;
    const ctx = checker.getContext('2d');
    for (let x = 0; x < 16; x += 1) {
      for (let y = 0; y < 2; y += 1) {
        ctx.fillStyle = (x + y) % 2 === 0 ? '#f9f4e8' : '#171120';
        ctx.fillRect(x * 16, y * 16, 16, 16);
      }
    }
    const checkerTexture = new THREE.CanvasTexture(checker);
    const startSample = sampleAt(track, 0);
    const startLine = new THREE.Mesh(
      new THREE.PlaneGeometry(track.width, 2.4),
      new THREE.MeshBasicMaterial({ map: checkerTexture, side: THREE.DoubleSide }),
    );
    startLine.rotation.x = -Math.PI / 2;
    startLine.rotation.z = -startSample.heading;
    startLine.position.set(startSample.x, 0.055, startSample.z);
    group.add(startLine);

    addStartGantry(group, track);
    addArch(group, track, track.length * 0.32, 0x8c6bff);
    addArch(group, track, track.length * 0.68, 0xe9c46a);
    addBillboard(group, track, track.length * 0.16, 1, 'WINNERLIFE', 'NIGHT GP', '#e9c46a');
    addBillboard(group, track, track.length * 0.48, -1, 'GNF', 'CHAMPIONSHIP', '#8c6bff');
    addBillboard(group, track, track.length * 0.81, 1, 'NIGHT', 'RACING', '#4adea0');

    // Décor post-apocalyptique : change à chaque manche avec le tirage au sort.
    addScenery(group, track, environment);

    // Tribune lumineuse près de la ligne.
    const standSample = sampleAt(track, -30);
    for (let row = 0; row < 3; row += 1) {
      const point = offsetSample(standSample, track.half + 16 + row * 3.2);
      const stand = new THREE.Mesh(
        new THREE.BoxGeometry(38, 1.1 + row * 0.9, 2.8),
        new THREE.MeshLambertMaterial({ color: 0x161021 }),
      );
      stand.position.set(point.x, 0.8 + row * 0.65, point.z);
      stand.rotation.y = standSample.heading + Math.PI / 2;
      group.add(stand);
      const strip = new THREE.Mesh(
        new THREE.BoxGeometry(38, 0.16, 0.4),
        new THREE.MeshBasicMaterial({ color: row % 2 === 0 ? 0xe9c46a : 0x8c6bff }),
      );
      strip.position.set(point.x, 1.45 + row * 0.9, point.z);
      strip.rotation.y = standSample.heading + Math.PI / 2;
      group.add(strip);
    }

    return group;
  }

  // --------------------------------------------------------------- Vehicles

  function makeLabel(text, accent) {
    const canvas = document.createElement('canvas');
    canvas.width = 384;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '800 38px Segoe UI, sans-serif';
    ctx.shadowColor = accent;
    ctx.shadowBlur = 18;
    ctx.fillStyle = '#f9f4e8';
    const trimmed = String(text || 'Pilote').slice(0, 18);
    ctx.fillText(trimmed, canvas.width / 2, canvas.height / 2);
    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: texture,
        transparent: true,
        depthWrite: false,
        fog: false,
      }),
    );
    sprite.scale.set(5.4, 1.35, 1);
    sprite.position.y = 2.25;
    return sprite;
  }

  function createVehicle(entry) {
    if (window.WLRacingModels && window.WLRacingModels.createVehicle) {
      return window.WLRacingModels.createVehicle(entry);
    }
    const model = new THREE.Group();
    const bodyMaterial = new THREE.MeshLambertMaterial({ color: new THREE.Color(entry.color) });
    const accentMaterial = new THREE.MeshBasicMaterial({ color: new THREE.Color(entry.accent) });
    const darkMaterial = new THREE.MeshLambertMaterial({ color: 0x0c0b10 });
    const tyreMaterial = new THREE.MeshLambertMaterial({ color: 0x0a0a0c });
    const rimMaterial = new THREE.MeshBasicMaterial({ color: new THREE.Color(entry.accent) });

    if (entry.type === 'f1') {
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.82, 0.3, 2.3), bodyMaterial);
      body.position.y = 0.42;
      model.add(body);

      const nose = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.18, 1.18), bodyMaterial);
      nose.position.set(0, 0.36, 1.6);
      model.add(nose);

      const frontWing = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.06, 0.5), accentMaterial);
      frontWing.position.set(0, 0.18, 2.08);
      model.add(frontWing);

      const rearWing = new THREE.Mesh(new THREE.BoxGeometry(1.72, 0.06, 0.44), accentMaterial);
      rearWing.position.set(0, 0.96, -1.12);
      model.add(rearWing);
      for (const side of [-1, 1]) {
        const support = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.52, 0.3), darkMaterial);
        support.position.set(side * 0.66, 0.72, -1.08);
        model.add(support);
      }

      const cockpit = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.2, 0.66), darkMaterial);
      cockpit.position.set(0, 0.62, -0.08);
      model.add(cockpit);

      const halo = new THREE.Mesh(
        new THREE.TorusGeometry(0.28, 0.035, 6, 18, Math.PI),
        accentMaterial,
      );
      halo.rotation.x = Math.PI / 2;
      halo.rotation.z = Math.PI;
      halo.position.set(0, 0.75, -0.02);
      model.add(halo);

      for (const side of [-1, 1]) {
        const pod = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.28, 0.85), bodyMaterial);
        pod.position.set(side * 0.46, 0.38, -0.18);
        model.add(pod);
        for (const z of [0.78, -0.78]) {
          const wheel = new THREE.Mesh(
            new THREE.CylinderGeometry(0.28, 0.28, 0.24, 10),
            tyreMaterial,
          );
          wheel.rotation.z = Math.PI / 2;
          wheel.position.set(side * 0.6, 0.28, z);
          model.add(wheel);
          const rim = new THREE.Mesh(
            new THREE.CylinderGeometry(0.12, 0.12, 0.25, 8),
            rimMaterial,
          );
          rim.rotation.z = Math.PI / 2;
          rim.position.copy(wheel.position);
          model.add(rim);
        }
      }

      const rearLight = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.12, 0.08), accentMaterial);
      rearLight.position.set(0, 0.52, -1.4);
      model.add(rearLight);
    } else {
      const frame = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.34, 1.55), bodyMaterial);
      frame.position.y = 0.55;
      model.add(frame);

      const tank = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.24, 0.68), bodyMaterial);
      tank.position.set(0, 0.76, 0.12);
      model.add(tank);

      const seat = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.12, 0.5), darkMaterial);
      seat.position.set(0, 0.74, -0.5);
      model.add(seat);

      const fairing = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.42, 0.34), accentMaterial);
      fairing.position.set(0, 0.68, 0.82);
      model.add(fairing);

      for (const z of [0.76, -0.76]) {
        const wheel = new THREE.Mesh(
          new THREE.CylinderGeometry(0.32, 0.32, 0.16, 12),
          tyreMaterial,
        );
        wheel.rotation.z = Math.PI / 2;
        wheel.position.set(0, 0.32, z);
        model.add(wheel);
        const rim = new THREE.Mesh(
          new THREE.CylinderGeometry(0.14, 0.14, 0.17, 8),
          rimMaterial,
        );
        rim.rotation.z = Math.PI / 2;
        rim.position.copy(wheel.position);
        model.add(rim);
      }

      const fork = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.66, 0.08), darkMaterial);
      fork.position.set(0, 0.62, 0.62);
      fork.rotation.x = 0.42;
      model.add(fork);

      const torso = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.52, 0.34), darkMaterial);
      torso.position.set(0, 1.0, -0.12);
      torso.rotation.x = -0.25;
      model.add(torso);

      const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 10), accentMaterial);
      helmet.position.set(0, 1.28, 0.04);
      model.add(helmet);

      for (const side of [-1, 1]) {
        const arm = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.36, 0.08), darkMaterial);
        arm.position.set(side * 0.22, 1.0, 0.16);
        arm.rotation.x = 0.8;
        model.add(arm);
      }
    }

    const glow = new THREE.Mesh(
      new THREE.PlaneGeometry(2.4, 3.6),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(entry.accent),
        transparent: true,
        opacity: 0.22,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.02;
    model.add(glow);

    return model;
  }

  function ensureCars(roster) {
    if (S.carGroup) disposeObject(S.carGroup);
    S.views.clear();
    S.carGroup = new THREE.Group();
    S.carGroup.name = 'pilotes';
    S.scene.add(S.carGroup);
    S.roster = roster;
    S.ownEntry = roster.find((entry) => entry.userId && entry.userId === S.userId) ?? null;
    S.ownRacerId = S.ownEntry?.racerId ?? null;

    for (const entry of roster) {
      const holder = new THREE.Group();
      const model = createVehicle({ ...entry, armored: S.combat && entry.type === 'f1' });
      const label = makeLabel(entry.name, entry.color);
      holder.add(model);
      holder.add(label);
      const initial = sampleAt(S.track, entry.startOffset);
      const lateral = entry.slot % 2 === 0 ? -2.4 : 2.4;
      const world = offsetSample(initial, lateral);
      holder.position.set(world.x, 0, world.z);
      holder.rotation.y = initial.heading;
      S.carGroup.add(holder);
      S.views.set(entry.racerId, {
        holder,
        model,
        label,
        entry,
        lastLateral: lateral,
        lean: 0,
        lastHp: null,
        smokeAcc: 0,
        destroyedFx: false,
      });
    }
    updateModeBadge();
  }

  // ---------------------------------------------------------------- Session

  function start(options) {
    if (S.started) return;
    S.started = true;
    S.token = options?.token ?? null;
    S.tournamentId = options?.tournamentId ?? null;
    S.userId = options?.userId ?? null;

    if (!S.token || !S.tournamentId) {
      showOverlay('Session incomplète', 'Reconnectez-vous depuis l’application WinnerLife.', false, true);
      return;
    }

    try {
      initThree();
    } catch (error) {
      showOverlay('3D indisponible', error.message, false, true);
      return;
    }

    if (!window.io) {
      showOverlay(
        'Connexion impossible',
        'Le module temps réel n’a pas pu être chargé. Vérifiez la connexion.',
        false,
        true,
      );
      return;
    }

    showOverlay('Connexion au circuit…', 'Préparation de la course.', true);
    connectSocket();
    bindControls();
  }

  function connectSocket() {
    S.socket = io({
      auth: { token: S.token },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 800,
      reconnectionDelayMax: 4000,
    });

    S.socket.on('connect', () => {
      S.connected = true;
      joinRace();
    });

    S.socket.on('disconnect', () => {
      S.connected = false;
      showToast('Connexion perdue — reconnexion…', 4000);
    });

    S.socket.on('connect_error', (error) => {
      showToast(`Connexion : ${error.message}`, 4000);
      if (!S.race) {
        showOverlay(
          'Connexion au circuit…',
          'Nouvelle tentative dans quelques secondes.',
          true,
        );
      }
    });

    S.socket.on('racing_joined', (payload) => onJoined(payload));
    S.socket.on('racing_race', (payload) => onRace(payload?.race));
    S.socket.on('racing_snapshot', (payload) => onSnapshot(payload));
    S.socket.on('racing_round_result', (payload) => onRoundResult(payload));
    S.socket.on('racing_finished', (payload) => onFinished(payload));
    S.socket.on('racing_cancelled', () => onCancelled());
    S.socket.on('racing_error', (payload) => {
      showToast(payload?.message || 'Action impossible.', 2600);
    });
    S.socket.on('racing_combat', (payload) => onCombatEvent(payload));
  }

  /** Retours instantanés des actions (le reste arrive par instantané). */
  function onCombatEvent(payload) {
    if (!payload || !S.combat) return;
    const own = payload.racerId && payload.racerId === S.ownRacerId;
    if (payload.type === 'pickup' && own) {
      const meta = ITEM_META[payload.item];
      if (meta) showToast(`${meta.icon} ${meta.label} récupéré`, 1400);
    } else if (payload.type === 'shield' && own) {
      showToast('🛡️ Bouclier activé', 1500);
    } else if (payload.type === 'heal' && own) {
      showToast('❤️ Réparation +40', 1500);
    } else if (payload.type === 'destroy' && payload.targetId === S.ownRacerId) {
      showMessage('VÉHICULE DÉTRUIT', 2400);
    }
  }

  function joinRace() {
    if (!S.socket || !S.connected) return;
    S.socket.emit('racing_join', { tournamentId: S.tournamentId }, (response) => {
      if (response?.success) onJoined(response);
      else {
        showOverlay(
          'Connexion impossible',
          response?.message || 'La compétition est indisponible.',
          false,
          true,
        );
      }
    });
  }

  function onJoined(payload) {
    if (!payload) return;
    hideOverlay();
    el.hud.classList.remove('hidden');
    if (payload.race) onRace(payload.race);
    if (payload.snapshot) onSnapshot(payload.snapshot);
    if (!payload.race && !payload.snapshot) {
      showMessage('En attente du départ…', 2600);
    }
  }

  function onRace(race) {
    if (!race) return;
    S.race = {
      ...race,
      status: race.status,
    };
    S.serverOffset = (race.serverTime ?? Date.now()) - performance.now();
    S.lastStatus = race.status;
    S.finished = false;
    S.eliminated = false;
    S.local.active = false;
    S.local.init = false;
    S.local.finished = false;
    S.countdownValue = null;
    S.goUntil = 0;
    // Course à la mort (F1) : armement, objets et décor tiré au sort.
    S.combat = Boolean(race.combat);
    S.environment = race.environment ?? null;
    S.ownHp = null;
    S.ownAmmo = 0;
    S.ownInventory = {};
    S.ownShieldMs = 0;
    S.ownEliminated = false;
    S.invSignature = '';
    ensureEntityGroup();
    el.result.classList.add('hidden');
    el.hud.classList.remove('hidden');
    el.laps.textContent = race.laps;
    ensureTrack(race.track, S.environment);
    ensureCars(race.roster ?? []);
    el.countdown.classList.add('hidden');
    el.message.classList.add('hidden');
    if (S.ownRacerId) {
      S.local.distance = S.ownEntry?.startOffset ?? 0;
      S.local.lateral = S.ownEntry?.slot % 2 === 0 ? -2.4 : 2.4;
      S.local.speed = 0;
    }
    if (race.status === 'countdown') {
      showMessage(race.name, 2200);
      if (S.combat && S.environment) {
        showToast(`Décor : ${environmentLabel(S.environment)}`, 2600);
      }
      updateCountdown(performance.now());
    } else if (race.status === 'racing') {
      showMessage('Départ !', 1200);
    }
    updateModeBadge();
    updateCombatHud();
  }

  function onSnapshot(snapshot) {
    if (!snapshot) return;
    if (!S.race) {
      return;
    }
    const previousStatus = S.lastStatus;
    S.lastStatus = snapshot.status;
    S.race.status = snapshot.status;

    S.snapA = S.snapB;
    S.timeA = S.timeB;
    S.snapB = snapshot;
    S.timeB = performance.now();

    const own = snapshot.cars.find((car) => car.racerId === S.ownRacerId);
    if (own) {
      if (!S.local.init) {
        S.local.distance = own.distance;
        S.local.lateral = own.lateral;
        S.local.speed = own.speed;
        S.local.init = true;
        S.local.finished = own.finished;
      } else if (snapshot.status === 'racing' && !own.finished && !own.eliminated) {
        S.local.active = true;
        const distanceError = own.distance - S.local.distance;
        const lateralError = own.lateral - S.local.lateral;
        if (Math.abs(distanceError) > 14 || Math.abs(lateralError) > 4.5) {
          S.local.distance = own.distance;
          S.local.lateral = own.lateral;
          S.local.speed = own.speed;
        } else {
          S.local.distance += distanceError * 0.05;
          S.local.lateral += lateralError * 0.12;
          S.local.speed += (own.speed - S.local.speed) * 0.1;
        }
      } else if (own.finished) {
        S.local.active = false;
        S.local.finished = true;
        S.local.distance = own.distance;
        S.local.lateral = own.lateral;
        S.local.speed = own.speed;
      }
    }

    if (previousStatus === 'countdown' && snapshot.status === 'racing') {
      showGo();
    }
    if (snapshot.status === 'racing') {
      S.local.active = Boolean(own && !own.finished && !own.eliminated);
    }
    if (snapshot.status === 'finished') {
      S.local.active = false;
    }

    // Course à la mort : blindage, chargeur, objets et dégâts reçus.
    if (S.combat) {
      if (own) {
        const hp = own.hp ?? 100;
        if (S.ownHp !== null && hp < S.ownHp) onOwnDamage(S.ownHp - hp);
        S.ownHp = hp;
        S.ownAmmo = own.ammo ?? 0;
        S.ownInventory = own.inventory ?? {};
        S.ownShieldMs = own.shieldMs ?? 0;
        if (own.eliminated && !S.ownEliminated) onOwnDestroyed();
        S.ownEliminated = Boolean(own.eliminated);
      }
      syncEntities(snapshot);
    }

    updateHud(performance.now(), true);
    drawMinimap();
    updateStandings();
  }

  function onRoundResult(payload) {
    if (!payload) return;
    S.local.active = false;
    S.race = S.race ? { ...S.race, status: 'finished' } : S.race;
    const results = payload.round?.results ?? [];
    const own = results.find((row) => row.userId && row.userId === S.userId);
    S.eliminated = Boolean(own && !own.qualified);
    if (payload.champion) {
      S.finished = true;
    }
    updateModeBadge();
    renderResults(payload);
    el.result.classList.remove('hidden');
    S.resultOpen = true;
  }

  function onFinished(state) {
    S.finished = true;
    S.local.active = false;
    updateModeBadge();
    const champion = state?.champion;
    if (!S.resultOpen) {
      el.resultList.innerHTML = '';
      if (champion) {
        const row = document.createElement('div');
        row.className = 'result-row qualified';
        row.innerHTML = `<div class="rpos">1</div><div class="rname">${escapeHtml(champion.name)}</div><div class="rtag">CHAMPION</div>`;
        el.resultList.appendChild(row);
      }
      el.resultBrand.textContent = 'FIN DE LA COMPÉTITION';
      el.resultTitle.textContent = 'Champion couronné';
      el.resultHint.textContent = champion ? `${champion.name} remporte la compétition.` : 'Compétition terminée.';
      el.btnResultExit.classList.remove('hidden');
      el.result.classList.remove('hidden');
      S.resultOpen = true;
    } else {
      el.resultBrand.textContent = 'FIN DE LA COMPÉTITION';
      el.resultTitle.textContent = champion ? `Champion : ${champion.name}` : 'Compétition terminée';
      el.btnResultExit.classList.remove('hidden');
    }
  }

  function onCancelled() {
    S.local.active = false;
    S.finished = true;
    updateModeBadge();
    showOverlay(
      'Compétition annulée',
      'Les inscriptions sont remboursées. Vous pouvez quitter l’arène.',
      false,
      true,
    );
  }

  // -------------------------------------------------------------- Prediction

  function readControls() {
    const steer = (S.controls.right ? 1 : 0) - (S.controls.left ? 1 : 0);
    return {
      steer,
      throttle: S.controls.gas ? 1 : 0,
      brake: S.controls.brake ? 1 : 0,
    };
  }

  function predictLocal(dt) {
    if (!S.local.active || !S.track || !S.race || S.race.status !== 'racing') return;
    if (!S.ownEntry?.stats) return;
    const stats = S.ownEntry.stats;
    const width = S.track.width;
    const half = width / 2;
    const edge = half - 0.9;
    const input = readControls();
    const speedFactor = clamp(S.local.speed / 16, 0.32, 1);
    S.local.lateral += input.steer * 8.4 * stats.grip * speedFactor * dt;
    const ahead =
      S.local.distance + Math.max(8, S.local.speed * 0.9);
    const curvature = curveAt(S.track, ahead);
    const safeSpeed =
      stats.vmax * clamp(1.08 - Math.abs(curvature) * 6.5, 0.45, 1);
    S.local.lateral -= curvature * S.local.speed * S.local.speed * 0.045 * dt;
    if (S.local.speed > safeSpeed) {
      S.local.speed -= (S.local.speed - safeSpeed) * 1.4 * dt;
    }
    if (S.local.lateral < -edge) {
      S.local.lateral = -edge;
      S.local.speed *= 0.985;
    } else if (S.local.lateral > edge) {
      S.local.lateral = edge;
      S.local.speed *= 0.985;
    }
    const offTrack = Math.abs(S.local.lateral) > half - 2;
    const vmax = stats.vmax * (offTrack ? 0.45 : 1);
    if (input.throttle > 0) S.local.speed += stats.accel * input.throttle * dt;
    if (input.brake > 0) S.local.speed -= 25 * input.brake * dt;
    if (input.throttle <= 0 && input.brake <= 0) S.local.speed -= 4.5 * dt;
    if (offTrack) S.local.speed -= 9 * dt;
    S.local.speed = clamp(S.local.speed, 0, vmax);
    S.local.distance += S.local.speed * dt;
    const finishDistance = S.race.laps * S.track.length;
    if (S.local.distance >= finishDistance && !S.local.finished) {
      S.local.finished = true;
      S.local.active = false;
    }
  }

  function sendInput(now) {
    if (!S.socket || !S.connected || !S.local.active || S.race?.status !== 'racing') return;
    if (now - S.lastInputAt < 50) return;
    const input = readControls();
    const signature = `${input.steer}|${input.throttle}|${input.brake}`;
    if (signature === S.lastInputSignature && now - S.lastInputAt < 160) return;
    S.lastInputAt = now;
    S.lastInputSignature = signature;
    S.socket.emit('racing_input', {
      tournamentId: S.tournamentId,
      steer: input.steer,
      throttle: input.throttle,
      brake: input.brake,
    });
  }

  // ------------------------------------------------------------------- HUD

  function carFromSnapshot(snapshot, racerId) {
    if (!snapshot || !racerId) return null;
    return snapshot.cars.find((car) => car.racerId === racerId) ?? null;
  }

  function ownSnapshotCar() {
    return carFromSnapshot(S.snapB, S.ownRacerId);
  }

  function updateHud(now, force = false) {
    if (!force && now - S.hudLast < 100) return;
    S.hudLast = now;
    const own = ownSnapshotCar();
    const position = own?.position;
    el.position.textContent = position ? String(position) : '—';
    let lap = 1;
    if (S.track) {
      const distance = S.local.active || S.local.init ? S.local.distance : own?.distance ?? 0;
      lap = clamp(Math.floor(Math.max(0, distance) / S.track.length) + 1, 1, S.race?.laps ?? 5);
    }
    el.lap.textContent = String(lap);
    const speed = S.local.active ? S.local.speed : own?.speed ?? 0;
    el.speed.textContent = String(Math.round(speed * 3.6));
    updateCombatHud();
  }

  function updateStandings() {
    if (!S.snapB) return;
    const rows = S.snapB.cars.slice(0, 4);
    const own = S.snapB.cars.find((car) => car.racerId === S.ownRacerId);
    if (own && !rows.some((car) => car.racerId === own.racerId)) rows.push(own);
    el.standings.innerHTML = '';
    for (const car of rows) {
      const row = document.createElement('div');
      row.className = 'standing-row';
      if (car.racerId === S.ownRacerId) row.classList.add('own');
      if (car.finished) row.classList.add('finished');
      row.innerHTML = `<span class="pos">${car.position}</span><span class="dot" style="background:${car.color};color:${car.color}"></span><span class="nm">${escapeHtml(car.name)}</span>`;
      el.standings.appendChild(row);
    }
  }

  // ------------------------------------------- Course à la mort : entités & FX

  const ITEM_META = {
    gun: { icon: '🔫', color: 0x67e8f9, label: 'Tir' },
    rocket: { icon: '🚀', color: 0xfb923c, label: 'Roquette' },
    nails: { icon: '📌', color: 0xfacc15, label: 'Clous' },
    bomb: { icon: '💣', color: 0xef4444, label: 'Bombe' },
    shield: { icon: '🛡️', color: 0x60a5fa, label: 'Bouclier' },
    heal: { icon: '❤️', color: 0x4ade80, label: 'Soin' },
  };

  function environmentLabel(environment) {
    const labels = {
      terre_battue: 'Terre battue',
      ville_conakry: 'Ville de Conakry',
      foret: 'Forêt',
      montagnes: 'Montagnes',
    };
    return labels[environment] ?? String(environment ?? '');
  }

  function ensureEntityGroup() {
    if (S.entityGroup) disposeObject(S.entityGroup);
    S.pickups.clear();
    S.traps.clear();
    S.projectiles.clear();
    for (const particle of S.particles) {
      S.scene.remove(particle.mesh);
      particle.mesh.geometry.dispose();
      particle.mesh.material.dispose();
    }
    S.particles = [];
    S.entityGroup = new THREE.Group();
    S.entityGroup.name = 'objets';
    S.scene.add(S.entityGroup);
  }

  function positionEntity(mesh, data) {
    if (!S.track) return;
    const sample = sampleAt(S.track, data.distance);
    const world = offsetSample(sample, data.lateral);
    mesh.position.x = world.x;
    mesh.position.z = world.z;
    mesh.rotation.y = sample.heading;
  }

  function makePickupMesh(item) {
    const meta = ITEM_META[item] ?? ITEM_META.gun;
    const group = new THREE.Group();
    const crate = new THREE.Mesh(
      new THREE.BoxGeometry(1.3, 1.1, 1.3),
      new THREE.MeshLambertMaterial({ color: 0x2a2333 }),
    );
    crate.position.y = 0.7;
    group.add(crate);
    const core = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 0.7, 0.9),
      new THREE.MeshBasicMaterial({ color: meta.color }),
    );
    core.position.y = 0.75;
    group.add(core);
    const beacon = new THREE.Mesh(
      new THREE.CylinderGeometry(0.06, 0.06, 3.2, 6),
      new THREE.MeshBasicMaterial({ color: meta.color, transparent: true, opacity: 0.32 }),
    );
    beacon.position.y = 1.9;
    group.add(beacon);
    return group;
  }

  function makeTrapMesh(kind) {
    const group = new THREE.Group();
    if (kind === 'nails') {
      const plate = new THREE.Mesh(
        new THREE.CylinderGeometry(1.3, 1.3, 0.1, 12),
        new THREE.MeshLambertMaterial({ color: 0x1c1a22 }),
      );
      plate.position.y = 0.06;
      group.add(plate);
      for (let i = 0; i < 7; i += 1) {
        const spike = new THREE.Mesh(
          new THREE.ConeGeometry(0.12, 0.6, 6),
          new THREE.MeshLambertMaterial({ color: 0xd8d8e0 }),
        );
        const angle = (i / 7) * Math.PI * 2;
        spike.position.set(Math.cos(angle) * 0.8, 0.36, Math.sin(angle) * 0.8);
        group.add(spike);
      }
    } else {
      const bomb = new THREE.Mesh(
        new THREE.SphereGeometry(0.6, 12, 10),
        new THREE.MeshLambertMaterial({ color: 0x3a1010, emissive: 0x7a1414 }),
      );
      bomb.position.y = 0.6;
      group.add(bomb);
      const antenna = new THREE.Mesh(
        new THREE.CylinderGeometry(0.03, 0.03, 0.7, 5),
        new THREE.MeshLambertMaterial({ color: 0x9aa0aa }),
      );
      antenna.position.y = 1.2;
      group.add(antenna);
      const blink = new THREE.Mesh(
        new THREE.SphereGeometry(0.1, 6, 5),
        new THREE.MeshBasicMaterial({ color: 0xff3b30 }),
      );
      blink.position.y = 1.55;
      group.add(blink);
    }
    return group;
  }

  function makeRocketMesh() {
    const group = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18, 0.18, 1.6, 8),
      new THREE.MeshLambertMaterial({ color: 0x8d939c }),
    );
    body.rotation.x = Math.PI / 2;
    body.position.y = 0.8;
    group.add(body);
    const nose = new THREE.Mesh(
      new THREE.ConeGeometry(0.18, 0.5, 8),
      new THREE.MeshLambertMaterial({ color: 0xef4444 }),
    );
    nose.rotation.x = Math.PI / 2;
    nose.position.set(0, 0.8, 1.05);
    group.add(nose);
    const flame = new THREE.Mesh(
      new THREE.ConeGeometry(0.16, 0.7, 8),
      new THREE.MeshBasicMaterial({ color: 0xff8a3d }),
    );
    flame.rotation.x = -Math.PI / 2;
    flame.position.set(0, 0.8, -1.15);
    group.add(flame);
    return group;
  }

  function syncEntityList(map, list, build) {
    if (!S.entityGroup) return;
    const seen = new Set();
    for (const data of list) {
      seen.add(data.id);
      let entry = map.get(data.id);
      if (!entry) {
        const mesh = build(data);
        positionEntity(mesh, data);
        S.entityGroup.add(mesh);
        entry = { mesh, data, phase: Math.random() * Math.PI * 2 };
        map.set(data.id, entry);
      } else {
        entry.data = data;
        positionEntity(entry.mesh, data);
      }
    }
    for (const [id, entry] of map) {
      if (!seen.has(id)) {
        disposeObject(entry.mesh);
        map.delete(id);
      }
    }
  }

  function syncEntities(snapshot) {
    if (!S.combat || !S.entityGroup) return;
    syncEntityList(S.pickups, snapshot.pickups ?? [], (data) => makePickupMesh(data.item));
    syncEntityList(S.traps, snapshot.traps ?? [], (data) => makeTrapMesh(data.kind));
    syncEntityList(S.projectiles, snapshot.projectiles ?? [], () => makeRocketMesh());
  }

  function updateEntities(dt, now) {
    if (!S.entityGroup || !S.track) return;
    for (const entry of S.pickups.values()) {
      entry.mesh.rotation.y += dt * 1.7;
      entry.mesh.position.y = Math.sin(now * 0.003 + entry.phase) * 0.16;
    }
    for (const entry of S.traps.values()) {
      if (entry.data.kind === 'bomb') {
        const pulse = 1 + Math.sin(now * 0.012 + entry.phase) * 0.14;
        entry.mesh.scale.setScalar(pulse);
      }
    }
    // Les roquettes avancent côté client entre deux instantanés serveur.
    const extrapolation = Math.max(0, now - S.timeB) / 1000;
    for (const entry of S.projectiles.values()) {
      const data = entry.data;
      const distance = data.distance + (data.speed ?? 0) * extrapolation * 0.85;
      positionEntity(entry.mesh, { ...data, distance });
    }
  }

  // ------------------------------------------------------- FX dégâts & fumée

  function spawnParticle({ position, velocity, life, size, color, gravity = 0, grow = 0 }) {
    if (S.particles.length >= 110) return null;
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(size, size, size),
      new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false }),
    );
    mesh.position.copy(position);
    S.scene.add(mesh);
    const particle = { mesh, velocity: velocity.clone(), life, maxLife: life, gravity, grow };
    S.particles.push(particle);
    return particle;
  }

  function updateParticles(dt) {
    for (let i = S.particles.length - 1; i >= 0; i -= 1) {
      const particle = S.particles[i];
      particle.life -= dt;
      if (particle.life <= 0) {
        S.scene.remove(particle.mesh);
        particle.mesh.geometry.dispose();
        particle.mesh.material.dispose();
        S.particles.splice(i, 1);
        continue;
      }
      particle.velocity.y -= particle.gravity * dt;
      particle.mesh.position.addScaledVector(particle.velocity, dt);
      const ratio = Math.max(0, particle.life / particle.maxLife);
      particle.mesh.material.opacity = Math.min(1, ratio * 1.4);
      particle.mesh.scale.setScalar(1 + (1 - ratio) * particle.grow);
    }
  }

  function burstAt(position, { count, color, speed, life, size, gravity = 0, grow = 0, up = 2 }) {
    for (let i = 0; i < count; i += 1) {
      const angle = Math.random() * Math.PI * 2;
      const force = speed * (0.4 + Math.random() * 0.8);
      spawnParticle({
        position,
        velocity: new THREE.Vector3(
          Math.cos(angle) * force,
          up * (0.4 + Math.random()),
          Math.sin(angle) * force,
        ),
        life: life * (0.7 + Math.random() * 0.6),
        size: size * (0.7 + Math.random() * 0.7),
        color,
        gravity,
        grow,
      });
    }
  }

  function explosionAt(position) {
    burstAt(position, {
      count: 14, color: 0xff8a3d, speed: 7, life: 0.55, size: 0.34, gravity: 6, grow: 1.6, up: 4,
    });
    burstAt(position, {
      count: 8, color: 0xff3b30, speed: 4, life: 0.4, size: 0.42, gravity: 2, grow: 1.2, up: 3,
    });
    burstAt(position, {
      count: 10, color: 0x2b2b30, speed: 2.2, life: 1.4, size: 0.5, gravity: -1.2, grow: 3.4, up: 2.4,
    });
    flashScreen();
  }

  function smokeAt(position, dark) {
    spawnParticle({
      position,
      velocity: new THREE.Vector3(
        (Math.random() - 0.5) * 0.7,
        1.4 + Math.random(),
        (Math.random() - 0.5) * 0.7,
      ),
      life: 1.1,
      size: dark ? 0.5 : 0.36,
      color: dark ? 0x1b1b1f : 0x6d6d75,
      gravity: -0.6,
      grow: 2.6,
    });
  }

  function hitFlash() {
    el.flash.classList.add('hit', 'on');
    clearTimeout(hitFlash._timer);
    hitFlash._timer = setTimeout(() => el.flash.classList.remove('on', 'hit'), 170);
  }

  function onOwnDamage(amount) {
    hitFlash();
    if (amount >= 25) showMessage('COUP ROUGE !', 900);
  }

  function onOwnDestroyed() {
    S.local.active = false;
    S.eliminated = true;
    const view = S.views.get(S.ownRacerId);
    if (view) explosionAt(view.holder.position.clone().setY(1));
    showMessage('VÉHICULE DÉTRUIT', 2600);
    updateModeBadge();
    updateCombatHud();
  }

  // ------------------------------------------------------- HUD de combat

  function itemCounts() {
    return { gun: S.ownAmmo, ...S.ownInventory };
  }

  function renderInventory() {
    const counts = itemCounts();
    const items = ['gun', 'rocket', 'nails', 'bomb', 'shield', 'heal'].filter(
      (item) => (counts[item] ?? 0) > 0,
    );
    const signature = items.map((item) => `${item}:${counts[item]}`).join('|');
    if (signature === S.invSignature) return;
    S.invSignature = signature;
    el.invBar.innerHTML = '';
    for (const item of items) {
      const button = document.createElement('button');
      button.className = 'inv-slot';
      button.dataset.item = item;
      button.setAttribute('aria-label', ITEM_META[item].label);
      const icon = document.createElement('span');
      icon.textContent = ITEM_META[item].icon;
      const count = document.createElement('small');
      count.textContent = String(counts[item]);
      button.appendChild(icon);
      button.appendChild(count);
      button.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        button.classList.add('on');
        useItem(item);
      });
      button.addEventListener('pointerup', () => button.classList.remove('on'));
      button.addEventListener('pointercancel', () => button.classList.remove('on'));
      el.invBar.appendChild(button);
    }
  }

  function updateCombatHud() {
    const driver = S.combat && Boolean(S.ownRacerId) && Boolean(S.race);
    el.combatPanel.classList.toggle('hidden', !driver);
    const canAct =
      driver &&
      S.local.active &&
      !S.finished &&
      !S.eliminated &&
      S.race?.status === 'racing';
    el.invBar.classList.toggle('hidden', !canAct);
    if (!driver) {
      if (S.invSignature) {
        S.invSignature = '';
        el.invBar.innerHTML = '';
      }
      return;
    }
    const hp = clamp(S.ownHp ?? 100, 0, 100);
    el.hpFill.style.width = `${hp}%`;
    el.hpFill.classList.toggle('low', hp <= 30);
    el.hpFill.classList.toggle('mid', hp > 30 && hp <= 60);
    el.hpText.textContent = String(hp);
    el.ammoText.textContent = String(S.ownAmmo);
    el.shieldPill.classList.toggle('hidden', S.ownShieldMs <= 0);
    if (canAct) renderInventory();
    else if (S.invSignature) {
      S.invSignature = '';
      el.invBar.innerHTML = '';
    }
  }

  /** Envoie l’usage d’un objet au serveur (il reste seul juge des dégâts). */
  function useItem(item) {
    const now = performance.now();
    if (now - S.lastActionAt < 320) return;
    if (!S.socket || !S.connected || !S.combat) return;
    if (S.race?.status !== 'racing' || !S.local.active) return;
    S.lastActionAt = now;
    S.socket.emit('racing_action', { tournamentId: S.tournamentId, action: item });
  }

  function updateModeBadge() {
    const inRace = Boolean(S.ownRacerId);
    el.modeBadge.classList.toggle('hidden', inRace || !S.race);
    el.controls.classList.toggle('hidden', !inRace || S.finished || S.eliminated);
    if (!inRace && S.race) {
      el.modeBadge.textContent =
        S.race.status === 'finished' ? 'COURSE TERMINÉE' : 'SPECTATEUR';
    }
  }

  // -------------------------------------------------------------- Countdown

  function updateCountdown(now) {
    if (!S.race) {
      el.countdown.classList.add('hidden');
      return;
    }
    if (S.race.status === 'countdown') {
      const nowServer = now + S.serverOffset;
      const remaining = S.race.startAt - nowServer;
      if (remaining > 0) {
        const value = Math.max(1, Math.ceil(remaining / 1000));
        if (value !== S.countdownValue) {
          S.countdownValue = value;
          el.countdown.textContent = String(value);
          el.countdown.classList.remove('hidden', 'go');
          el.countdown.style.animation = 'none';
          void el.countdown.offsetWidth;
          el.countdown.style.animation = '';
        }
      }
      return;
    }
    if (S.countdownValue === 0 && now < S.goUntil) {
      return;
    }
    el.countdown.classList.add('hidden');
  }

  function showGo() {
    S.countdownValue = 0;
    S.goUntil = performance.now() + 900;
    el.countdown.textContent = 'GO !';
    el.countdown.classList.remove('hidden');
    el.countdown.classList.add('go');
    el.countdown.style.animation = 'none';
    void el.countdown.offsetWidth;
    el.countdown.style.animation = '';
    flashScreen();
    showMessage('Départ !', 1100);
  }

  // --------------------------------------------------------------- Results

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function renderResults(payload) {
    const results = payload.round?.results ?? [];
    const favorite = payload.champion
      ? payload.champion.userId
      : results.find((row) => row.qualified)?.userId ?? null;
    el.resultBrand.textContent = payload.champion
      ? 'FIN DE LA COMPÉTITION'
      : 'RÉSULTAT DE LA MANCHE';
    el.resultTitle.textContent = payload.champion
      ? `Champion : ${payload.champion.name}`
      : payload.round?.name ?? 'Classement';
    el.resultList.innerHTML = '';

    const display = results.slice(0, 9);
    const own = results.find((row) => row.userId && row.userId === S.userId);
    if (own && !display.includes(own)) display.push(own);

    for (const row of display) {
      const node = document.createElement('div');
      node.className = 'result-row';
      if (row.qualified) node.classList.add('qualified');
      else node.classList.add('eliminated');
      if (row.userId && row.userId === S.userId) node.classList.add('own');
      const time = row.finished ? formatTime(row.finishTimeMs) : 'DNF';
      const tag = payload.champion && row.position === 1
        ? 'CHAMPION'
        : row.qualified
          ? 'QUALIFIÉ'
          : 'ÉLIMINÉ';
      node.innerHTML = `<div class="rpos">${row.position}</div>
        <div class="rname">${escapeHtml(row.name)}${row.bot ? ' <small>IA</small>' : ''}</div>
        <div class="rtime">${time}</div>
        <div class="rtag">${tag}</div>`;
      el.resultList.appendChild(node);
    }

    if (payload.champion) {
      if (payload.champion.userId && payload.champion.userId === S.userId) {
        el.resultHint.textContent = 'Félicitations, vous êtes le champion WinnerLife Racing !';
      } else {
        el.resultHint.textContent = `${payload.champion.name} remporte la compétition.`;
      }
      el.btnResultExit.classList.remove('hidden');
    } else if (own) {
      el.resultHint.textContent = own.qualified
        ? 'Vous êtes qualifié : attendez le lancement de la manche suivante par l’administration.'
        : 'Vous êtes éliminé : vous pouvez rester et regarder la suite, ou quitter l’arène.';
      el.btnResultExit.classList.toggle('hidden', Boolean(own.qualified));
    } else {
      el.resultHint.textContent =
        'Vous suivez la compétition en spectateur. La prochaine manche sera lancée par l’administration.';
      el.btnResultExit.classList.remove('hidden');
    }
  }

  $('btnWatch')?.addEventListener('click', () => {
    el.result.classList.add('hidden');
    S.resultOpen = false;
    updateModeBadge();
  });

  $('btnResultExit')?.addEventListener('click', () => exitGame());
  $('btnExit')?.addEventListener('click', () => exitGame());
  $('btnHudExit')?.addEventListener('click', () => exitGame());

  function exitGame() {
    if (window.WLHost && typeof window.WLHost.postMessage === 'function') {
      window.WLHost.postMessage(JSON.stringify({ type: 'exit' }));
      return;
    }
    showOverlay(
      'Arène quittée',
      'Vous pouvez fermer cet onglet pour revenir à l’application.',
      false,
      false,
    );
  }

  // --------------------------------------------------------------- Minimap

  function buildMinimapBase(track) {
    const canvas = document.createElement('canvas');
    canvas.width = el.minimap.width;
    canvas.height = el.minimap.height;
    const ctx = canvas.getContext('2d');
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const point of track.points) {
      minX = Math.min(minX, point.x);
      maxX = Math.max(maxX, point.x);
      minZ = Math.min(minZ, point.z);
      maxZ = Math.max(maxZ, point.z);
    }
    const padding = 20;
    const width = canvas.width - padding * 2;
    const height = canvas.height - padding * 2;
    const scale = Math.min(width / (maxX - minX || 1), height / (maxZ - minZ || 1));
    const offsetX = (canvas.width - (maxX - minX) * scale) / 2;
    const offsetY = (canvas.height - (maxZ - minZ) * scale) / 2;
    const toCanvas = (point) => ({
      x: offsetX + (point.x - minX) * scale,
      y: offsetY + (point.z - minZ) * scale,
    });
    track._minimap = { toCanvas, scale, minX, minZ, offsetX, offsetY };
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let pass = 0; pass < 2; pass += 1) {
      ctx.beginPath();
      track.points.forEach((point, index) => {
        const mapped = toCanvas(point);
        if (index === 0) ctx.moveTo(mapped.x, mapped.y);
        else ctx.lineTo(mapped.x, mapped.y);
      });
      ctx.closePath();
      ctx.strokeStyle = pass === 0 ? 'rgba(140, 107, 255, 0.35)' : 'rgba(233, 196, 106, 0.85)';
      ctx.lineWidth = pass === 0 ? 10 : 4;
      ctx.stroke();
    }
    S.minimapBase = canvas;
  }

  function drawMinimap() {
    if (!S.track?._minimap || !S.minimapBase) return;
    minimapCtx.clearRect(0, 0, el.minimap.width, el.minimap.height);
    minimapCtx.drawImage(S.minimapBase, 0, 0);
    const { scale, minX, minZ, offsetX, offsetY } = S.track._minimap;
    for (const car of S.snapB?.cars ?? []) {
      const sample = sampleAt(S.track, car.distance);
      const world = offsetSample(sample, car.lateral);
      const x = offsetX + (world.x - minX) * scale;
      const y = offsetY + (world.z - minZ) * scale;
      const own = car.racerId === S.ownRacerId;
      minimapCtx.beginPath();
      minimapCtx.arc(x, y, own ? 4.6 : 2.8, 0, Math.PI * 2);
      minimapCtx.fillStyle = own ? '#f6df9b' : car.color;
      minimapCtx.fill();
      if (own) {
        minimapCtx.strokeStyle = '#ffffff';
        minimapCtx.lineWidth = 1.5;
        minimapCtx.stroke();
      }
    }
  }

  // ---------------------------------------------------------------- Camera

  function updateCamera(dt) {
    if (!S.camera || !S.views.size) return;
    let focusId = S.ownRacerId;
    if (!focusId || !S.views.has(focusId)) {
      focusId = S.snapB?.cars?.[0]?.racerId ?? null;
    }
    const view = focusId ? S.views.get(focusId) : null;
    if (!view) return;
    const holder = view.holder;
    const heading = holder.rotation.y;
    const forward = new THREE.Vector3(Math.sin(heading), 0, Math.cos(heading));
    const speed = S.local.active ? S.local.speed : carFromSnapshot(S.snapB, focusId)?.speed ?? 0;
    let desired;
    let look;
    if (S.race?.status === 'countdown') {
      const angle = performance.now() * 0.0003;
      desired = new THREE.Vector3(
        holder.position.x + Math.sin(angle) * 10,
        4.2,
        holder.position.z + Math.cos(angle) * 10,
      );
      look = new THREE.Vector3(holder.position.x, 0.9, holder.position.z);
    } else {
      const back = 8.6 + Math.min(3.6, speed * 0.045);
      desired = holder.position.clone().addScaledVector(forward, -back);
      desired.y = 3.5 + Math.min(1.6, speed * 0.018);
      look = holder.position.clone().addScaledVector(forward, 11);
      look.y = 1.15;
    }
    const smooth = 1 - Math.exp(-dt * (S.race?.status === 'countdown' ? 2.4 : 6.2));
    S.camera.position.lerp(desired, smooth);
    if (!S.cameraLook) S.cameraLook = look.clone();
    S.cameraLook.lerp(look, 1 - Math.exp(-dt * 8));
    S.camera.lookAt(S.cameraLook);
    const targetFov = 58 + Math.min(10, speed * 0.13);
    S.camera.fov += (targetFov - S.camera.fov) * Math.min(1, dt * 2.5);
    S.camera.updateProjectionMatrix();
    S.playerLight.position.set(holder.position.x, 6.2, holder.position.z);
  }

  // ------------------------------------------------------------ Car updates

  function updateCars(dt, now) {
    if (!S.track || !S.views.size) return;
    const renderTime = now - 110;
    const span = Math.max(1, S.timeB - S.timeA);
    for (const view of S.views.values()) {
      let distance = null;
      let lateral = null;
      let speed = 0;
      if (view.entry.racerId === S.ownRacerId && S.local.active) {
        distance = S.local.distance;
        lateral = S.local.lateral;
        speed = S.local.speed;
      } else if (S.snapB) {
        const a = carFromSnapshot(S.snapA, view.entry.racerId) ?? carFromSnapshot(S.snapB, view.entry.racerId);
        const b = carFromSnapshot(S.snapB, view.entry.racerId) ?? a;
        if (!a && !b) continue;
        let t = (renderTime - S.timeA) / span;
        t = clamp(t, 0, 1);
        distance = lerp(a.distance, b.distance, t);
        lateral = lerp(a.lateral, b.lateral, t);
        speed = lerp(a.speed, b.speed, t);
        const extra = Math.max(0, renderTime - S.timeB) / 1000;
        if (extra > 0) distance += (b.speed || 0) * extra * 0.75;
      } else {
        distance = view.entry.startOffset;
        lateral = view.entry.slot % 2 === 0 ? -2.4 : 2.4;
      }
      const sample = sampleAt(S.track, distance);
      const world = offsetSample(sample, lateral);
      view.holder.position.set(world.x, 0, world.z);
      view.holder.rotation.y = sample.heading;
      const lateralDelta = lateral - view.lastLateral;
      view.lastLateral = lateral;
      const destroyed = Boolean(view.destroyedFx);
      const targetLean = destroyed
        ? 0.16
        : view.entry.type === 'moto'
          ? clamp(-lateralDelta * 22, -0.5, 0.5)
          : clamp(-lateralDelta * 4, -0.08, 0.08);
      view.lean += (targetLean - view.lean) * Math.min(1, dt * 8);
      view.model.rotation.z = view.lean;
      view.label.visible = distance !== null && !destroyed;

      // Course à la mort : étincelles sur les coups reçus, fumée selon les PV.
      if (S.combat) {
        const snapCar = carFromSnapshot(S.snapB, view.entry.racerId);
        if (snapCar) {
          const hp = snapCar.hp ?? 100;
          if (view.lastHp !== null && hp < view.lastHp && !snapCar.eliminated) {
            burstAt(view.holder.position.clone().setY(0.9), {
              count: 6,
              color: 0xffc14d,
              speed: 5.5,
              life: 0.4,
              size: 0.16,
              gravity: 8,
              up: 2.5,
            });
          }
          if (snapCar.eliminated && !view.destroyedFx) {
            view.destroyedFx = true;
            explosionAt(view.holder.position.clone().setY(1));
          }
          const near =
            !S.camera || view.holder.position.distanceTo(S.camera.position) < 95;
          if (near) {
            if (snapCar.eliminated) {
              view.smokeAcc += dt * 2.6;
            } else if (hp <= 25) {
              view.smokeAcc += dt * 6;
            } else if (hp <= 50) {
              view.smokeAcc += dt * 2.4;
            }
            while (view.smokeAcc >= 1) {
              view.smokeAcc -= 1;
              smokeAt(view.holder.position.clone().setY(1), hp <= 25);
            }
          }
          view.lastHp = hp;
        }
      }
    }
  }

  // ---------------------------------------------------------------- Controls

  function bindPad(node, key) {
    const press = (event) => {
      event.preventDefault();
      S.controls[key] = true;
      node.classList.add('on');
      try {
        node.setPointerCapture(event.pointerId);
      } catch (_) {
        // Certains WebView anciens ne supportent pas setPointerCapture.
      }
    };
    const release = (event) => {
      event.preventDefault();
      S.controls[key] = false;
      node.classList.remove('on');
    };
    node.addEventListener('pointerdown', press);
    node.addEventListener('pointerup', release);
    node.addEventListener('pointercancel', release);
    node.addEventListener('pointerleave', release);
    node.addEventListener('lostpointercapture', release);
    node.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  function bindControls() {
    bindPad(el.btnLeft, 'left');
    bindPad(el.btnRight, 'right');
    bindPad(el.btnGas, 'gas');
    bindPad(el.btnBrake, 'brake');

    window.addEventListener('keydown', (event) => {
      switch (event.key) {
        case 'ArrowLeft':
        case 'q':
        case 'Q':
          S.controls.left = true;
          el.btnLeft.classList.add('on');
          break;
        case 'ArrowRight':
        case 'd':
        case 'D':
          S.controls.right = true;
          el.btnRight.classList.add('on');
          break;
        case 'ArrowUp':
        case 'z':
        case 'Z':
        case 'w':
        case 'W':
          S.controls.gas = true;
          el.btnGas.classList.add('on');
          break;
        case 'ArrowDown':
        case 's':
        case 'S':
          S.controls.brake = true;
          el.btnBrake.classList.add('on');
          break;
        case ' ':
        case 'f':
        case 'F':
          if (event.repeat) break;
          event.preventDefault();
          useItem('gun');
          break;
        case '1':
          if (!event.repeat) useItem('gun');
          break;
        case '2':
          if (!event.repeat) useItem('rocket');
          break;
        case '3':
          if (!event.repeat) useItem('nails');
          break;
        case '4':
          if (!event.repeat) useItem('bomb');
          break;
        case '5':
          if (!event.repeat) useItem('shield');
          break;
        case '6':
          if (!event.repeat) useItem('heal');
          break;
        case 'Escape':
          exitGame();
          break;
        default:
          break;
      }
    });

    window.addEventListener('keyup', (event) => {
      switch (event.key) {
        case 'ArrowLeft':
        case 'q':
        case 'Q':
          S.controls.left = false;
          el.btnLeft.classList.remove('on');
          break;
        case 'ArrowRight':
        case 'd':
        case 'D':
          S.controls.right = false;
          el.btnRight.classList.remove('on');
          break;
        case 'ArrowUp':
        case 'z':
        case 'Z':
        case 'w':
        case 'W':
          S.controls.gas = false;
          el.btnGas.classList.remove('on');
          break;
        case 'ArrowDown':
        case 's':
        case 'S':
          S.controls.brake = false;
          el.btnBrake.classList.remove('on');
          break;
        default:
          break;
      }
    });
  }

  // ------------------------------------------------------------------ Frame

  function frame(now) {
    const dt = Math.min(0.05, Math.max(0, (now - S.lastFrame) / 1000));
    S.lastFrame = now;
    if (S.scene && S.camera) {
      if (S.race && S.track) {
        predictLocal(dt);
        updateCars(dt, now);
        updateEntities(dt, now);
        updateParticles(dt);
        updateCamera(dt);
        updateCountdown(now);
        updateHud(now);
        sendInput(now);
      }
      S.renderer.render(S.scene, S.camera);
    }
    adaptQuality(dt);
    requestAnimationFrame(frame);
  }

  function adaptQuality(dt) {
    S.adaptive.frames += 1;
    S.adaptive.elapsed += dt;
    if (S.adaptive.frames >= 90) {
      const average = S.adaptive.elapsed / S.adaptive.frames;
      S.fps = Math.round(1 / Math.max(0.001, average));
      if (average > 0.026 && !S.adaptive.lowered && S.renderer) {
        S.renderer.setPixelRatio(1);
        S.adaptive.lowered = true;
      }
      S.adaptive.frames = 0;
      S.adaptive.elapsed = 0;
    }
  }

  window.WL = { start };
})();
