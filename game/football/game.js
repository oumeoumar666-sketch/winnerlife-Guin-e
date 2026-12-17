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
  const HAIR = [0x17121f, 0x2b1b12, 0x3a2a1a, 0x111111, 0x4a3728, 0x6b4a2a];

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
    remoteControlled: null,
    remoteSwitchLock: 0,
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
    // Célébration de but : temps réel écoulé depuis le but et buteur visé
    // par la caméra serrée.
    goalCeleb: 0,
    scorerPlayer: null,
    // Intensité des supporters (0 = calme, 1 = ferveur), lissée chaque frame.
    crowd: 0.35,
    // Supporters des tribunes et horloge d'animation de la foule.
    crowdFans: [],
    crowdClock: 0,
    paused: false,
    difficulty: 1,
    muted: false,
    switchLock: 0,
    // Touche B maintenue sans ballon : le joueur reste en « contenir »,
    // placé entre le ballon et son but, jusqu'au relâchement.
    containPlayer: null,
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
    online: {
      role: null,
      code: null,
      socket: null,
      authToken: null,
      playerJoined: false,
      remoteInput: { x: 0, z: 0, sprint: false },
      ballTarget: null,
      lastInputSent: 0,
      receivedSnapshot: false,
      receivedBallSnapshot: false,
      matchStarted: false,
      guestEndShown: false,
      endShown: false,
      closed: false,
      remoteAction: null,
      // Mode autoritaire serveur : séquence d’entrées, acquittements et
      // entrées en attente pour la prédiction locale.
      seq: 0,
      ack: [0, 0],
      acks: [0, 0],
      pendingInputs: [],
      lastPauseSent: 0,
      lastSetpieceKey: null,
      prevState: 'menu',
      prevScore: [0, 0],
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
    btnOnlineMenu: $('btnOnlineMenu'),
    onlinePanel: $('onlinePanel'),
    btnOnlineCreate: $('btnOnlineCreate'),
    btnOnlineJoin: $('btnOnlineJoin'),
    onlineCodeInput: $('onlineCodeInput'),
    onlineRoom: $('onlineRoom'),
    onlineRoomCode: $('onlineRoomCode'),
    onlineStatus: $('onlineStatus'),
    btnOnlineStart: $('btnOnlineStart'),
    btnOnlineBack: $('btnOnlineBack'),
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
    // Horodatage de l'appui sur B sans ballon : court = pressing, maintien =
    // mode « contenir ».
    actionBAt: 0,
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

  function setOnlineStatus(message) {
    if (el.onlineStatus) el.onlineStatus.textContent = message;
  }

  function footballToken() {
    if (S.online.authToken) return S.online.authToken;
    const params = new URLSearchParams(window.location.hash.slice(1));
    const token = params.get('wl_token') || '';
    S.online.authToken = token;
    if (token) {
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch (_) {
        // Certaines WebView n'autorisent pas la modification de l'historique.
      }
    }
    return token;
  }

  function isOnlineClient() {
    return S.online.role === 'host' || S.online.role === 'guest';
  }

  function isServerSim() {
    return S.online.role === 'server';
  }

  function localTeam() {
    return S.online.role === 'guest' ? 1 : 0;
  }

  function playerNetId(player) {
    return player ? player.team * TEAM_SIZE + player.index : -1;
  }

  function findPlayerById(id) {
    const numeric = Number(id);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    return (
      S.players.find(
        (player) => player.team * TEAM_SIZE + player.index === numeric,
      ) || null
    );
  }

  function closedReasonMessage(reason) {
    if (reason === 'expired') return 'Le salon a expiré. Crée un nouveau code.';
    if (reason === 'opponent_left' || reason === 'opponent_disconnected') {
      return 'Ton adversaire a été déconnecté trop longtemps. Le match est interrompu.';
    }
    if (reason === 'host_left' || reason === 'host_disconnected') {
      return 'Le créateur du salon a quitté la partie.';
    }
    if (reason === 'guest_left') return 'Ton adversaire a quitté le match.';
    if (reason === 'reconnected') {
      return 'Ce salon est déjà ouvert dans un autre onglet.';
    }
    if (reason === 'server_shutdown') {
      return 'Le serveur redémarre : le match est interrompu.';
    }
    return 'Le salon est fermé.';
  }

  function softResetOnlineRoom(message) {
    S.online.role = null;
    S.online.code = null;
    S.online.playerJoined = false;
    S.online.matchStarted = false;
    S.online.endShown = false;
    S.online.closed = false;
    S.online.pendingInputs = [];
    S.online.ack = [0, 0];
    S.online.lastSetpieceKey = null;
    setHidden(el.onlineRoom, true);
    setHidden(el.btnOnlineStart, true);
    setHidden(el.btnOnlineCreate, false);
    document.querySelector('.online-divider')?.classList.remove('hidden');
    document.querySelector('.online-join')?.classList.remove('hidden');
    setOnlineStatus(message || 'Match gratuit, sans mise.');
  }

  function beginOnlineMatch() {
    S.online.matchStarted = true;
    S.online.playerJoined = true;
    S.online.closed = false;
    S.online.endShown = false;
    S.online.pendingInputs = [];
    S.online.ack = [0, 0];
    S.online.lastInputSent = 0;
    S.online.lastPauseSent = 0;
    S.online.lastSetpieceKey = null;
    S.online.prevState = 'menu';
    S.online.prevScore = [0, 0];
    startMatch();
  }

  // ------------------------------------------------------------------ Serveur
  // Simulation autoritaire : les deux équipes sont pilotées par des humains.
  // L'équipe 0 utilise `input` (S.controlled), l'équipe 1 `remoteInput`
  // (S.remoteControlled). Aucun portefeuille n'est touché.

  function serverControlFor(team) {
    return team === 1 ? S.online.remoteInput : input;
  }

  function applyServerAction(team, action, payload) {
    if (!isServerSim() || !action) return false;
    withTeamControl(team, () => {
      if (action === 'shoot') userShoot(payload?.charge);
      else if (action === 'pass') userPass(payload?.charge);
      else if (action === 'cross') userCross();
      else if (action === 'tackle') userTackle();
      else if (action === 'switch') userSwitch();
      else if (action === 'press') userPress();
      else if (action === 'contain') beginContain();
      else if (action === 'uncontain') endContain();
      else if (action === 'pause') togglePause();
      else if (action === 'sub') userSubstitute(Number(payload?.index), team);
    });
    return true;
  }

  function onlineServerStart() {
    S.online.role = 'server';
    S.online.code = null;
    S.online.closed = false;
    S.online.remoteAction = null;
    S.difficulty = 1;
    input.x = 0;
    input.z = 0;
    input.sprint = false;
    S.online.remoteInput = { x: 0, z: 0, sprint: false };
    S.online.acks = [0, 0];
    beginOnlineMatch();
    return true;
  }

  function onlineServerInput(team, payload) {
    if (!isServerSim() || !S.online.matchStarted) return false;
    const side = team === 1 ? 1 : 0;
    const data = payload && typeof payload === 'object' ? payload : {};
    const control = serverControlFor(side);
    if (
      data.x !== undefined ||
      data.z !== undefined ||
      data.sprint !== undefined
    ) {
      control.x = clamp(Number(data.x) || 0, -1, 1);
      control.z = clamp(Number(data.z) || 0, -1, 1);
      control.sprint = data.sprint === true;
    }
    const seq = Math.floor(Number(data.seq) || 0);
    if (seq > 0) {
      if (!Array.isArray(S.online.acks)) S.online.acks = [0, 0];
      if (seq <= S.online.acks[side]) return true;
      S.online.acks[side] = seq;
    }
    if (data.action) applyServerAction(side, data.action, data);
    return true;
  }

  function onlineServerAction(team, action, payload) {
    if (!isServerSim() || !S.online.matchStarted) return false;
    return applyServerAction(team === 1 ? 1 : 0, action, payload || {});
  }

  function abortOnlineMatch(message) {
    if (S.online.endShown) return;
    S.online.endShown = true;
    S.online.matchStarted = false;
    S.online.closed = true;
    S.online.pendingInputs = [];
    S.state = 'ended';
    S.paused = false;
    cancelCharge();
    if (S.controlRing) S.controlRing.visible = false;
    if (S.passRing) S.passRing.visible = false;
    setHidden(el.controls, true);
    setHidden(el.powerWrap, true);
    setHidden(el.staminaWrap, true);
    setHidden(el.pauseOverlay, true);
    setHidden(el.goalBanner, true);
    setHidden(el.startOverlay, true);
    if (el.endScore) el.endScore.textContent = S.score[0] + ' — ' + S.score[1];
    if (el.endBrand) el.endBrand.textContent = 'MATCH INTERROMPU';
    if (el.endTitle) el.endTitle.textContent = 'PARTIE TERMINÉE';
    if (el.endText) {
      el.endText.textContent =
        message || 'La connexion au match a été interrompue.';
    }
    if (el.endStats) el.endStats.textContent = '';
    setHidden(el.btnReplay, true);
    setHidden(el.endOverlay, false);
    Sound.whistle(true);
    Sound.stopAmbience();
    setOnlineStatus(message || 'Match interrompu.');
  }

  function ensureFootballSocket() {
    if (S.online.socket && S.online.socket.connected) return S.online.socket;
    if (S.online.socket) return S.online.socket;
    if (typeof window.io !== 'function') {
      setOnlineStatus('Le service de match en ligne ne se charge pas. Réessaie après reconnexion.');
      return null;
    }
    const token = footballToken();
    if (!token) {
      setOnlineStatus('Connecte-toi à WinnerLife pour créer ou rejoindre un match.');
      return null;
    }
    const socket = window.io({ auth: { token }, transports: ['websocket', 'polling'] });
    S.online.socket = socket;
    socket.on('connect', () => {
      if (!isOnlineClient() || !S.online.code || S.online.closed) return;
      socket.emit('football:join', { code: S.online.code }, (response) => {
        if (!response || !response.success) {
          S.online.playerJoined = false;
          if (S.online.matchStarted) {
            abortOnlineMatch(response?.message || 'Impossible de reprendre le match.');
          } else if (
            response?.code === 'room_not_found' ||
            response?.code === 'room_full' ||
            response?.code === 'seat_reserved'
          ) {
            softResetOnlineRoom(response?.message || 'Ce salon n’existe plus.');
          } else {
            setOnlineStatus(response?.message || 'Impossible de reprendre le match.');
          }
          return;
        }
        S.online.playerJoined = true;
        if (response.status === 'playing' || response.status === 'finished') {
          if (!S.online.matchStarted) beginOnlineMatch();
          if (response.snapshot) applyRemoteSnapshot(response.snapshot);
          setOnlineStatus(
            response.status === 'playing'
              ? 'Connexion rétablie. Reprise du match…'
              : 'Connexion rétablie.',
          );
        } else {
          setOnlineStatus('Connexion rétablie au salon.');
        }
      });
    });
    socket.on('disconnect', () => {
      if (
        S.online.socket !== socket ||
        !isOnlineClient() ||
        !S.online.code ||
        S.online.closed
      ) {
        return;
      }
      S.online.pendingInputs = [];
      setOnlineStatus('Connexion perdue. Reconnexion au match…');
      if (S.online.matchStarted) showToast('CONNEXION PERDUE', 1600);
    });
    socket.on('connect_error', (error) => {
      setOnlineStatus(error && error.message === 'unauthorized'
        ? 'Ta session n’est plus valide. Reconnecte-toi à WinnerLife.'
        : 'Connexion au serveur impossible. Vérifie Internet puis réessaie.');
    });
    socket.on('football:error', (payload) => {
      setOnlineStatus(payload?.message || 'Action en ligne impossible.');
    });
    socket.on('football:player-joined', () => {
      S.online.playerJoined = true;
      if (S.online.role === 'host' && !S.online.matchStarted) {
        setHidden(el.btnOnlineStart, false);
      }
      setOnlineStatus('Ton ami a rejoint le salon. Vous pouvez lancer le match.');
    });
    socket.on('football:player-left', (payload) => {
      S.online.playerJoined = false;
      if (payload?.reconnectable) {
        const seconds = Math.max(
          1,
          Math.round((Number(payload.graceMs) || 30000) / 1000),
        );
        setOnlineStatus(
          'Ton adversaire a perdu la connexion. Il a ' + seconds + ' s pour revenir.',
        );
        if (S.online.matchStarted) showToast('ADVERSAIRE DÉCONNECTÉ', 1800);
      } else {
        setHidden(el.btnOnlineStart, true);
        setOnlineStatus('Ton ami a quitté le salon.');
        if (S.online.matchStarted) showToast('ADVERSAIRE DÉCONNECTÉ', 1800);
      }
    });
    socket.on('football:player-reconnected', () => {
      S.online.playerJoined = true;
      setOnlineStatus('Ton adversaire est de retour.');
      if (S.online.matchStarted) showToast('ADVERSAIRE RECONNECTÉ', 1500);
    });
    socket.on('football:closed', (payload) => {
      const message = closedReasonMessage(payload?.reason);
      S.online.playerJoined = false;
      if (S.online.matchStarted) {
        if (!S.online.endShown) abortOnlineMatch(message);
        else setHidden(el.btnReplay, true);
        setOnlineStatus(message);
        showToast('SALON FERMÉ', 1600);
      } else {
        softResetOnlineRoom(message);
      }
    });
    socket.on('football:started', (payload) => {
      beginOnlineMatch();
      if (payload?.snapshot) applyRemoteSnapshot(payload.snapshot);
      setOnlineStatus(
        payload?.rematch
          ? 'Revanche lancée · 5 contre 5.'
          : 'Match en cours · 5 contre 5.',
      );
    });
    socket.on('football:resumed', (payload) => {
      if (!isOnlineClient() || !payload?.snapshot) return;
      if (!S.online.matchStarted) beginOnlineMatch();
      applyRemoteSnapshot(payload.snapshot);
      setOnlineStatus(
        payload.status === 'playing'
          ? 'Connexion rétablie. Reprise du match…'
          : 'Connexion rétablie.',
      );
    });
    socket.on('football:finished', (payload) => {
      if (!isOnlineClient() || !S.online.matchStarted) return;
      if (payload?.snapshot) applyRemoteSnapshot(payload.snapshot);
      setOnlineStatus('Match terminé.');
    });
    socket.on('football:snapshot', (snapshot) => {
      if (!isOnlineClient() || !S.online.code) return;
      if (!snapshot || !Array.isArray(snapshot.players) || !snapshot.ball) return;
      if (!S.online.matchStarted) {
        // Reprise après reconnexion : le premier snapshot fait foi.
        beginOnlineMatch();
      }
      S.online.playerJoined = true;
      applyRemoteSnapshot(snapshot);
    });
    return socket;
  }

  function showOnlinePanel() {
    document.querySelectorAll('.solo-only').forEach((element) => setHidden(element, true));
    setHidden(el.btnOnlineMenu, true);
    setHidden(el.onlinePanel, false);
    setOnlineStatus('Match gratuit, sans mise.');
  }

  function closeOnlineSocket(leave) {
    const socket = S.online.socket;
    const code = S.online.code;
    S.online.closed = true;
    S.online.socket = null;
    S.online.code = null;
    S.online.role = null;
    S.online.matchStarted = false;
    S.online.playerJoined = false;
    S.online.pendingInputs = [];
    if (socket) {
      try {
        if (leave && socket.connected && code) socket.emit('football:leave', { code });
      } catch (_) {
        // Le socket est déjà fermé.
      }
      socket.disconnect();
    }
  }

  function resetOnlinePanel() {
    closeOnlineSocket(true);
    Object.assign(S.online, {
      role: null,
      code: null,
      socket: null,
      playerJoined: false,
      remoteInput: { x: 0, z: 0, sprint: false },
      ballTarget: null,
      lastInputSent: 0,
      receivedSnapshot: false,
      receivedBallSnapshot: false,
      matchStarted: false,
      guestEndShown: false,
      endShown: false,
      closed: false,
      remoteAction: null,
      seq: 0,
      ack: [0, 0],
      acks: [0, 0],
      pendingInputs: [],
      lastPauseSent: 0,
      lastSetpieceKey: null,
      prevState: 'menu',
      prevScore: [0, 0],
    });
    setHidden(el.onlinePanel, true);
    setHidden(el.btnOnlineMenu, false);
    document.querySelectorAll('.solo-only').forEach((element) => setHidden(element, false));
    setHidden(el.onlineRoom, true);
    setHidden(el.btnOnlineStart, true);
    setHidden(el.btnOnlineCreate, false);
    document.querySelector('.online-divider')?.classList.remove('hidden');
    document.querySelector('.online-join')?.classList.remove('hidden');
    setOnlineStatus('Match gratuit, sans mise.');
    if (el.onlineCodeInput) el.onlineCodeInput.value = '';
    if (el.btnPenalties) {
      setHidden(el.btnPenalties, !(window.WLHost && typeof window.WLHost.postMessage === 'function'));
    }
  }

  function bindOnlineControls() {
    if (el.btnOnlineMenu) el.btnOnlineMenu.addEventListener('click', showOnlinePanel);
    if (el.btnOnlineBack) el.btnOnlineBack.addEventListener('click', resetOnlinePanel);
    if (el.btnOnlineCreate) el.btnOnlineCreate.addEventListener('click', () => {
      const socket = ensureFootballSocket();
      if (!socket) return;
      socket.emit('football:create', {}, (response) => {
        if (!response?.success) {
          setOnlineStatus(response?.message || 'Impossible de créer le salon.');
          return;
        }
        S.online.role = 'host';
        S.online.code = response.code;
        S.online.playerJoined = false;
        S.online.closed = false;
        S.online.matchStarted = false;
        S.online.endShown = false;
        S.online.pendingInputs = [];
        S.online.seq = 0;
        S.online.ack = [0, 0];
        S.online.acks = [0, 0];
        S.online.lastPauseSent = 0;
        S.online.ballTarget = null;
        el.onlineRoomCode.textContent = response.code;
        setHidden(el.onlineRoom, false);
        setHidden(el.btnOnlineStart, true);
        setHidden(el.btnOnlineCreate, true);
        document.querySelector('.online-divider')?.classList.add('hidden');
        document.querySelector('.online-join')?.classList.add('hidden');
        setOnlineStatus('Salon créé. Partage ce code à 6 chiffres à ton ami et attends sa connexion.');
      });
    });
    if (el.btnOnlineJoin) el.btnOnlineJoin.addEventListener('click', () => {
      const code = String(el.onlineCodeInput?.value || '').replace(/\D/g, '').slice(0, 6);
      if (code.length !== 6) {
        setOnlineStatus('Saisis les 6 chiffres du code reçu.');
        return;
      }
      const socket = ensureFootballSocket();
      if (!socket) return;
      socket.emit('football:join', { code }, (response) => {
        if (!response?.success) {
          setOnlineStatus(response?.message || 'Impossible de rejoindre ce salon.');
          return;
        }
        S.online.role = 'guest';
        S.online.code = response.code;
        S.online.playerJoined = true;
        S.online.closed = false;
        S.online.matchStarted = false;
        S.online.endShown = false;
        S.online.pendingInputs = [];
        S.online.seq = 0;
        S.online.ack = [0, 0];
        S.online.acks = [0, 0];
        S.online.lastPauseSent = 0;
        S.online.ballTarget = null;
        el.onlineRoomCode.textContent = response.code;
        setHidden(el.onlineRoom, false);
        setHidden(el.btnOnlineCreate, true);
        document.querySelector('.online-divider')?.classList.add('hidden');
        document.querySelector('.online-join')?.classList.add('hidden');
        setHidden(el.btnOnlineStart, true);
        if (response.status === 'playing' || response.status === 'finished') {
          beginOnlineMatch();
          if (response.snapshot) applyRemoteSnapshot(response.snapshot);
          setOnlineStatus('Reconnexion au match…');
        } else {
          setOnlineStatus('Salon rejoint. En attente du coup d’envoi de ton ami.');
        }
      });
    });
    if (el.btnOnlineStart) el.btnOnlineStart.addEventListener('click', () => {
      const socket = S.online.socket;
      if (!socket || S.online.role !== 'host') return;
      socket.emit('football:start', { code: S.online.code }, (response) => {
        if (!response?.success) setOnlineStatus(response?.message || 'Le match ne peut pas démarrer.');
      });
    });
  }

  function requestRematch() {
    if (isOnlineClient()) {
      if (!S.online.matchStarted) return;
      const socket = S.online.socket;
      if (!socket || !socket.connected) {
        setOnlineStatus('Connexion perdue : impossible de relancer le match.');
        return;
      }
      setOnlineStatus('Demande de revanche envoyée…');
      socket.emit('football:rematch', { code: S.online.code }, (response) => {
        if (response && !response.success) {
          setOnlineStatus(response.message || 'Impossible de relancer le match.');
        }
      });
      return;
    }
    startMatch();
  }

  // Contrôle effectif du joueur local : joystick tactile, ou clavier physique
  // (WASD / flèches) si le joystick est au repos, avec Maj pour sprinter.
  // Sur le joystick, le sprint s'enclenche quand l'utilisateur enfonce la
  // manette presque à fond VERS L'AVANT du joueur (haut de l'écran).
  function localControl() {
    let forward = input.x;
    let strafe = input.z;
    let sprint = input.sprint === true;
    const stickMagnitude = Math.hypot(forward, strafe);
    if (stickMagnitude >= 0.85 && forward >= 0.58) sprint = true;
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
    if (keys.ShiftLeft || keys.ShiftRight) sprint = true;
    return {
      x: clamp(Number(forward) || 0, -1, 1),
      z: clamp(Number(strafe) || 0, -1, 1),
      sprint: sprint,
    };
  }

  function sendOnlineInput(action, charge, extra) {
    const socket = S.online.socket;
    if (!isOnlineClient() || !S.online.matchStarted) return;
    if (!socket || !socket.connected) return;
    const now = performance.now();
    if (action === 'pause') {
      if (now - (S.online.lastPauseSent || 0) < 350) return;
      S.online.lastPauseSent = now;
    }
    const seq = (S.online.seq = (S.online.seq || 0) + 1);
    const local = localControl();
    const control = {
      x: local.x,
      z: local.z,
      sprint: local.sprint,
    };
    S.online.pendingInputs.push({
      seq: seq,
      control: control,
      sentAt: performance.now(),
      action: action || null,
    });
    if (S.online.pendingInputs.length > 180) {
      S.online.pendingInputs.splice(0, 30);
    }
    const payload = {
      x: control.x,
      z: control.z,
      sprint: control.sprint,
      action: action || null,
      charge: clamp(Number(charge) || 0, 0, 1),
      seq: seq,
    };
    if (extra && Number.isInteger(extra.index)) payload.index = extra.index;
    socket.emit('football:input', payload);
  }

  function withTeamControl(team, callback) {
    const previousControlled = S.controlled;
    const previousInput = { x: input.x, z: input.z, sprint: input.sprint };
    const previousRemoteAction = S.online.remoteAction;
    const target =
      team === controlledTeam() ? S.controlled : S.remoteControlled;
    if (!target) return;
    S.online.remoteAction = team;
    S.controlled = target;
    if (team !== controlledTeam()) {
      input.x = S.online.remoteInput.x;
      input.z = S.online.remoteInput.z;
      input.sprint = S.online.remoteInput.sprint;
    }
    try {
      callback();
    } finally {
      S.online.remoteAction = previousRemoteAction;
      S.controlled = previousControlled;
      input.x = previousInput.x;
      input.z = previousInput.z;
      input.sprint = previousInput.sprint;
    }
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
    closeOnlineSocket(true);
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

    function noiseBurst(duration, frequency, level, filterType, delay) {
      const ctx = ensure();
      const buffer = noise();
      if (!ctx || !buffer) return;
      const now = ctx.currentTime + Math.max(0, delay || 0);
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

    function whistle(long, delay) {
      if (S.muted) return;
      const duration = long ? 0.8 : 0.3;
      const when = Math.max(0, delay || 0);
      tone(2450, duration, { type: 'triangle', gain: 0.05, delay: when });
      tone(3050, duration * 0.9, {
        type: 'sine',
        gain: 0.034,
        delay: when + 0.01,
      });
      noiseBurst(duration * 0.8, 2600, 0.022, 'bandpass', when);
    }

    // Deux coups brefs : coup d’envoi ou remise en jeu après un but.
    function whistleRestart() {
      whistle(false, 0);
      whistle(false, 0.24);
    }

    // Trois coups longs : fin de match.
    function whistleEnd() {
      whistle(true, 0);
      whistle(true, 0.95);
      whistle(true, 1.9);
    }

    // Vague de ferveur : le public lâche un « youpi » puis redescend.
    function cheer(level) {
      if (S.muted) return;
      const strength = Math.max(0, Math.min(1, level === undefined ? 1 : level));
      const duration = 1.3 + strength * 0.9;
      noiseBurst(duration, 700, 0.045 + strength * 0.07, 'lowpass');
      noiseBurst(duration * 0.55, 1650, 0.016 + strength * 0.03, 'bandpass');
    }

    // Niveau de fond des supporters, lissé par l’appelant.
    let crowdSent = -1;

    function setCrowd(level) {
      if (!ambience || !context || S.muted) return;
      const value = Math.max(0, Math.min(1, level === undefined ? 0.35 : level));
      if (Math.abs(value - crowdSent) < 0.07) return;
      crowdSent = value;
      try {
        const now = context.currentTime;
        ambience.gain.gain.cancelScheduledValues(now);
        ambience.gain.gain.setValueAtTime(
          Math.max(0.0001, ambience.gain.gain.value),
          now,
        );
        ambience.gain.gain.linearRampToValueAtTime(0.026 + value * 0.085, now + 0.5);
      } catch (_) {
        // Contexte audio fermé entre-temps.
      }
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
      crowdSent = -1;
    }

    function stopAmbience() {
      if (!ambience || !context) return;
      crowdSent = -1;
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
      whistleRestart: whistleRestart,
      whistleEnd: whistleEnd,
      cheer: cheer,
      setCrowd: setCrowd,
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
    resetUserModes();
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

  function pickBenchCandidate(incoming, team) {
    const benchTeam = team === undefined ? 0 : team;
    const field = S.players.filter(
      (player) =>
        player.team === benchTeam && !player.isKeeper && !player.sentOff,
    );
    if (!field.length) return null;
    const sameRole = field.filter((player) => player.role === incoming.role);
    const pool = sameRole.length ? sameRole : field;
    return pool.slice().sort((a, b) => a.stamina - b.stamina)[0] || null;
  }

  function refreshBenchUi() {
    const benchTeam = isOnlineClient() ? localTeam() : 0;
    if (el.subsLeft) {
      el.subsLeft.textContent = S.subs[benchTeam] + ' / ' + MAX_SUBS;
    }
    if (!el.benchList) return;
    const bench = S.bench[benchTeam] || [];
    let html = '';
    bench.forEach((entry, index) => {
      const canSub = !entry.used && S.subs[benchTeam] < MAX_SUBS;
      const candidate = canSub ? pickBenchCandidate(entry, benchTeam) : null;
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
        S.subs[benchTeam] >= MAX_SUBS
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

  function userSubstitute(index, team) {
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('sub', 0, { index: index });
      return false;
    }
    const benchTeam = team === undefined ? 0 : team;
    if (!S.paused) return false;
    if (
      !['play', 'kickoff', 'goal', 'halftime', 'setpiece'].includes(S.state)
    ) {
      return false;
    }
    const incoming = S.bench[benchTeam] && S.bench[benchTeam][index];
    if (!incoming || incoming.used) return false;
    if (S.subs[benchTeam] >= MAX_SUBS) return false;
    const outgoing = pickBenchCandidate(incoming, benchTeam);
    if (!outgoing) return false;
    const previous = substituteFieldPlayer(outgoing, incoming);
    S.subs[benchTeam] += 1;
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
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('pause');
      return;
    }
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
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('pause');
      return;
    }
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
      // Modes de la touche B : élan de pressing, et garde « contenir ».
      pressBoost: 0,
      contain: false,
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

    // Bordure : pelouse plus sombre autour du terrain de jeu, qui sépare
    // la pelouse des gradins.
    const apron = new THREE.Mesh(
      new THREE.PlaneGeometry(PITCH.halfLength * 2 + 9, PITCH.halfWidth * 2 + 9),
      new THREE.MeshLambertMaterial({ color: 0x17512c }),
    );
    apron.rotation.x = -Math.PI / 2;
    apron.position.y = -0.012;
    group.add(apron);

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

    // Arc de la surface de réparation, autour du point de penalty.
    [-1, 1].forEach((side) => {
      const arc = new THREE.Mesh(
        new THREE.RingGeometry(
          2.5,
          2.64,
          32,
          1,
          side > 0 ? Math.PI / 2 : -Math.PI / 2,
          Math.PI,
        ),
        lineMaterial,
      );
      arc.rotation.x = -Math.PI / 2;
      arc.position.set(side * (PITCH.halfLength - 4), 0.02, 0);
      group.add(arc);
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

      const backWidth = PITCH.goalHalfWidth * 2;
      const back = new THREE.Mesh(
        new THREE.PlaneGeometry(backWidth, PITCH.goalHeight),
        netMaterial,
      );
      back.rotation.y = Math.PI / 2;
      back.position.set(side * PITCH.goalDepth, PITCH.goalHeight / 2, 0);
      goal.add(back);

      // Mailles du filet : bandes verticales et horizontales posées sur le
      // filet, pour un vrai filet plutôt qu'une vitre translucide.
      const strandMaterial = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.4,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const verticals = 6;
      for (let i = 1; i < verticals; i += 1) {
        const strip = new THREE.Mesh(
          new THREE.PlaneGeometry(0.04, PITCH.goalHeight),
          strandMaterial,
        );
        strip.rotation.y = Math.PI / 2;
        strip.position.set(
          side * PITCH.goalDepth,
          PITCH.goalHeight / 2,
          -PITCH.goalHalfWidth + (backWidth * i) / verticals,
        );
        goal.add(strip);
      }
      const horizontals = 4;
      for (let i = 1; i < horizontals; i += 1) {
        const strip = new THREE.Mesh(
          new THREE.PlaneGeometry(backWidth, 0.04),
          strandMaterial,
        );
        strip.rotation.y = Math.PI / 2;
        strip.position.set(
          side * PITCH.goalDepth,
          (PITCH.goalHeight * i) / horizontals,
          0,
        );
        goal.add(strip);
      }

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

  // Couleurs des sections de sièges et des maillots du public.
  const CROWD_COLORS = [
    0xe63946, 0xf4a300, 0x2a9d8f, 0x4361ee, 0xf72585,
    0x80ed99, 0xffdd00, 0xf2f2f7, 0x9d4edd, 0xff7b00,
  ];
  const SKIN_COLORS = [0xf1c27d, 0xe0ac69, 0xc68642, 0x8d5524, 0xffdbac];

  // Géométries et matériaux partagés par toute la foule : un seul couple
  // d'objets pour les ~150 supporters, mémoire et shaders réduits.
  const crowdAssets = { body: null, head: null, skins: null, shirts: null };

  function buildStadium() {
    const group = new THREE.Group();
    const concrete = new THREE.MeshLambertMaterial({ color: 0x241c33 });
    const roofMaterial = new THREE.MeshLambertMaterial({ color: 0x120e1e });
    const seatMaterials = CROWD_COLORS.map(
      (color) => new THREE.MeshLambertMaterial({ color: color }),
    );
    const skinMaterials = SKIN_COLORS.map(
      (color) => new THREE.MeshLambertMaterial({ color: color }),
    );

    if (!crowdAssets.body) {
      crowdAssets.body = new THREE.BoxGeometry(0.34, 0.62, 0.3);
      crowdAssets.head = new THREE.SphereGeometry(0.16, 6, 5);
      crowdAssets.skins = skinMaterials;
      crowdAssets.shirts = seatMaterials;
    }

    // Supporters animés : { mesh, baseY, phase, speed }.
    S.crowdFans = [];

    const rows = 5;
    const blocks = [
      { x: 0, z: -(PITCH.halfWidth + 5), w: PITCH.halfLength * 2 + 12, d: 5, axis: 'x', dir: -1 },
      { x: 0, z: PITCH.halfWidth + 5, w: PITCH.halfLength * 2 + 12, d: 5, axis: 'x', dir: 1 },
      { x: -(PITCH.halfLength + 6), z: 0, w: 5, d: PITCH.halfWidth * 2 + 8, axis: 'z', dir: -1 },
      { x: PITCH.halfLength + 6, z: 0, w: 5, d: PITCH.halfWidth * 2 + 8, axis: 'z', dir: 1 },
    ];

    blocks.forEach((block, blockIndex) => {
      const alongX = block.axis === 'x';
      const span = alongX ? block.w : block.d;
      // Sections de sièges d'environ 12 m, peintes en couleurs vives comme
      // dans un vrai stade (bloc or, bloc rouge, bloc bleu…).
      const sections = Math.max(3, Math.round(span / 12));
      const sectionSpan = span / sections;
      const stepGeometry = new THREE.BoxGeometry(block.w, 1, block.d);

      for (let row = 0; row < rows; row += 1) {
        const height = 1.2 + row * 0.9;
        const offset = 1.2 + row * 0.8;
        const centerX = block.x + (alongX ? 0 : block.dir * offset);
        const centerZ = block.z + (alongX ? block.dir * offset : 0);

        // Marche en béton.
        const step = new THREE.Mesh(stepGeometry, concrete);
        step.scale.y = height;
        step.position.set(centerX, height / 2, centerZ);
        group.add(step);

        // Bande de sièges colorés sur l'arête de la marche.
        for (let s = 0; s < sections; s += 1) {
          const seat = new THREE.Mesh(
            new THREE.BoxGeometry(
              alongX ? sectionSpan * 0.94 : block.d * 0.86,
              0.4,
              alongX ? block.d * 0.86 : sectionSpan * 0.94,
            ),
            seatMaterials[(s + blockIndex * 3 + row) % seatMaterials.length],
          );
          const along = -span / 2 + sectionSpan * (s + 0.5);
          seat.position.set(
            centerX + (alongX ? along : 0),
            height + 0.2,
            centerZ + (alongX ? 0 : along),
          );
          group.add(seat);
        }

        // Supporters sur les deux premières rangées (les plus visibles).
        if (row < 2) {
          const count = Math.max(3, Math.floor(span / 2.2));
          for (let i = 0; i < count; i += 1) {
            const fan = new THREE.Group();
            const shirtIndex = (i + row * 4 + blockIndex * 3) % seatMaterials.length;
            const body = new THREE.Mesh(crowdAssets.body, seatMaterials[shirtIndex]);
            body.position.y = 0.31;
            const head = new THREE.Mesh(
              crowdAssets.head,
              skinMaterials[(i * 3 + blockIndex) % skinMaterials.length],
            );
            head.position.y = 0.78;
            fan.add(body);
            fan.add(head);
            const along = -span / 2 + (span / count) * (i + 0.5);
            const baseY = height + 0.4;
            fan.position.set(
              centerX + (alongX ? along : 0) + (i % 2 ? 0.24 : -0.24) * (alongX ? 0 : 1),
              baseY,
              centerZ + (alongX ? (i % 2 ? 0.24 : -0.24) : along),
            );
            group.add(fan);
            S.crowdFans.push({
              mesh: fan,
              baseY: baseY,
              phase: (i * 1.7 + blockIndex * 2.3 + row) % (Math.PI * 2),
              speed: 1.6 + ((i * 7 + row * 13) % 10) * 0.14,
            });
          }
        }
      }

      // Toit au-dessus des gradins, porté par le haut du dernier gradin.
      const roofOffset = 1.2 + (rows - 1) * 0.8;
      const roof = new THREE.Mesh(
        new THREE.BoxGeometry(alongX ? block.w + 3 : block.d + 3, 0.5, alongX ? block.d + 4 : block.w + 4),
        roofMaterial,
      );
      roof.position.set(
        block.x + (alongX ? 0 : block.dir * (roofOffset + 1.6)),
        1.2 + (rows - 1) * 0.9 + 2.6,
        block.z + (alongX ? block.dir * (roofOffset + 1.6) : 0),
      );
      group.add(roof);
    });

    // Pancartes de publicité tout autour du terrain.
    const adColors = [0xf2f2f7, 0xf4a300, 0xe63946, 0x2a9d8f, 0x4361ee];
    const adMaterial = (index) =>
      new THREE.MeshBasicMaterial({ color: adColors[index % adColors.length] });
    const adRuns = [
      { x: 0, z: -(PITCH.halfWidth + 1.6), w: PITCH.halfLength * 2, d: 0.3, axis: 'x' },
      { x: 0, z: PITCH.halfWidth + 1.6, w: PITCH.halfLength * 2, d: 0.3, axis: 'x' },
      { x: -(PITCH.halfLength + 1.6), z: 0, w: 0.3, d: PITCH.halfWidth * 2, axis: 'z' },
      { x: PITCH.halfLength + 1.6, z: 0, w: 0.3, d: PITCH.halfWidth * 2, axis: 'z' },
    ];
    adRuns.forEach((run, runIndex) => {
      const span = run.axis === 'x' ? run.w : run.d;
      const count = Math.max(4, Math.round(span / 7));
      const cell = span / count;
      for (let i = 0; i < count; i += 1) {
        const board = new THREE.Mesh(
          new THREE.BoxGeometry(run.axis === 'x' ? cell * 0.96 : 0.3, 0.62, run.axis === 'x' ? 0.3 : cell * 0.96),
          adMaterial(i + runIndex * 2),
        );
        const along = -span / 2 + cell * (i + 0.5);
        board.position.set(
          run.x + (run.axis === 'x' ? along : 0),
          0.34,
          run.z + (run.axis === 'x' ? 0 : along),
        );
        group.add(board);
      }
    });

    // Drapeaux de coin.
    const flagPole = new THREE.CylinderGeometry(0.05, 0.05, 1.5, 5);
    const flagPoleMaterial = new THREE.MeshLambertMaterial({ color: 0xf7fbff });
    const flagColors = [0xf4a300, 0xe63946, 0x4361ee, 0x80ed99];
    [
      [-PITCH.halfLength, -PITCH.halfWidth],
      [PITCH.halfLength, -PITCH.halfWidth],
      [-PITCH.halfLength, PITCH.halfWidth],
      [PITCH.halfLength, PITCH.halfWidth],
    ].forEach(([x, z], index) => {
      const pole = new THREE.Mesh(flagPole, flagPoleMaterial);
      pole.position.set(x, 0.75, z);
      group.add(pole);
      const flag = new THREE.Mesh(
        new THREE.BoxGeometry(0.5, 0.34, 0.04),
        new THREE.MeshLambertMaterial({ color: flagColors[index % flagColors.length] }),
      );
      flag.position.set(x + (x > 0 ? -0.27 : 0.27), 1.32, z);
      group.add(flag);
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

  // Ferveur du public : les supporters sautent en rythme selon S.crowd.
  function updateCrowdVisual(dt) {
    const fans = S.crowdFans;
    if (!fans || !fans.length) return;
    S.crowdClock = (S.crowdClock || 0) + dt;
    const level = clamp(S.crowd || 0, 0, 1);
    for (let i = 0; i < fans.length; i += 1) {
      const fan = fans[i];
      const wave = Math.sin(S.crowdClock * fan.speed + fan.phase);
      fan.mesh.position.y = fan.baseY + Math.max(0, wave) * (0.03 + level * 0.26);
    }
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
    const shirtColor = player.isKeeper ? team.keeper : team.shirt;
    const shortColor = player.isKeeper ? 0x241a33 : team.shorts;
    const skinColor = SKIN[(player.index + player.team * 2) % SKIN.length];

    const shadow = addFakeShadow(group, 0.62, 0.34);

    const shirtMaterial = new THREE.MeshLambertMaterial({ color: shirtColor });
    const shortMaterial = new THREE.MeshLambertMaterial({ color: shortColor });
    const trimMaterial = new THREE.MeshLambertMaterial({ color: team.trim });
    const skinMaterial = new THREE.MeshLambertMaterial({ color: skinColor });
    const bootMaterial = new THREE.MeshLambertMaterial({ color: 0x14141a });
    const hairMaterial = new THREE.MeshLambertMaterial({
      color: HAIR[(player.index + player.team * 3) % HAIR.length],
    });

    // Jambes : cuisse (pivoted à la hanche) + genou (pivoted) avec mollet
    // et chaussure. Deux pivots par jambe pour une course naturelle.
    const legPivots = [];
    const kneePivots = [];
    [-1, 1].forEach((side) => {
      const hip = new THREE.Group();
      hip.position.set(side * 0.14, 0.62, 0);
      const thigh = new THREE.Mesh(
        new THREE.CylinderGeometry(0.115, 0.1, 0.32, 6),
        shortMaterial,
      );
      thigh.position.y = -0.16;
      hip.add(thigh);

      const knee = new THREE.Group();
      knee.position.y = -0.32;
      const calf = new THREE.Mesh(
        new THREE.CylinderGeometry(0.095, 0.072, 0.3, 6),
        shirtMaterial,
      );
      calf.position.y = -0.14;
      knee.add(calf);
      const boot = new THREE.Mesh(
        new THREE.BoxGeometry(0.15, 0.09, 0.27),
        bootMaterial,
      );
      boot.position.set(0, -0.31, 0.05);
      knee.add(boot);
      hip.add(knee);

      group.add(hip);
      legPivots.push(hip);
      kneePivots.push(knee);
    });

    // Hanches (short) et torse (maillot).
    const hips = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.26, 0.26, 8),
      shortMaterial,
    );
    hips.position.y = 0.66;
    group.add(hips);

    const torso = new THREE.Mesh(
      new THREE.CylinderGeometry(0.23, 0.27, 0.52, 8),
      shirtMaterial,
    );
    torso.position.y = 1.0;
    group.add(torso);

    const collar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.16, 0.19, 0.09, 8),
      trimMaterial,
    );
    collar.position.y = 1.3;
    group.add(collar);

    // Bras : épaule (pivote) + coude (pivote), manche du maillot, avant-bras
    // à la peau.
    const armPivots = [];
    const forearmPivots = [];
    [-1, 1].forEach((side) => {
      const shoulder = new THREE.Group();
      shoulder.position.set(side * 0.26, 1.2, 0);
      const sleeve = new THREE.Mesh(
        new THREE.CylinderGeometry(0.077, 0.066, 0.2, 6),
        shirtMaterial,
      );
      sleeve.position.y = -0.1;
      shoulder.add(sleeve);

      const elbow = new THREE.Group();
      elbow.position.y = -0.2;
      const forearm = new THREE.Mesh(
        new THREE.CylinderGeometry(0.058, 0.05, 0.27, 6),
        skinMaterial,
      );
      forearm.position.y = -0.135;
      elbow.add(forearm);
      shoulder.add(elbow);

      shoulder.rotation.z = side * 0.15;
      group.add(shoulder);
      armPivots.push(shoulder);
      forearmPivots.push(elbow);
    });

    // Tête mobile : crâne, cheveux et yeux tournés vers l'avant (+z).
    const headPivot = new THREE.Group();
    headPivot.position.y = 1.34;
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(0.19, 10, 8),
      skinMaterial,
    );
    head.position.y = 0.17;
    headPivot.add(head);

    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.196, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.55),
      hairMaterial,
    );
    hair.position.y = 0.18;
    headPivot.add(hair);

    const eyeMaterial = new THREE.MeshLambertMaterial({ color: 0x141018 });
    [-0.068, 0.068].forEach((x) => {
      const eye = new THREE.Mesh(
        new THREE.SphereGeometry(0.033, 6, 5),
        eyeMaterial,
      );
      eye.position.set(x, 0.18, 0.158);
      headPivot.add(eye);
    });
    group.add(headPivot);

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
    player.anim = {
      legs: legPivots,
      knees: kneePivots,
      arms: armPivots,
      forearms: forearmPivots,
      head: headPivot,
      torso,
      phase: Math.random() * Math.PI * 2,
      kick: 0,
    };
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
    S.ballShadow = shadow;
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
    Sound.whistleRestart();
    Sound.startAmbience();
    Sound.cheer(0.4);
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
    resetUserModes();
    S.remoteSwitchLock = 0;
    S.remoteControlled = null;
    S.online.receivedSnapshot = false;
    S.online.receivedBallSnapshot = false;
    S.online.ballTarget = null;
    S.online.remoteInput = { x: 0, z: 0, sprint: false };
    S.online.guestEndShown = false;
    S.online.endShown = false;
    S.online.pendingInputs = [];
    S.online.ack = [0, 0];
    S.online.acks = [0, 0];
    S.online.lastSetpieceKey = null;
    S.online.prevState = 'menu';
    S.online.prevScore = [0, 0];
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
    updateControlledPlayer(controlledTeam());
    if ((S.online.role === 'host' || S.online.role === 'server') && S.online.playerJoined) {
      updateControlledPlayer(1);
    }
    updateCamera(1);
    updateHud();
    Sound.whistleRestart();
    Sound.startAmbience();
    Sound.cheer(0.5);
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
      Sound.cheer(0.4);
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
    Sound.whistleEnd();
    Sound.stopAmbience();
    Sound.cheer(0.7);
    if (isOnlineClient()) {
      S.online.endShown = true;
      S.online.pendingInputs = [];
    }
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
    setHidden(el.btnReplay, false);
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

  // Joueur crédité du but : celui qui était le plus proche du ballon dans
  // l’équipe qui marque (le ballon est libre au moment du but).
  function pickScorer(team) {
    const candidates = S.players.filter(
      (player) => player.team === team && !player.sentOff,
    );
    if (!candidates.length) return null;
    if (S.ball && S.ball.owner && S.ball.owner.team === team) {
      return S.ball.owner;
    }
    let best = null;
    let bestGap = Infinity;
    candidates.forEach((player) => {
      const gap = Math.hypot(player.x - S.ball.x, player.z - S.ball.z);
      if (gap < bestGap) {
        bestGap = gap;
        best = player;
      }
    });
    return best;
  }

  function scoreGoal(team) {
    if (S.state !== 'play') return;
    S.score[team] += 1;
    S.lastScorer = team;
    S.state = 'goal';
    S.goalTimer = 2.8;
    S.goalCeleb = 0;
    S.scorerPlayer = pickScorer(team);
    S.screenShake = 0.55;
    S.goalFlash = 1;
    cancelCharge();

    const scorer = TEAMS[team];
    if (el.goalTeam) {
      el.goalTeam.textContent =
        (S.scorerPlayer ? S.scorerPlayer.name + ' · ' : '') + scorer.name;
    }
    setHidden(el.goalBanner, false);
    setHidden(el.controls, true);
    if (S.passRing) S.passRing.visible = false;
    if (S.ball) {
      S.ball.owner = null;
      // La balle conserve une fraction de sa vitesse : elle va lentement
      // se loger au fond du filet (voir updateCelebrationBall).
      S.ball.vx *= 0.2;
      S.ball.vz *= 0.2;
    }
    Sound.goal();
    Sound.cheer(1);
    Sound.whistle(false, 1.1);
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
    // L’arbitre autorise la reprise au centre.
    Sound.whistleRestart();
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
    if (S.remoteControlled === player) {
      S.remoteControlled = null;
      S.remoteSwitchLock = 0;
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

    const giveSetpieceToHuman = (player) => {
      if (team === 0) {
        S.controlled = player;
        S.switchLock = 0;
        return true;
      }
      if (
        (S.online.role === 'host' || S.online.role === 'server') &&
        S.online.playerJoined &&
        team === 1
      ) {
        S.remoteControlled = player;
        S.remoteSwitchLock = 0;
        return true;
      }
      S.controlled = null;
      return false;
    };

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
      if (!giveSetpieceToHuman(taker)) {
        taker.aiTimer = 0.5;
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
      if (!giveSetpieceToHuman(taker)) {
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
      if (!giveSetpieceToHuman(thrower)) {
        thrower.aiTimer = 0.35;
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
      if (giveSetpieceToHuman(kicker)) {
        ball.owner = kicker;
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
      if (!giveSetpieceToHuman(keeper)) S.controlled = null;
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
    if (player) {
      player.kickCooldown = 0.42;
      if (player.anim) player.anim.kick = 0.3;
    }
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
    if (S.online.role && S.online.playerJoined && S.online.matchStarted) return;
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
        (S.foulCooldown > 0 ? 0 : 0.22) + (1 - challenger.stamina) * 0.06;
      if (Math.random() < foulChance) {
        commitFoul(challenger, owner, 'auto');
      } else {
        stealBall(challenger, owner, false);
      }
    }
  }

  function userTackle() {
    if (S.state !== 'play' || S.paused) return;
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('tackle');
      return;
    }
    const player = S.controlled;
    if (!player || player.isKeeper) return;
    const team = player.team;
    const ball = S.ball;
    if (ball.owner === player) {
      showToast('GARDE LE BALLON', 750);
      return;
    }
    if (player.tackleCooldown > 0 || player.lungeTimer > 0) return;
    const owner = ball.owner;
    if (owner && owner.team === team) return;
    player.tackleCooldown = 1.05;
    if (owner && owner.team !== team) {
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
    const owner = ball.owner && ball.owner.team !== player.team ? ball.owner : null;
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

  // Pendant la célébration, le ballon retombe au ralenti et vient se loger
  // au fond du filet. Aucune règle de jeu n’est évaluée ici.
  function updateCelebrationBall(dt) {
    const ball = S.ball;
    if (!ball || ball.owner) return;
    const step = dt * 0.45;
    ball.x += ball.vx * step;
    ball.z += ball.vz * step;
    ball.y += ball.vy * step;
    if (ball.y > BALL_RADIUS) {
      ball.vy -= 20 * step;
    }
    if (ball.y < BALL_RADIUS) {
      ball.y = BALL_RADIUS;
      ball.vy = Math.abs(ball.vy) > 1.6 ? -ball.vy * 0.42 : 0;
      ball.vx *= Math.exp(-4 * step);
      ball.vz *= Math.exp(-4 * step);
    }
    const damping = Math.exp(-1.05 * step);
    ball.vx *= damping;
    ball.vz *= damping;

    const netX = PITCH.halfLength + 0.85;
    if (Math.abs(ball.x) > netX) {
      ball.x = Math.sign(ball.x) * netX;
      ball.vx = -ball.vx * 0.18;
    }
    const netZ = PITCH.goalHalfWidth - 0.2;
    if (Math.abs(ball.z) > netZ) {
      ball.z = Math.sign(ball.z) * netZ;
      ball.vz = -ball.vz * 0.18;
    }

    if (S.ballMesh) S.ballMesh.position.set(ball.x, ball.y - BALL_RADIUS, ball.z);
    if (S.ballSpin) {
      const roll = step / BALL_RADIUS;
      S.ballSpin.rotation.z -= ball.vx * roll;
      S.ballSpin.rotation.x += ball.vz * roll;
    }
    if (S.ballShadow) {
      const lift = Math.max(0, ball.y - BALL_RADIUS);
      S.ballShadow.position.y = 0.014 - lift;
      const spread = 1 + Math.min(1.4, lift * 0.28);
      S.ballShadow.scale.set(spread, spread, 1);
      if (S.ballShadow.material) {
        S.ballShadow.material.opacity = Math.max(0.08, 0.3 - lift * 0.1);
      }
    }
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
      S.ballMesh.position.set(ball.x, ball.y - BALL_RADIUS, ball.z);
      const speed = Math.hypot(ball.vx, ball.vz);
      if (S.ballSpin && speed > 0.5) {
        const roll = dt / BALL_RADIUS;
        S.ballSpin.rotation.z -= ball.vx * roll;
        S.ballSpin.rotation.x += ball.vz * roll;
      }
      if (S.ballShadow) {
        const lift = Math.max(0, ball.y - BALL_RADIUS);
        S.ballShadow.position.y = 0.014 - lift;
        const spread = 1 + Math.min(1.4, lift * 0.28);
        S.ballShadow.scale.set(spread, spread, 1);
        if (S.ballShadow.material) S.ballShadow.material.opacity = Math.max(0.08, 0.3 - lift * 0.1);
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

  /**
   * Point où le ballon croise la ligne de but si sa trajectoire vise le but.
   * Attendre le ballon fait toujours arriver le gardien en retard : il part
   * vers le point de croisement dès que le tir est engagé.
   */
  function keeperIntercept(player) {
    const ball = S.ball;
    if (ball.owner) return null;
    const goalX = ownGoalX(player.team);
    const toward = goalX - ball.x;
    if (Math.abs(ball.vx) < 4.5 || Math.sign(ball.vx) !== Math.sign(toward)) {
      return null;
    }
    const t = toward / ball.vx;
    if (t <= 0 || t > 1.7) return null;
    // Trajectoire trop tendue : le ballon passe au-dessus du but.
    const yAt = ball.y + ball.vy * t - 10 * t * t;
    if (yAt > PITCH.goalHeight + 0.2) return null;
    const z = ball.z + ball.vz * t;
    if (Math.abs(z) > PITCH.goalHalfWidth + 1.5) return null;
    return {
      z: clamp(z, -PITCH.goalHalfWidth + 0.3, PITCH.goalHalfWidth - 0.3),
      t,
    };
  }

  function keeperTarget(player) {
    const goalX = ownGoalX(player.team);
    const attack = attackDir(player.team);
    const ball = S.ball;
    const threat = Math.abs(ball.x - goalX) < 11;
    const goalGap = Math.hypot(ball.x - goalX, ball.z);

    // Adversaires à moins de 6,5 m du ballon : sert à savoir si la zone est
    // vide (sortie utile) ou si un attaquant est seul face au but (1c1).
    let rivalsNearBall = 0;
    let supportGap = Infinity;
    S.players.forEach((other) => {
      if (other.team === player.team) return;
      const gap = Math.hypot(other.x - ball.x, other.z - ball.z);
      if (gap < 6.5) rivalsNearBall += 1;
      if (ball.owner && other !== ball.owner && gap < supportGap) {
        supportGap = gap;
      }
    });

    // Sortie : ballon libre dans la surface et aucun adversaire en mesure de
    // le récupérer. Le gardien va au ballon au lieu d'attendre sur sa ligne.
    const rush = !ball.owner && goalGap < 7.5 && (rivalsNearBall === 0 || goalGap < 4.2);
    // 1c1 : un porteur seul approche, sans soutien à moins de 6,5 m.
    const oneOnOne =
      !!ball.owner &&
      ball.owner.team !== player.team &&
      Math.abs(ball.x - goalX) < 10 &&
      supportGap > 6.5;

    const intercept = keeperIntercept(player);
    if (rush && !(intercept && intercept.t < 1.15)) {
      return { x: ball.x, z: ball.z, rush: true };
    }
    if (intercept) {
      // Le tir est engagé : le gardien part sur le point de croisement, pas
      // sur la position actuelle du ballon qui sera déjà passée.
      return {
        x: goalX + attack * 0.55,
        z: intercept.z,
        rush: false,
        dive: intercept.t < 1,
      };
    }

    let targetX = goalX + attack * (oneOnOne ? 3.2 : 0.7);
    let targetZ = clamp(
      ball.z * (threat ? 0.9 : 0.5),
      -PITCH.goalHalfWidth + 0.5,
      PITCH.goalHalfWidth - 0.5,
    );
    if (oneOnOne) {
      // Dans le 1c1 le gardien réduit l'angle : il avance vers le ballon et
      // se place sur la ligne ballon-poteau plutôt que de rester centré.
      const bearing = clamp((ball.z - targetZ) * 0.4, -2.4, 2.4);
      targetZ = clamp(
        targetZ + bearing,
        -PITCH.goalHalfWidth + 0.4,
        PITCH.goalHalfWidth - 0.4,
      );
    }
    if (ball.owner && ball.owner.team === player.team) {
      targetX = goalX + attack * 0.8;
      targetZ = clamp(ball.z * 0.35, -2.4, 2.4);
    }
    return { x: targetX, z: targetZ, rush: false, dive: false };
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

  /**
   * Utilité d'un coéquipier comme cible de passe : avancée vers le but,
   * espace autour du receveur et distance raisonnable. Le gardien est très
   * défavorisé : on ne lui revient que si personne d'autre n'est libre.
   */
  function passValue(passer, mate) {
    const direction = attackDir(passer.team);
    const gap = Math.hypot(mate.x - passer.x, mate.z - passer.z) || 1;
    const rival = nearestOpponent(mate, 99);
    const pressure = rival ? Math.hypot(rival.x - mate.x, rival.z - mate.z) : 9;
    const advance = (mate.x - passer.x) * direction;
    const towardGoal = (opponentGoalX(passer.team) - mate.x) * direction * 0.05;
    return (
      Math.min(pressure, 9) * 0.42 +
      Math.min(advance, 14) * 0.3 +
      towardGoal -
      gap * 0.05 -
      (mate.isKeeper ? 7 : 0)
    );
  }

  /** Meilleur coéquipier libre, ou null. */
  function pickAiPassMate(player) {
    let best = null;
    let bestScore = -Infinity;
    S.players.forEach((mate) => {
      if (mate === player || mate.team !== player.team) return;
      const gap = Math.hypot(mate.x - player.x, mate.z - player.z);
      if (gap < 1.6 || gap > 26) return;
      const score = passValue(player, mate);
      if (score > bestScore) {
        bestScore = score;
        best = mate;
      }
    });
    return best;
  }

  function aiPass(player) {
    const mate = pickAiPassMate(player) || nearestTeammate(player, false);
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
        // Dégagement raté : plus la pression est forte, plus la relance est
        // risquée. Seul un gardien tranquille sort le ballon proprement.
        const pressure = nearestOpponent(player, 6);
        const errand = pressure ? 0.26 : 0.05;
        if (Math.random() < errand) {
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
          const mate = pickAiPassMate(player) || nearestTeammate(player, false);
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
      reaction = gapToGoal > 10 ? 0.75 : gapToGoal > 5 ? 0.6 : 0.48;
    }
    const keeperScale = player.team === 1 ? difficulty().keeper : 1;
    // Sortie sur ballon libre ou plongeon sur tir engagé : le gardien
    // accélère franchement, hésiter coûte un but.
    const boost = target.rush ? 1.38 : target.dive ? 1.12 : 1;
    const speed =
      (gap > 3 ? player.speed * 1.15 : player.speed) *
      reaction *
      keeperScale *
      boost;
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

  /**
   * Placement d'un joueur sans ballon, selon son rôle :
   * - défenseur : marquage de l'adversaire assigné, sinon sa zone ;
   * - milieu : il referme un tiers de l'écart vers le porteur ;
   * - attaquant : il garde la hauteur pour appeler la passe.
   * Avant, tout le monde revenait sur un même repli : l'attaquant descendait
   * dans la défense et le bloc était compact sans jamais être utile.
   */
  function shapeTarget(player, duty, attack) {
    const ball = S.ball;
    const formationX = player.homeX + ball.x * 0.34;
    const formationZ = player.homeZ + ball.z * 0.26;

    if (player.role === 'defender') {
      const mark = duty.marks.get(player);
      if (mark) {
        const goalX = ownGoalX(player.team);
        const dx = goalX - mark.x;
        const dz = -mark.z;
        const len = Math.hypot(dx, dz) || 1;
        return {
          x: clamp(mark.x + (dx / len) * 2.1, -15.5, 15.5),
          z: clamp(mark.z + (dz / len) * 2.1, -10.5, 10.5),
        };
      }
      return {
        x: clamp(formationX, -15.5, 15.5),
        z: clamp(formationZ, -10.5, 10.5),
      };
    }

    if (
      player.role === 'forward' &&
      ball.owner &&
      ball.owner.team !== player.team
    ) {
      // Garde la hauteur : le ballon vient à lui, pas l'inverse. La borne est
      // exprimée dans le sens de l'attaque, sinon la seconde mi-temps (les
      // équipes changent de côté) pousserait l'attaquant vers son propre but.
      const holdLimit = player.homeX - attack * 1.4;
      const holdHigh =
        attack > 0
          ? Math.max(formationX, holdLimit)
          : Math.min(formationX, holdLimit);
      return {
        x: clamp(holdHigh + attack * 1.6, -15.5, 15.5),
        z: clamp(formationZ, -10.5, 10.5),
      };
    }

    if (
      player.role === 'midfielder' &&
      ball.owner &&
      ball.owner.team !== player.team
    ) {
      return {
        x: clamp(formationX + (ball.x - formationX) * 0.3, -15.5, 15.5),
        z: clamp(formationZ + (ball.z - formationZ) * 0.3, -10.5, 10.5),
      };
    }

    return {
      x: clamp(formationX, -15.5, 15.5),
      z: clamp(formationZ, -10.5, 10.5),
    };
  }

  /**
   * Attribution des marquages de la ligne défensive : chaque défenseur prend
   * l'adversaire le plus proche de sa zone, sans jamais en doubler un autre.
   */
  function defensiveMarks(team) {
    const marks = new Map();
    const rivals = [];
    S.players.forEach((other) => {
      if (other.team !== team) rivals.push(other);
    });
    if (!rivals.length) return marks;
    const claimed = new Set();
    S.players.forEach((defender) => {
      if (defender.team !== team || defender.isKeeper) return;
      if (defender.role !== 'defender') return;
      let best = null;
      let bestGap = 7;
      for (let i = 0; i < rivals.length; i += 1) {
        const rival = rivals[i];
        if (claimed.has(rival)) continue;
        const gap = Math.hypot(
          rival.x - defender.homeX,
          rival.z - defender.homeZ,
        );
        if (gap < bestGap) {
          bestGap = gap;
          best = rival;
        }
      }
      if (best) {
        claimed.add(best);
        marks.set(defender, best);
      }
    });
    return marks;
  }

  function updateOutfield(player, dt, duty) {
    const ball = S.ball;
    const attack = attackDir(player.team);
    const goalX = opponentGoalX(player.team);
    const aiTeam = player.team === 1;
    const diff = difficulty();
    const speedScale = aiTeam ? diff.aiSpeed : 1;
    const decisionScale = aiTeam ? diff.decision : 1;
    const chasing = duty.chaser === player;
    const pressing = duty.presser === player;

    if (ball.owner === player) {
      const goalZ = randomRange(-1.6, 1.6);
      const dx = goalX - player.x;
      const dz = goalZ - player.z;
      const gap = Math.hypot(dx, dz) || 1;
      const speed = player.speed * (0.88 + player.stamina * 0.08) * speedScale;
      const inRange =
        Math.abs(goalX - player.x) < (aiTeam ? diff.shootRange : 9.5);
      let aimX = player.x + (dx / gap) * 6;
      let aimZ = player.z + (dz / gap) * 6;
      // Dribble : au lieu de foncer dans le défenseur, le porteur décale sa
      // trajectoire sur le côté et contourne.
      if (!inRange) {
        const rival = nearestOpponent(player, 2.6);
        if (rival) {
          const rx = player.x - rival.x;
          const rz = player.z - rival.z;
          const rl = Math.hypot(rx, rz) || 1;
          const evade = clamp(2.6 - rl, 0, 2.6);
          aimX += (-rz / rl) * evade;
          aimZ += (rx / rl) * evade;
        }
      }
      movePlayer(player, aimX, aimZ, speed, dt);

      player.aiTimer -= dt;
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

    // Ballon libre : le premier joueur l'anticipe, le second ferre l'angle
    // derrière lui au lieu de rester cloué sur sa zone.
    if (!ball.owner && (chasing || pressing)) {
      const lead = pressing ? 0.16 : 0.32;
      movePlayer(
        player,
        ball.x + ball.vx * lead,
        ball.z + ball.vz * lead,
        player.speed * (pressing ? 1.0 : 1.06) * speedScale,
        dt,
      );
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
      if (chasing || pressing) {
        // Un seul homme pressait avant : le porteur était dégagé en une
        // passe. Le second court dessus aussi, mais en retrait.
        movePlayer(
          player,
          ball.owner.x,
          ball.owner.z,
          player.speed * (pressing ? 0.96 : 1) * speedScale,
          dt,
        );
        return;
      }
      const target = shapeTarget(player, duty, attack);
      movePlayer(
        player,
        target.x,
        target.z,
        player.speed * 0.92 * speedScale,
        dt,
      );
      return;
    }

    const target = shapeTarget(player, duty, attack);
    movePlayer(player, target.x, target.z, player.speed * 0.9 * speedScale, dt);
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

  /**
   * Second joueur envoyé au ballon. Un pressing à un seul homme laissait le
   * porteur dégagé en une passe : un partenaire ferme maintenant l'angle en
   * retrait, sans que le défenseur quitte sa ligne sans raison.
   */
  function pickPresser(team, chaser) {
    const ball = S.ball;
    if (ball.owner && ball.owner.team === team) return null;
    let best = null;
    let bestGap = Infinity;
    S.players.forEach((player) => {
      if (player.team !== team || player.isKeeper || player === chaser) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      const duty = player.role === 'defender' ? 5 : 0;
      const score = gap + duty;
      if (score < bestGap) {
        bestGap = score;
        best = player;
      }
    });
    return best && bestGap < 14 ? best : null;
  }

  function controlledTeam() {
    return S.online.role === 'guest' ? 1 : 0;
  }

  function getTeamControl(team) {
    return team === controlledTeam() ? S.controlled : S.remoteControlled;
  }

  function setTeamControl(team, player) {
    if (team === controlledTeam()) S.controlled = player;
    else S.remoteControlled = player;
  }

  function updateControlledPlayer(team) {
    const selectedTeam = team === undefined ? controlledTeam() : team;
    const ball = S.ball;
    const current = getTeamControl(selectedTeam);
    const switchLock = selectedTeam === 0 ? S.switchLock : S.remoteSwitchLock;
    if (ball.owner && ball.owner.team === selectedTeam && !ball.owner.isKeeper) {
      setTeamControl(selectedTeam, ball.owner);
      if (selectedTeam === 0) S.switchLock = 0;
      else S.remoteSwitchLock = 0;
      return;
    }
    if (
      switchLock > 0 &&
      current &&
      current.team === selectedTeam &&
      !current.isKeeper
    ) {
      return;
    }
    let best = null;
    let bestGap = Infinity;
    S.players.forEach((player) => {
      if (player.team !== selectedTeam || player.isKeeper) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      if (gap < bestGap) {
        bestGap = gap;
        best = player;
      }
    });
    if (best) setTeamControl(selectedTeam, best);
  }

  function userSwitch() {
    if (S.state !== 'play' || S.paused) return;
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('switch');
      return;
    }
    const player = S.controlled;
    const team = player ? player.team : controlledTeam();
    const ball = S.ball;
    if (ball.owner && ball.owner.team === team) {
      showToast('TU AS LE BALLON', 700);
      return;
    }
    const outfield = S.players
      .filter((candidate) => candidate.team === team && !candidate.isKeeper)
      .sort(
        (a, b) =>
          Math.hypot(a.x - ball.x, a.z - ball.z) -
          Math.hypot(b.x - ball.x, b.z - ball.z),
      );
    if (!outfield.length) return;
    const index = outfield.indexOf(player);
    const next = outfield[(index + 1) % outfield.length];
    if (!next) return;
    setTeamControl(team, next);
    if (team === 0) S.switchLock = 2.4;
    else S.remoteSwitchLock = 2.4;
    Sound.ui();
    haptic('light');
  }

  // ------------------------------------------------------------ Touches A/B/C
  // A : tir si je possède le ballon (maintien pour charger), sinon tacle.
  // Retourne true si la charge de tir a démarré.
  function actionA() {
    if (S.state !== 'play' || S.paused) return false;
    if (S.ball.owner === S.controlled && startCharge('shoot')) return true;
    userTackle();
    return false;
  }

  // B : passe si je possède le ballon (maintien = en profondeur) ; sinon
  // appui court = pressing, maintien = contenir.
  function actionB() {
    if (S.state !== 'play' || S.paused) return false;
    if (S.ball.owner === S.controlled && startCharge('pass')) return true;
    input.actionBAt = Date.now();
    beginContain();
    return false;
  }

  function releaseActionB() {
    const pressedAt = input.actionBAt;
    input.actionBAt = 0;
    releaseCharge('pass');
    if (!pressedAt) return;
    const held = Date.now() - pressedAt;
    const playable = S.state === 'play' && !S.paused;
    endContain();
    if (playable && held < 280 && S.ball.owner !== S.controlled) userPress();
  }

  // C : centre si je possède le ballon, sinon changement de joueur.
  function actionC() {
    if (S.state !== 'play' || S.paused) return;
    if (S.ball.owner === S.controlled) userCross();
    else userSwitch();
  }

  // Centre aérien vers le coéquipier le plus avancé, sinon vers l'espace
  // devant : trajectoire haute (levée 8,6) que le gardien doit intercepter.
  function userCross() {
    if (S.state !== 'play' || S.paused) return;
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('cross');
      return;
    }
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    if (S.charge.active && S.online.remoteAction !== 1) cancelCharge();
    const direction = attackDir(player.team);
    let mate = null;
    let bestScore = -Infinity;
    S.players.forEach((other) => {
      if (other === player || other.team !== player.team || other.isKeeper) {
        return;
      }
      const dx = other.x - player.x;
      const dz = other.z - player.z;
      const gap = Math.hypot(dx, dz);
      if (gap < 1.6 || gap > 22) return;
      const forward = dx * direction;
      if (forward < -1) return;
      const score = forward * 1.35 - Math.abs(dz) * 0.4 - gap * 0.12;
      if (score > bestScore) {
        bestScore = score;
        mate = other;
      }
    });
    const targetX = mate
      ? mate.x
      : clamp(
          player.x + direction * 12,
          -PITCH.halfLength + 1.2,
          PITCH.halfLength - 1.2,
        );
    const targetZ = mate
      ? mate.z
      : clamp(player.z * 0.5, -PITCH.halfWidth + 1.2, PITCH.halfWidth - 1.2);
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    const staminaKick = 0.88 + 0.12 * player.stamina;
    const speed = clamp(10.5 + gap * 0.42, 11, 19) * staminaKick;
    kickBall(player, dx, dz, speed, 8.6, 'cross');
    showToast('CENTRE', 700);
    Sound.pass();
  }

  // Élan de pressing : le joueur court vers le ballon une fraction de
  // seconde sans attendre de direction du joystick.
  function userPress() {
    if (S.state !== 'play' || S.paused) return;
    const player = S.controlled;
    if (!player || player.isKeeper || S.ball.owner === player) return;
    if (player.lungeTimer > 0) return;
    player.pressBoost = 0.9;
    showToast('PRESSING', 550);
    Sound.ui();
    haptic('light');
  }

  // Retourne true si l'élan de pressing a été appliqué ce pas.
  function applyPressBoost(player, dt) {
    if (!player || player.pressBoost <= 0) return false;
    player.pressBoost = Math.max(0, player.pressBoost - dt);
    const ball = S.ball;
    const dx = ball.x - player.x;
    const dz = ball.z - player.z;
    const gap = Math.hypot(dx, dz);
    if (gap <= 0.85) return false;
    const perspective = player.team === 0 ? S.side : -S.side;
    moveControlledPlayer(
      player,
      {
        x: (dx / gap) * perspective,
        z: (dz / gap) * perspective,
        sprint: true,
      },
      player.team,
      dt,
      true,
      1.04,
    );
    return true;
  }

  // Mode « contenir » : le joueur se place sur la ligne but → ballon, à
  // 2,6 m du ballon, en regardant le porteur, à allure contrôlée.
  function beginContain() {
    if (S.state !== 'play' || S.paused) return;
    const player = S.controlled;
    if (!player || player.isKeeper || S.ball.owner === player) return;
    if (player.contain) return;
    player.contain = true;
    S.containPlayer = player;
  }

  function endContain() {
    const player = S.containPlayer;
    S.containPlayer = null;
    if (player) player.contain = false;
  }

  function containControl(player) {
    const ball = S.ball;
    const lineX = ball.x - ownGoalX(player.team);
    const lineZ = ball.z;
    const lineLength = Math.hypot(lineX, lineZ) || 1;
    const hold = Math.min(2.6, lineLength * 0.55);
    const targetX = ball.x - (lineX / lineLength) * hold;
    const targetZ = ball.z - (lineZ / lineLength) * hold;
    const mx = targetX - player.x;
    const mz = targetZ - player.z;
    const gap = Math.hypot(mx, mz);
    const perspective = player.team === 0 ? S.side : -S.side;
    if (gap < 0.2) {
      // En place : on regarde le ballon et on ajuste très lentement.
      const toBallX = ball.x - player.x;
      const toBallZ = ball.z - player.z;
      const toBall = Math.hypot(toBallX, toBallZ) || 1;
      return {
        x: (toBallX / toBall) * 0.22 * perspective,
        z: (toBallZ / toBall) * 0.22 * perspective,
        sprint: false,
      };
    }
    return {
      x: (mx / gap) * perspective,
      z: (mz / gap) * perspective,
      sprint: gap > 7,
    };
  }

  // Modes d'action réinitialisés à chaque pause et à chaque coup de sifflet.
  function resetUserModes() {
    endContain();
    input.actionBAt = 0;
    S.players.forEach((player) => {
      player.contain = false;
      player.pressBoost = 0;
    });
  }

  function moveControlledPlayer(player, control, team, dt, skipKeys, pace) {
    if (!player) return;
    let forward = control.x;
    let strafe = control.z;
    if (
      !skipKeys &&
      team === controlledTeam() &&
      Math.abs(forward) < 0.02 &&
      Math.abs(strafe) < 0.02
    ) {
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
    const sprinting =
      control.sprint ||
      (!skipKeys &&
        team === controlledTeam() &&
        (keys.ShiftLeft || keys.ShiftRight));
    const wantsSprint = sprinting && player.stamina > STAMINA.minSprint;
    const fatigue =
      STAMINA.speedFloor + (1 - STAMINA.speedFloor) * player.stamina;
    const speed =
      player.speed * (wantsSprint ? 1.38 : 1) * fatigue * (pace || 1);
    const perspective = team === 0 ? S.side : -S.side;
    const dirX = forward * perspective;
    const dirZ = strafe * perspective;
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

  function userMove(dt) {
    const player = S.controlled;
    if (!player) return;
    // B maintenu sans ballon : pressing court d'abord, puis « contenir ».
    if (applyPressBoost(player, dt)) return;
    if (player.contain && S.ball.owner !== player) {
      moveControlledPlayer(
        player,
        containControl(player),
        controlledTeam(),
        dt,
        false,
        0.66,
      );
      return;
    }
    moveControlledPlayer(player, input, controlledTeam(), dt);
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

  function animatePlayerMesh(player, dt) {
    const mesh = player.mesh;
    if (!mesh) return;
    const dx = player.x - mesh.position.x;
    const dz = player.z - mesh.position.z;
    const visualSpeed = Math.hypot(dx, dz) / Math.max(dt, 0.001);
    mesh.position.x = damp(mesh.position.x, player.x, 18, dt);
    mesh.position.z = damp(mesh.position.z, player.z, 18, dt);
    mesh.rotation.y = damp(mesh.rotation.y, player.heading, 14, dt);
    const animation = player.anim;
    if (!animation) return;
    if (S.state === 'goal' && player.team === S.lastScorer && !player.sentOff) {
      celebrateAnimation(player, animation, dt);
      return;
    }
    const stride = clamp(visualSpeed / 6.5, 0, 1);
    animation.phase += dt * (5 + Math.min(visualSpeed, 8) * 1.15);
    animation.kick = Math.max(0, animation.kick - dt);
    const kick = animation.kick > 0 ? Math.sin((animation.kick / 0.3) * Math.PI) : 0;
    const swing = Math.sin(animation.phase) * stride * 0.72;
    const swingOther = Math.sin(animation.phase + Math.PI) * stride * 0.72;
    animation.legs[0].rotation.x = swing + kick * 0.85;
    animation.legs[1].rotation.x = swingOther;
    // Genoux : la jambe plie quand elle revient en arrière.
    if (animation.knees) {
      animation.knees[0].rotation.x = Math.max(0, -swing) * 1.2;
      animation.knees[1].rotation.x = Math.max(0, -swingOther) * 1.2;
    }
    animation.arms[0].rotation.x = -swing * 0.7;
    animation.arms[1].rotation.x = swing * 0.7;
    // Coudes pliés, davantage quand le coureur accélère.
    if (animation.forearms) {
      animation.forearms[0].rotation.x = -0.45 - stride * 0.6;
      animation.forearms[1].rotation.x = -0.45 - stride * 0.6;
    }
    // La tête reste tournée vers le jeu et suit légèrement la foulée.
    if (animation.head) {
      animation.head.rotation.x =
        -0.05 + Math.sin(animation.phase * 2) * 0.05 * stride;
      animation.head.rotation.y =
        Math.sin(animation.phase * 0.5 + player.index) * 0.12 * stride;
    }
    animation.torso.rotation.x =
      -0.05 * stride - (player.lungeTimer > 0 ? 0.34 : 0);
    animation.torso.rotation.z = clamp(-dx * 0.02, -0.08, 0.08);
    const bob = stride > 0.05 ? Math.abs(Math.sin(animation.phase * 2 + player.index)) * 0.05 : 0;
    mesh.position.y = damp(mesh.position.y, bob, 12, dt);
  }

  // Bras en l’air pour toute l’équipe qui marque ; le buteur bondit en
  // tournant vers la caméra.
  function celebrateAnimation(player, animation, dt) {
    const mesh = player.mesh;
    const t = S.goalCeleb;
    const isScorer = player === S.scorerPlayer;
    const raised = isScorer ? -2.75 : -2.35;
    animation.arms[0].rotation.x = damp(animation.arms[0].rotation.x, raised, 7, dt);
    animation.arms[1].rotation.x = damp(animation.arms[1].rotation.x, raised, 7, dt);
    animation.legs[0].rotation.x = damp(animation.legs[0].rotation.x, 0, 9, dt);
    animation.legs[1].rotation.x = damp(animation.legs[1].rotation.x, 0, 9, dt);
    if (animation.knees) {
      animation.knees[0].rotation.x = damp(animation.knees[0].rotation.x, 0, 9, dt);
      animation.knees[1].rotation.x = damp(animation.knees[1].rotation.x, 0, 9, dt);
    }
    if (animation.forearms) {
      // Bras tendus vers le ciel.
      animation.forearms[0].rotation.x = damp(animation.forearms[0].rotation.x, -0.2, 7, dt);
      animation.forearms[1].rotation.x = damp(animation.forearms[1].rotation.x, -0.2, 7, dt);
    }
    if (animation.head) {
      animation.head.rotation.x = damp(animation.head.rotation.x, -0.18, 6, dt);
      animation.head.rotation.y = damp(animation.head.rotation.y, 0, 6, dt);
    }
    animation.torso.rotation.x = damp(animation.torso.rotation.x, -0.08, 6, dt);
    animation.torso.rotation.z = damp(animation.torso.rotation.z, 0, 6, dt);

    let jump = 0;
    if (isScorer) {
      const wave = Math.max(0, Math.sin(t * 6.2 - 0.7));
      jump = wave * wave * 0.34;
      if (S.camera && S.camera.position) {
        const face = Math.atan2(
          S.camera.position.x - player.x,
          S.camera.position.z - player.z,
        );
        mesh.rotation.y = damp(mesh.rotation.y, face, 5, dt);
      }
    } else {
      animation.phase += dt * 3;
      jump = Math.max(0, Math.sin(animation.phase + player.index)) * 0.06;
    }
    mesh.position.y = damp(mesh.position.y, jump, 13, dt);
  }

  function updatePlayers(dt) {
    S.foulCooldown = Math.max(0, S.foulCooldown - dt);
    S.switchLock = Math.max(0, S.switchLock - dt);
    S.remoteSwitchLock = Math.max(0, S.remoteSwitchLock - dt);
    updateControlledPlayer(0);
    if (isServerSim() && S.online.playerJoined) {
      updateControlledPlayer(1);
      S.online.remoteInput.x = clamp(S.online.remoteInput.x, -1, 1);
      S.online.remoteInput.z = clamp(S.online.remoteInput.z, -1, 1);
      if (S.remoteControlled && S.remoteControlled.lungeTimer > 0) {
        updateUserLunge(S.remoteControlled, dt);
      } else if (S.remoteControlled) {
        if (applyPressBoost(S.remoteControlled, dt)) {
          // L'élan de pressing du joueur distant a été appliqué.
        } else if (
          S.remoteControlled.contain &&
          S.ball.owner !== S.remoteControlled
        ) {
          moveControlledPlayer(
            S.remoteControlled,
            containControl(S.remoteControlled),
            1,
            dt,
            false,
            0.66,
          );
        } else {
          moveControlledPlayer(S.remoteControlled, S.online.remoteInput, 1, dt);
        }
      }
    } else if (!isServerSim()) {
      S.remoteControlled = null;
    }
    if (S.controlled && S.controlled.lungeTimer > 0) {
      updateUserLunge(S.controlled, dt);
    } else {
      userMove(dt);
    }

    const chaserHome = pickChaser(0);
    const chaserAway = pickChaser(1);
    // Devoirs calculés une fois par frame et partagés par toute l'équipe :
    // qui court au ballon, qui ferme l'angle, qui marque qui.
    const dutyHome = {
      chaser: chaserHome,
      presser: pickPresser(0, chaserHome),
      marks: defensiveMarks(0),
    };
    const dutyAway = {
      chaser: chaserAway,
      presser: pickPresser(1, chaserAway),
      marks: defensiveMarks(1),
    };

    S.players.forEach((player) => {
      player.kickCooldown = Math.max(0, player.kickCooldown - dt);
      player.tackleCooldown = Math.max(0, player.tackleCooldown - dt);

      if (player === S.controlled && player.team === controlledTeam()) {
        // Le joueur local est déplacé par son joystick ou son tacle.
      } else if (
        isServerSim() &&
        S.online.playerJoined &&
        player === S.remoteControlled
      ) {
        // Le joueur adverse est piloté par le second téléphone.
      } else if (player.isKeeper) {
        updateKeeper(player, dt);
      } else {
        const duty = player.team === 0 ? dutyHome : dutyAway;
        updateOutfield(player, dt, duty);
      }

      clampToPitch(player);
    });

    separatePlayers();

    S.players.forEach((player) => {
      animatePlayerMesh(player, dt);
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
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput(chargeKind, value);
      return;
    }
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
    const team = S.controlled ? S.controlled.team : controlledTeam();
    const perspective = team === 0 ? S.side : -S.side;
    return {
      x: (input.x / magnitude) * perspective,
      z: (input.z / magnitude) * perspective,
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
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('shoot', chargeValue);
      return;
    }
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    if (S.charge.active && S.online.remoteAction !== 1) cancelCharge();
    const power = clamp(Number(chargeValue) || 0, 0, 1);
    const goalX = opponentGoalX(player.team);
    const rawAim =
      Math.abs(input.z) > 0.05
        ? input.z
        : player.team === controlledTeam()
          ? (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0)
          : 0;
    const aim = rawAim * (player.team === 0 ? S.side : -S.side);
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
    if (isOnlineClient() && S.online.matchStarted) {
      sendOnlineInput('pass', chargeValue);
      return;
    }
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    if (S.charge.active && S.online.remoteAction !== 1) cancelCharge();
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

  // Cible de la caméra serrée pendant la célébration d’un but.
  function celebrationFocus() {
    if (S.state !== 'goal') return null;
    let player = S.scorerPlayer;
    if (!player || player.team !== S.lastScorer || player.sentOff) {
      player =
        S.players.find(
          (candidate) => candidate.team === S.lastScorer && !candidate.sentOff,
        ) || null;
    }
    if (!player) return null;
    return { x: player.x, z: player.z };
  }

  function updateCamera(dt) {
    if (!S.camera || !S.ball) return;
    const ball = S.ball;
    const side = controlledTeam() === 0 ? S.side : -S.side;
    let targetX;
    let targetY;
    let targetZ;
    let lookX;
    let lookY;
    let lookZ;

    const focus = celebrationFocus();
    if (focus) {
      // Caméra basse qui tourne lentement autour du buteur.
      const inward = focus.x >= 0 ? -1 : 1;
      const angle = -0.6 + S.goalCeleb * 0.45;
      targetX = focus.x + inward * Math.cos(angle) * 6.4;
      targetY = 3.9 + Math.sin(S.goalCeleb * 0.8) * 0.3;
      targetZ = focus.z + Math.sin(angle) * 6.4;
      lookX = focus.x;
      lookY = 1.5;
      lookZ = focus.z;
    } else if (S.state === 'menu') {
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

    // La caméra serrée se referme plus vite pour arriver avant la fin du but.
    const posRate = focus ? 5.2 : 3.4;
    const posYRate = focus ? 4.6 : 3.2;
    const lookRate = focus ? 6.6 : 5.2;
    const lookYRate = focus ? 5.4 : 4;

    S.camera.position.x = damp(S.camera.position.x, targetX, posRate, dt);
    S.camera.position.y = damp(S.camera.position.y, targetY, posYRate, dt);
    S.camera.position.z = damp(S.camera.position.z, targetZ, posRate, dt);

    S.lookTarget.x = damp(S.lookTarget.x, lookX, lookRate, dt);
    S.lookTarget.y = damp(S.lookTarget.y, lookY, lookYRate, dt);
    S.lookTarget.z = damp(S.lookTarget.z, lookZ, lookRate, dt);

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
        S.controlled && S.controlled.team === controlledTeam() ? S.controlled : null;
      const value = player ? clamp(player.stamina, 0, 1) : 1;
      el.staminaFill.style.width = Math.round(value * 100) + '%';
      el.staminaFill.classList.toggle('low', value < 0.3);
      el.staminaWrap.classList.toggle(
        'hidden',
        !player || S.state === 'menu' || S.state === 'ended',
      );
    }
  }

  function snapshotRound(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.round(numeric * 1000) / 1000;
  }

  function benchSnapshot(entry) {
    return {
      role: entry.role,
      name: entry.name,
      number: entry.number,
      used: !!entry.used,
      outName: entry.outName || null,
    };
  }

  function onlineSnapshot() {
    return {
      v: 2,
      state: S.state,
      paused: S.paused,
      half: S.half,
      side: S.side,
      timeLeft: snapshotRound(S.timeLeft),
      goalTimer: snapshotRound(S.goalTimer),
      lastScorer: S.lastScorer,
      scorerId: playerNetId(S.scorerPlayer),
      score: S.score.slice(),
      stats: {
        fouls: S.stats.fouls.slice(),
        yellows: S.stats.yellows.slice(),
        reds: S.stats.reds.slice(),
      },
      subs: S.subs.slice(),
      formation: S.formation,
      setpiece: S.setpiece
        ? {
            type: S.setpiece.type,
            team: S.setpiece.team,
            x: snapshotRound(S.setpiece.x),
            z: snapshotRound(S.setpiece.z),
          }
        : null,
      sentOff: S.sentOff.map((entry) => ({
        team: entry.team,
        name: entry.name,
        role: entry.role,
      })),
      bench: [
        (S.bench[0] || []).map(benchSnapshot),
        (S.bench[1] || []).map(benchSnapshot),
      ],
      players: S.players.map((player) => ({
        id: player.team * TEAM_SIZE + player.index,
        team: player.team,
        role: player.role,
        name: player.name,
        number: player.number,
        x: snapshotRound(player.x),
        z: snapshotRound(player.z),
        heading: snapshotRound(player.heading),
        stamina: snapshotRound(player.stamina),
        yellow: player.yellow,
        lunge: player.lungeTimer > 0,
      })),
      controlledIndex: playerNetId(S.controlled),
      remoteControlledIndex: playerNetId(S.remoteControlled),
      ball: {
        x: snapshotRound(S.ball.x),
        y: snapshotRound(S.ball.y),
        z: snapshotRound(S.ball.z),
        vx: snapshotRound(S.ball.vx),
        vy: snapshotRound(S.ball.vy),
        vz: snapshotRound(S.ball.vz),
        ownerIndex: playerNetId(S.ball.owner),
        lastTouch: S.ball.lastTouch,
        kind: S.ball.kind,
      },
      ack: S.online.acks.slice(0, 2),
    };
  }

  function replayMovementStep(player, control, team, dt) {
    moveControlledPlayer(player, control, team, dt, true);
    const margin = 0.6;
    player.x = clamp(
      player.x,
      -PITCH.halfLength + margin,
      PITCH.halfLength - margin,
    );
    player.z = clamp(
      player.z,
      -PITCH.halfWidth + margin,
      PITCH.halfWidth - margin,
    );
  }

  function canReplayLocal(snapshot) {
    return (
      S.state === 'play' &&
      !S.paused &&
      !!S.controlled &&
      !S.controlled.sentOff &&
      S.controlled.lungeTimer <= 0 &&
      !!snapshot &&
      !snapshot.paused
    );
  }

  function reconcileLocalPlayer(player, team, snapshot, nowMs, prevLocal) {
    const ack = Number(S.online.ack[team]) || 0;
    const pending = (S.online.pendingInputs || []).filter(
      (entry) => entry.seq > ack,
    );
    S.online.pendingInputs = pending;
    if (!canReplayLocal(snapshot) || !pending.length) {
      if (prevLocal && player.mesh) {
        const dx = prevLocal.x - player.x;
        const dz = prevLocal.z - player.z;
        if (dx * dx + dz * dz > 4) {
          player.mesh.position.x = player.x;
          player.mesh.position.z = player.z;
        }
      } else if (!prevLocal && player.mesh) {
        player.mesh.position.x = player.x;
        player.mesh.position.z = player.z;
      }
      return;
    }
    const predicted = {
      x: player.x,
      z: player.z,
      heading: player.heading,
      stamina: player.stamina,
      speed: player.speed,
    };
    for (let i = 0; i < pending.length; i += 1) {
      const entry = pending[i];
      const next = pending[i + 1];
      let duration = next
        ? (next.sentAt - entry.sentAt) / 1000
        : (nowMs - entry.sentAt) / 1000;
      duration = clamp(duration, 1 / 120, 0.12);
      const steps = Math.max(1, Math.round(duration * 60));
      const stepDt = duration / steps;
      for (let s = 0; s < steps; s += 1) {
        replayMovementStep(predicted, entry.control, team, stepDt);
      }
    }
    const jump = prevLocal
      ? Math.hypot(predicted.x - prevLocal.x, predicted.z - prevLocal.z)
      : 0;
    player.x = predicted.x;
    player.z = predicted.z;
    player.heading = predicted.heading;
    player.stamina = predicted.stamina;
    if (player.mesh && jump > 2.5) {
      player.mesh.position.x = player.x;
      player.mesh.position.z = player.z;
    }
  }

  function predictLocalPlayer(dt) {
    if (S.state !== 'play' || S.paused) return;
    const team = localTeam();
    const player = S.controlled;
    if (!player || player.team !== team || player.sentOff) return;
    if (player.lungeTimer > 0) return;
    moveControlledPlayer(player, input, team, dt);
    const margin = 0.6;
    player.x = clamp(
      player.x,
      -PITCH.halfLength + margin,
      PITCH.halfLength - margin,
    );
    player.z = clamp(
      player.z,
      -PITCH.halfWidth + margin,
      PITCH.halfWidth - margin,
    );
  }

  function applyRemoteSnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.players) || !snapshot.ball) return;
    const nowMs = performance.now();
    S.online.receivedSnapshot = true;
    const prevState = S.state;
    const prevPaused = S.paused;
    S.state = snapshot.state || S.state;
    S.paused = snapshot.paused === true;
    if (S.paused && !prevPaused) {
      cancelCharge();
      Sound.stopAmbience();
      Sound.ui();
    } else if (!S.paused && prevPaused && S.state === 'play') {
      Sound.startAmbience();
      Sound.ui();
    }
    S.half = snapshot.half === 2 ? 2 : 1;
    S.side = snapshot.side === -1 ? -1 : 1;
    S.timeLeft = Math.max(0, Number(snapshot.timeLeft) || 0);
    S.goalTimer = Math.max(0, Number(snapshot.goalTimer) || 0);
    S.lastScorer = snapshot.lastScorer === 1 ? 1 : 0;
    S.score = Array.isArray(snapshot.score) ? snapshot.score.slice(0, 2) : S.score;
    if (snapshot.stats) {
      S.stats = {
        fouls: Array.isArray(snapshot.stats.fouls)
          ? snapshot.stats.fouls.slice(0, 2)
          : S.stats.fouls,
        yellows: Array.isArray(snapshot.stats.yellows)
          ? snapshot.stats.yellows.slice(0, 2)
          : S.stats.yellows,
        reds: Array.isArray(snapshot.stats.reds)
          ? snapshot.stats.reds.slice(0, 2)
          : S.stats.reds,
      };
    }
    if (Array.isArray(snapshot.subs)) S.subs = snapshot.subs.slice(0, 2);
    if (snapshot.formation && FORMATIONS[snapshot.formation]) {
      S.formation = snapshot.formation;
    }
    if (Array.isArray(snapshot.bench)) {
      S.bench = [0, 1].map((team) => {
        const list = snapshot.bench[team];
        if (!Array.isArray(list)) return S.bench[team] || [];
        return list.map((entry, index) => ({
          team: team,
          index: TEAM_SIZE + index,
          role: entry.role,
          name: entry.name,
          number: entry.number,
          speed: 5.2,
          stamina: 1,
          yellow: 0,
          used: !!entry.used,
          outName: entry.outName || null,
        }));
      });
    }
    if (Array.isArray(snapshot.sentOff)) {
      S.sentOff = snapshot.sentOff.map((entry) => ({
        team: entry.team,
        name: entry.name,
        role: entry.role,
      }));
    }
    if (Array.isArray(snapshot.ack)) {
      S.online.ack = [
        Number(snapshot.ack[0]) || 0,
        Number(snapshot.ack[1]) || 0,
      ];
    }
    const team = localTeam();
    const localId = Number(
      team === 0 ? snapshot.controlledIndex : snapshot.remoteControlledIndex,
    );
    const remoteId = Number(
      team === 0 ? snapshot.remoteControlledIndex : snapshot.controlledIndex,
    );
    const previousLocal = S.controlled;
    const previousLocalId =
      previousLocal && previousLocal.team === team
        ? previousLocal.team * TEAM_SIZE + previousLocal.index
        : -1;
    const controlledChanged = previousLocalId !== localId;
    if (controlledChanged) S.online.pendingInputs = [];
    const prevLocalPos =
      !controlledChanged && S.controlled
        ? { x: S.controlled.x, z: S.controlled.z }
        : null;
    const seen = new Set();
    snapshot.players.forEach((remotePlayer) => {
      if (!remotePlayer) return;
      const id = Number(remotePlayer.id);
      const player = findPlayerById(id);
      if (!player) return;
      seen.add(id);
      player.sentOff = false;
      if (player.mesh) player.mesh.visible = true;
      if (remotePlayer.role && ROLE_SHORT[remotePlayer.role]) {
        player.role = remotePlayer.role;
        player.isKeeper = remotePlayer.role === 'keeper';
      }
      if (typeof remotePlayer.name === 'string' && remotePlayer.name) {
        player.name = remotePlayer.name;
      }
      if (Number.isFinite(Number(remotePlayer.number))) {
        player.number = Number(remotePlayer.number);
      }
      player.x = Number(remotePlayer.x) || 0;
      player.z = Number(remotePlayer.z) || 0;
      player.heading = Number(remotePlayer.heading) || 0;
      player.stamina = clamp(Number(remotePlayer.stamina) || 0, 0, 1);
      player.yellow = Number(remotePlayer.yellow) || 0;
      player.lungeTimer = remotePlayer.lunge ? 0.12 : 0;
    });
    S.players.forEach((player) => {
      const id = player.team * TEAM_SIZE + player.index;
      if (!seen.has(id)) {
        player.sentOff = true;
        if (player.mesh) player.mesh.visible = false;
      }
    });
    S.controlled = findPlayerById(localId);
    S.remoteControlled = findPlayerById(remoteId);
    if (S.controlled) {
      if (controlledChanged || !prevLocalPos) {
        if (S.controlled.mesh) {
          S.controlled.mesh.position.x = S.controlled.x;
          S.controlled.mesh.position.z = S.controlled.z;
        }
      } else {
        reconcileLocalPlayer(S.controlled, team, snapshot, nowMs, prevLocalPos);
      }
    }
    const setpiece = snapshot.setpiece;
    const setpieceKey = setpiece
      ? setpiece.type +
        ':' +
        setpiece.team +
        ':' +
        Math.round(Number(setpiece.x) || 0) +
        ':' +
        Math.round(Number(setpiece.z) || 0)
      : null;
    if (setpiece && setpieceKey !== S.online.lastSetpieceKey) {
      const label =
        setpiece.type === 'throwin'
          ? 'TOUCHE'
          : setpiece.type === 'corner'
            ? 'CORNER'
            : setpiece.type === 'freekick'
              ? 'COUP FRANC'
              : setpiece.type === 'penalty'
                ? 'PENALTY'
                : 'SORTIE DE BUT';
      showToast(label + ' · ' + TEAMS[setpiece.team === 1 ? 1 : 0].name, 1200);
      Sound.whistle(false);
    }
    S.online.lastSetpieceKey = setpieceKey;
    const firstBallSnapshot = !S.online.receivedBallSnapshot;
    const targetBall = {
      x: Number(snapshot.ball.x) || 0,
      y: Math.max(BALL_RADIUS, Number(snapshot.ball.y) || BALL_RADIUS),
      z: Number(snapshot.ball.z) || 0,
    };
    S.online.ballTarget = targetBall;
    if (firstBallSnapshot) {
      S.ball.x = targetBall.x;
      S.ball.y = targetBall.y;
      S.ball.z = targetBall.z;
      S.online.receivedBallSnapshot = true;
    }
    S.ball.vx = Number(snapshot.ball.vx) || 0;
    S.ball.vy = Number(snapshot.ball.vy) || 0;
    S.ball.vz = Number(snapshot.ball.vz) || 0;
    S.ball.owner = findPlayerById(Number(snapshot.ball.ownerIndex));
    S.ball.lastTouch = snapshot.ball.lastTouch === 0 || snapshot.ball.lastTouch === 1
      ? snapshot.ball.lastTouch
      : null;
    S.ball.kind = snapshot.ball.kind || null;
    if (S.ballMesh) S.ballMesh.position.set(S.ball.x, S.ball.y - BALL_RADIUS, S.ball.z);
    if (S.ballShadow) {
      const lift = Math.max(0, S.ball.y - BALL_RADIUS);
      S.ballShadow.position.y = 0.014 - lift;
      const spread = 1 + Math.min(1.4, lift * 0.28);
      S.ballShadow.scale.set(spread, spread, 1);
      if (S.ballShadow.material) S.ballShadow.material.opacity = Math.max(0.08, 0.3 - lift * 0.1);
    }
    setHidden(el.hud, false);
    setHidden(el.controls, !['play', 'kickoff', 'setpiece'].includes(S.state));
    setHidden(el.pauseOverlay, !S.paused);
    setHidden(el.goalBanner, S.state !== 'goal');
    if (S.state === 'goal' && el.goalTeam) {
      const credited =
        S.scorerPlayer && S.scorerPlayer.team === S.lastScorer
          ? S.scorerPlayer.name + ' · '
          : '';
      el.goalTeam.textContent =
        credited + TEAMS[S.lastScorer === 1 ? 1 : 0].name;
    }
    if (S.state === 'goal' && prevState !== 'goal') {
      S.goalCeleb = 0;
      S.scorerPlayer = findPlayerById(snapshot.scorerId);
      Sound.goal();
      Sound.cheer(1);
      haptic('heavy');
    }
    if (S.state === 'ended') {
      if (!S.online.endShown) {
        S.online.endShown = true;
        finishMatch();
      } else {
        updateHud();
      }
      return;
    }
    if (S.paused) updatePauseInfo();
    updateHud();
    updatePassRing();
  }

  function updateRemoteBall(dt) {
    const target = S.online.ballTarget;
    if (!target) return;
    S.ball.x = damp(S.ball.x, target.x, 13, dt);
    S.ball.y = damp(S.ball.y, target.y, 15, dt);
    S.ball.z = damp(S.ball.z, target.z, 13, dt);
    if (S.ballMesh) S.ballMesh.position.set(S.ball.x, S.ball.y - BALL_RADIUS, S.ball.z);
    if (S.ballShadow) {
      const lift = Math.max(0, S.ball.y - BALL_RADIUS);
      S.ballShadow.position.y = 0.014 - lift;
      const spread = 1 + Math.min(1.4, lift * 0.28);
      S.ballShadow.scale.set(spread, spread, 1);
      if (S.ballShadow.material) S.ballShadow.material.opacity = Math.max(0.08, 0.3 - lift * 0.1);
    }
  }

  // ------------------------------------------------------------------ Boucle

  // Ferveur des supporters : elle monte quand la balle se rapproche du but
  // adverse, elle explose sur un but. Sound.setCrowd lisse la rampe.
  function updateCrowd(dt) {
    let target = 0.3;
    if (S.state === 'goal') {
      target = 1;
    } else if (S.state === 'kickoff') {
      target = 0.5;
    } else if (S.state === 'halftime' || S.state === 'ended') {
      target = 0.6;
    } else if (S.state === 'play' && S.ball) {
      const sign = controlledTeam() === 0 ? S.side : -S.side;
      const goalX = sign * PITCH.halfLength;
      const distance = Math.abs(S.ball.x - goalX);
      const closing = 1 - Math.min(1, distance / 16);
      target = 0.3 + closing * 0.4;
      const speed = Math.hypot(S.ball.vx, S.ball.vz);
      const towardGoal = Math.sign(S.ball.vx) === Math.sign(goalX);
      if (towardGoal && speed > 7 && distance < 14) target += 0.22;
      target = clamp(target, 0, 1);
    }
    S.crowd = damp(S.crowd, target, 1.4, dt);
    Sound.setCrowd(S.crowd);
  }

  function updateMatch(dt) {
    if (S.state === 'goal' && !S.paused) S.goalCeleb += dt;
    if (isOnlineClient() && S.online.matchStarted) {
      S.elapsed += dt;
      if (!S.paused) updateCrowd(dt);
      if (S.screenShake > 0) {
        S.screenShake = Math.max(0, S.screenShake - dt * 1.7);
      }
      if (!S.paused) updateCharge(dt);
      updateRemoteBall(dt);
      predictLocalPlayer(dt);
      S.players.forEach((player) => {
        if (player.sentOff) return;
        animatePlayerMesh(player, dt);
      });
      if (S.ballSpin && S.ball.owner === null) {
        const speed = Math.hypot(S.ball.vx, S.ball.vz);
        if (speed > 0.3) {
          S.ballSpin.rotation.z -= S.ball.vx * dt / BALL_RADIUS;
          S.ballSpin.rotation.x += S.ball.vz * dt / BALL_RADIUS;
        }
      }
      if (S.controlRing && S.controlled) {
        S.controlRing.visible = S.state === 'play';
        S.controlRing.position.set(S.controlled.x, 0.03, S.controlled.z);
      }
      updateCamera(dt);
      return;
    }
    if (S.paused) return;
    S.elapsed += dt;
    updateCrowd(dt);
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
        updateControlledPlayer(controlledTeam());
        if (
          (S.online.role === 'host' || S.online.role === 'server') &&
          S.online.playerJoined
        ) {
          updateControlledPlayer(1);
        }
      }
    } else if (S.state === 'goal') {
      // Ralenti : le ballon finit sa course dans le filet pendant que
      // l’équipe célèbre devant la caméra serrée.
      updateCelebrationBall(dt);
      S.players.forEach((player) => {
        if (!player.sentOff) animatePlayerMesh(player, dt);
      });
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
    if (!S.paused) updateCrowdVisual(dt);
    if (
      isOnlineClient() &&
      S.online.matchStarted &&
      S.online.socket &&
      S.online.socket.connected &&
      now - S.online.lastInputSent >= 50
    ) {
      S.online.lastInputSent = now;
      sendOnlineInput(null);
    }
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

    // A : tir au maintien (charge de puissance), tacle sans ballon.
    const bindActionA = (element) => {
      if (!element) return;
      element.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        if (!actionA()) return;
        input.shootPointerId = event.pointerId;
        try {
          element.setPointerCapture(event.pointerId);
        } catch (_) {
          // La capture n'est pas indispensable : window reçoit aussi le relâchement.
        }
      });
      element.addEventListener('contextmenu', (event) => event.preventDefault());
      element.addEventListener('pointerup', () => {
        input.shootPointerId = null;
        releaseCharge('shoot');
      });
      element.addEventListener('pointercancel', () => {
        input.shootPointerId = null;
        releaseCharge('shoot');
      });
    };

    // B : passe au maintien (profondeur au-delà du seuil) ; sans ballon,
    // appui court = pressing et maintien = contenir.
    const bindActionB = (element) => {
      if (!element) return;
      element.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        actionB();
        input.passPointerId = event.pointerId;
        try {
          element.setPointerCapture(event.pointerId);
        } catch (_) {
          // La capture n'est pas indispensable : window reçoit aussi le relâchement.
        }
      });
      element.addEventListener('contextmenu', (event) => event.preventDefault());
      element.addEventListener('pointerup', () => {
        input.passPointerId = null;
        releaseActionB();
      });
      element.addEventListener('pointercancel', () => {
        input.passPointerId = null;
        releaseActionB();
      });
    };
    bindActionA(el.btnShoot);
    bindActionB(el.btnPass);

    ['pointerup', 'pointercancel'].forEach((name) => {
      window.addEventListener(name, (event) => {
        if (input.shootPointerId !== null && input.shootPointerId === event.pointerId) {
          input.shootPointerId = null;
          releaseCharge('shoot');
        }
        if (input.passPointerId !== null && input.passPointerId === event.pointerId) {
          input.passPointerId = null;
          releaseActionB();
        }
      });
    });

    bindPress(el.btnSwitch, actionC);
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
        requestRematch();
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
      if (event.code === 'Space' || event.code === 'KeyX') actionA();
      if (event.code === 'KeyE' || event.code === 'KeyF') actionB();
      if (event.code === 'KeyQ') actionC();
      if (event.code === 'KeyP') togglePause();
      if (event.code === 'KeyM') toggleMute();
      if (event.code === 'Escape') {
        if (S.state === 'menu' || S.state === 'ended') exitGame();
        else togglePause();
      }
      if (event.code === 'Enter' && (S.state === 'menu' || S.state === 'ended')) {
        requestRematch();
      }
    });

    window.addEventListener('keyup', (event) => {
      keys[event.code] = false;
      if (event.code === 'Space') releaseCharge('shoot');
      if (event.code === 'KeyE' || event.code === 'KeyF') releaseActionB();
    });

    window.addEventListener('blur', () => {
      Object.keys(keys).forEach((key) => {
        keys[key] = false;
      });
      input.sprint = false;
      input.shootPointerId = null;
      input.passPointerId = null;
      resetUserModes();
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
      bindOnlineControls();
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
        onlineServerStart: onlineServerStart,
        onlineServerInput: onlineServerInput,
        onlineServerAction: onlineServerAction,
        onlineSnapshot: onlineSnapshot,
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
