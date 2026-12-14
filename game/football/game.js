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
  // ------------------------------------------------------------------ Match

  function resetBall(x, z) {
    const ball = S.ball;
    ball.x = x || 0;
    ball.z = z || 0;
    ball.y = BALL_RADIUS;
    ball.vx = 0;
    ball.vy = 0;
    ball.vz = 0;
    ball.owner = null;
    ball.lastTouch = null;
    if (S.ballMesh) S.ballMesh.position.set(ball.x, 0, ball.z);
    if (S.ballSpin) S.ballSpin.rotation.set(0, 0, 0);
  }

  function placeTeams() {
    S.players.forEach((player) => {
      player.x = player.homeX;
      player.z = player.homeZ;
      player.heading = attackDir(player.team) > 0 ? Math.PI / 2 : -Math.PI / 2;
      player.stamina = 1;
      player.kickCooldown = 0;
      player.aiTimer = randomRange(0.4, 1.4);
      if (player.mesh) {
        player.mesh.position.set(player.x, 0, player.z);
        player.mesh.rotation.y = player.heading;
      }
    });
    resetBall(0, 0);
    S.controlled = null;
  }

  /// Place le ballon au rond central et le donne au camp qui engage.
  function placeKickoff(team) {
    const kicker =
      S.players.find((player) => player.team === team && player.role === 'forward') ||
      S.players.find((player) => player.team === team && !player.isKeeper);
    if (!kicker) return;
    const dir = attackDir(team);
    kicker.x = dir * 1.1;
    kicker.z = 0;
    kicker.heading = dir > 0 ? Math.PI / 2 : -Math.PI / 2;
    if (kicker.mesh) {
      kicker.mesh.position.set(kicker.x, 0, kicker.z);
      kicker.mesh.rotation.y = kicker.heading;
    }
    S.ball.owner = kicker;
    S.ball.x = kicker.x + Math.sin(kicker.heading) * 0.62;
    S.ball.z = kicker.z + Math.cos(kicker.heading) * 0.62;
    S.ball.y = BALL_RADIUS;
    S.ball.vx = 0;
    S.ball.vy = 0;
    S.ball.vz = 0;
    S.ball.lastTouch = team;
    if (team === 0) S.controlled = kicker;
  }

  function createTeams() {
    S.players.length = 0;
    [0, 1].forEach((team) => {
      buildFormation(team).forEach((player) => {
        buildPlayerMesh(player);
        S.players.push(player);
      });
    });

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.72, 0.84, 32),
      new THREE.MeshBasicMaterial({
        color: 0xe9c46a,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    S.scene.add(ring);
    S.controlRing = ring;

    S.controlled = S.players.find((player) => player.team === 0 && !player.isKeeper);
  }

  function startHalf(half) {
    S.half = half;
    S.timeLeft = HALF_SECONDS;
    S.state = 'kickoff';
    S.kickoffTimer = 1.8;
    S.goalTimer = 0;
    placeTeams();
    placeKickoff(half === 1 ? 0 : 1);
    updateHud();
    showToast(half === 1 ? 'COUP D’ENVOI' : 'SECONDE MI-TEMPS', 1600);
  }

  function startMatch() {
    S.score[0] = 0;
    S.score[1] = 0;
    S.half = 1;
    S.side = 1;
    S.state = 'kickoff';
    S.kickoffTimer = 1.8;
    S.goalTimer = 0;
    S.elapsed = 0;
    S.fpsSamples.length = 0;
    setHidden(el.startOverlay, true);
    setHidden(el.endOverlay, true);
    setHidden(el.hud, false);
    setHidden(el.controls, false);
    setHidden(el.goalBanner, true);
    placeTeams();
    placeKickoff(0);
    updateCamera(1);
    updateHud();
    showToast('COUP D’ENVOI', 1600);
  }

  function endHalf() {
    if (S.half === 1) {
      S.state = 'halftime';
      S.goalTimer = 2.6;
      setHidden(el.controls, true);
      showToast('MI-TEMPS', 2400);
    } else {
      finishMatch();
    }
  }

  function finishMatch() {
    S.state = 'ended';
    setHidden(el.controls, true);
    const home = S.score[0];
    const away = S.score[1];
    if (el.endScore) el.endScore.textContent = home + ' — ' + away;
    if (el.endBrand) el.endBrand.textContent = 'COUP DE SIFFLET';
    if (el.endTitle) {
      el.endTitle.textContent = home > away ? 'VICTOIRE' : home < away ? 'DÉFAITE' : 'MATCH NUL';
    }
    if (el.endText) {
      if (home === away) {
        el.endText.textContent = 'Les deux équipes se quittent dos à dos. Rejoue pour forcer la décision.';
      } else if (home > away) {
        el.endText.textContent = 'Winner FC s’impose ' + home + ' - ' + away + '. Le public est en feu.';
      } else {
        el.endText.textContent = 'Arena Utd gagne ' + away + ' - ' + home + '. Prends ta revanche.';
      }
    }
    setHidden(el.endOverlay, false);
  }

  function beginSecondHalf() {
    S.side *= -1;
    S.players.forEach((player) => {
      player.homeX = -player.homeX;
      player.homeZ = -player.homeZ;
    });
    S.score[0] = S.score[0];
    startHalf(2);
  }

  function scoreGoal(team) {
    if (S.state !== 'play') return;
    S.score[team] += 1;
    S.lastScorer = team;
    S.state = 'goal';
    S.goalTimer = 2.8;
    S.screenShake = 0.55;
    S.goalFlash = 1;

    const scorer = TEAMS[team];
    if (el.goalTeam) el.goalTeam.textContent = scorer.name;
    setHidden(el.goalBanner, false);
    setHidden(el.controls, true);
    if (S.ball) {
      S.ball.owner = null;
      S.ball.vx = 0;
      S.ball.vz = 0;
    }
    updateHud();
  }

  function afterGoal() {
    setHidden(el.goalBanner, true);
    setHidden(el.controls, false);
    const concedingTeam = S.lastScorer === 0 ? 1 : 0;
    S.players.forEach((player) => {
      player.x = player.homeX;
      player.z = player.homeZ;
      player.kickCooldown = 0;
      player.aiTimer = randomRange(0.3, 1.1);
      if (player.mesh) player.mesh.position.set(player.x, 0, player.z);
    });
    // Le ballon est donné au camp qui a encaissé, au rond central.
    resetBall(0, 0);
    S.controlled = null;
    placeKickoff(concedingTeam);
    S.state = 'kickoff';
    S.kickoffTimer = 1.6;
    updateCamera(1);
  }

  // ------------------------------------------------------------------ Ballon

  function kickBall(player, dirX, dirZ, speed, lift) {
    const ball = S.ball;
    const length = Math.hypot(dirX, dirZ) || 1;
    ball.owner = null;
    ball.lastTouch = player ? player.team : null;
    ball.x = player ? player.x + (dirX / length) * 0.55 : ball.x;
    ball.z = player ? player.z + (dirZ / length) * 0.55 : ball.z;
    ball.vx = (dirX / length) * speed;
    ball.vz = (dirZ / length) * speed;
    ball.vy = lift || 0;
    if (player) player.kickCooldown = 0.42;
    if (S.ballSpin && speed > 6) S.ballSpin.rotation.z += 0.3;
  }

  function nearestOpponent(player, radius) {
    let best = null;
    let bestDistance = radius || Infinity;
    S.players.forEach((other) => {
      if (other.team === player.team) return;
      const gap = distance(player, other);
      if (gap < bestDistance) {
        bestDistance = gap;
        best = other;
      }
    });
    return best;
  }

  function nearestTeammate(player, forwardOnly) {
    let best = null;
    let bestScore = -Infinity;
    const direction = attackDir(player.team);
    const forwardX = Math.sin(player.heading) || direction;
    const forwardZ = Math.cos(player.heading);
    S.players.forEach((mate) => {
      if (mate === player || mate.team !== player.team) return;
      const dx = mate.x - player.x;
      const dz = mate.z - player.z;
      const gap = Math.hypot(dx, dz);
      if (gap < 0.8 || gap > 24) return;
      const alignment = (dx * forwardX + dz * forwardZ) / gap;
      if (forwardOnly && alignment < 0.05) return;
      const score = alignment * 2.4 + (mate.x - player.x) * direction * 0.08 - gap * 0.03;
      if (score > bestScore) {
        bestScore = score;
        best = mate;
      }
    });
    return best;
  }

  function tryPossession() {
    const ball = S.ball;
    if (ball.owner || ball.y > 1.2) return;
    const speed = Math.hypot(ball.vx, ball.vz);
    let best = null;
    let bestGap = 1.05;
    S.players.forEach((player) => {
      if (player.kickCooldown > 0) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      const reach = player.isKeeper ? 1.45 : 0.98;
      if (gap < bestGap && gap < reach) {
        bestGap = gap;
        best = player;
      }
    });
    if (!best) return;
    // Un ballon trop rapide traverse le joueur sans être capté.
    if (speed > 17 && !best.isKeeper && Math.random() < 0.6) return;
    ball.owner = best;
    ball.vx = 0;
    ball.vz = 0;
    ball.vy = 0;
    ball.lastTouch = best.team;
    if (best.isKeeper) {
      best.aiTimer = 0.55;
      best.heading = attackDir(best.team) > 0 ? Math.PI / 2 : -Math.PI / 2;
    }
  }

  function tryTackle(dt) {
    const ball = S.ball;
    const owner = ball.owner;
    if (!owner) return;
    S.tackleTimer = Math.max(0, S.tackleTimer - dt);
    if (S.tackleTimer > 0) return;
    const challenger = nearestOpponent(owner, 1.15);
    if (!challenger) return;
    if (Math.random() < dt * 2.1) {
      ball.owner = challenger;
      ball.vx = 0;
      ball.vz = 0;
      ball.lastTouch = challenger.team;
      challenger.kickCooldown = 0.18;
      owner.kickCooldown = 0.45;
      S.tackleTimer = 0.7;
      S.screenShake = Math.max(S.screenShake, 0.16);
      showToast('BALLON RÉCUPÉRÉ', 900);
    }
  }

  function checkGoal() {
    const ball = S.ball;
    if (!ball || S.state !== 'play') return;
    const side = Math.sign(ball.x) || 1;
    if (Math.abs(ball.x) < PITCH.halfLength + 0.15) return;
    if (Math.abs(ball.z) > PITCH.goalHalfWidth - BALL_RADIUS * 0.2) return;
    if (ball.y > PITCH.goalHeight) return;
    const team = side === 1 ? 0 : 1;
    if (S.side === -1) {
      // En seconde période, Winner FC attaque vers -x.
      scoreGoal(side === 1 ? 1 : 0);
    } else {
      scoreGoal(team);
    }
    if (S.ballMesh) S.ballMesh.position.set(ball.x, 0, ball.z);
  }

  function updateBall(dt) {
    const ball = S.ball;
    if (!ball) return;

    if (ball.owner) {
      const owner = ball.owner;
      const ahead = owner.isKeeper ? 0.5 : 0.62;
      const targetX = owner.x + Math.sin(owner.heading) * ahead;
      const targetZ = owner.z + Math.cos(owner.heading) * ahead;
      ball.x = damp(ball.x, targetX, 22, dt);
      ball.z = damp(ball.z, targetZ, 22, dt);
      ball.y = BALL_RADIUS;
      ball.vx = 0;
      ball.vy = 0;
      ball.vz = 0;
      tryTackle(dt);
    } else {
      ball.x += ball.vx * dt;
      ball.z += ball.vz * dt;
      ball.y += ball.vy * dt;
      if (ball.y > BALL_RADIUS) {
        ball.vy -= 20 * dt;
      }
      if (ball.y < BALL_RADIUS) {
        ball.y = BALL_RADIUS;
        ball.vy = Math.abs(ball.vy) > 1.6 ? -ball.vy * 0.42 : 0;
      }

      const damping = Math.exp(-1.05 * dt);
      ball.vx *= damping;
      ball.vz *= damping;
      if (Math.hypot(ball.vx, ball.vz) < 0.06) {
        ball.vx = 0;
        ball.vz = 0;
      }

      // Rebonds sur les lignes de touche.
      const limitZ = PITCH.halfWidth - BALL_RADIUS;
      if (ball.z > limitZ) {
        ball.z = limitZ;
        ball.vz = -Math.abs(ball.vz) * 0.68;
      } else if (ball.z < -limitZ) {
        ball.z = -limitZ;
        ball.vz = Math.abs(ball.vz) * 0.68;
      }

      const inGoalMouth = Math.abs(ball.z) < PITCH.goalHalfWidth - BALL_RADIUS * 0.3;
      const limitX = PITCH.halfLength - BALL_RADIUS;
      if (!inGoalMouth) {
        if (ball.x > limitX) {
          ball.x = limitX;
          ball.vx = -Math.abs(ball.vx) * 0.68;
        } else if (ball.x < -limitX) {
          ball.x = -limitX;
          ball.vx = Math.abs(ball.vx) * 0.68;
        }
      } else if (Math.abs(ball.x) > PITCH.halfLength + PITCH.goalDepth - BALL_RADIUS) {
        ball.x = Math.sign(ball.x) * (PITCH.halfLength + PITCH.goalDepth - BALL_RADIUS);
        ball.vx *= -0.25;
      }

      tryPossession();
      checkGoal();
    }

    if (S.ballMesh) {
      S.ballMesh.position.set(ball.x, ball.y, ball.z);
      const speed = Math.hypot(ball.vx, ball.vz);
      if (S.ballSpin && speed > 0.5) {
        S.ballSpin.rotation.z -= speed * dt * 1.6;
        S.ballSpin.rotation.x += ball.vz * dt * 1.2;
      }
    }
  }

  // ------------------------------------------------------------------ Joueurs

  function movePlayer(player, targetX, targetZ, speed, dt) {
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz);
    if (gap < 0.06) return false;
    const step = Math.min(gap, speed * dt);
    player.x += (dx / gap) * step;
    player.z += (dz / gap) * step;
    player.heading = Math.atan2(dx, dz);
    return true;
  }

  function clampToPitch(player) {
    const margin = player.isKeeper ? 0.9 : 0.6;
    player.x = clamp(player.x, -PITCH.halfLength + margin, PITCH.halfLength - margin);
    player.z = clamp(player.z, -PITCH.halfWidth + margin, PITCH.halfWidth - margin);
  }

  function keeperTarget(player) {
    const goalX = ownGoalX(player.team);
    const attack = attackDir(player.team);
    const ball = S.ball;
    const threat = Math.abs(ball.x - goalX) < 11;
    const rush = !ball.owner && Math.hypot(ball.x - goalX, ball.z) < 4.6;
    let targetX = goalX + attack * (rush ? 2.6 : 0.7);
    let targetZ = clamp(ball.z * (threat ? 0.9 : 0.5), -PITCH.goalHalfWidth + 0.5, PITCH.goalHalfWidth - 0.5);
    if (ball.owner && ball.owner.team === player.team) {
      targetX = goalX + attack * 0.8;
      targetZ = clamp(ball.z * 0.35, -2.4, 2.4);
    }
    return { x: targetX, z: targetZ };
  }

  function aiShoot(player) {
    const goalX = opponentGoalX(player.team);
    const wide = Math.random() < 0.12;
    const targetZ = wide
      ? randomRange(-PITCH.goalHalfWidth - 1.4, PITCH.goalHalfWidth + 1.4)
      : randomRange(-PITCH.goalHalfWidth + 1.1, PITCH.goalHalfWidth - 1.1);
    const dx = goalX - player.x;
    const dz = targetZ - player.z;
    kickBall(player, dx, dz, randomRange(16, 21), 0.2);
    S.screenShake = Math.max(S.screenShake, 0.12);
  }

  function aiPass(player) {
    const mate = nearestTeammate(player, false);
    if (!mate) return;
    const lead = 0.55;
    const targetX = mate.x + Math.sin(mate.heading) * lead;
    const targetZ = mate.z + Math.cos(mate.heading) * lead;
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz);
    kickBall(player, dx, dz, clamp(9 + gap * 0.85, 10, 19), 0.1);
  }

  function updateKeeper(player, dt) {
    if (S.ball.owner === player) {
      player.aiTimer -= dt;
      const target = keeperTarget(player);
      movePlayer(player, target.x, target.z, player.speed * 0.5, dt);
      if (player.aiTimer <= 0) {
        const mate = nearestTeammate(player, false);
        if (mate) {
          const dx = mate.x - player.x;
          const dz = mate.z - player.z;
          const gap = Math.hypot(dx, dz) || 1;
          kickBall(player, dx / gap, dz / gap, clamp(16, 12, 22), 1.6);
        } else {
          kickBall(player, attackDir(player.team), randomRange(-0.5, 0.5), 20, 2);
        }
        player.aiTimer = 1.2;
      }
      return;
    }

    const target = keeperTarget(player);
    const gap = Math.hypot(target.x - player.x, target.z - player.z);
    const speed = gap > 3 ? player.speed * 1.15 : player.speed;
    movePlayer(player, target.x, target.z, speed, dt);

    const ball = S.ball;
    if (!ball.owner) {
      const gapToBall = Math.hypot(ball.x - player.x, ball.z - player.z);
      const goalSign = Math.sign(ownGoalX(player.team));
      const incoming = Math.abs(ball.vx) > 4 && Math.sign(ball.vx) === goalSign;
      if (gapToBall < 1.5 && incoming) {
        ball.vx *= -0.32;
        ball.vz = randomRange(-5.5, 5.5);
        ball.vy = 0.5;
        ball.lastTouch = player.team;
        player.kickCooldown = 0.4;
        S.screenShake = Math.max(S.screenShake, 0.2);
        showToast('ARRÊT DU GARDIEN', 1100);
      }
    }
  }

  function updateOutfield(player, dt, chaser) {
    const ball = S.ball;
    const attack = attackDir(player.team);
    const goalX = opponentGoalX(player.team);

    if (ball.owner === player) {
      const goalZ = randomRange(-1.6, 1.6);
      const dx = goalX - player.x;
      const dz = goalZ - player.z;
      const gap = Math.hypot(dx, dz) || 1;
      const speed = player.speed * (0.88 + player.stamina * 0.08);
      movePlayer(player, player.x + (dx / gap) * 6, player.z + (dz / gap) * 6, speed, dt);

      player.aiTimer -= dt;
      const inRange = Math.abs(goalX - player.x) < 12.5;
      if (inRange && (player.aiTimer <= 0 || Math.abs(goalX - player.x) < 9)) {
        const opponent = nearestOpponent(player, 1.6);
        if (opponent && Math.abs(goalX - player.x) > 6 && Math.random() < 0.5) {
          aiPass(player);
        } else {
          aiShoot(player);
        }
        player.aiTimer = randomRange(1.1, 2.2);
      } else if (player.aiTimer <= 0) {
        if (Math.random() < 0.22) aiPass(player);
        player.aiTimer = randomRange(0.8, 1.6);
      }
      return;
    }

    if (chaser && !ball.owner) {
      const lead = 0.32;
      const targetX = ball.x + ball.vx * lead;
      const targetZ = ball.z + ball.vz * lead;
      movePlayer(player, targetX, targetZ, player.speed * 1.06, dt);
      return;
    }

    if (ball.owner && ball.owner.team === player.team) {
      const supporterX = player.homeX + ball.x * 0.24 + attack * 2.2;
      const supporterZ = player.homeZ + ball.z * 0.2;
      movePlayer(player, clamp(supporterX, -15, 15), clamp(supporterZ, -10.5, 10.5), player.speed * 0.92, dt);
      return;
    }

    if (ball.owner && ball.owner.team !== player.team) {
      if (chaser) {
        movePlayer(player, ball.owner.x, ball.owner.z, player.speed, dt);
      } else {
        const backX = player.homeX - attack * 2.4;
        const backZ = player.homeZ + (ball.z - player.homeZ) * 0.22;
        movePlayer(player, clamp(backX, -15.5, 15.5), clamp(backZ, -10.5, 10.5), player.speed * 0.9, dt);
      }
      return;
    }

    const formationX = player.homeX + ball.x * 0.34;
    const formationZ = player.homeZ + ball.z * 0.26;
    const targetX = clamp(formationX, -15.5, 15.5);
    const targetZ = clamp(formationZ, -10.5, 10.5);
    movePlayer(player, targetX, targetZ, player.speed * 0.9, dt);
  }

  function pickChaser(team) {
    let best = null;
    let bestGap = Infinity;
    const ball = S.ball;
    S.players.forEach((player) => {
      if (player.team !== team || player.isKeeper) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      if (gap < bestGap) {
        bestGap = gap;
        best = player;
      }
    });
    return best;
  }

  function updateControlledPlayer() {
    const ball = S.ball;
    if (ball.owner && ball.owner.team === 0 && !ball.owner.isKeeper) {
      S.controlled = ball.owner;
      return;
    }
    let best = null;
    let bestGap = Infinity;
    S.players.forEach((player) => {
      if (player.team !== 0 || player.isKeeper) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      if (gap < bestGap) {
        bestGap = gap;
        best = player;
      }
    });
    if (best) S.controlled = best;
  }

  function userMove(dt) {
    const player = S.controlled;
    if (!player) return;
    let forward = input.x;
    let strafe = input.z;
    if (Math.abs(forward) < 0.02 && Math.abs(strafe) < 0.02) {
      const up = keys.KeyW || keys.ArrowUp;
      const down = keys.KeyS || keys.ArrowDown;
      const left = keys.KeyA || keys.ArrowLeft;
      const right = keys.KeyD || keys.ArrowRight;
      forward = (up ? 1 : 0) - (down ? 1 : 0);
      strafe = (right ? 1 : 0) - (left ? 1 : 0);
      const length = Math.hypot(forward, strafe);
      if (length > 1) {
        forward /= length;
        strafe /= length;
      }
    }
    const magnitude = Math.hypot(forward, strafe);
    if (magnitude < 0.05) {
      player.stamina = Math.min(1, player.stamina + dt * 0.22);
      return;
    }
    const sprinting = input.sprint || keys.ShiftLeft || keys.ShiftRight;
    const wantsSprint = sprinting && player.stamina > 0.08;
    const speed = player.speed * (wantsSprint ? 1.42 : 1) * (0.92 + player.stamina * 0.08);
    const dirX = forward * S.side;
    const dirZ = strafe * S.side;
    const length = Math.hypot(dirX, dirZ) || 1;
    player.x += (dirX / length) * speed * dt;
    player.z += (dirZ / length) * speed * dt;
    player.heading = Math.atan2(dirX, dirZ);
    if (wantsSprint) {
      player.stamina = Math.max(0, player.stamina - dt * 0.33);
    } else {
      player.stamina = Math.min(1, player.stamina + dt * 0.16);
    }
  }

  function separatePlayers() {
    for (let i = 0; i < S.players.length; i += 1) {
      for (let j = i + 1; j < S.players.length; j += 1) {
        const a = S.players[i];
        const b = S.players[j];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const gap = Math.hypot(dx, dz);
        const minGap = PLAYER_RADIUS * 1.7;
        if (gap > 0.0001 && gap < minGap) {
          const push = (minGap - gap) * 0.5;
          a.x -= (dx / gap) * push;
          a.z -= (dz / gap) * push;
          b.x += (dx / gap) * push;
          b.z += (dz / gap) * push;
        }
      }
    }
  }

  function updatePlayers(dt) {
    updateControlledPlayer();
    userMove(dt);

    const chaserHome = pickChaser(0);
    const chaserAway = pickChaser(1);

    S.players.forEach((player) => {
      player.kickCooldown = Math.max(0, player.kickCooldown - dt);

      if (player === S.controlled && player.team === 0) {
        // Le joueur contrôlé est déjà déplacé par le joystick.
      } else if (player.isKeeper) {
        updateKeeper(player, dt);
      } else {
        const chaser = player.team === 0 ? chaserHome : chaserAway;
        updateOutfield(player, dt, player === chaser);
      }

      clampToPitch(player);
    });

    separatePlayers();

    S.players.forEach((player) => {
      if (!player.mesh) return;
      const moved = Math.hypot(player.mesh.position.x - player.x, player.mesh.position.z - player.z);
      player.mesh.position.x = damp(player.mesh.position.x, player.x, 18, dt);
      player.mesh.position.z = damp(player.mesh.position.z, player.z, 18, dt);
      player.mesh.rotation.y = damp(player.mesh.rotation.y, player.heading, 14, dt);
      const bob = moved > 0.02 ? Math.abs(Math.sin(S.elapsed * 11 + player.index)) * 0.05 : 0;
      player.mesh.position.y = damp(player.mesh.position.y, bob, 12, dt);
    });

    if (S.controlRing) {
      const target = S.controlled;
      S.controlRing.visible = !!target && S.state === 'play';
      if (target) {
        S.controlRing.position.set(target.x, 0.03, target.z);
      }
    }
  }

  // ------------------------------------------------------------------ Actions

  function userShoot() {
    if (S.state !== 'play') return;
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    const goalX = opponentGoalX(0);
    const targetZ = clamp(input.z * S.side * 2.4 + randomRange(-0.7, 0.7), -PITCH.goalHalfWidth + 0.5, PITCH.goalHalfWidth - 0.5);
    const dx = goalX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    const power = clamp(17 + gap * 0.55, 18, 27);
    kickBall(player, dx / gap, dz / gap, power, 0.4);
    S.screenShake = Math.max(S.screenShake, 0.2);
    showToast('TIR', 700);
  }

  function userPass() {
    if (S.state !== 'play') return;
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    const mate = nearestTeammate(player, true) || nearestTeammate(player, false);
    if (!mate) {
      showToast('AUCUN PARTENAIRE', 900);
      return;
    }
    const dx = mate.x - player.x;
    const dz = mate.z - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    kickBall(player, dx / gap, dz / gap, clamp(9 + gap * 0.9, 10, 21), 0.15);
    showToast('PASSE', 700);
  }
  // ------------------------------------------------------------------ Caméra

  function updateCamera(dt) {
    if (!S.camera || !S.ball) return;
    const ball = S.ball;
    const side = S.side;
    let targetX;
    let targetY;
    let targetZ;
    let lookX;
    let lookY;
    let lookZ;

    if (S.state === 'menu') {
      const angle = S.elapsed * 0.12;
      targetX = Math.cos(angle) * 21;
      targetY = 13.5;
      targetZ = Math.sin(angle) * 21;
      lookX = 0;
      lookY = 0.6;
      lookZ = 0;
    } else {
      targetX = clamp(ball.x - side * 13.4, -25, 25);
      targetY = S.state === 'goal' ? 15.5 : 14.2;
      targetZ = clamp(ball.z * 0.4, -8.5, 8.5);
      lookX = clamp(ball.x + side * 7.5, -19, 19);
      lookY = 0.55;
      lookZ = clamp(ball.z * 0.55, -7, 7);
    }

    S.camera.position.x = damp(S.camera.position.x, targetX, 3.4, dt);
    S.camera.position.y = damp(S.camera.position.y, targetY, 3.2, dt);
    S.camera.position.z = damp(S.camera.position.z, targetZ, 3.4, dt);

    S.lookTarget.x = damp(S.lookTarget.x, lookX, 5.2, dt);
    S.lookTarget.y = damp(S.lookTarget.y, lookY, 4, dt);
    S.lookTarget.z = damp(S.lookTarget.z, lookZ, 5.2, dt);

    const shake = S.screenShake;
    S.camera.position.x += (Math.random() - 0.5) * shake * 0.5;
    S.camera.position.y += (Math.random() - 0.5) * shake * 0.35;
    S.camera.lookAt(S.lookTarget);
  }

  // ------------------------------------------------------------------ HUD

  function updateHud() {
    if (el.scoreHome) el.scoreHome.textContent = String(S.score[0]);
    if (el.scoreAway) el.scoreAway.textContent = String(S.score[1]);
    if (el.halfLabel) {
      el.halfLabel.textContent = S.half === 1 ? '1RE MI-TEMPS' : '2E MI-TEMPS';
    }
    if (el.clock) el.clock.textContent = formatClock(S.timeLeft);
  }

  // ------------------------------------------------------------------ Boucle

  function updateMatch(dt) {
    S.elapsed += dt;
    if (S.screenShake > 0) {
      S.screenShake = Math.max(0, S.screenShake - dt * 1.7);
    }

    if (S.state === 'play') {
      S.timeLeft -= dt;
      if (S.timeLeft <= 0) {
        S.timeLeft = 0;
        updateHud();
        endHalf();
        updateCamera(dt);
        return;
      }
      updatePlayers(dt);
      updateBall(dt);
      updateHud();
    } else if (S.state === 'kickoff') {
      S.kickoffTimer -= dt;
      if (S.kickoffTimer <= 0) {
        S.state = 'play';
        if (!S.controlled) {
          const chaser = pickChaser(0);
          if (chaser) S.controlled = chaser;
        }
      }
    } else if (S.state === 'goal') {
      S.goalTimer -= dt;
      if (S.goalTimer <= 0) {
        afterGoal();
      }
    } else if (S.state === 'halftime') {
      S.goalTimer -= dt;
      if (S.goalTimer <= 0) {
        beginSecondHalf();
      }
    }

    updateCamera(dt);
  }

  function trackQuality(dt) {
    if (!S.renderer) return;
    S.qualityCooldown = Math.max(0, S.qualityCooldown - dt);
    if (dt <= 0) return;
    S.fpsSamples.push(1 / dt);
    if (S.fpsSamples.length > 120) S.fpsSamples.shift();
    if (S.fpsSamples.length < 60 || S.qualityCooldown > 0) return;
    const average = S.fpsSamples.reduce((sum, value) => sum + value, 0) / S.fpsSamples.length;
    if (average < 42 && S.pixelRatio > 1) {
      S.pixelRatio = 1;
      S.renderer.setPixelRatio(1);
      S.qualityCooldown = 5;
      S.fpsSamples.length = 0;
    }
  }

  function frame(now) {
    window.requestAnimationFrame(frame);
    if (!S.lastFrame) S.lastFrame = now;
    const dt = Math.min(0.05, Math.max(0.001, (now - S.lastFrame) / 1000));
    S.lastFrame = now;
    updateMatch(dt);
    trackQuality(dt);
    if (S.renderer && S.scene && S.camera) {
      S.renderer.render(S.scene, S.camera);
    }
  }

  // ------------------------------------------------------------------ Entrées

  function setStickVisual(dx, dy) {
    if (!el.knob) return;
    el.knob.style.transform = 'translate(' + dx.toFixed(1) + 'px, ' + dy.toFixed(1) + 'px)';
  }

  function updateStick(clientX, clientY) {
    const dx = clientX - input.stickCenterX;
    const dy = clientY - input.stickCenterY;
    const length = Math.hypot(dx, dy);
    const radius = input.stickRadius || 1;
    const clamped = Math.min(length, radius);
    const nx = length > 0 ? dx / length : 0;
    const ny = length > 0 ? dy / length : 0;
    input.z = (nx * clamped) / radius;
    input.x = (-ny * clamped) / radius;
    setStickVisual(nx * clamped * 0.62, ny * clamped * 0.62);
  }

  function resetStick() {
    input.stickId = null;
    input.x = 0;
    input.z = 0;
    setStickVisual(0, 0);
  }

  function bindInput() {
    if (el.stick) {
      el.stick.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        const rect = el.stick.getBoundingClientRect();
        input.stickId = event.pointerId;
        input.stickCenterX = rect.left + rect.width / 2;
        input.stickCenterY = rect.top + rect.height / 2;
        input.stickRadius = Math.max(18, rect.width / 2 - 12);
        try {
          el.stick.setPointerCapture(event.pointerId);
        } catch (_) {
          // Certaines WebView ne gèrent pas la capture : les événements globaux suffisent.
        }
        updateStick(event.clientX, event.clientY);
      });

      el.stick.addEventListener('pointermove', (event) => {
        if (input.stickId !== event.pointerId) return;
        event.preventDefault();
        updateStick(event.clientX, event.clientY);
      });

      ['pointerup', 'pointercancel', 'pointerleave'].forEach((name) => {
        el.stick.addEventListener(name, (event) => {
          if (input.stickId !== event.pointerId) return;
          resetStick();
        });
      });
    }

    const bindPress = (element, action) => {
      if (!element) return;
      element.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        action();
      });
      element.addEventListener('contextmenu', (event) => event.preventDefault());
    };

    bindPress(el.btnShoot, userShoot);
    bindPress(el.btnPass, userPass);

    if (el.btnSprint) {
      const start = (event) => {
        event.preventDefault();
        input.sprint = true;
      };
      const stop = (event) => {
        if (event) event.preventDefault();
        input.sprint = false;
      };
      el.btnSprint.addEventListener('pointerdown', start);
      ['pointerup', 'pointercancel', 'pointerleave'].forEach((name) => {
        el.btnSprint.addEventListener(name, stop);
      });
    }

    const exit = (event) => {
      if (event) event.preventDefault();
      exitGame();
    };
    if (el.btnExit) el.btnExit.addEventListener('click', exit);
    if (el.btnEndExit) el.btnEndExit.addEventListener('click', exit);

    if (el.btnStart) {
      el.btnStart.addEventListener('click', (event) => {
        event.preventDefault();
        startMatch();
      });
    }
    if (el.btnReplay) {
      el.btnReplay.addEventListener('click', (event) => {
        event.preventDefault();
        startMatch();
      });
    }

    if (el.btnPenalties && window.WLHost && typeof window.WLHost.postMessage === 'function') {
      setHidden(el.btnPenalties, false);
      el.btnPenalties.addEventListener('click', (event) => {
        event.preventDefault();
        postToHost({ type: 'penalties' });
      });
    }

    window.addEventListener('keydown', (event) => {
      keys[event.code] = true;
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.code)) {
        event.preventDefault();
      }
      if (event.repeat) return;
      if (event.code === 'Space') userShoot();
      if (event.code === 'KeyE' || event.code === 'KeyF') userPass();
      if (event.code === 'Escape') exitGame();
      if (event.code === 'Enter' && (S.state === 'menu' || S.state === 'ended')) startMatch();
    });

    window.addEventListener('keyup', (event) => {
      keys[event.code] = false;
    });

    window.addEventListener('blur', () => {
      Object.keys(keys).forEach((key) => {
        keys[key] = false;
      });
      input.sprint = false;
      resetStick();
    });
  }

  function bindViewport() {
    const resize = () => {
      if (!S.renderer || !S.camera) return;
      S.camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
      S.camera.updateProjectionMatrix();
      S.renderer.setSize(window.innerWidth, window.innerHeight, false);
    };
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', () => setTimeout(resize, 240));
    document.addEventListener('visibilitychange', () => {
      S.lastFrame = performance.now();
      if (document.hidden) {
        resetStick();
        input.sprint = false;
      }
    });
    document.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  // ------------------------------------------------------------------ Démarrage

  function boot() {
    try {
      initThree();
      addLights();
      buildPitch();
      buildStadium();
      createTeams();
      buildBall();
      bindInput();
      bindViewport();
      updateHud();
      updateCamera(1);

      window.WL = {
        start: function (options) {
          if (options && options.autoStart) startMatch();
        },
      };
      window.WLFootball = {
        start: startMatch,
        shoot: userShoot,
        pass: userPass,
        getState: function () {
          return S.state;
        },
      };

      S.lastFrame = performance.now();
      window.requestAnimationFrame(frame);
    } catch (error) {
      console.error('[football] démarrage impossible', error);
      const panel = el.startOverlay ? el.startOverlay.querySelector('.panel') : null;
      if (panel) {
        panel.innerHTML =
          '<div class="brand">WINNERLIFE <span>FOOTBALL</span></div>' +
          '<h1>3D INDISPONIBLE</h1>' +
          '<p>Ce téléphone ne peut pas afficher le match 3D. Active l’accélération ' +
          'matérielle ou utilise le défi tirs au but.</p>' +
          '<p style="font-size:11px;opacity:.6">' +
          String(error && error.message ? error.message : error) +
          '</p>' +
          '<button id="btnFailExit" class="btn ghost">QUITTER</button>';
        const failExit = $('btnFailExit');
        if (failExit) failExit.addEventListener('click', exitGame);
      }
    }
  }

  boot();
})();
