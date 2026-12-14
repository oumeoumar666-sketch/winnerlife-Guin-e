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

  // Le niveau ne change que l'IA adverse, jamais les capacités du joueur.
  const DIFFICULTIES = [
    {
      id: 'easy',
      label: 'FACILE',
      aiSpeed: 0.9,
      shotWide: 0.42,
      shotSpread: 2.7,
      shootRange: 8.2,
      decision: 1.4,
      tackleRate: 1.2,
      keeper: 0.84,
      passLead: 0.4,
    },
    {
      id: 'normal',
      label: 'NORMAL',
      aiSpeed: 1,
      shotWide: 0.3,
      shotSpread: 2.2,
      shootRange: 9.5,
      decision: 1,
      tackleRate: 2.1,
      keeper: 1,
      passLead: 0.55,
    },
    {
      id: 'hard',
      label: 'DIFFICILE',
      aiSpeed: 1.07,
      shotWide: 0.18,
      shotSpread: 1.8,
      shootRange: 10.6,
      decision: 0.76,
      tackleRate: 3,
      keeper: 1.16,
      passLead: 0.7,
    },
  ];

  const CHARGE_SECONDS = 0.9;
  const PASS_HOLD_SECONDS = 0.26;
  const SETPIECE_SECONDS = 1.05;
  const FREEKICK_SECONDS = 1.35;
  const MAX_SUBS = 3;

  // Endurance : le sprint vide la jauge, la marche et l'arrêt la rechargent.
  const STAMINA = {
    sprintDrain: 0.07,
    runDrain: 0.005,
    recover: 0.045,
    idleRecover: 0.085,
    minSprint: 0.12,
    speedFloor: 0.8,
  };

  // Formations disponibles (5 joueurs : gardien + 4 joueurs de champ).
  const FORMATIONS = {
    '2-1-1': [
      { role: 'keeper', x: -16.4, z: 0 },
      { role: 'defender', x: -10.2, z: -5.6 },
      { role: 'defender', x: -10.2, z: 5.6 },
      { role: 'midfielder', x: -3.4, z: -2.6 },
      { role: 'forward', x: 3.8, z: 2.4 },
    ],
    '1-2-1': [
      { role: 'keeper', x: -16.4, z: 0 },
      { role: 'defender', x: -11.2, z: 0 },
      { role: 'midfielder', x: -4.6, z: -5.4 },
      { role: 'midfielder', x: -4.6, z: 5.4 },
      { role: 'forward', x: 3.8, z: 0 },
    ],
    '3-1': [
      { role: 'keeper', x: -16.4, z: 0 },
      { role: 'defender', x: -11.4, z: -6.2 },
      { role: 'defender', x: -12.4, z: 0 },
      { role: 'defender', x: -11.4, z: 6.2 },
      { role: 'forward', x: 2.8, z: 0 },
    ],
  };

  const ROSTERS = [
    {
      keeper: ['M. CAMARA'],
      defender: ['I. DIALLO', 'S. BAH', 'O. KANTÉ'],
      midfielder: ['A. SOW', 'M. CISSÉ'],
      forward: ['K. TOURÉ'],
    },
    {
      keeper: ['L. MENDY'],
      defender: ['D. KEITA', 'O. BARRY', 'T. CONDÉ'],
      midfielder: ['J. SYLLA', 'R. FOFANA'],
      forward: ['B. DRAMÉ'],
    },
  ];

  const BENCH_ROSTERS = [
    [
      { role: 'defender', name: 'F. CONTE', number: 12 },
      { role: 'midfielder', name: 'Y. BANGOURA', number: 14 },
      { role: 'forward', name: 'B. SANGARÉ', number: 19 },
    ],
    [
      { role: 'defender', name: 'R. DIALLO', number: 12 },
      { role: 'midfielder', name: 'M. FOFANA', number: 14 },
      { role: 'forward', name: 'C. KOUYATÉ', number: 19 },
    ],
  ];

  const ROLE_NUMBERS = {
    keeper: [1],
    defender: [2, 3, 5],
    midfielder: [4, 8],
    forward: [9],
  };

  const ROLE_SHORT = {
    keeper: 'GB',
    defender: 'DEF',
    midfielder: 'MIL',
    forward: 'ATT',
  };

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
    paused: false,
    difficulty: 1,
    muted: false,
    switchLock: 0,
    formation: '2-1-1',
    subs: [0, 0],
    bench: [[], []],
    sentOff: [],
    stats: {
      fouls: [0, 0],
      yellows: [0, 0],
      reds: [0, 0],
    },
    foulCooldown: 0,
    setpiece: null,
    setpieceTimer: 0,
    charge: {
      active: false,
      kind: null,
      value: 0,
    },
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
    btnPause: $('btnPause'),
    btnSound: $('btnSound'),
    btnTackle: $('btnTackle'),
    btnSwitch: $('btnSwitch'),
    powerWrap: $('powerWrap'),
    powerFill: $('powerFill'),
    staminaWrap: $('staminaWrap'),
    staminaFill: $('staminaFill'),
    difficulty: $('difficulty'),
    formation: $('formation'),
    finePrint: $('finePrint'),
    startOverlay: $('startOverlay'),
    btnStart: $('btnStart'),
    btnPenalties: $('btnPenalties'),
    endOverlay: $('endOverlay'),
    endBrand: $('endBrand'),
    endTitle: $('endTitle'),
    endScore: $('endScore'),
    endText: $('endText'),
    endStats: $('endStats'),
    btnReplay: $('btnReplay'),
    btnEndExit: $('btnEndExit'),
    pauseOverlay: $('pauseOverlay'),
    pauseInfo: $('pauseInfo'),
    pauseStats: $('pauseStats'),
    btnResume: $('btnResume'),
    btnPauseExit: $('btnPauseExit'),
    btnMutePause: $('btnMutePause'),
    benchList: $('benchList'),
    subsLeft: $('subsLeft'),
    subsNote: $('subsNote'),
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
    shootPointerId: null,
    passPointerId: null,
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

  // ------------------------------------------------------------------ Réglages

  function difficulty() {
    return DIFFICULTIES[S.difficulty] || DIFFICULTIES[1];
  }

  function readPreferences() {
    try {
      if (window.localStorage) {
        S.muted = window.localStorage.getItem('wl_football_muted') === '1';
        const saved = parseInt(
          window.localStorage.getItem('wl_football_diff') || '',
          10,
        );
        if (
          Number.isInteger(saved) &&
          saved >= 0 &&
          saved < DIFFICULTIES.length
        ) {
          S.difficulty = saved;
        }
        const formation = window.localStorage.getItem('wl_football_formation');
        if (formation && FORMATIONS[formation]) {
          S.formation = formation;
        }
      }
    } catch (_) {
      // Stockage indisponible : on garde les valeurs par défaut.
    }
  }

  function savePreference(key, value) {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(key, String(value));
      }
    } catch (_) {
      // La WebView peut bloquer le stockage local.
    }
  }

  function syncSoundUi() {
    if (el.btnSound) {
      el.btnSound.textContent = '♪';
      el.btnSound.classList.toggle('muted', S.muted);
      el.btnSound.setAttribute(
        'aria-label',
        S.muted ? 'Activer le son' : 'Couper le son',
      );
    }
    if (el.btnMutePause) {
      el.btnMutePause.textContent = S.muted ? 'SON : COUPÉ' : 'SON : ACTIVÉ';
    }
  }

  function syncDifficultyUi() {
    if (el.difficulty) {
      const buttons = el.difficulty.querySelectorAll('.diff-btn');
      Array.prototype.forEach.call(buttons, (button, index) => {
        button.classList.toggle('active', index === S.difficulty);
        button.setAttribute(
          'aria-pressed',
          index === S.difficulty ? 'true' : 'false',
        );
      });
    }
    if (el.finePrint) {
      el.finePrint.textContent =
        '3 minutes • 2 mi-temps • IA ' +
        difficulty().label +
        ' • ' +
        S.formation;
    }
  }

  function setDifficulty(index) {
    const next = Math.round(Number(index));
    if (
      !Number.isInteger(next) ||
      next < 0 ||
      next >= DIFFICULTIES.length
    ) {
      return;
    }
    S.difficulty = next;
    savePreference('wl_football_diff', S.difficulty);
    syncDifficultyUi();
    Sound.ui();
  }

  function syncFormationUi() {
    if (!el.formation) return;
    const buttons = el.formation.querySelectorAll('.form-btn');
    Array.prototype.forEach.call(buttons, (button) => {
      const active = button.getAttribute('data-formation') === S.formation;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    syncDifficultyUi();
  }

  function setFormation(id) {
    if (!FORMATIONS[id]) return;
    if (S.state !== 'menu' && S.state !== 'ended') return;
    S.formation = id;
    savePreference('wl_football_formation', id);
    syncFormationUi();
    Sound.ui();
  }

  // ------------------------------------------------------------------ Audio

  const Sound = (function () {
    let context = null;
    let master = null;
    let noiseBuffer = null;
    let ambience = null;

    function ensure() {
      if (S.muted) return null;
      try {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return null;
        if (!context) {
          context = new Ctor();
          master = context.createGain();
          master.gain.value = 0.5;
          master.connect(context.destination);
        }
        if (
          context.state === 'suspended' &&
          typeof context.resume === 'function'
        ) {
          context.resume();
        }
        return context;
      } catch (_) {
        context = null;
        master = null;
        return null;
      }
    }

    function noise() {
      if (!context) return null;
      if (!noiseBuffer) {
        const length = Math.floor(context.sampleRate * 1.2);
        noiseBuffer = context.createBuffer(1, length, context.sampleRate);
        const data = noiseBuffer.getChannelData(0);
        for (let i = 0; i < length; i += 1) {
          data[i] = Math.random() * 2 - 1;
        }
      }
      return noiseBuffer;
    }

    function tone(freq, duration, options) {
      const ctx = ensure();
      if (!ctx) return;
      const opts = options || {};
      const now = ctx.currentTime + (opts.delay || 0);
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = opts.type || 'sine';
      oscillator.frequency.setValueAtTime(Math.max(30, freq), now);
      if (opts.slideTo) {
        oscillator.frequency.exponentialRampToValueAtTime(
          Math.max(30, opts.slideTo),
          now + duration,
        );
      }
      const level = Math.max(0.0001, opts.gain || 0.06);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(
        level,
        now + Math.min(0.02, duration * 0.25),
      );
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      oscillator.connect(gain);
      gain.connect(master);
      oscillator.start(now);
      oscillator.stop(now + duration + 0.02);
    }

    function noiseBurst(duration, frequency, level, filterType) {
      const ctx = ensure();
      const buffer = noise();
      if (!ctx || !buffer) return;
      const now = ctx.currentTime;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = filterType || 'bandpass';
      filter.frequency.value = frequency;
      filter.Q.value = 0.9;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(
        Math.max(0.0001, level),
        now + 0.025,
      );
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      source.connect(filter);
      filter.connect(gain);
      gain.connect(master);
      source.start(now);
      source.stop(now + duration + 0.03);
    }

    function whistle(long) {
      if (S.muted) return;
      const duration = long ? 0.8 : 0.3;
      tone(2450, duration, { type: 'triangle', gain: 0.05 });
      tone(3050, duration * 0.9, {
        type: 'sine',
        gain: 0.034,
        delay: 0.01,
      });
      noiseBurst(duration * 0.8, 2600, 0.022, 'bandpass');
    }

    function kick(power, volume) {
      if (S.muted) return;
      const level = volume === undefined ? 1 : volume;
      const force = Math.max(0, Math.min(1, power || 0));
      tone(150, 0.11, {
        type: 'sine',
        slideTo: 52,
        gain: (0.24 + force * 0.12) * level,
      });
      noiseBurst(0.06, 1500, (0.06 + force * 0.05) * level, 'bandpass');
    }

    function pass() {
      if (S.muted) return;
      tone(115, 0.07, { type: 'sine', slideTo: 60, gain: 0.1 });
    }

    function goal() {
      if (S.muted) return;
      [523.25, 659.25, 783.99, 1046.5].forEach((freq, index) => {
        tone(freq, 0.42, {
          type: 'triangle',
          gain: 0.085,
          delay: index * 0.1,
        });
      });
      noiseBurst(1.7, 780, 0.11, 'lowpass');
    }

    function post() {
      if (S.muted) return;
      tone(880, 0.28, { type: 'square', gain: 0.06 });
      tone(1320, 0.24, { type: 'sine', gain: 0.045 });
    }

    function save() {
      if (S.muted) return;
      tone(180, 0.16, { type: 'sine', slideTo: 70, gain: 0.15 });
      noiseBurst(0.5, 480, 0.04, 'lowpass');
    }

    function tackle() {
      if (S.muted) return;
      noiseBurst(0.09, 620, 0.08, 'lowpass');
    }

    function card() {
      if (S.muted) return;
      tone(1180, 0.16, { type: 'square', gain: 0.045 });
      tone(920, 0.2, { type: 'square', gain: 0.04, delay: 0.17 });
    }

    function ui() {
      if (S.muted) return;
      tone(720, 0.045, { type: 'sine', gain: 0.03 });
    }

    function startAmbience() {
      const ctx = ensure();
      if (!ctx || S.muted || ambience) return;
      const buffer = noise();
      if (!buffer) return;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 520;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(
        0.032,
        ctx.currentTime + 0.9,
      );
      source.connect(filter);
      filter.connect(gain);
      gain.connect(master);
      source.start();
      ambience = { source: source, gain: gain };
    }

    function stopAmbience() {
      if (!ambience || !context) return;
      const current = ambience;
      ambience = null;
      try {
        const now = context.currentTime;
        current.gain.gain.cancelScheduledValues(now);
        current.gain.gain.setValueAtTime(
          Math.max(0.0001, current.gain.gain.value),
          now,
        );
        current.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
        current.source.stop(now + 0.3);
      } catch (_) {
        try {
          current.source.stop();
        } catch (_) {
          // Source déjà arrêtée.
        }
      }
    }

    return {
      unlock: ensure,
      whistle: whistle,
      kick: kick,
      pass: pass,
      goal: goal,
      post: post,
      save: save,
      tackle: tackle,
      card: card,
      ui: ui,
      startAmbience: startAmbience,
      stopAmbience: stopAmbience,
    };
  })();

  function setMuted(muted) {
    S.muted = !!muted;
    savePreference('wl_football_muted', S.muted ? '1' : '0');
    syncSoundUi();
    if (S.muted) {
      Sound.stopAmbience();
    } else if (S.state === 'play' && !S.paused) {
      Sound.startAmbience();
    }
    Sound.ui();
  }

  function toggleMute() {
    setMuted(!S.muted);
  }

  function haptic(style) {
    const sent = postToHost({ type: 'haptic', style: style || 'light' });
    if (sent) return;
    try {
      if (window.navigator && typeof window.navigator.vibrate === 'function') {
        window.navigator.vibrate(style === 'heavy' ? 70 : 22);
      }
    } catch (_) {
      // Pas de retour haptique disponible.
    }
  }

  // ------------------------------------------------------------------ Pause

  function clearInputs() {
    Object.keys(keys).forEach((key) => {
      keys[key] = false;
    });
    input.sprint = false;
    resetStick();
    cancelCharge();
  }

  function updatePauseInfo() {
    if (el.pauseInfo) {
      el.pauseInfo.textContent =
        TEAMS[0].name +
        '  ' +
        S.score[0] +
        ' — ' +
        S.score[1] +
        '  ' +
        TEAMS[1].name +
        ' · ' +
        difficulty().label +
        ' · ' +
        S.formation;
    }
    if (el.pauseStats) {
      el.pauseStats.textContent =
        'FAUTES ' +
        S.stats.fouls[0] +
        ' — ' +
        S.stats.fouls[1] +
        ' · JAUNES ' +
        S.stats.yellows[0] +
        ' — ' +
        S.stats.yellows[1] +
        ' · ROUGES ' +
        S.stats.reds[0] +
        ' — ' +
        S.stats.reds[1];
    }
    refreshBenchUi();
  }

  function pickBenchCandidate(incoming) {
    const field = S.players.filter(
      (player) => player.team === 0 && !player.isKeeper,
    );
    if (!field.length) return null;
    const sameRole = field.filter((player) => player.role === incoming.role);
    const pool = sameRole.length ? sameRole : field;
    return pool.slice().sort((a, b) => a.stamina - b.stamina)[0] || null;
  }

  function refreshBenchUi() {
    if (el.subsLeft) {
      el.subsLeft.textContent = S.subs[0] + ' / ' + MAX_SUBS;
    }
    if (!el.benchList) return;
    const bench = S.bench[0] || [];
    let html = '';
    bench.forEach((entry, index) => {
      const canSub = !entry.used && S.subs[0] < MAX_SUBS;
      const candidate = canSub ? pickBenchCandidate(entry) : null;
      const disabled = !canSub || !candidate;
      const role = ROLE_SHORT[entry.role] || entry.role;
      let target;
      if (entry.used) {
        target = 'DÉJÀ ENTRÉ';
      } else if (!candidate) {
        target = 'INDISPONIBLE';
      } else {
        target =
          '→ ' +
          candidate.name +
          ' (' +
          Math.round(candidate.stamina * 100) +
          '%)';
      }
      html +=
        '<button type="button" class="bench-btn' +
        (disabled ? ' disabled' : '') +
        '" data-bench="' +
        index +
        '"' +
        (disabled ? ' disabled' : '') +
        '><b>' +
        entry.name +
        '</b><span>' +
        role +
        ' · ' +
        target +
        '</span></button>';
    });
    el.benchList.innerHTML = html;
    if (el.subsNote) {
      el.subsNote.textContent =
        S.subs[0] >= MAX_SUBS
          ? 'Les 3 remplacements ont été utilisés.'
          : 'Choisis un remplaçant : le joueur le plus fatigué du même poste sort.';
    }
  }

  function substituteFieldPlayer(outgoing, incoming) {
    const previous = {
      name: outgoing.name,
      number: outgoing.number,
      stamina: outgoing.stamina,
      yellow: outgoing.yellow,
    };
    outgoing.name = incoming.name;
    outgoing.number = incoming.number;
    outgoing.stamina = 1;
    outgoing.yellow = 0;
    outgoing.kickCooldown = 0;
    outgoing.tackleCooldown = 0;
    outgoing.lungeTimer = 0;
    outgoing.aiTimer = 1;
    incoming.used = true;
    incoming.outName = previous.name;
    return previous;
  }

  function autoSubstitutes(team) {
    while (S.subs[team] < MAX_SUBS) {
      const bench = (S.bench[team] || []).filter((entry) => !entry.used);
      if (!bench.length) break;
      const tired = S.players
        .filter(
          (player) =>
            player.team === team && !player.isKeeper && player.stamina < 0.5,
        )
        .sort((a, b) => a.stamina - b.stamina)[0];
      if (!tired) break;
      const incoming =
        bench.find((entry) => entry.role === tired.role) || bench[0];
      substituteFieldPlayer(tired, incoming);
      S.subs[team] += 1;
    }
  }

  function userSubstitute(index) {
    if (!S.paused) return false;
    if (
      !['play', 'kickoff', 'goal', 'halftime', 'setpiece'].includes(S.state)
    ) {
      return false;
    }
    const incoming = S.bench[0] && S.bench[0][index];
    if (!incoming || incoming.used) return false;
    if (S.subs[0] >= MAX_SUBS) return false;
    const outgoing = pickBenchCandidate(incoming);
    if (!outgoing) return false;
    const previous = substituteFieldPlayer(outgoing, incoming);
    S.subs[0] += 1;
    updatePauseInfo();
    if (el.subsNote) {
      el.subsNote.textContent =
        incoming.name + ' entre à la place de ' + previous.name + '.';
    }
    Sound.ui();
    haptic('light');
    return true;
  }

  function pauseGame() {
    if (S.paused) return;
    if (
      ['menu', 'ended'].includes(S.state) ||
      !['play', 'kickoff', 'goal', 'halftime', 'setpiece'].includes(S.state)
    ) {
      return;
    }
    S.paused = true;
    clearInputs();
    updatePauseInfo();
    setHidden(el.powerWrap, true);
    setHidden(el.pauseOverlay, false);
    Sound.stopAmbience();
    Sound.ui();
    haptic('light');
  }

  function resumeGame() {
    if (!S.paused) return;
    S.paused = false;
    S.lastFrame = performance.now();
    setHidden(el.pauseOverlay, true);
    if (S.state === 'play') Sound.startAmbience();
    Sound.ui();
  }

  function togglePause() {
    if (S.paused) {
      resumeGame();
    } else {
      pauseGame();
    }
  }

  /** Retour Android : true si le jeu a consommé l'événement. */
  function handleBack() {
    if (S.state === 'menu' || S.state === 'ended') return false;
    if (S.paused) {
      resumeGame();
    } else {
      pauseGame();
    }
    return true;
  }

  // ------------------------------------------------------------------ Modèle

  function currentFormation() {
    return FORMATIONS[S.formation] || FORMATIONS['2-1-1'];
  }

  function attackDir(team) {
    return team === 0 ? S.side : -S.side;
  }

  function ownGoalX(team) {
    return -attackDir(team) * PITCH.halfLength;
  }

  function opponentGoalX(team) {
    return attackDir(team) * PITCH.halfLength;
  }

  function makePlayer(team, index, role, x, z, name, number) {
    return {
      team,
      index,
      role,
      name: name || ROLE_SHORT[role] || role,
      number: number || index + 1,
      isKeeper: role === 'keeper',
      x,
      z,
      homeX: x,
      homeZ: z,
      heading: team === 0 ? Math.PI / 2 : -Math.PI / 2,
      speed: role === 'keeper' ? 5.4 : 5.2,
      stamina: 1,
      yellow: 0,
      mesh: null,
      shadow: null,
      kickCooldown: 0,
      tackleCooldown: 0,
      lungeTimer: 0,
      lungeX: 0,
      lungeZ: 0,
      lungeChance: 0,
      aiTimer: randomRange(0.2, 1.2),
      bumpCooldown: 0,
    };
  }

  function takeIdentity(team, role, counters) {
    const names = ROSTERS[team][role] || [ROLE_SHORT[role] || role];
    const numbers = ROLE_NUMBERS[role] || [0];
    const count = counters[role] || 0;
    counters[role] = count + 1;
    return {
      name: names[count % names.length],
      number: numbers[count % numbers.length],
    };
  }

  function buildFormation(team) {
    const players = [];
    const counters = Object.create(null);
    currentFormation().forEach((slot, index) => {
      const mirrored = team === 0 ? 1 : -1;
      const x = slot.x * mirrored * S.side;
      const z = slot.z * mirrored;
      const identity = takeIdentity(team, slot.role, counters);
      players.push(
        makePlayer(
          team,
          index,
          slot.role,
          x,
          z,
          identity.name,
          identity.number,
        ),
      );
    });
    return players;
  }

  function buildBench(team) {
    return BENCH_ROSTERS[team].map((entry, index) => ({
      team,
      index: TEAM_SIZE + index,
      role: entry.role,
      name: entry.name,
      number: entry.number,
      speed: 5.2,
      stamina: 1,
      yellow: 0,
      used: false,
      outName: null,
    }));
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
      kind: null,
      noPickup: 0,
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
    ball.kind = null;
    ball.noPickup = 0;
    if (S.ballMesh) S.ballMesh.position.set(ball.x, 0, ball.z);
    if (S.ballSpin) S.ballSpin.rotation.set(0, 0, 0);
  }

  function placeTeams() {
    S.players.forEach((player) => {
      player.x = player.homeX;
      player.z = player.homeZ;
      player.heading = attackDir(player.team) > 0 ? Math.PI / 2 : -Math.PI / 2;
      player.kickCooldown = 0;
      player.tackleCooldown = 0;
      player.lungeTimer = 0;
      player.aiTimer = randomRange(0.4, 1.4);
      if (player.mesh) {
        player.mesh.position.set(player.x, 0, player.z);
        player.mesh.rotation.y = player.heading;
      }
    });
    resetBall(0, 0);
    S.controlled = null;
    S.switchLock = 0;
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
    if (S.ballMesh) S.ballMesh.position.set(S.ball.x, BALL_RADIUS, S.ball.z);
    if (team === 0) S.controlled = kicker;
  }

  function rebuildTeams() {
    S.players.forEach((player) => {
      if (
        player.mesh &&
        S.scene &&
        typeof S.scene.remove === 'function'
      ) {
        S.scene.remove(player.mesh);
      }
    });
    S.players.length = 0;
    [0, 1].forEach((team) => {
      buildFormation(team).forEach((player) => {
        buildPlayerMesh(player);
        S.players.push(player);
      });
    });
    S.bench = [buildBench(0), buildBench(1)];
    S.subs = [0, 0];
    S.sentOff = [];
    S.stats = {
      fouls: [0, 0],
      yellows: [0, 0],
      reds: [0, 0],
    };
    S.foulCooldown = 0;
    S.controlled =
      S.players.find((player) => player.team === 0 && !player.isKeeper) || null;
  }

  function createTeams() {
    rebuildTeams();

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

    const passRing = new THREE.Mesh(
      new THREE.RingGeometry(0.48, 0.6, 28),
      new THREE.MeshBasicMaterial({
        color: 0x4adea0,
        transparent: true,
        opacity: 0.82,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    passRing.rotation.x = -Math.PI / 2;
    passRing.position.y = 0.032;
    passRing.visible = false;
    S.scene.add(passRing);
    S.passRing = passRing;
  }

  function placePlayer(player, x, z, heading) {
    player.x = clamp(x, -PITCH.halfLength + 0.8, PITCH.halfLength - 0.8);
    player.z = clamp(z, -PITCH.halfWidth + 0.8, PITCH.halfWidth - 0.8);
    if (heading !== undefined) player.heading = heading;
    player.lungeTimer = 0;
    if (player.mesh) {
      player.mesh.position.x = player.x;
      player.mesh.position.z = player.z;
      if (heading !== undefined) player.mesh.rotation.y = heading;
    }
  }

  function placeBallAt(x, z, y) {
    const ball = S.ball;
    if (!ball) return;
    ball.x = x;
    ball.z = z;
    ball.y = y === undefined ? BALL_RADIUS : y;
    ball.vx = 0;
    ball.vy = 0;
    ball.vz = 0;
    ball.kind = null;
    ball.noPickup = 0;
    if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y, ball.z);
  }

  function startHalf(half) {
    S.half = half;
    S.timeLeft = HALF_SECONDS;
    S.state = 'kickoff';
    S.kickoffTimer = 1.8;
    S.goalTimer = 0;
    S.paused = false;
    S.setpiece = null;
    S.setpieceTimer = 0;
    cancelCharge();
    setHidden(el.pauseOverlay, true);
    setHidden(el.goalBanner, true);
    setHidden(el.controls, false);
    if (half === 2) {
      // Arena Utd fait entrer ses remplaçants les plus frais à la pause.
      autoSubstitutes(1);
      // La pause de la mi-temps rend un peu d'endurance aux joueurs.
      S.players.forEach((player) => {
        player.stamina = Math.min(1, player.stamina + 0.35);
      });
    }
    placeTeams();
    placeKickoff(half === 1 ? 0 : 1);
    updateHud();
    Sound.whistle(false);
    Sound.startAmbience();
    showToast(half === 1 ? 'COUP D’ENVOI' : 'SECONDE MI-TEMPS', 1600);
  }

  function startMatch() {
    Sound.unlock();
    S.score[0] = 0;
    S.score[1] = 0;
    S.half = 1;
    S.side = 1;
    S.paused = false;
    S.setpiece = null;
    S.setpieceTimer = 0;
    S.switchLock = 0;
    cancelCharge();
    rebuildTeams();
    S.state = 'kickoff';
    S.kickoffTimer = 1.8;
    S.goalTimer = 0;
    S.elapsed = 0;
    S.fpsSamples.length = 0;
    setHidden(el.startOverlay, true);
    setHidden(el.endOverlay, true);
    setHidden(el.pauseOverlay, true);
    setHidden(el.hud, false);
    setHidden(el.controls, false);
    setHidden(el.goalBanner, true);
    setHidden(el.powerWrap, true);
    placeTeams();
    placeKickoff(0);
    updateCamera(1);
    updateHud();
    Sound.whistle(false);
    Sound.startAmbience();
    showToast('COUP D’ENVOI', 1600);
  }

  function endHalf() {
    if (S.half === 1) {
      S.state = 'halftime';
      S.goalTimer = 2.6;
      cancelCharge();
      setHidden(el.controls, true);
      Sound.whistle(true);
      Sound.stopAmbience();
      showToast('MI-TEMPS', 2400);
    } else {
      finishMatch();
    }
  }

  function finishMatch() {
    S.state = 'ended';
    S.paused = false;
    cancelCharge();
    setHidden(el.controls, true);
    setHidden(el.powerWrap, true);
    setHidden(el.staminaWrap, true);
    setHidden(el.pauseOverlay, true);
    if (S.controlRing) S.controlRing.visible = false;
    if (S.passRing) S.passRing.visible = false;
    Sound.whistle(true);
    Sound.stopAmbience();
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
    if (el.endStats) {
      el.endStats.textContent =
        'FAUTES ' +
        S.stats.fouls[0] +
        ' — ' +
        S.stats.fouls[1] +
        ' · CARTONS ' +
        (S.stats.yellows[0] + S.stats.reds[0]) +
        ' — ' +
        (S.stats.yellows[1] + S.stats.reds[1]) +
        ' · REMPLACEMENTS ' +
        S.subs[0] +
        ' — ' +
        S.subs[1];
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
    cancelCharge();

    const scorer = TEAMS[team];
    if (el.goalTeam) el.goalTeam.textContent = scorer.name;
    setHidden(el.goalBanner, false);
    setHidden(el.controls, true);
    if (S.passRing) S.passRing.visible = false;
    if (S.ball) {
      S.ball.owner = null;
      S.ball.vx = 0;
      S.ball.vz = 0;
    }
    Sound.goal();
    haptic('heavy');
    updateHud();
  }

  function afterGoal() {
    setHidden(el.goalBanner, true);
    setHidden(el.controls, false);
    cancelCharge();
    S.switchLock = 0;
    S.setpiece = null;
    const concedingTeam = S.lastScorer === 0 ? 1 : 0;
    S.players.forEach((player) => {
      player.x = player.homeX;
      player.z = player.homeZ;
      player.kickCooldown = 0;
      player.tackleCooldown = 0;
      player.lungeTimer = 0;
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

  // ------------------------------------------------------------------ Remises en jeu

  function nearestOutfieldPlayer(team, x, z) {
    let best = null;
    let bestGap = Infinity;
    S.players.forEach((player) => {
      if (player.team !== team || player.isKeeper) return;
      const gap = Math.hypot(player.x - x, player.z - z);
      if (gap < bestGap) {
        bestGap = gap;
        best = player;
      }
    });
    return best;
  }

  function pushOpponentsAway(team, x, z, radius) {
    S.players.forEach((player) => {
      if (player.team === team) return;
      const dx = player.x - x;
      const dz = player.z - z;
      const gap = Math.hypot(dx, dz);
      if (gap >= radius) return;
      const nx = gap > 0.01 ? dx / gap : 1;
      const nz = gap > 0.01 ? dz / gap : 0;
      placePlayer(player, x + nx * radius, z + nz * radius, player.heading);
    });
  }

  // ------------------------------------------------------------------ Fautes

  function inPenaltyArea(team, x, z) {
    const goalX = ownGoalX(team);
    return Math.abs(x - goalX) < 5.8 && Math.abs(z) < 7.4;
  }

  function sendOff(player) {
    const index = S.players.indexOf(player);
    if (index < 0) return;
    S.players.splice(index, 1);
    player.sentOff = true;
    S.sentOff.push({ team: player.team, name: player.name, role: player.role });
    player.lungeTimer = 0;
    if (player.mesh) {
      player.mesh.visible = false;
      if (S.scene && typeof S.scene.remove === 'function') {
        S.scene.remove(player.mesh);
      }
      player.mesh = null;
      player.shadow = null;
    }
    if (S.controlled === player) {
      S.controlled = null;
      S.switchLock = 0;
    }
    if (S.ball && S.ball.owner === player) S.ball.owner = null;
  }

  /// Applique un carton jaune ou rouge selon la faute. Renvoie le libellé
  /// affiché, ou null si l'arbitre laisse jouer sans carton.
  function sanctionFoul(fouler, style) {
    let card = null;
    const directRed =
      style === 'lunge' ? 0.035 : style === 'auto' ? 0.022 : 0.012;
    const yellowChance =
      style === 'lunge' ? 0.46 : style === 'auto' ? 0.32 : 0.22;
    if (Math.random() < directRed) card = 'red';
    else if (Math.random() < yellowChance) {
      card = fouler.yellow > 0 ? 'red' : 'yellow';
    }
    if (!card) return null;
    if (card === 'yellow') {
      fouler.yellow = 1;
      S.stats.yellows[fouler.team] += 1;
      return 'CARTON JAUNE · ' + fouler.name;
    }
    let label;
    if (fouler.yellow > 0) {
      S.stats.yellows[fouler.team] += 1;
      label = '2E JAUNE · ROUGE · ' + fouler.name;
    } else {
      label = 'CARTON ROUGE · ' + fouler.name;
    }
    S.stats.reds[fouler.team] += 1;
    sendOff(fouler);
    return label;
  }

  function commitFoul(fouler, victim, style) {
    if (S.state !== 'play' || S.paused) return false;
    if (!fouler || !victim || fouler.team === victim.team) return false;
    S.foulCooldown = 2.2;
    cancelCharge();
    S.stats.fouls[fouler.team] += 1;
    S.switchLock = 0;
    S.ball.owner = null;
    S.ball.vx = 0;
    S.ball.vy = 0;
    S.ball.vz = 0;
    if (S.passRing) S.passRing.visible = false;
    const cardLabel = sanctionFoul(fouler, style || 'direct');
    const fx = clamp(victim.x, -PITCH.halfLength + 1.2, PITCH.halfLength - 1.2);
    const fz = clamp(victim.z, -PITCH.halfWidth + 1.2, PITCH.halfWidth - 1.2);
    if (inPenaltyArea(fouler.team, fx, fz)) {
      const goalX = ownGoalX(fouler.team);
      const spotX = goalX - Math.sign(goalX) * 4.2;
      awardSetpiece('penalty', victim.team, spotX, 0, null);
    } else {
      awardSetpiece('freekick', victim.team, fx, fz, null);
    }
    if (cardLabel) {
      showToast(cardLabel, 1500);
      Sound.card();
    }
    haptic(fouler.team === 0 ? 'medium' : 'light');
    S.screenShake = Math.max(S.screenShake, 0.12);
    return true;
  }

  function awardSetpiece(type, team, x, z, extra) {
    cancelCharge();
    S.setpiece = {
      type: type,
      team: team,
      x: x,
      z: z,
      extra: extra || null,
    };
    S.setpieceTimer =
      type === 'freekick' || type === 'penalty'
        ? FREEKICK_SECONDS
        : SETPIECE_SECONDS;
    S.state = 'setpiece';
    S.switchLock = 0;
    if (S.passRing) S.passRing.visible = false;
    S.ball.owner = null;
    S.ball.vx = 0;
    S.ball.vy = 0;
    S.ball.vz = 0;
    S.ball.lastTouch = team;
    placeBallAt(x, z);
    const label =
      type === 'throwin'
        ? 'TOUCHE'
        : type === 'corner'
          ? 'CORNER'
          : type === 'freekick'
            ? 'COUP FRANC'
            : type === 'penalty'
              ? 'PENALTY'
              : 'SORTIE DE BUT';
    showToast(label + ' · ' + TEAMS[team].name, 1200);
    Sound.whistle(false);
  }

  function finishSetpiece() {
    const sp = S.setpiece;
    S.setpiece = null;
    S.setpieceTimer = 0;
    if (!sp) {
      S.state = 'play';
      return;
    }
    const ball = S.ball;
    const team = sp.team;
    ball.owner = null;
    ball.vx = 0;
    ball.vy = 0;
    ball.vz = 0;
    ball.lastTouch = team;

    if (sp.type === 'freekick') {
      const taker =
        nearestOutfieldPlayer(team, sp.x, sp.z) ||
        S.players.find((player) => player.team === team && !player.isKeeper);
      if (!taker) {
        S.state = 'play';
        return;
      }
      const heading = attackDir(team) > 0 ? Math.PI / 2 : -Math.PI / 2;
      placePlayer(taker, sp.x, sp.z, heading);
      taker.kickCooldown = 0.05;
      pushOpponentsAway(team, taker.x, taker.z, 3.4);
      ball.x = taker.x;
      ball.z = taker.z;
      ball.y = BALL_RADIUS;
      ball.owner = taker;
      if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y, ball.z);
      if (team === 0) {
        S.controlled = taker;
        S.switchLock = 0;
      } else {
        taker.aiTimer = 0.5;
        S.controlled = null;
      }
    } else if (sp.type === 'penalty') {
      const attack = attackDir(team);
      const goalX = opponentGoalX(team);
      const goalSign = Math.sign(goalX) || 1;
      const spotX = goalX - goalSign * 4.2;
      const taker =
        S.players.find(
          (player) =>
            player.team === team && !player.isKeeper && player.role === 'forward',
        ) || nearestOutfieldPlayer(team, spotX, 0);
      if (!taker) {
        S.state = 'play';
        return;
      }
      placePlayer(
        taker,
        spotX - goalSign * 0.75,
        0,
        attack > 0 ? Math.PI / 2 : -Math.PI / 2,
      );
      taker.kickCooldown = 0.05;
      const keeper = S.players.find(
        (player) => player.team !== team && player.isKeeper,
      );
      if (keeper) {
        placePlayer(
          keeper,
          goalX - goalSign * 0.7,
          0,
          attack > 0 ? -Math.PI / 2 : Math.PI / 2,
        );
      }
      const boxEdge = goalX - goalSign * 7.2;
      S.players.forEach((player) => {
        if (player === taker || player === keeper) return;
        const insideBox =
          goalSign > 0 ? player.x > boxEdge : player.x < boxEdge;
        if (insideBox) {
          placePlayer(
            player,
            boxEdge - goalSign * 0.5,
            clamp(player.z, -PITCH.halfWidth + 2, PITCH.halfWidth - 2),
            player.heading,
          );
        }
      });
      ball.x = spotX;
      ball.z = 0;
      ball.y = BALL_RADIUS;
      ball.owner = taker;
      if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y, ball.z);
      if (team === 0) {
        S.controlled = taker;
        S.switchLock = 0;
      } else {
        S.controlled = null;
        S.state = 'play';
        updateCamera(0.3);
        aiShoot(taker);
        return;
      }
    } else if (sp.type === 'throwin') {
      const side = sp.z >= 0 ? 1 : -1;
      const thrower =
        nearestOutfieldPlayer(team, sp.x, sp.z) ||
        S.players.find((player) => player.team === team && !player.isKeeper);
      if (!thrower) {
        S.state = 'play';
        return;
      }
      const heading = attackDir(team) > 0 ? Math.PI / 2 : -Math.PI / 2;
      placePlayer(
        thrower,
        clamp(sp.x, -PITCH.halfLength + 1.2, PITCH.halfLength - 1.2),
        side * (PITCH.halfWidth - 1.1),
        heading,
      );
      thrower.kickCooldown = 0.05;
      pushOpponentsAway(team, thrower.x, thrower.z, 1.9);
      ball.x = clamp(sp.x, -PITCH.halfLength + 1, PITCH.halfLength - 1);
      ball.z = side * (PITCH.halfWidth - 0.35);
      ball.y = BALL_RADIUS;
      ball.owner = thrower;
      if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y, ball.z);
      if (team === 0) {
        S.controlled = thrower;
        S.switchLock = 0;
      } else {
        thrower.aiTimer = 0.35;
        S.controlled = null;
      }
    } else if (sp.type === 'corner') {
      const sideX = sp.extra && sp.extra.sideX ? sp.extra.sideX : Math.sign(sp.x) || 1;
      const sideZ = sp.extra && sp.extra.sideZ ? sp.extra.sideZ : Math.sign(sp.z) || 1;
      const kicker =
        nearestOutfieldPlayer(team, sp.x, sp.z) ||
        S.players.find((player) => player.team === team && !player.isKeeper);
      if (!kicker) {
        S.state = 'play';
        return;
      }
      const cornerX = sideX * (PITCH.halfLength - 0.8);
      const cornerZ = sideZ * (PITCH.halfWidth - 0.8);
      const heading = Math.atan2(-sideX, -sideZ);
      placePlayer(kicker, cornerX, cornerZ, heading);
      kicker.kickCooldown = 0.05;

      const attackers = S.players.filter(
        (player) => player.team === team && !player.isKeeper && player !== kicker,
      );
      const defenders = S.players.filter(
        (player) => player.team !== team && !player.isKeeper,
      );
      const attackSpots = [
        { x: sideX * (PITCH.halfLength - 3.9), z: -sideZ * 2.4 },
        { x: sideX * (PITCH.halfLength - 5.6), z: sideZ * 1.4 },
      ];
      attackers.slice(0, 2).forEach((player, index) => {
        placePlayer(
          player,
          attackSpots[index].x,
          attackSpots[index].z,
          Math.atan2(-sideX, 0),
        );
      });
      const defendSpots = [
        { x: sideX * (PITCH.halfLength - 2.4), z: -sideZ * 1.9 },
        { x: sideX * (PITCH.halfLength - 4.4), z: sideZ * 0.2 },
      ];
      defenders.slice(0, 2).forEach((player, index) => {
        placePlayer(
          player,
          defendSpots[index].x,
          defendSpots[index].z,
          Math.atan2(sideX, 0),
        );
      });

      ball.x = kicker.x - sideX * 0.5;
      ball.z = kicker.z - sideZ * 0.4;
      ball.y = BALL_RADIUS;
      if (team === 0) {
        ball.owner = kicker;
        S.controlled = kicker;
        S.switchLock = 0;
        if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y, ball.z);
      } else {
        const targetZ = randomRange(-1.8, 1.8);
        const targetX = sideX * (PITCH.halfLength - 4.3);
        const dx = targetX - kicker.x;
        const dz = targetZ - kicker.z;
        S.controlled = null;
        kickBall(kicker, dx, dz, 16.5, 2.3);
        Sound.pass();
      }
    } else {
      // Sortie de but : le gardien relance au pied.
      const sideX = sp.extra && sp.extra.sideX ? sp.extra.sideX : Math.sign(sp.x) || 1;
      const keeper =
        S.players.find((player) => player.team === team && player.isKeeper) ||
        nearestOutfieldPlayer(team, sideX * (PITCH.halfLength - 4.4), 0);
      if (!keeper) {
        S.state = 'play';
        return;
      }
      const heading = attackDir(team) > 0 ? Math.PI / 2 : -Math.PI / 2;
      placePlayer(keeper, sideX * (PITCH.halfLength - 4.4), 0, heading);
      keeper.aiTimer = 0.8;
      keeper.kickCooldown = 0.05;
      pushOpponentsAway(team, keeper.x, keeper.z, 2.2);
      ball.x = keeper.x + Math.sin(heading) * 0.62;
      ball.z = keeper.z;
      ball.y = BALL_RADIUS;
      ball.owner = keeper;
      if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y, ball.z);
      S.controlled = null;
    }

    S.state = 'play';
    S.switchLock = 0;
    updateCamera(0.4);
  }

  function checkOutOfPlay() {
    if (S.state !== 'play') return true;
    const ball = S.ball;
    const outZ = Math.abs(ball.z) > PITCH.halfWidth + BALL_RADIUS * 0.55;
    const outX = Math.abs(ball.x) > PITCH.halfLength + BALL_RADIUS * 0.55;
    if (!outZ && !outX) return false;

    const last =
      ball.lastTouch === 0 || ball.lastTouch === 1
        ? ball.lastTouch
        : outZ
          ? 0
          : 1;

    if (outZ) {
      const team = last === 0 ? 1 : 0;
      const z = Math.sign(ball.z || 1) * (PITCH.halfWidth - 0.35);
      const x = clamp(
        ball.x,
        -PITCH.halfLength + 1.4,
        PITCH.halfLength - 1.4,
      );
      awardSetpiece('throwin', team, x, z, null);
      return true;
    }

    const sideX = Math.sign(ball.x) || 1;
    const defendingTeam = sideX === S.side ? 1 : 0;
    const attackingTeam = 1 - defendingTeam;
    if (last === defendingTeam) {
      const sideZ =
        Math.sign(ball.z) || (last === 0 ? 1 : -1);
      const x = sideX * (PITCH.halfLength - 0.35);
      const z = sideZ * (PITCH.halfWidth - 0.35);
      awardSetpiece('corner', attackingTeam, x, z, {
        sideX: sideX,
        sideZ: sideZ,
      });
    } else {
      awardSetpiece(
        'goalkick',
        defendingTeam,
        sideX * (PITCH.halfLength - 4.4),
        0,
        { sideX: sideX },
      );
    }
    return true;
  }

  // ------------------------------------------------------------------ Ballon

  function kickBall(player, dirX, dirZ, speed, lift, kind) {
    const ball = S.ball;
    const length = Math.hypot(dirX, dirZ) || 1;
    ball.owner = null;
    ball.lastTouch = player ? player.team : null;
    ball.kind = kind || 'kick';
    ball.noPickup = 0;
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
    if (ball.owner || ball.y > 1.2 || ball.noPickup > 0) return;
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
    ball.kind = null;
    if (best.isKeeper) {
      best.aiTimer = 0.55;
      best.heading = attackDir(best.team) > 0 ? Math.PI / 2 : -Math.PI / 2;
    }
  }

  function stealBall(challenger, owner, byUser) {
    const ball = S.ball;
    ball.owner = challenger;
    ball.vx = 0;
    ball.vz = 0;
    ball.vy = 0;
    ball.lastTouch = challenger.team;
    ball.kind = null;
    challenger.kickCooldown = 0.18;
    challenger.lungeTimer = 0;
    if (owner) owner.kickCooldown = 0.45;
    S.tackleTimer = 0.7;
    S.screenShake = Math.max(S.screenShake, 0.16);
    Sound.tackle();
    if (byUser) {
      haptic('medium');
      S.switchLock = 0;
      showToast('BALLON RÉCUPÉRÉ', 900);
    } else if (owner && owner.team === 0) {
      showToast('BALLON PERDU', 800);
    }
  }

  function tryTackle(dt) {
    const ball = S.ball;
    const owner = ball.owner;
    if (!owner) return;
    S.tackleTimer = Math.max(0, S.tackleTimer - dt);
    if (S.tackleTimer > 0) return;
    // Seule l'IA adverse récupère automatiquement le ballon.
    // Le joueur, lui, défend avec le bouton TACLE.
    if (owner.team !== 0) return;
    const challenger = nearestOpponent(owner, 1.15);
    if (!challenger || challenger.team !== 1) return;
    if (Math.random() < dt * difficulty().tackleRate) {
      const foulChance =
        (S.foulCooldown > 0 ? 0 : 0.055) + (1 - challenger.stamina) * 0.05;
      if (Math.random() < foulChance) {
        commitFoul(challenger, owner, 'auto');
      } else {
        stealBall(challenger, owner, false);
      }
    }
  }

  function userTackle() {
    if (S.state !== 'play' || S.paused) return;
    const player = S.controlled;
    if (!player || player.team !== 0 || player.isKeeper) return;
    const ball = S.ball;
    if (ball.owner === player) {
      showToast('GARDE LE BALLON', 750);
      return;
    }
    if (player.tackleCooldown > 0 || player.lungeTimer > 0) return;
    const owner = ball.owner;
    if (owner && owner.team === 0) return;
    player.tackleCooldown = 1.05;
    if (owner && owner.team === 1) {
      const gap = distance(player, owner);
      if (gap <= 1.55) {
        const foulChance =
          (S.foulCooldown > 0 ? 0 : 0.1) + (1 - player.stamina) * 0.1;
        if (Math.random() < foulChance) {
          commitFoul(player, owner, 'direct');
          return;
        }
        stealBall(player, owner, true);
        return;
      }
      if (gap <= 3.1) {
        player.lungeTimer = 0.26;
        player.lungeX = owner.x;
        player.lungeZ = owner.z;
        player.lungeChance =
          (gap <= 2.15 ? 0.78 : 0.5) * (0.8 + player.stamina * 0.2);
        Sound.tackle();
        return;
      }
      showToast('TROP LOIN', 700);
      return;
    }
    // Ballon libre : tacle glissé vers le ballon.
    const gap = Math.hypot(ball.x - player.x, ball.z - player.z);
    if (gap <= 3.4) {
      player.lungeTimer = 0.24;
      player.lungeX = ball.x + ball.vx * 0.12;
      player.lungeZ = ball.z + ball.vz * 0.12;
      player.lungeChance = 0.9;
      Sound.tackle();
    } else {
      showToast('TROP LOIN', 700);
    }
  }

  function updateUserLunge(player, dt) {
    if (player.lungeTimer <= 0) return false;
    player.lungeTimer = Math.max(0, player.lungeTimer - dt);
    const ball = S.ball;
    const owner = ball.owner && ball.owner.team === 1 ? ball.owner : null;
    const targetX = owner ? owner.x : ball.x + ball.vx * 0.1;
    const targetZ = owner ? owner.z : ball.z + ball.vz * 0.1;
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    const step = Math.min(gap, 7.2 * dt);
    player.x += (dx / gap) * step;
    player.z += (dz / gap) * step;
    player.heading = Math.atan2(dx, dz);
    if (owner && distance(player, owner) <= 1.15) {
      const chance = player.lungeChance || 0.7;
      player.lungeTimer = 0;
      const foulChance =
        (S.foulCooldown > 0 ? 0 : 0.1) + (1 - player.stamina) * 0.1;
      if (Math.random() < chance) {
        if (Math.random() < foulChance) {
          commitFoul(player, owner, 'lunge');
        } else {
          stealBall(player, owner, true);
        }
      } else if (
        Math.random() <
        (S.foulCooldown > 0 ? 0 : 0.22 + (1 - player.stamina) * 0.12)
      ) {
        commitFoul(player, owner, 'lunge');
      } else {
        player.kickCooldown = 0.35;
        S.screenShake = Math.max(S.screenShake, 0.08);
      }
      return true;
    }
    if (player.lungeTimer <= 0) {
      if (owner) {
        const lateGap = distance(player, owner);
        if (
          lateGap <= 1.45 &&
          Math.random() < (player.lungeChance || 0.5) * 0.75
        ) {
          const foulChance =
            (S.foulCooldown > 0 ? 0 : 0.1) + (1 - player.stamina) * 0.1;
          if (Math.random() < foulChance) {
            commitFoul(player, owner, 'lunge');
          } else {
            stealBall(player, owner, true);
          }
        }
      }
      return false;
    }
    return true;
  }

  function checkGoal() {
    const ball = S.ball;
    if (!ball || S.state !== 'play') return false;
    const side = Math.sign(ball.x) || 1;
    if (Math.abs(ball.x) < PITCH.halfLength + 0.15) return false;
    if (Math.abs(ball.z) > PITCH.goalHalfWidth - BALL_RADIUS * 0.2) return false;
    if (ball.y > PITCH.goalHeight) return false;
    const team = side === 1 ? 0 : 1;
    if (S.side === -1) {
      // En seconde période, Winner FC attaque vers -x.
      scoreGoal(side === 1 ? 1 : 0);
    } else {
      scoreGoal(team);
    }
    if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y, ball.z);
    return true;
  }

  function checkPostCollision() {
    const ball = S.ball;
    if (!ball || ball.owner || ball.y > PITCH.goalHeight + 0.15) return false;
    const sideX = Math.sign(ball.x);
    if (!sideX || Math.sign(ball.vx) !== sideX) return false;
    const nearLine =
      Math.abs(ball.x) >= PITCH.halfLength - 0.24 &&
      Math.abs(ball.x) <= PITCH.halfLength + 0.3;
    if (!nearLine) return false;
    const zAbs = Math.abs(ball.z);
    const onPost = Math.abs(zAbs - PITCH.goalHalfWidth) <= 0.26;
    const onBar =
      Math.abs(ball.y - PITCH.goalHeight) <= 0.22 &&
      zAbs < PITCH.goalHalfWidth;
    if (!onPost && !onBar) return false;
    if (onPost) {
      ball.vz =
        (ball.z >= 0 ? 1 : -1) *
        Math.max(3.2, Math.abs(ball.vz) * 0.5 + 2.2);
      ball.vx = -ball.vx * 0.55;
      ball.x = sideX * (PITCH.halfLength - 0.36);
    } else {
      ball.vy = -Math.abs(ball.vy) * 0.5 - 1.6;
      ball.vx *= 0.6;
      ball.y = PITCH.goalHeight - 0.25;
    }
    S.screenShake = Math.max(S.screenShake, 0.22);
    ball.kind = null;
    Sound.post();
    haptic('light');
    showToast('POTEAU !', 800);
    return true;
  }

  /// Un défenseur qui se trouve sur la trajectoire peut dévier un tir.
  /// La déviation latérale peut envoyer le ballon en corner ou en touche.
  function tryBlockShot() {
    const ball = S.ball;
    if (!ball || ball.owner || ball.kind !== 'shot') return false;
    const speed = Math.hypot(ball.vx, ball.vz);
    if (speed < 12 || ball.y > 1.5) return false;
    let blocker = null;
    let bestGap = Infinity;
    S.players.forEach((player) => {
      if (player.isKeeper || player.kickCooldown > 0) return;
      if (ball.lastTouch === player.team) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      if (gap < PLAYER_RADIUS + BALL_RADIUS + 0.16 && gap < bestGap) {
        bestGap = gap;
        blocker = player;
      }
    });
    if (!blocker || Math.random() > 0.55) return false;
    const dx = ball.x - blocker.x;
    const dz = ball.z - blocker.z;
    const gap = Math.hypot(dx, dz) || 1;
    const side = Math.random() < 0.5 ? -1 : 1;
    const lateralX = -ball.vz / speed;
    const lateralZ = ball.vx / speed;
    ball.vx = ball.vx * 0.45 + lateralX * side * speed * 0.52 + (dx / gap) * 2.2;
    ball.vz =
      ball.vz * 0.45 +
      lateralZ * side * speed * 0.52 +
      (dz / gap) * 2.2 +
      (ball.vz >= 0 ? 1 : -1) * 2.4;
    ball.vy = Math.max(ball.vy, 0.9);
    ball.lastTouch = blocker.team;
    ball.kind = null;
    blocker.kickCooldown = 0.35;
    S.screenShake = Math.max(S.screenShake, 0.1);
    Sound.tackle();
    showToast('TIR CONTRÉ', 750);
    return true;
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

      if (ball.noPickup > 0) {
        ball.noPickup = Math.max(0, ball.noPickup - dt);
      }

      tryBlockShot();
      checkPostCollision();
      if (checkGoal()) return;
      if (checkOutOfPlay()) return;
      tryPossession();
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
    if (gap < 0.06) {
      player.stamina = Math.min(1, player.stamina + dt * STAMINA.recover);
      return false;
    }
    const fatigue =
      STAMINA.speedFloor + (1 - STAMINA.speedFloor) * player.stamina;
    const step = Math.min(gap, speed * fatigue * dt);
    player.x += (dx / gap) * step;
    player.z += (dz / gap) * step;
    player.heading = Math.atan2(dx, dz);
    const relative = speed / player.speed;
    if (relative >= 1.04) {
      player.stamina = Math.max(
        0,
        player.stamina -
          dt * STAMINA.sprintDrain * 0.9 * (relative - 0.9),
      );
    } else if (relative >= 0.75) {
      player.stamina = Math.max(
        0,
        player.stamina - dt * STAMINA.runDrain,
      );
    } else {
      player.stamina = Math.min(
        1,
        player.stamina + dt * STAMINA.recover,
      );
    }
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
    const diff = player.team === 1 ? difficulty() : DIFFICULTIES[1];
    const goalX = opponentGoalX(player.team);
    const wide = Math.random() < diff.shotWide;
    const targetZ = wide
      ? randomRange(-PITCH.goalHalfWidth - 1.6, PITCH.goalHalfWidth + 1.6)
      : randomRange(-diff.shotSpread, diff.shotSpread);
    const dx = goalX - player.x;
    const dz = targetZ - player.z;
    const speed =
      randomRange(14, 18) +
      (player.team === 1 ? (S.difficulty - 1) * 0.5 : 0);
    kickBall(player, dx, dz, speed, 0.2, 'shot');
    S.screenShake = Math.max(S.screenShake, 0.12);
    Sound.kick(0.4, 0.55);
  }

  function aiPass(player) {
    const mate = nearestTeammate(player, false);
    if (!mate) return;
    const lead = player.team === 1 ? difficulty().passLead : 0.55;
    const targetX = mate.x + Math.sin(mate.heading) * lead;
    const targetZ = mate.z + Math.cos(mate.heading) * lead;
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz);
    kickBall(player, dx, dz, clamp(9 + gap * 0.85, 10, 19), 0.1, 'pass');
    Sound.pass();
  }

  function updateKeeper(player, dt) {
    if (S.ball.owner === player) {
      player.aiTimer -= dt;
      const target = keeperTarget(player);
      movePlayer(player, target.x, target.z, player.speed * 0.5, dt);
      if (player.aiTimer <= 0) {
        if (Math.random() < 0.1) {
          // Dégagement raté : le gardien manque sa relance et le ballon
          // file en touche. Cela rend les touches possibles dans le jeu.
          const sideZ = Math.random() < 0.5 ? -1 : 1;
          kickBall(
            player,
            attackDir(player.team) * 0.55,
            sideZ * 0.95,
            26,
            10,
          );
          // Le ballon part trop vite pour être intercepté avant la touche.
          S.ball.noPickup = 1.1;
          showToast('DÉGAGEMENT RATÉ', 900);
        } else {
          const mate = nearestTeammate(player, false);
          if (mate) {
            const dx = mate.x - player.x;
            const dz = mate.z - player.z;
            const gap = Math.hypot(dx, dz) || 1;
            kickBall(player, dx / gap, dz / gap, clamp(16, 12, 22), 1.6);
          } else {
            kickBall(player, attackDir(player.team), randomRange(-0.5, 0.5), 20, 2);
          }
        }
        player.aiTimer = 1.2;
        Sound.kick(0.35, 0.5);
      }
      return;
    }

    const target = keeperTarget(player);
    const gap = Math.hypot(target.x - player.x, target.z - player.z);
    const ball = S.ball;
    const ballSpeed = Math.hypot(ball.vx, ball.vz);
    const shotInFlight =
      !ball.owner &&
      ballSpeed > 8 &&
      Math.sign(ball.vx) === Math.sign(ownGoalX(player.team));
    let reaction = 1;
    if (shotInFlight) {
      const gapToGoal = Math.abs(ball.x - ownGoalX(player.team));
      reaction = gapToGoal > 10 ? 0.7 : gapToGoal > 5 ? 0.5 : 0.35;
    }
    const keeperScale = player.team === 1 ? difficulty().keeper : 1;
    const speed = (gap > 3 ? player.speed * 1.15 : player.speed) * reaction * keeperScale;
    movePlayer(player, target.x, target.z, speed, dt);

    if (!ball.owner) {
      const gapToBall = Math.hypot(ball.x - player.x, ball.z - player.z);
      const goalSign = Math.sign(ownGoalX(player.team));
      const incoming = Math.abs(ball.vx) > 4 && Math.sign(ball.vx) === goalSign;
      if (gapToBall < 1.15 && incoming) {
        if (Math.random() < 0.4) {
          // Le gardien repousse le ballon de la main juste à côté du poteau :
          // le ballon sort et l'équipe attaquante obtient un corner.
          const sideZ = ball.z >= 0 ? 1 : -1;
          ball.x = player.x + goalSign * 0.2;
          ball.z = sideZ * (PITCH.goalHalfWidth + 0.5);
          ball.vx = goalSign * Math.max(5, Math.abs(ball.vx) * 0.4);
          ball.vz = sideZ * 3.2;
          ball.vy = 0.8;
        } else {
          ball.vx *= -0.32;
          ball.vz = randomRange(-5.5, 5.5);
          ball.vy = 0.5;
        }
        ball.lastTouch = player.team;
        ball.kind = null;
        player.kickCooldown = 0.4;
        S.screenShake = Math.max(S.screenShake, 0.2);
        showToast('ARRÊT DU GARDIEN', 1100);
        Sound.save();
        if (ball.lastTouch === 0) haptic('light');
      }
    }
  }

  function updateOutfield(player, dt, chaser) {
    const ball = S.ball;
    const attack = attackDir(player.team);
    const goalX = opponentGoalX(player.team);
    const aiTeam = player.team === 1;
    const diff = difficulty();
    const speedScale = aiTeam ? diff.aiSpeed : 1;
    const decisionScale = aiTeam ? diff.decision : 1;

    if (ball.owner === player) {
      const goalZ = randomRange(-1.6, 1.6);
      const dx = goalX - player.x;
      const dz = goalZ - player.z;
      const gap = Math.hypot(dx, dz) || 1;
      const speed = player.speed * (0.88 + player.stamina * 0.08) * speedScale;
      movePlayer(player, player.x + (dx / gap) * 6, player.z + (dz / gap) * 6, speed, dt);

      player.aiTimer -= dt;
      const inRange =
        Math.abs(goalX - player.x) < (aiTeam ? diff.shootRange : 9.5);
      if (inRange && (player.aiTimer <= 0 || Math.abs(goalX - player.x) < 6.5)) {
        const opponent = nearestOpponent(player, 1.6);
        if (opponent && Math.abs(goalX - player.x) > 6 && Math.random() < 0.5) {
          aiPass(player);
        } else {
          aiShoot(player);
        }
        player.aiTimer = randomRange(1.1, 2.2) * decisionScale;
      } else if (player.aiTimer <= 0) {
        if (Math.random() < 0.22) aiPass(player);
        player.aiTimer = randomRange(0.8, 1.6) * decisionScale;
      }
      return;
    }

    if (chaser && !ball.owner) {
      const lead = 0.32;
      const targetX = ball.x + ball.vx * lead;
      const targetZ = ball.z + ball.vz * lead;
      movePlayer(player, targetX, targetZ, player.speed * 1.06 * speedScale, dt);
      return;
    }

    if (ball.owner && ball.owner.team === player.team) {
      const supporterX = player.homeX + ball.x * 0.24 + attack * 2.2;
      const supporterZ = player.homeZ + ball.z * 0.2;
      movePlayer(
        player,
        clamp(supporterX, -15, 15),
        clamp(supporterZ, -10.5, 10.5),
        player.speed * 0.92 * speedScale,
        dt,
      );
      return;
    }

    if (ball.owner && ball.owner.team !== player.team) {
      if (chaser) {
        movePlayer(player, ball.owner.x, ball.owner.z, player.speed * speedScale, dt);
      } else {
        const backX = player.homeX - attack * 2.4;
        const backZ = player.homeZ + (ball.z - player.homeZ) * 0.22;
        movePlayer(
          player,
          clamp(backX, -15.5, 15.5),
          clamp(backZ, -10.5, 10.5),
          player.speed * 0.9 * speedScale,
          dt,
        );
      }
      return;
    }

    const formationX = player.homeX + ball.x * 0.34;
    const formationZ = player.homeZ + ball.z * 0.26;
    const targetX = clamp(formationX, -15.5, 15.5);
    const targetZ = clamp(formationZ, -10.5, 10.5);
    movePlayer(player, targetX, targetZ, player.speed * 0.9 * speedScale, dt);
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
      S.switchLock = 0;
      return;
    }
    if (
      S.switchLock > 0 &&
      S.controlled &&
      S.controlled.team === 0 &&
      !S.controlled.isKeeper
    ) {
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

  function userSwitch() {
    if (S.state !== 'play' || S.paused) return;
    const ball = S.ball;
    if (ball.owner && ball.owner.team === 0) {
      showToast('TU AS LE BALLON', 700);
      return;
    }
    const outfield = S.players
      .filter((player) => player.team === 0 && !player.isKeeper)
      .sort(
        (a, b) =>
          Math.hypot(a.x - ball.x, a.z - ball.z) -
          Math.hypot(b.x - ball.x, b.z - ball.z),
      );
    if (!outfield.length) return;
    const index = outfield.indexOf(S.controlled);
    const next = outfield[(index + 1) % outfield.length];
    if (!next) return;
    S.controlled = next;
    S.switchLock = 2.4;
    Sound.ui();
    haptic('light');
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
      player.stamina = Math.min(1, player.stamina + dt * STAMINA.idleRecover);
      return;
    }
    const sprinting = input.sprint || keys.ShiftLeft || keys.ShiftRight;
    const wantsSprint = sprinting && player.stamina > STAMINA.minSprint;
    const fatigue =
      STAMINA.speedFloor + (1 - STAMINA.speedFloor) * player.stamina;
    const speed = player.speed * (wantsSprint ? 1.38 : 1) * fatigue;
    const dirX = forward * S.side;
    const dirZ = strafe * S.side;
    const length = Math.hypot(dirX, dirZ) || 1;
    player.x += (dirX / length) * speed * dt;
    player.z += (dirZ / length) * speed * dt;
    player.heading = Math.atan2(dirX, dirZ);
    if (wantsSprint) {
      player.stamina = Math.max(0, player.stamina - dt * STAMINA.sprintDrain);
    } else {
      player.stamina = Math.min(1, player.stamina + dt * STAMINA.recover);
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
    S.foulCooldown = Math.max(0, S.foulCooldown - dt);
    S.switchLock = Math.max(0, S.switchLock - dt);
    updateControlledPlayer();
    if (
      S.controlled &&
      S.controlled.team === 0 &&
      S.controlled.lungeTimer > 0
    ) {
      updateUserLunge(S.controlled, dt);
    } else {
      userMove(dt);
    }

    const chaserHome = pickChaser(0);
    const chaserAway = pickChaser(1);

    S.players.forEach((player) => {
      player.kickCooldown = Math.max(0, player.kickCooldown - dt);
      player.tackleCooldown = Math.max(0, player.tackleCooldown - dt);

      if (player === S.controlled && player.team === 0) {
        // Le joueur contrôlé est déjà déplacé par le joystick ou son tacle.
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

    updatePassRing();

    if (S.controlRing) {
      const target = S.controlled;
      S.controlRing.visible = !!target && S.state === 'play';
      if (target) {
        S.controlRing.position.set(target.x, 0.03, target.z);
      }
    }
  }

  // ------------------------------------------------------------------ Actions

  function startCharge(kind) {
    if (S.state !== 'play' || S.paused) return false;
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 800);
      return false;
    }
    if (S.charge.active) return S.charge.kind === kind;
    S.charge.active = true;
    S.charge.kind = kind;
    S.charge.value = 0;
    if (kind === 'shoot') {
      setHidden(el.powerWrap, false);
      if (el.powerFill) el.powerFill.style.width = '0%';
      if (el.btnShoot) el.btnShoot.classList.add('charging');
    } else if (el.btnPass) {
      el.btnPass.classList.add('charging');
    }
    return true;
  }

  function cancelCharge() {
    S.charge.active = false;
    S.charge.kind = null;
    S.charge.value = 0;
    setHidden(el.powerWrap, true);
    if (el.powerFill) el.powerFill.style.width = '0%';
    if (el.btnShoot) el.btnShoot.classList.remove('charging');
    if (el.btnPass) el.btnPass.classList.remove('charging');
  }

  function updateCharge(dt) {
    if (!S.charge.active) return;
    const player = S.controlled;
    if (S.state !== 'play' || !player || S.ball.owner !== player) {
      cancelCharge();
      return;
    }
    S.charge.value = Math.min(1, S.charge.value + dt / CHARGE_SECONDS);
    if (S.charge.kind === 'shoot' && el.powerFill) {
      el.powerFill.style.width = Math.round(S.charge.value * 100) + '%';
    }
  }

  function releaseCharge(kind) {
    if (!S.charge.active) return;
    if (kind && S.charge.kind !== kind) return;
    const value = S.charge.value;
    const chargeKind = S.charge.kind;
    cancelCharge();
    if (S.state !== 'play' || S.paused) return;
    if (chargeKind === 'shoot') {
      userShoot(value);
    } else {
      userPass(value);
    }
  }

  function attackAimFor(player) {
    const direction = attackDir(player.team);
    const goalZ = clamp(-player.z * 0.35, -3, 3);
    const dx = direction * 10;
    const dz = goalZ - player.z;
    const length = Math.hypot(dx, dz) || 1;
    return { x: dx / length, z: dz / length, active: false };
  }

  function stickAimVector() {
    const magnitude = Math.hypot(input.x, input.z);
    if (magnitude < 0.22) return null;
    return {
      x: (input.x / magnitude) * S.side,
      z: (input.z / magnitude) * S.side,
      active: true,
    };
  }

  function pickPassTarget(player) {
    const aim = stickAimVector();
    let mate = null;
    if (aim) {
      let bestScore = -Infinity;
      const direction = attackDir(player.team);
      S.players.forEach((other) => {
        if (other === player || other.team !== player.team) return;
        const dx = other.x - player.x;
        const dz = other.z - player.z;
        const gap = Math.hypot(dx, dz);
        if (gap < 1 || gap > 25) return;
        const alignment = (dx * aim.x + dz * aim.z) / gap;
        if (alignment < 0.15) return;
        const score =
          alignment * 3.2 -
          gap * 0.035 +
          (other.x - player.x) * direction * 0.04;
        if (score > bestScore) {
          bestScore = score;
          mate = other;
        }
      });
    }
    if (!mate) {
      mate = nearestTeammate(player, true) || nearestTeammate(player, false);
    }
    if (!mate) return null;
    const targetX = mate.x + Math.sin(mate.heading) * 0.55;
    const targetZ = mate.z + Math.cos(mate.heading) * 0.55;
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    return { mate: mate, x: targetX, z: targetZ, dx: dx, dz: dz, gap: gap };
  }

  function pickThroughTarget(player, chargeValue) {
    const aim = stickAimVector() || attackAimFor(player);
    const threshold = PASS_HOLD_SECONDS / CHARGE_SECONDS;
    const value = clamp(((chargeValue || 0) - threshold) / (1 - threshold), 0, 1);
    const distance = 4.2 + value * 3.6;
    const x = clamp(
      player.x + aim.x * distance,
      -PITCH.halfLength + 0.9,
      PITCH.halfLength - 0.9,
    );
    const z = clamp(
      player.z + aim.z * distance,
      -PITCH.halfWidth + 0.9,
      PITCH.halfWidth - 0.9,
    );
    const dx = x - player.x;
    const dz = z - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    return { x: x, z: z, dx: dx, dz: dz, gap: gap, aim: aim };
  }

  function updatePassRing() {
    const ring = S.passRing;
    if (!ring) return;
    const player = S.controlled;
    const show =
      !!player && S.ball.owner === player && S.state === 'play' && !S.paused;
    ring.visible = show;
    if (!show) return;
    const threshold = PASS_HOLD_SECONDS / CHARGE_SECONDS;
    const through =
      S.charge.active &&
      S.charge.kind === 'pass' &&
      S.charge.value >= threshold;
    const target = through
      ? pickThroughTarget(player, S.charge.value)
      : pickPassTarget(player);
    if (!target) {
      ring.visible = false;
      return;
    }
    ring.position.set(target.x, 0.032, target.z);
    const color = through ? 0xffd166 : 0x4adea0;
    if (
      ring.material &&
      ring.material.color &&
      typeof ring.material.color.setHex === 'function'
    ) {
      ring.material.color.setHex(color);
    } else if (ring.material) {
      ring.material.color = color;
    }
    if (ring.scale && typeof ring.scale.set === 'function') {
      if (through) {
        const pulse = 0.78 + Math.sin(S.elapsed * 12) * 0.18;
        ring.scale.set(pulse, pulse, 1);
      } else {
        ring.scale.set(1, 1, 1);
      }
    }
  }

  function userShoot(chargeValue) {
    if (S.state !== 'play' || S.paused) return;
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    if (S.charge.active) cancelCharge();
    const power = clamp(Number(chargeValue) || 0, 0, 1);
    const goalX = opponentGoalX(0);
    const rawAim =
      Math.abs(input.z) > 0.05
        ? input.z
        : (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
    const aim = rawAim * S.side;
    const across = player.z >= 0 ? -1 : 1;
    const spread =
      (power > 0.85 ? 0.42 : 0.3) + (1 - player.stamina) * 0.28;
    const targetZ = clamp(
      Math.abs(aim) > 0.15 ? aim * 2.9 : across * 2.7 + randomRange(-spread, spread),
      -PITCH.goalHalfWidth + 0.5,
      PITCH.goalHalfWidth - 0.5,
    );
    const dx = goalX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    // La fatigue réduit la puissance de frappe.
    const staminaPower = 0.8 + 0.2 * player.stamina;
    const speed =
      clamp((17 + gap * 0.55) * (0.84 + power * 0.42), 16, 31) * staminaPower;
    const lift = 0.28 + power * 0.72;
    kickBall(player, dx / gap, dz / gap, speed, lift, 'shot');
    S.screenShake = Math.max(S.screenShake, 0.16 + power * 0.24);
    showToast(power >= 0.85 ? 'TIR PUISSANT' : 'TIR', 700);
    Sound.kick(power);
    haptic(power >= 0.7 ? 'medium' : 'light');
  }

  function userPass(chargeValue) {
    if (S.state !== 'play' || S.paused) return;
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    if (S.charge.active) cancelCharge();
    const value = clamp(Number(chargeValue) || 0, 0, 1);
    const threshold = PASS_HOLD_SECONDS / CHARGE_SECONDS;
    const staminaPass = 0.86 + 0.14 * player.stamina;
    if (value >= threshold) {
      const target = pickThroughTarget(player, value);
      const speed = clamp(12.5 + target.gap * 1.25, 15, 23) * staminaPass;
      kickBall(player, target.dx / target.gap, target.dz / target.gap, speed, 0.28, 'pass');
      showToast('PASSE EN PROFONDEUR', 800);
      Sound.pass();
      return;
    }
    const target = pickPassTarget(player);
    if (!target) {
      showToast('AUCUN PARTENAIRE', 900);
      return;
    }
    const speed = clamp(9 + target.gap * 0.95, 10, 22) * staminaPass;
    kickBall(player, target.dx / target.gap, target.dz / target.gap, speed, 0.12, 'pass');
    showToast('PASSE', 650);
    Sound.pass();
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
    if (el.staminaWrap && el.staminaFill) {
      const player =
        S.controlled && S.controlled.team === 0 ? S.controlled : null;
      const value = player ? clamp(player.stamina, 0, 1) : 1;
      el.staminaFill.style.width = Math.round(value * 100) + '%';
      el.staminaFill.classList.toggle('low', value < 0.3);
      el.staminaWrap.classList.toggle(
        'hidden',
        !player || S.state === 'menu' || S.state === 'ended',
      );
    }
  }

  // ------------------------------------------------------------------ Boucle

  function updateMatch(dt) {
    if (S.paused) return;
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
      updateCharge(dt);
      updatePlayers(dt);
      updateBall(dt);
      updateHud();
    } else if (S.state === 'setpiece') {
      S.setpieceTimer -= dt;
      if (S.setpieceTimer <= 0) {
        finishSetpiece();
      }
    } else if (S.state === 'kickoff') {
      S.kickoffTimer -= dt;
      if (S.kickoffTimer <= 0) {
        S.state = 'play';
        if (!S.controlled) {
          const chaser = pickChaser(0);
          if (chaser) S.controlled = chaser;
        }
        updateControlledPlayer();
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

      window.addEventListener('pointermove', (event) => {
        if (input.stickId !== event.pointerId) return;
        event.preventDefault();
        updateStick(event.clientX, event.clientY);
      });

      ['pointerup', 'pointercancel'].forEach((name) => {
        window.addEventListener(name, (event) => {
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

    const bindHold = (element, kind, pointerKey) => {
      if (!element) return;
      element.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        if (!startCharge(kind)) return;
        input[pointerKey] = event.pointerId;
        try {
          element.setPointerCapture(event.pointerId);
        } catch (_) {
          // La capture n'est pas indispensable : window reçoit aussi le relâchement.
        }
      });
      element.addEventListener('contextmenu', (event) => event.preventDefault());
      element.addEventListener('pointerup', () => {
        input[pointerKey] = null;
        releaseCharge(kind);
      });
      element.addEventListener('pointercancel', () => {
        input[pointerKey] = null;
        releaseCharge(kind);
      });
    };
    bindHold(el.btnShoot, 'shoot', 'shootPointerId');
    bindHold(el.btnPass, 'pass', 'passPointerId');

    ['pointerup', 'pointercancel'].forEach((name) => {
      window.addEventListener(name, (event) => {
        if (input.shootPointerId !== null && input.shootPointerId === event.pointerId) {
          input.shootPointerId = null;
          releaseCharge('shoot');
        }
        if (input.passPointerId !== null && input.passPointerId === event.pointerId) {
          input.passPointerId = null;
          releaseCharge('pass');
        }
      });
    });

    bindPress(el.btnTackle, userTackle);
    bindPress(el.btnSwitch, userSwitch);
    bindPress(el.btnPause, togglePause);
    bindPress(el.btnSound, toggleMute);
    bindPress(el.btnResume, resumeGame);
    bindPress(el.btnPauseExit, exitGame);
    bindPress(el.btnMutePause, toggleMute);

    if (el.difficulty) {
      const difficultyButtons = el.difficulty.querySelectorAll('.diff-btn');
      Array.prototype.forEach.call(difficultyButtons, (button, index) => {
        button.addEventListener('click', (event) => {
          event.preventDefault();
          setDifficulty(index);
        });
      });
    }

    if (el.formation) {
      const formationButtons = el.formation.querySelectorAll('.form-btn');
      Array.prototype.forEach.call(formationButtons, (button) => {
        button.addEventListener('click', (event) => {
          event.preventDefault();
          setFormation(button.getAttribute('data-formation'));
        });
      });
    }

    if (el.benchList) {
      el.benchList.addEventListener('click', (event) => {
        const target =
          event.target && typeof event.target.closest === 'function'
            ? event.target.closest('[data-bench]')
            : null;
        if (!target) return;
        event.preventDefault();
        const index = parseInt(target.getAttribute('data-bench'), 10);
        if (Number.isInteger(index)) userSubstitute(index);
      });
    }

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
      if (event.code === 'Space') startCharge('shoot');
      if (event.code === 'KeyE' || event.code === 'KeyF') startCharge('pass');
      if (event.code === 'KeyX') userTackle();
      if (event.code === 'KeyQ') userSwitch();
      if (event.code === 'KeyP') togglePause();
      if (event.code === 'KeyM') toggleMute();
      if (event.code === 'Escape') {
        if (S.state === 'menu' || S.state === 'ended') exitGame();
        else togglePause();
      }
      if (event.code === 'Enter' && (S.state === 'menu' || S.state === 'ended')) startMatch();
    });

    window.addEventListener('keyup', (event) => {
      keys[event.code] = false;
      if (event.code === 'Space') releaseCharge('shoot');
      if (event.code === 'KeyE' || event.code === 'KeyF') releaseCharge('pass');
    });

    window.addEventListener('blur', () => {
      Object.keys(keys).forEach((key) => {
        keys[key] = false;
      });
      input.sprint = false;
      input.shootPointerId = null;
      input.passPointerId = null;
      resetStick();
      cancelCharge();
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
        input.shootPointerId = null;
        input.passPointerId = null;
        cancelCharge();
        if (
          !S.paused &&
          ['play', 'kickoff', 'goal', 'halftime', 'setpiece'].includes(S.state)
        ) {
          pauseGame();
        }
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
      readPreferences();
      syncSoundUi();
      syncDifficultyUi();
      syncFormationUi();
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
        tackle: userTackle,
        switchPlayer: userSwitch,
        substitute: userSubstitute,
        setFormation: setFormation,
        pause: pauseGame,
        resume: resumeGame,
        togglePause: togglePause,
        back: handleBack,
        setDifficulty: setDifficulty,
        setMuted: setMuted,
        getState: function () {
          return S.state;
        },
        snapshot: function () {
          return {
            state: S.state,
            paused: S.paused,
            difficulty: S.difficulty,
            muted: S.muted,
            half: S.half,
            score: S.score.slice(),
            timeLeft: S.timeLeft,
            formation: S.formation,
            subs: S.subs.slice(),
            subsLeft: MAX_SUBS - S.subs[0],
            bench: (S.bench[0] || []).map((entry) => ({
              name: entry.name,
              role: entry.role,
              used: !!entry.used,
              outName: entry.outName || null,
            })),
            players: S.players.map((player) => ({
              team: player.team,
              name: player.name,
              role: player.role,
              stamina: player.stamina,
              yellow: player.yellow,
              x: player.x,
              z: player.z,
            })),
            sentOff: S.sentOff.map((entry) => ({
              team: entry.team,
              name: entry.name,
              role: entry.role,
            })),
            fouls: S.stats.fouls.slice(),
            yellows: S.stats.yellows.slice(),
            reds: S.stats.reds.slice(),
            setpiece: S.setpiece ? S.setpiece.type : null,
            setpieceTeam: S.setpiece ? S.setpiece.team : null,
            charge: S.charge.active
              ? { kind: S.charge.kind, value: S.charge.value }
              : null,
            owner: S.ball.owner ? S.ball.owner.team : null,
            ownerRole: S.ball.owner ? S.ball.owner.role : null,
            lastTouch: S.ball.lastTouch,
            controlled: S.controlled ? S.controlled.team + ':' + S.controlled.role : null,
            controlledName: S.controlled ? S.controlled.name : null,
            controlledX: S.controlled ? S.controlled.x : null,
            controlledZ: S.controlled ? S.controlled.z : null,
            ball: {
              x: S.ball.x,
              y: S.ball.y,
              z: S.ball.z,
              vx: S.ball.vx,
              vy: S.ball.vy,
              vz: S.ball.vz,
              kind: S.ball.kind,
            },
          };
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
