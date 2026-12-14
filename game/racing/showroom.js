'use strict';

// Vitrine 3D interactive : utilisée par le lobby Flutter et en plein écran.
// Aucune connexion socket : uniquement Three.js et la configuration publique
// des véhicules. Le rendu reste identique sur mobile et sur desktop.
(function () {
  const params = new URLSearchParams(window.location.search);
  const embedded = params.get('embedded') === '1';
  if (embedded) document.body.classList.add('embedded');

  const FALLBACK = {
    f1: [
      { id: 'f1_rossa', type: 'f1', name: 'Scuderia Rossa', short: 'Rossa', color: '#E10600', accent: '#FFD166' },
      { id: 'f1_silver', type: 'f1', name: 'Flèche d’Argent', short: 'Flèche', color: '#C9CED6', accent: '#00D2BE' },
      { id: 'f1_bull', type: 'f1', name: 'Taureau Bleu', short: 'Taureau', color: '#1E2A78', accent: '#FF3C3C' },
      { id: 'f1_papaya', type: 'f1', name: 'Papaye Racing', short: 'Papaye', color: '#FF8000', accent: '#47C7FC' },
      { id: 'f1_alpine', type: 'f1', name: 'Bleu Alpine', short: 'Alpine', color: '#2293D1', accent: '#FF87BC' },
      { id: 'f1_emeraude', type: 'f1', name: 'Vert Émeraude', short: 'Émeraude', color: '#006F62', accent: '#CEDC00' },
      { id: 'f1_cyan', type: 'f1', name: 'Bleu Cyan', short: 'Cyan', color: '#00A0DE', accent: '#FFFFFF' },
      { id: 'f1_fauve', type: 'f1', name: 'Gris Fauve', short: 'Fauve', color: '#8C8C8C', accent: '#F2C14E' },
    ],
    moto: [
      { id: 'moto_borgo', type: 'moto', name: 'Rouge Borgo', short: 'Borgo', color: '#D40000', accent: '#FFFFFF' },
      { id: 'moto_nuit', type: 'moto', name: 'Bleu Nuit', short: 'Nuit', color: '#1E3FAE', accent: '#00E5FF' },
      { id: 'moto_repsol', type: 'moto', name: 'Aile Repsol', short: 'Repsol', color: '#FF6A00', accent: '#E10600' },
      { id: 'moto_orange', type: 'moto', name: 'Orange Factory', short: 'Orange', color: '#FF6600', accent: '#111111' },
      { id: 'moto_noir', type: 'moto', name: 'Noir Argent', short: 'Argent', color: '#2B2B2B', accent: '#C0C0C0' },
      { id: 'moto_ciel', type: 'moto', name: 'Bleu Ciel', short: 'Ciel', color: '#3D8BFF', accent: '#FFFFFF' },
      { id: 'moto_turquoise', type: 'moto', name: 'Turquoise', short: 'Turquoise', color: '#00B8A9', accent: '#F6416C' },
      { id: 'moto_violet', type: 'moto', name: 'Violet Pramac', short: 'Violet', color: '#7B2FF7', accent: '#FFD166' },
    ],
  };

  const state = {
    discipline: params.get('discipline') === 'moto' ? 'moto' : 'f1',
    vehicleId: params.get('vehicle') || null,
    vehicles: FALLBACK,
    car: null,
    carNumber: 7,
    yaw: 0.72,
    pitch: 0.32,
    radius: 6.6,
    targetRadius: 6.6,
    dragging: false,
    pointerId: null,
    lastInteraction: 0,
    lastTime: performance.now(),
    trackAccent: null,
    lights: [],
    lightIndex: -1,
    lightTimer: 0,
    phase: 'idle',
  };

  const $ = (id) => document.getElementById(id);
  const canvas = $('scene');
  const loader = $('loader');
  const infoKicker = $('infoKicker');
  const infoName = $('infoName');
  const infoTeam = $('infoTeam');
  const switcher = $('switcher');
  const disciplineSwitch = $('disciplineSwitch');

  let renderer;
  let scene;
  let camera;
  let platform;
  let trackGroup;
  let cityGroup;
  let particles;
  let particleData;
  let startLights = [];
  let carGroup;
  let glowRings = [];
  let keyLight;

  function currentVehicles(discipline) {
    const list = state.vehicles[discipline];
    return Array.isArray(list) && list.length ? list : FALLBACK[discipline];
  }

  function currentVehicle() {
    const list = currentVehicles(state.discipline);
    return list.find((vehicle) => vehicle.id === state.vehicleId) || list[0];
  }

  function applyColor(material, hex, emissiveIntensity) {
    if (!material) return;
    material.color = new THREE.Color(hex);
    if (material.emissive) {
      material.emissive = new THREE.Color(hex);
      material.emissiveIntensity = emissiveIntensity ?? 0;
    }
  }

  function loadConfig() {
    return fetch('/api/racing/config', { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        if (!payload || !payload.vehicles) return;
        const f1 = Array.isArray(payload.vehicles.f1) ? payload.vehicles.f1 : [];
        const moto = Array.isArray(payload.vehicles.moto) ? payload.vehicles.moto : [];
        if (f1.length) state.vehicles.f1 = f1;
        if (moto.length) state.vehicles.moto = moto;
      })
      .catch(() => {
        // La vitrine doit rester utilisable hors ligne : les modèles locaux
        // suffisent, seules les couleurs changent.
      });
  }

  function init() {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    renderer.setClearColor(0x07040d, 1);
    if (THREE.sRGBEncoding !== undefined) renderer.outputEncoding = THREE.sRGBEncoding;
    if (THREE.ACESFilmicToneMapping !== undefined) {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.08;
    }
    if (renderer.shadowMap) {
      renderer.shadowMap.enabled = true;
      if (THREE.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    }

    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x07040d);
    scene.fog = new THREE.FogExp2(0x07040d, 0.018);

    camera = new THREE.PerspectiveCamera(
      46,
      window.innerWidth / Math.max(1, window.innerHeight),
      0.1,
      160,
    );

    keyLight = new THREE.DirectionalLight(0xffe8c2, 2.1);
    keyLight.position.set(5, 9, 6);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 40;
    keyLight.shadow.camera.left = -10;
    keyLight.shadow.camera.right = 10;
    keyLight.shadow.camera.top = 10;
    keyLight.shadow.camera.bottom = -10;
    scene.add(keyLight);

    const fill = new THREE.DirectionalLight(0x8c6bff, 1.1);
    fill.position.set(-6, 5, -5);
    scene.add(fill);

    const gold = new THREE.PointLight(0xe9c46a, 1.6, 24, 2);
    gold.position.set(0, 2.6, 5.5);
    scene.add(gold);

    const cyan = new THREE.PointLight(0x5b8cff, 1.2, 20, 2);
    cyan.position.set(-4, 2, -4);
    scene.add(cyan);

    scene.add(new THREE.HemisphereLight(0x7b5bd6, 0x050308, 0.75));

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(90, 90),
      new THREE.MeshStandardMaterial({
        color: 0x0a0712,
        metalness: 0.62,
        roughness: 0.52,
      }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.26;
    floor.receiveShadow = true;
    scene.add(floor);

    const grid = new THREE.GridHelper(90, 90, 0x3a2a55, 0x1a1128);
    grid.position.y = -0.24;
    if (grid.material) {
      grid.material.transparent = true;
      grid.material.opacity = 0.55;
    }
    scene.add(grid);

    buildPlatform();
    buildTrack();
    buildCity();
    buildStartGantry();
    buildParticles();

    bindInput();
    bindUi();
  }

  function buildPlatform() {
    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(3.45, 3.7, 0.26, 72),
      new THREE.MeshStandardMaterial({
        color: 0x120c1d,
        metalness: 0.78,
        roughness: 0.34,
      }),
    );
    base.position.y = -0.14;
    base.receiveShadow = true;
    scene.add(base);

    const top = new THREE.Mesh(
      new THREE.CylinderGeometry(3.28, 3.28, 0.05, 72),
      new THREE.MeshStandardMaterial({
        color: 0x1b1329,
        metalness: 0.64,
        roughness: 0.28,
      }),
    );
    top.position.y = 0.005;
    top.receiveShadow = true;
    scene.add(top);

    const rings = [
      { radius: 3.5, color: 0xe9c46a, opacity: 0.95, tube: 0.035 },
      { radius: 3.25, color: 0x8c6bff, opacity: 0.8, tube: 0.02 },
      { radius: 2.7, color: 0xe9c46a, opacity: 0.35, tube: 0.012 },
    ];
    for (const ring of rings) {
      const mesh = new THREE.Mesh(
        new THREE.TorusGeometry(ring.radius, ring.tube, 8, 128),
        new THREE.MeshBasicMaterial({
          color: ring.color,
          transparent: true,
          opacity: ring.opacity,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      mesh.rotation.x = Math.PI / 2;
      mesh.position.y = 0.06;
      scene.add(mesh);
      glowRings.push(mesh);
    }

    // Halo lumineux sous la voiture.
    const halo = new THREE.Mesh(
      new THREE.CircleGeometry(2.2, 64),
      new THREE.MeshBasicMaterial({
        color: 0xe9c46a,
        transparent: true,
        opacity: 0.1,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = 0.045;
    scene.add(halo);
  }

  function offsetCurve(curve, offset, samples) {
    const points = curve.getPoints(samples);
    const offsetPoints = [];
    for (let i = 0; i < points.length; i += 1) {
      const previous = points[Math.max(0, i - 1)];
      const next = points[Math.min(points.length - 1, i + 1)];
      const tangent = new THREE.Vector3().subVectors(next, previous).normalize();
      const normal = new THREE.Vector3(-tangent.z, 0, tangent.x).normalize();
      offsetPoints.push(points[i].clone().addScaledVector(normal, offset));
    }
    return new THREE.CatmullRomCurve3(offsetPoints, false, 'catmullrom', 0.2);
  }

  function buildRibbon(curve, width, material) {
    const segments = 180;
    const points = curve.getPoints(segments);
    const vertices = [];
    const uvs = [];
    const indices = [];
    for (let i = 0; i < points.length; i += 1) {
      const previous = points[Math.max(0, i - 1)];
      const next = points[Math.min(points.length - 1, i + 1)];
      const tangent = new THREE.Vector3().subVectors(next, previous).normalize();
      const normal = new THREE.Vector3(-tangent.z, 0, tangent.x).normalize();
      const left = points[i].clone().addScaledVector(normal, width / 2);
      const right = points[i].clone().addScaledVector(normal, -width / 2);
      vertices.push(left.x, 0.02, left.z, right.x, 0.02, right.z);
      uvs.push(0, i / segments, 1, i / segments);
      if (i < points.length - 1) {
        const base = i * 2;
        indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, material);
  }

  function buildTrack() {
    trackGroup = new THREE.Group();
    const control = [
      new THREE.Vector3(-13, 0, -2),
      new THREE.Vector3(-10, 0, -7),
      new THREE.Vector3(-4, 0, -10),
      new THREE.Vector3(3, 0, -10),
      new THREE.Vector3(10, 0, -7),
      new THREE.Vector3(13, 0, -1),
      new THREE.Vector3(12, 0, 5),
      new THREE.Vector3(7, 0, 9),
      new THREE.Vector3(1, 0, 10),
      new THREE.Vector3(-6, 0, 9),
      new THREE.Vector3(-12, 0, 5),
    ];
    const curve = new THREE.CatmullRomCurve3(control, true, 'catmullrom', 0.16);

    const road = buildRibbon(
      curve,
      4.2,
      new THREE.MeshStandardMaterial({
        color: 0x14101c,
        metalness: 0.18,
        roughness: 0.82,
      }),
    );
    road.receiveShadow = true;
    trackGroup.add(road);

    const shoulder = buildRibbon(
      curve,
      5.4,
      new THREE.MeshStandardMaterial({
        color: 0x0d0a15,
        metalness: 0.1,
        roughness: 0.9,
      }),
    );
    shoulder.position.y = -0.02;
    trackGroup.add(shoulder);

    state.trackAccent = new THREE.MeshBasicMaterial({
      color: 0xe9c46a,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const violet = new THREE.MeshBasicMaterial({
      color: 0x8c6bff,
      transparent: true,
      opacity: 0.75,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    const leftCurve = offsetCurve(curve, 2.1, 180);
    const rightCurve = offsetCurve(curve, -2.1, 180);
    const leftRail = new THREE.Mesh(new THREE.TubeGeometry(leftCurve, 180, 0.045, 6, true), state.trackAccent);
    leftRail.position.y = 0.05;
    trackGroup.add(leftRail);
    const rightRail = new THREE.Mesh(new THREE.TubeGeometry(rightCurve, 180, 0.045, 6, true), violet);
    rightRail.position.y = 0.05;
    trackGroup.add(rightRail);

    // Rails de sécurité extérieurs.
    const postMaterial = new THREE.MeshStandardMaterial({ color: 0x1c1526, metalness: 0.5, roughness: 0.5 });
    const leftOuter = offsetCurve(curve, 2.9, 180);
    const rightOuter = offsetCurve(curve, -2.9, 180);
    const leftBarrier = new THREE.Mesh(new THREE.TubeGeometry(leftOuter, 180, 0.08, 6, true), postMaterial);
    leftBarrier.position.y = 0.56;
    trackGroup.add(leftBarrier);
    const rightBarrier = new THREE.Mesh(new THREE.TubeGeometry(rightOuter, 180, 0.08, 6, true), postMaterial);
    rightBarrier.position.y = 0.56;
    trackGroup.add(rightBarrier);

    const posts = curve.getPoints(44);
    for (let i = 0; i < posts.length; i += 2) {
      const previous = posts[Math.max(0, i - 1)];
      const next = posts[Math.min(posts.length - 1, i + 1)];
      const tangent = new THREE.Vector3().subVectors(next, previous).normalize();
      const normal = new THREE.Vector3(-tangent.z, 0, tangent.x).normalize();
      for (const side of [-1, 1]) {
        const post = new THREE.Mesh(
          new THREE.BoxGeometry(0.06, 0.56, 0.06),
          postMaterial,
        );
        post.position.copy(posts[i]).addScaledVector(normal, side * 2.9);
        post.position.y = 0.28;
        trackGroup.add(post);
      }
    }

    scene.add(trackGroup);
  }

  function buildCity() {
    cityGroup = new THREE.Group();
    const dark = new THREE.MeshStandardMaterial({ color: 0x100b1a, metalness: 0.3, roughness: 0.68 });
    const windowMaterial = new THREE.MeshBasicMaterial({
      color: 0x6b5bff,
      transparent: true,
      opacity: 0.3,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    for (let i = 0; i < 46; i += 1) {
      const angle = (i / 46) * Math.PI * 2 + Math.random() * 0.1;
      const radius = 19 + Math.random() * 16;
      const height = 4 + Math.random() * 15;
      const width = 2 + Math.random() * 3;
      const tower = new THREE.Mesh(new THREE.BoxGeometry(width, height, width), dark);
      tower.position.set(Math.cos(angle) * radius, height / 2 - 0.3, Math.sin(angle) * radius);
      tower.rotation.y = Math.random() * Math.PI;
      cityGroup.add(tower);
      const strip = new THREE.Mesh(new THREE.BoxGeometry(width * 0.16, height * 0.7, 0.05), windowMaterial);
      strip.position.set(tower.position.x, height * 0.52, tower.position.z + width * 0.5);
      strip.rotation.y = tower.rotation.y;
      cityGroup.add(strip);
    }
    scene.add(cityGroup);
  }

  function buildStartGantry() {
    const metal = new THREE.MeshStandardMaterial({ color: 0x1b1426, metalness: 0.7, roughness: 0.35 });
    const accent = new THREE.MeshBasicMaterial({ color: 0xe9c46a });
    const gantry = new THREE.Group();
    for (const side of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 5.4, 0.18), metal);
      post.position.set(side * 3.3, 2.7, -5.8);
      gantry.add(post);
      const strip = new THREE.Mesh(new THREE.BoxGeometry(0.04, 5.2, 0.04), accent);
      strip.position.set(side * 3.3, 2.7, -5.7);
      gantry.add(strip);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(6.8, 0.22, 0.22), metal);
    beam.position.set(0, 5.3, -5.8);
    gantry.add(beam);

    const housing = new THREE.Mesh(
      new THREE.BoxGeometry(3.2, 0.7, 0.34),
      new THREE.MeshStandardMaterial({ color: 0x0c0912, metalness: 0.4, roughness: 0.5 }),
    );
    housing.position.set(0, 4.75, -5.8);
    gantry.add(housing);

    for (let i = 0; i < 5; i += 1) {
      const light = new THREE.Mesh(
        new THREE.SphereGeometry(0.18, 12, 10),
        new THREE.MeshStandardMaterial({
          color: 0x2a1b1b,
          emissive: 0x000000,
          emissiveIntensity: 0,
          metalness: 0.2,
          roughness: 0.4,
        }),
      );
      light.position.set(-1.15 + i * 0.575, 4.75, -5.6);
      gantry.add(light);
      startLights.push(light);
    }
    scene.add(gantry);
  }

  function buildParticles() {
    const count = 180;
    const positions = new Float32Array(count * 3);
    particleData = [];
    for (let i = 0; i < count; i += 1) {
      const angle = Math.random() * Math.PI * 2;
      const radius = 4 + Math.random() * 9;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      const y = 0.2 + Math.random() * 5;
      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;
      particleData.push({ x, y, z, speed: 0.08 + Math.random() * 0.18, phase: Math.random() * Math.PI * 2 });
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({
      color: 0xf2d38a,
      size: 0.035,
      transparent: true,
      opacity: 0.75,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });
    particles = new THREE.Points(geometry, material);
    scene.add(particles);
  }

  function rebuildCar() {
    if (carGroup) {
      scene.remove(carGroup);
      carGroup.traverse((child) => {
        if (child.geometry) child.geometry.dispose();
        if (child.material) {
          if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
          else child.material.dispose();
        }
      });
      carGroup = null;
    }
    const vehicle = currentVehicle();
    if (!vehicle) return;
    state.vehicleId = vehicle.id;
    state.carNumber = currentVehicles(state.discipline).indexOf(vehicle) + 1;

    carGroup = window.WLRacingModels.createVehicle({
      type: state.discipline,
      color: vehicle.color,
      accent: vehicle.accent,
      number: String(state.carNumber).padStart(2, '0'),
      name: vehicle.short || vehicle.name,
    });
    carGroup.position.y = 0.04;
    carGroup.rotation.y = -0.06;
    carGroup.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    scene.add(carGroup);

    updateInfo(vehicle);
    renderSwitcher();
    updateDisciplineSwitch();
  }

  function updateInfo(vehicle) {
    if (!vehicle) return;
    infoKicker.textContent = state.discipline === 'moto' ? 'MOTOGP' : 'FORMULE 1';
    infoName.textContent = vehicle.short || vehicle.name;
    infoTeam.textContent = vehicle.name;
    const specs = document.querySelectorAll('.info-specs b');
    if (specs.length >= 2) {
      specs[0].textContent = state.discipline === 'moto' ? '1000' : 'V6';
      specs[1].textContent = state.discipline === 'moto' ? '355' : '340';
    }
  }

  function renderSwitcher() {
    if (!switcher) return;
    const list = currentVehicles(state.discipline);
    switcher.innerHTML = '';
    for (const vehicle of list) {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = vehicle.name;
      button.setAttribute('aria-label', vehicle.name);
      button.style.background = vehicle.color;
      button.style.boxShadow = `0 0 12px ${vehicle.accent || vehicle.color}55`;
      if (vehicle.id === state.vehicleId) button.classList.add('active');
      button.addEventListener('click', () => {
        state.vehicleId = vehicle.id;
        state.lastInteraction = performance.now();
        rebuildCar();
      });
      switcher.appendChild(button);
    }
  }

  function updateDisciplineSwitch() {
    if (!disciplineSwitch) return;
    for (const button of disciplineSwitch.querySelectorAll('button')) {
      button.classList.toggle('active', button.dataset.discipline === state.discipline);
    }
  }

  function bindUi() {
    if (disciplineSwitch) {
      disciplineSwitch.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-discipline]');
        if (!button) return;
        const discipline = button.dataset.discipline === 'moto' ? 'moto' : 'f1';
        if (discipline === state.discipline) return;
        state.discipline = discipline;
        state.vehicleId = currentVehicles(discipline)[0].id;
        state.lastInteraction = performance.now();
        if (state.trackAccent) {
          state.trackAccent.color = new THREE.Color(discipline === 'moto' ? 0x00e5ff : 0xe9c46a);
        }
        rebuildCar();
      });
    }
  }

  function bindInput() {
    const updatePointer = (event) => {
      if (!state.dragging) return;
      const deltaX = event.clientX - state.pointerX;
      const deltaY = event.clientY - state.pointerY;
      state.pointerX = event.clientX;
      state.pointerY = event.clientY;
      state.yaw -= deltaX * 0.006;
      state.pitch = Math.max(0.08, Math.min(0.78, state.pitch + deltaY * 0.004));
      state.lastInteraction = performance.now();
    };

    canvas.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'touch' && event.isPrimary === false) return;
      state.dragging = true;
      state.pointerId = event.pointerId;
      state.pointerX = event.clientX;
      state.pointerY = event.clientY;
      state.lastInteraction = performance.now();
      canvas.setPointerCapture?.(event.pointerId);
    });
    canvas.addEventListener('pointermove', updatePointer);
    const end = (event) => {
      if (event.pointerId !== state.pointerId) return;
      state.dragging = false;
      state.pointerId = null;
      state.lastInteraction = performance.now();
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'mouse') end(event);
    });

    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        state.targetRadius = Math.max(4.2, Math.min(11, state.targetRadius + event.deltaY * 0.004));
        state.lastInteraction = performance.now();
      },
      { passive: false },
    );

    // Pincement à deux doigts (mobile).
    let pinchDistance = 0;
    canvas.addEventListener(
      'touchstart',
      (event) => {
        if (event.touches.length !== 2) return;
        state.dragging = false;
        pinchDistance = Math.hypot(
          event.touches[0].clientX - event.touches[1].clientX,
          event.touches[0].clientY - event.touches[1].clientY,
        );
      },
      { passive: true },
    );
    canvas.addEventListener(
      'touchmove',
      (event) => {
        if (event.touches.length !== 2) return;
        event.preventDefault();
        const distance = Math.hypot(
          event.touches[0].clientX - event.touches[1].clientX,
          event.touches[0].clientY - event.touches[1].clientY,
        );
        if (pinchDistance > 0) {
          state.targetRadius = Math.max(4.2, Math.min(11, state.targetRadius - (distance - pinchDistance) * 0.01));
        }
        pinchDistance = distance;
        state.lastInteraction = performance.now();
      },
      { passive: false },
    );
    canvas.addEventListener('touchend', () => {
      pinchDistance = 0;
    });

    window.addEventListener('resize', onResize);
  }

  function onResize() {
    if (!renderer || !camera) return;
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    camera.updateProjectionMatrix();
  }

  function updateCamera(dt) {
    const now = performance.now();
    if (!state.dragging && now - state.lastInteraction > 3200) {
      state.yaw += dt * (embedded ? 0.28 : 0.16);
    }
    state.radius += (state.targetRadius - state.radius) * Math.min(1, dt * 3.2);
    const cosPitch = Math.cos(state.pitch);
    const x = Math.sin(state.yaw) * state.radius * cosPitch;
    const z = Math.cos(state.yaw) * state.radius * cosPitch;
    const y = 0.9 + Math.sin(state.pitch) * state.radius;
    camera.position.set(x, Math.max(1.2, y), z);
    camera.lookAt(0, 0.85, 0);

    if (keyLight) {
      keyLight.position.set(Math.sin(state.yaw + 0.8) * 8, 9, Math.cos(state.yaw + 0.8) * 8);
    }
  }

  function updateLights(dt) {
    state.lightTimer -= dt;
    if (state.lightTimer > 0) return;
    if (state.phase === 'idle') {
      state.phase = 'red';
      state.lightIndex = -1;
      state.lightTimer = 0.55;
      return;
    }
    if (state.phase === 'red') {
      state.lightIndex += 1;
      if (state.lightIndex < startLights.length) {
        const light = startLights[state.lightIndex];
        light.material.emissive = new THREE.Color(0xff1f35);
        light.material.emissiveIntensity = 2.2;
        light.material.color = new THREE.Color(0x3a0b12);
        state.lightTimer = 0.42;
      } else {
        state.phase = 'hold';
        state.lightTimer = 1.1;
      }
      return;
    }
    if (state.phase === 'hold') {
      for (const light of startLights) {
        light.material.emissive = new THREE.Color(0x2bff88);
        light.material.emissiveIntensity = 2.6;
        light.material.color = new THREE.Color(0x0c2a17);
      }
      state.phase = 'green';
      state.lightTimer = 0.7;
      return;
    }
    for (const light of startLights) {
      light.material.emissive = new THREE.Color(0x000000);
      light.material.emissiveIntensity = 0;
      light.material.color = new THREE.Color(0x2a1b1b);
    }
    state.phase = 'idle';
    state.lightTimer = 2.4;
  }

  function updateParticles(dt, now) {
    if (!particles) return;
    const positions = particles.geometry.attributes.position.array;
    for (let i = 0; i < particleData.length; i += 1) {
      const particle = particleData[i];
      particle.y += particle.speed * dt;
      if (particle.y > 6.4) particle.y = 0.2;
      positions[i * 3] = particle.x + Math.sin(now * 0.0006 + particle.phase) * 0.15;
      positions[i * 3 + 1] = particle.y;
      positions[i * 3 + 2] = particle.z + Math.cos(now * 0.0005 + particle.phase) * 0.15;
    }
    particles.geometry.attributes.position.needsUpdate = true;
  }

  function frame(now) {
    const dt = Math.min(0.05, (now - state.lastTime) / 1000);
    state.lastTime = now;
    updateCamera(dt);
    updateLights(dt);
    updateParticles(dt, now);

    for (let i = 0; i < glowRings.length; i += 1) {
      glowRings[i].rotation.z += dt * (i % 2 === 0 ? 0.12 : -0.08);
    }
    if (carGroup) {
      carGroup.position.y = 0.04 + Math.sin(now * 0.0014) * 0.012;
    }
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }

  loadConfig()
    .then(() => {
      init();
      if (!state.vehicleId) {
        state.vehicleId = currentVehicles(state.discipline)[0].id;
      }
      rebuildCar();
      if (loader) loader.classList.add('hidden');
      requestAnimationFrame(frame);
    })
    .catch((error) => {
      if (loader) {
        loader.innerHTML = `<div class="loader-ring"></div><span>3D indisponible : ${String(error.message || error)}</span>`;
      }
    });
})();
