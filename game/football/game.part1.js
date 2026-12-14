/* global THREE */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const PITCH = {
    halfLength: 18,
    halfWidth: 12,
    goalHalfWidth: 3.6,
    goalHeight: 2.4,
    goalDepth: 1.8,
  };
  const BALL_RADIUS = 0.24;
  const PLAYER_RADIUS = 0.55;
  const HALF_SECONDS = 90;
  const TEAM_SIZE = 5;

  const TEAMS = [
    {
      name: 'WINNER FC',
      short: 'WIN',
      shirt: 0xe9c46a,
      shorts: 0x1a1226,
      trim: 0xfff2cf,
      keeper: 0x4adea0,
    },
    {
      name: 'ARENA UTD',
      short: 'ARN',
      shirt: 0x8c6cff,
      shorts: 0x120d1e,
      trim: 0xd9ccff,
      keeper: 0xff8a3d,
    },
  ];

  const SKIN = [0x8d5524, 0xc68642, 0xe0ac69, 0xf1c27d, 0x5c3a21];

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const lerp = (a, b, t) => a + (b - a) * t;
  const damp = (a, b, lambda, dt) => lerp(a, b, 1 - Math.exp(-lambda * dt));
  const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
  const randomRange = (min, max) => min + Math.random() * (max - min);

  const S = {
    renderer: null,
    scene: null,
    camera: null,
    lookTarget: null,
    state: 'menu',
    half: 1,
    side: 1,
    timeLeft: HALF_SECONDS,
    score: [0, 0],
    players: [],
    ball: null,
    controlled: null,
    kickoffTimer: 0,
    goalTimer: 0,
    lastScorer: 0,
    elapsed: 0,
    lastFrame: 0,
    pixelRatio: 1,
    fpsSamples: [],
    qualityCooldown: 0,
    tackleTimer: 0,
    aiShotTimer: 0,
    toastTimer: null,
    screenShake: 0,
    goalFlash: 0,
  };

  const el = {
    scene: $('scene'),
    hud: $('hud'),
    scoreHome: $('scoreHome'),
    scoreAway: $('scoreAway'),
    halfLabel: $('halfLabel'),
    clock: $('clock'),
    goalBanner: $('goalBanner'),
    goalTeam: $('goalTeam'),
    toast: $('toast'),
    controls: $('controls'),
    stick: $('stick'),
    knob: $('knob'),
    btnSprint: $('btnSprint'),
    btnPass: $('btnPass'),
    btnShoot: $('btnShoot'),
    btnExit: $('btnExit'),
    startOverlay: $('startOverlay'),
    btnStart: $('btnStart'),
    btnPenalties: $('btnPenalties'),
    endOverlay: $('endOverlay'),
    endBrand: $('endBrand'),
    endTitle: $('endTitle'),
    endScore: $('endScore'),
    endText: $('endText'),
    btnReplay: $('btnReplay'),
    btnEndExit: $('btnEndExit'),
    rotateHint: $('rotateHint'),
  };

  const input = {
    x: 0,
    z: 0,
    sprint: false,
    stickId: null,
    stickCenterX: 0,
    stickCenterY: 0,
    stickRadius: 1,
  };

  const keys = Object.create(null);

  function setHidden(element, hidden) {
    if (!element) return;
    element.classList.toggle('hidden', hidden);
  }

  function showToast(text, duration) {
    if (!el.toast) return;
    el.toast.textContent = text;
    setHidden(el.toast, false);
    if (S.toastTimer) clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => setHidden(el.toast, true), duration || 1600);
  }

  function formatClock(total) {
    const safe = Math.max(0, Math.ceil(total));
    const minutes = Math.floor(safe / 60);
    const seconds = safe % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
  }

  function postToHost(payload) {
    try {
      if (window.WLHost && typeof window.WLHost.postMessage === 'function') {
        window.WLHost.postMessage(JSON.stringify(payload));
        return true;
      }
    } catch (_) {
      // La WebView peut refuser le canal : on garde le jeu utilisable.
    }
    return false;
  }

  function exitGame() {
    if (postToHost({ type: 'exit' })) return;
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = 'about:blank';
    }
  }

  // ------------------------------------------------------------------ Modèle

  const FORMATION = [
    { role: 'keeper', x: -16.4, z: 0 },
    { role: 'defender', x: -10.2, z: -5.6 },
    { role: 'defender', x: -10.2, z: 5.6 },
    { role: 'midfielder', x: -3.4, z: -2.6 },
    { role: 'forward', x: 3.8, z: 2.4 },
  ];

  function attackDir(team) {
    return team === 0 ? S.side : -S.side;
  }

  function ownGoalX(team) {
    return -attackDir(team) * PITCH.halfLength;
  }

  function opponentGoalX(team) {
    return attackDir(team) * PITCH.halfLength;
  }

  function makePlayer(team, index, role, x, z) {
    return {
      team,
      index,
      role,
      isKeeper: role === 'keeper',
      x,
      z,
      homeX: x,
      homeZ: z,
      heading: team === 0 ? Math.PI / 2 : -Math.PI / 2,
      speed: role === 'keeper' ? 5.4 : 5.2,
      stamina: 1,
      mesh: null,
      shadow: null,
      kickCooldown: 0,
      aiTimer: randomRange(0.2, 1.2),
      bumpCooldown: 0,
    };
  }

  function buildFormation(team) {
    const players = [];
    FORMATION.forEach((slot, index) => {
      const mirrored = team === 0 ? 1 : -1;
      const x = slot.x * mirrored * S.side;
      const z = slot.z * mirrored;
      players.push(makePlayer(team, index, slot.role, x, z));
    });
    return players;
  }

  // ------------------------------------------------------------------ Three.js

  function initThree() {
    if (S.renderer) return;
    if (!window.THREE) throw new Error('Le moteur 3D WebGL n’a pas pu être chargé.');

    S.renderer = new THREE.WebGLRenderer({
      canvas: el.scene,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    S.pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    S.renderer.setPixelRatio(S.pixelRatio);
    S.renderer.setSize(window.innerWidth, window.innerHeight, false);
    S.renderer.setClearColor(0x06040c, 1);

    S.scene = new THREE.Scene();
    S.scene.background = new THREE.Color(0x070510);
    S.scene.fog = new THREE.FogExp2(0x08050f, 0.012);

    S.camera = new THREE.PerspectiveCamera(
      58,
      window.innerWidth / Math.max(1, window.innerHeight),
      0.1,
      220,
    );
    S.camera.position.set(-14, 16, 0);
    S.lookTarget = new THREE.Vector3(0, 0.4, 0);
  }

  function addLights() {
    const hemi = new THREE.HemisphereLight(0xcfd8ff, 0x1b2a18, 1.15);
    S.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff4d6, 1.35);
    key.position.set(-12, 26, 10);
    S.scene.add(key);

    const fill = new THREE.DirectionalLight(0x7f8dff, 0.55);
    fill.position.set(18, 14, -12);
    S.scene.add(fill);
  }

  function buildPitch() {
    const group = new THREE.Group();

    const grass = new THREE.Mesh(
      new THREE.PlaneGeometry(PITCH.halfLength * 2, PITCH.halfWidth * 2),
      new THREE.MeshLambertMaterial({ color: 0x1f6b3a }),
    );
    grass.rotation.x = -Math.PI / 2;
    group.add(grass);

    const stripeMaterial = new THREE.MeshLambertMaterial({ color: 0x257a43 });
    const stripes = 10;
    const width = (PITCH.halfLength * 2) / stripes;
    for (let i = 0; i < stripes; i += 2) {
      const stripe = new THREE.Mesh(
        new THREE.PlaneGeometry(width, PITCH.halfWidth * 2),
        stripeMaterial,
      );
      stripe.rotation.x = -Math.PI / 2;
      stripe.position.set(-PITCH.halfLength + width * (i + 0.5), 0.012, 0);
      group.add(stripe);
    }

    const lineMaterial = new THREE.MeshBasicMaterial({
      color: 0xf4f8ff,
      transparent: true,
      opacity: 0.78,
    });
    const line = (w, h, x, z) => {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), lineMaterial);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(x, 0.02, z);
      group.add(mesh);
    };

    line(PITCH.halfLength * 2, 0.14, 0, -PITCH.halfWidth);
    line(PITCH.halfLength * 2, 0.14, 0, PITCH.halfWidth);
    line(0.14, PITCH.halfWidth * 2, -PITCH.halfLength, 0);
    line(0.14, PITCH.halfWidth * 2, PITCH.halfLength, 0);
    line(0.14, PITCH.halfWidth * 2, 0, 0);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(3.1, 3.24, 48),
      lineMaterial,
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.02;
    group.add(ring);

    const spot = new THREE.Mesh(
      new THREE.CircleGeometry(0.13, 16),
      lineMaterial,
    );
    spot.rotation.x = -Math.PI / 2;
    spot.position.y = 0.02;
    group.add(spot);

    const boxDepth = 5.4;
    const boxHalfWidth = 7.6;
    [-1, 1].forEach((side) => {
      const goalX = side * PITCH.halfLength;
      line(0.14, boxHalfWidth * 2, goalX - side * boxDepth, 0);
      line(boxDepth, 0.14, goalX - side * boxDepth * 0.5, -boxHalfWidth);
      line(boxDepth, 0.14, goalX - side * boxDepth * 0.5, boxHalfWidth);
    });

    // Goals
    const postMaterial = new THREE.MeshLambertMaterial({ color: 0xf7fbff });
    const netMaterial = new THREE.MeshBasicMaterial({
      color: 0xdde8ff,
      transparent: true,
      opacity: 0.16,
      side: THREE.DoubleSide,
      depthWrite: false,
    });

    [-1, 1].forEach((side) => {
      const goal = new THREE.Group();
      const postRadius = 0.1;
      const postGeometry = new THREE.CylinderGeometry(postRadius, postRadius, PITCH.goalHeight, 8);

      [-PITCH.goalHalfWidth, PITCH.goalHalfWidth].forEach((z) => {
        const post = new THREE.Mesh(postGeometry, postMaterial);
        post.position.set(0, PITCH.goalHeight / 2, z);
        goal.add(post);
      });

      const bar = new THREE.Mesh(
        new THREE.CylinderGeometry(postRadius, postRadius, PITCH.goalHalfWidth * 2, 8),
        postMaterial,
      );
      bar.rotation.x = Math.PI / 2;
      bar.position.set(0, PITCH.goalHeight, 0);
      goal.add(bar);

      const back = new THREE.Mesh(
        new THREE.PlaneGeometry(PITCH.goalDepth, PITCH.goalHeight),
        netMaterial,
      );
      back.rotation.y = Math.PI / 2;
      back.position.set(side * PITCH.goalDepth, PITCH.goalHeight / 2, 0);
      goal.add(back);

      const top = new THREE.Mesh(
        new THREE.PlaneGeometry(PITCH.goalDepth, PITCH.goalHalfWidth * 2),
        netMaterial,
      );
      top.rotation.x = Math.PI / 2;
      top.position.set(side * PITCH.goalDepth * 0.5, PITCH.goalHeight, 0);
      goal.add(top);

      [-1, 1].forEach((zSide) => {
        const sideNet = new THREE.Mesh(
          new THREE.PlaneGeometry(PITCH.goalDepth, PITCH.goalHeight),
          netMaterial,
        );
        sideNet.position.set(side * PITCH.goalDepth * 0.5, PITCH.goalHeight / 2, zSide * PITCH.goalHalfWidth);
        goal.add(sideNet);
      });

      goal.position.x = side * PITCH.halfLength;
      group.add(goal);
    });

    S.scene.add(group);
    S.pitchGroup = group;
  }

  function buildStadium() {
    const group = new THREE.Group();
    const standMaterial = new THREE.MeshLambertMaterial({ color: 0x171126 });
    const seatMaterial = new THREE.MeshLambertMaterial({ color: 0x2a1d42 });

    const rows = 5;
    [
      { x: 0, z: -(PITCH.halfWidth + 5), w: PITCH.halfLength * 2 + 12, d: 5 },
      { x: 0, z: PITCH.halfWidth + 5, w: PITCH.halfLength * 2 + 12, d: 5 },
      { x: -(PITCH.halfLength + 6), z: 0, w: 5, d: PITCH.halfWidth * 2 + 8 },
      { x: PITCH.halfLength + 6, z: 0, w: 5, d: PITCH.halfWidth * 2 + 8 },
    ].forEach((block, index) => {
      for (let row = 0; row < rows; row += 1) {
        const height = 1.2 + row * 0.9;
        const step = new THREE.Mesh(
          new THREE.BoxGeometry(block.w, height, block.d),
          row % 2 === 0 ? standMaterial : seatMaterial,
        );
        const offset = 1.2 + row * 0.8;
        if (index === 0) step.position.set(block.x, height / 2, block.z - offset);
        if (index === 1) step.position.set(block.x, height / 2, block.z + offset);
        if (index === 2) step.position.set(block.x - offset, height / 2, block.z);
        if (index === 3) step.position.set(block.x + offset, height / 2, block.z);
        group.add(step);
      }
    });

    const lightMaterial = new THREE.MeshBasicMaterial({ color: 0xfff2c9 });
    [
      [-PITCH.halfLength - 10, -PITCH.halfWidth - 9],
      [PITCH.halfLength + 10, -PITCH.halfWidth - 9],
      [-PITCH.halfLength - 10, PITCH.halfWidth + 9],
      [PITCH.halfLength + 10, PITCH.halfWidth + 9],
    ].forEach(([x, z]) => {
      const mast = new THREE.Mesh(
        new THREE.CylinderGeometry(0.16, 0.22, 13, 6),
        new THREE.MeshLambertMaterial({ color: 0x3b3352 }),
      );
      mast.position.set(x, 6.5, z);
      group.add(mast);

      const panel = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.8, 0.3), lightMaterial);
      panel.position.set(x, 13.1, z);
      panel.lookAt(0, 0, 0);
      group.add(panel);
    });

    S.scene.add(group);
  }

  function addFakeShadow(group, radius, opacity) {
    const shadow = new THREE.Mesh(
      new THREE.CircleGeometry(radius, 18),
      new THREE.MeshBasicMaterial({
        color: 0x000000,
        transparent: true,
        opacity: opacity || 0.32,
        depthWrite: false,
      }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.015;
    group.add(shadow);
    return shadow;
  }

  function buildPlayerMesh(player) {
    const team = TEAMS[player.team];
    const group = new THREE.Group();
    const skinColor = player.isKeeper ? team.keeper : team.shirt;

    const shadow = addFakeShadow(group, 0.62, 0.34);

    const legsMaterial = new THREE.MeshLambertMaterial({ color: player.isKeeper ? 0x20202a : 0x1c1727 });
    const legGeometry = new THREE.CylinderGeometry(0.11, 0.095, 0.5, 6);

    [-0.16, 0.16].forEach((x) => {
      const leg = new THREE.Mesh(legGeometry, legsMaterial);
      leg.position.set(x, 0.25, 0);
      group.add(leg);
    });

    const torso = new THREE.Mesh(
      new THREE.CylinderGeometry(0.27, 0.34, 0.68, 8),
      new THREE.MeshLambertMaterial({ color: skinColor }),
    );
    torso.position.y = 0.82;
    group.add(torso);

    const shoulders = new THREE.Mesh(
      new THREE.SphereGeometry(0.29, 8, 6),
      new THREE.MeshLambertMaterial({ color: skinColor }),
    );
    shoulders.position.y = 1.12;
    shoulders.scale.y = 0.62;
    group.add(shoulders);

    const sleeveMaterial = new THREE.MeshLambertMaterial({ color: team.trim });
    [-1, 1].forEach((side) => {
      const arm = new THREE.Mesh(
        new THREE.CylinderGeometry(0.075, 0.065, 0.52, 6),
        sleeveMaterial,
      );
      arm.position.set(side * 0.33, 0.86, 0);
      arm.rotation.z = side * 0.16;
      group.add(arm);
    });

    const head = new THREE.Mesh(
      new THREE.SphereGeometry(0.21, 10, 8),
      new THREE.MeshLambertMaterial({ color: SKIN[(player.index + player.team * 2) % SKIN.length] }),
    );
    head.position.y = 1.44;
    group.add(head);

    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.215, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.52),
      new THREE.MeshLambertMaterial({ color: 0x17121f }),
    );
    hair.position.y = 1.45;
    group.add(hair);

    // Direction marker: a small chest chevron facing +z.
    const marker = new THREE.Mesh(
      new THREE.ConeGeometry(0.12, 0.22, 4),
      new THREE.MeshBasicMaterial({ color: team.trim }),
    );
    marker.rotation.x = Math.PI / 2;
    marker.position.set(0, 1.02, 0.31);
    group.add(marker);

    player.mesh = group;
    player.shadow = shadow;
    group.position.set(player.x, 0, player.z);
    S.scene.add(group);
  }

  function buildBall() {
    const group = new THREE.Group();

    const ball = new THREE.Mesh(
      new THREE.SphereGeometry(BALL_RADIUS, 16, 12),
      new THREE.MeshStandardMaterial({
        color: 0xf7f7f2,
        roughness: 0.55,
        metalness: 0.02,
      }),
    );
    ball.position.y = BALL_RADIUS;
    group.add(ball);

    const patchMaterial = new THREE.MeshBasicMaterial({ color: 0x15121c });
    const patchGeometry = new THREE.CircleGeometry(0.075, 5);
    const patches = [
      [0, 1, 0, 0, 0],
      [0.22, 0.05, 0, 0, Math.PI / 2],
      [-0.22, 0.05, 0, 0, -Math.PI / 2],
    ];
    patches.forEach(([x, y, z, ry, rx]) => {
      const patch = new THREE.Mesh(patchGeometry, patchMaterial);
      patch.position.set(x, BALL_RADIUS + y, z);
      patch.rotation.set(rx, ry, 0);
      group.add(patch);
    });

    const shadow = addFakeShadow(group, 0.28, 0.3);
    shadow.position.y = 0.014;

    group.position.set(0, 0, 0);
    S.scene.add(group);

    S.ballMesh = group;
    S.ballSpin = ball;
    S.ball = {
      x: 0,
      z: 0,
      y: BALL_RADIUS,
      vx: 0,
      vy: 0,
      vz: 0,
      owner: null,
      lastTouch: null,
    };
  }
