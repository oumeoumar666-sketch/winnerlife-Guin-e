'use strict';

// Salons éphémères de matchs amicaux WinnerLife Football.
//
// La simulation est autoritaire : chaque salon exécute le moteur 5v5 dans une
// VM Node (src/football_sim.js) à 60 Hz. Les deux joueurs (créateur = équipe 0,
// invité = équipe 1) envoient leurs entrées (contrôle ~20/s + actions) et
// reçoivent des snapshots throttlés (~20 Hz). Aucun portefeuille ni enjeu n'est
// lié à ces salons : le match est gratuit.

const { createFootballSim } = require('./football_sim');

const ACTIONS = new Set(['shoot', 'pass', 'tackle', 'switch', 'pause', 'sub']);
const DEFAULT_TICK_MS = 1000 / 60;
const DEFAULT_SNAPSHOTS_PER_SECOND = 20;
const DEFAULT_INPUTS_PER_SECOND = 30;
const DEFAULT_GRACE_MS = 30_000;
const DEFAULT_ROOM_TTL_MS = 5 * 60 * 1000;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function attachFootballRealtime(options = {}) {
  const { io } = options;
  const createSim =
    typeof options.createSim === 'function'
      ? options.createSim
      : (config) => createFootballSim(config);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const tickMs =
    Number(options.tickMs) > 0 ? Number(options.tickMs) : DEFAULT_TICK_MS;
  const snapshotsPerSecond =
    Number(options.snapshotsPerSecond) > 0
      ? Number(options.snapshotsPerSecond)
      : DEFAULT_SNAPSHOTS_PER_SECOND;
  const inputsPerSecond =
    Number(options.inputsPerSecond) > 0
      ? Number(options.inputsPerSecond)
      : DEFAULT_INPUTS_PER_SECOND;
  const graceMs =
    Number(options.graceMs ?? options.disconnectGraceMs) >= 0
      ? Number(options.graceMs ?? options.disconnectGraceMs)
      : DEFAULT_GRACE_MS;
  const roomTtlMs =
    Number(options.roomTtlMs) > 0 ? Number(options.roomTtlMs) : DEFAULT_ROOM_TTL_MS;
  const snapshotEvery =
    Number(options.snapshotEvery) > 0
      ? Math.floor(Number(options.snapshotEvery))
      : Math.max(1, Math.round(1000 / snapshotsPerSecond / tickMs));
  const setIntervalFn =
    typeof options.setInterval === 'function' ? options.setInterval : setInterval;
  const clearIntervalFn =
    typeof options.clearInterval === 'function'
      ? options.clearInterval
      : clearInterval;
  const autoTick = options.autoTick !== false;

  const rooms = new Map();
  // socket.id -> { code, team } pour retrouver le siège d'un socket.
  const socketSeats = new Map();

  const channelOf = (code) => `football:${code}`;
  const codeFor = () => String(Math.floor(100000 + Math.random() * 900000));
  const error = (code, message, status = 400) =>
    Object.assign(new Error(message), { code, httpStatus: status });

  let seedCounter = 0;
  const nextSeed = () => {
    seedCounter = (seedCounter + 1) >>> 0;
    let value;
    try {
      value = Math.floor(Math.random() * 0xffffffff);
    } catch (_) {
      value = 0;
    }
    return (value ^ Math.floor(now()) ^ seedCounter) >>> 0;
  };

  const requireUser = (socket) => {
    const userId = socket.data?.userId;
    if (!userId) {
      throw error('auth_required', 'Connecte-toi pour jouer en ligne.', 401);
    }
    return userId;
  };

  const reply = (ack, payload) => {
    if (typeof ack === 'function') ack(payload);
  };

  const sendError = (socket, ack, cause) => {
    const payload = {
      success: false,
      code: cause?.code ?? 'football_error',
      message:
        (cause?.httpStatus ?? 500) < 500
          ? cause.message
          : 'Le match en ligne est momentanément indisponible.',
    };
    socket.emit('football:error', payload);
    reply(ack, payload);
  };

  function makeSeat(userId, team) {
    return {
      userId,
      team,
      socket: null,
      socketId: null,
      connected: false,
      graceUntil: null,
      inputTimes: [],
    };
  }

  const otherSeat = (room, team) =>
    team === 0 ? room.guest || null : room.host || null;

  function seatEmit(seat, event, payload) {
    if (!seat || !seat.connected || !seat.socket) return;
    try {
      seat.socket.emit(event, payload);
    } catch (_) {
      // Le socket est en cours de fermeture.
    }
  }

  function emitToSocket(socket, event, payload) {
    try {
      socket.emit(event, payload);
    } catch (_) {
      // Le socket est déjà fermé.
    }
  }

  function clearRoom(room, reason) {
    if (!rooms.has(room.code)) return;
    rooms.delete(room.code);
    for (const seat of [room.host, room.guest]) {
      if (!seat) continue;
      const socket = seat.socket;
      seat.socket = null;
      seat.socketId = null;
      seat.connected = false;
      seat.graceUntil = null;
      seat.inputTimes = [];
      if (socket) {
        if (socketSeats.get(socket.id)?.code === room.code) {
          socketSeats.delete(socket.id);
        }
        try {
          socket.leave(channelOf(room.code));
        } catch (_) {
          // Certains faux sockets de test n'ont pas de room à quitter.
        }
        emitToSocket(socket, 'football:closed', { code: room.code, reason });
      }
    }
    if (room.sim) {
      const sim = room.sim;
      room.sim = null;
      try {
        if (typeof sim.dispose === 'function') sim.dispose();
      } catch (_) {
        // La simulation est déjà libérée.
      }
    }
  }

  function hasPendingGrace(room) {
    for (const seat of [room.host, room.guest]) {
      if (seat && !seat.connected && seat.graceUntil !== null) return true;
    }
    return false;
  }

  // Fin de la grâce d'un siège déconnecté. Peut fermer le salon.
  function expireSeat(room, seat) {
    if (!seat || seat.connected || seat.graceUntil === null) return;
    seat.graceUntil = null;
    if (seat.team === 0) {
      clearRoom(room, 'host_disconnected');
      return;
    }
    if (room.status === 'waiting') {
      const t = now();
      room.guest = null;
      seat.socket = null;
      seat.socketId = null;
      room.lastActiveAt = t;
      seatEmit(room.host, 'football:player-left', {
        team: 1,
        reconnectable: false,
      });
      return;
    }
    clearRoom(room, 'opponent_disconnected');
  }

  function expireDueSeats(room, t) {
    for (const seat of [room.host, room.guest]) {
      if (!seat || seat.connected || seat.graceUntil === null) continue;
      if (t >= seat.graceUntil) {
        expireSeat(room, seat);
        if (!rooms.has(room.code)) return false;
      }
    }
    return true;
  }

  // Libère l'ancien socket d'un siège repris (double onglet / reconnexion).
  function kickSeatSocket(room, seat, socket) {
    if (!seat.socket || seat.socket === socket) return;
    const old = seat.socket;
    if (socketSeats.get(old.id)?.code === room.code) {
      socketSeats.delete(old.id);
    }
    try {
      old.leave(channelOf(room.code));
    } catch (_) {
      // Ignoré.
    }
    emitToSocket(old, 'football:closed', {
      code: room.code,
      reason: 'reconnected',
    });
    try {
      old.disconnect?.();
    } catch (_) {
      // Ignoré.
    }
  }

  function bindSeat(room, seat, socket) {
    kickSeatSocket(room, seat, socket);
    seat.socket = socket;
    seat.socketId = socket.id;
    seat.connected = true;
    seat.graceUntil = null;
    seat.inputTimes = [];
    socketSeats.set(socket.id, { code: room.code, team: seat.team });
    if (typeof socket.join === 'function') socket.join(channelOf(room.code));
    room.lastActiveAt = now();
  }

  function reclaimSeat(room, seat, socket) {
    const wasDisconnected = !seat.connected;
    bindSeat(room, seat, socket);
    if (room.status === 'playing' && room.frozen && room.sim) {
      const hostReady = room.host.connected;
      const guestReady = !!room.guest && room.guest.connected;
      if (hostReady && guestReady) {
        room.frozen = false;
        const snapshot = room.sim.snapshot();
        const other = otherSeat(room, seat.team);
        seatEmit(other, 'football:player-reconnected', { team: seat.team });
        io.to(channelOf(room.code)).emit('football:resumed', {
          code: room.code,
          status: room.status,
          snapshot,
        });
      }
    } else if (wasDisconnected && room.status !== 'playing') {
      const other = otherSeat(room, seat.team);
      seatEmit(other, 'football:player-reconnected', { team: seat.team });
    }
  }

  function createSimulation(room) {
    let sim = null;
    try {
      sim = createSim({ seed: nextSeed(), code: room.code });
      sim.start();
    } catch (_) {
      try {
        if (sim && typeof sim.dispose === 'function') sim.dispose();
      } catch (_) {
        // Ignoré.
      }
      throw error(
        'sim_unavailable',
        'Le moteur de match est momentanément indisponible.',
        500,
      );
    }
    return sim;
  }

  // Un pas fixe de simulation. `steps` permet au timer réel de rattraper
  // plusieurs pas 60 Hz sans dériver.
  function tick(steps = 1) {
    const total = Math.max(1, Math.floor(Number(steps) || 1));
    for (let stepIndex = 0; stepIndex < total; stepIndex += 1) {
      const t = now();
      for (const room of Array.from(rooms.values())) {
        if (!rooms.has(room.code)) continue;
        if (!expireDueSeats(room, t)) continue;
        if (
          room.status !== 'playing' &&
          !hasPendingGrace(room) &&
          t - room.lastActiveAt > roomTtlMs
        ) {
          clearRoom(room, 'expired');
          continue;
        }
        if (room.status !== 'playing' || !room.sim) continue;
        if (room.frozen) continue;
        if (!room.host.connected || !room.guest || !room.guest.connected) {
          room.frozen = true;
          continue;
        }
        room.sim.step(1);
        room.snapshotTick += 1;
        const snapshot = room.sim.snapshot();
        if (snapshot && snapshot.state === 'ended') {
          if (!room.endedEmitted) {
            room.endedEmitted = true;
            room.status = 'finished';
            room.finishedAt = t;
            room.lastActiveAt = t;
            room.snapshotTick = 0;
            io.to(channelOf(room.code)).emit('football:finished', {
              code: room.code,
              snapshot,
            });
          }
          continue;
        }
        if (room.snapshotTick >= snapshotEvery) {
          room.snapshotTick = 0;
          io.to(channelOf(room.code)).emit('football:snapshot', snapshot);
        }
      }
    }
  }

  const onConnection = (socket) => {
    socket.on('football:create', (_payload = {}, ack) => {
      try {
        const userId = requireUser(socket);
        if (socketSeats.has(socket.id)) {
          throw error(
            'already_in_room',
            'Quitte ton salon actuel avant d’en créer un autre.',
            409,
          );
        }
        let code = codeFor();
        while (rooms.has(code)) code = codeFor();
        const t = now();
        const room = {
          code,
          host: makeSeat(userId, 0),
          guest: null,
          status: 'waiting',
          createdAt: t,
          lastActiveAt: t,
          startedAt: 0,
          finishedAt: 0,
          rematchAt: 0,
          sim: null,
          snapshotTick: 0,
          endedEmitted: false,
          frozen: false,
        };
        rooms.set(code, room);
        bindSeat(room, room.host, socket);
        reply(ack, { success: true, code });
      } catch (cause) {
        sendError(socket, ack, cause);
      }
    });

    socket.on('football:join', (payload = {}, ack) => {
      try {
        const userId = requireUser(socket);
        if (socketSeats.has(socket.id)) {
          throw error(
            'already_in_room',
            'Quitte ton salon actuel avant d’en rejoindre un autre.',
            409,
          );
        }
        const code = String(payload?.code ?? '')
          .replace(/\D/g, '')
          .slice(0, 6);
        let room = rooms.get(code);
        const t = now();
        if (room && !expireDueSeats(room, t)) room = null;
        if (
          room &&
          room.status !== 'playing' &&
          !hasPendingGrace(room) &&
          t - room.lastActiveAt > roomTtlMs
        ) {
          clearRoom(room, 'expired');
          room = null;
        }
        if (!room) {
          throw error(
            'room_not_found',
            'Ce code de match n’existe plus. Demande un nouveau code à ton ami.',
            404,
          );
        }
        if (room.host.userId === userId) {
          reclaimSeat(room, room.host, socket);
          reply(ack, {
            success: true,
            code: room.code,
            role: 'host',
            status: room.status,
            snapshot: room.sim ? room.sim.snapshot() : null,
          });
          return;
        }
        if (room.guest && room.guest.userId === userId) {
          reclaimSeat(room, room.guest, socket);
          reply(ack, {
            success: true,
            code: room.code,
            role: 'guest',
            status: room.status,
            snapshot: room.sim ? room.sim.snapshot() : null,
          });
          return;
        }
        if (room.guest) {
          throw error('room_full', 'Ce match a déjà deux joueurs.', 409);
        }
        if (room.status !== 'waiting') {
          throw error('room_full', 'Ce match a déjà deux joueurs.', 409);
        }
        const seat = makeSeat(userId, 1);
        bindSeat(room, seat, socket);
        room.guest = seat;
        reply(ack, {
          success: true,
          code: room.code,
          role: 'guest',
          status: room.status,
        });
        seatEmit(room.host, 'football:player-joined', {
          team: 1,
          status: room.status,
        });
      } catch (cause) {
        sendError(socket, ack, cause);
      }
    });

    socket.on('football:start', (payload = {}, ack) => {
      try {
        const userId = requireUser(socket);
        const ref = socketSeats.get(socket.id);
        const room = ref
          ? rooms.get(ref.code)
          : rooms.get(String(payload?.code ?? ''));
        if (
          !room ||
          !ref ||
          ref.team !== 0 ||
          room.host.userId !== userId ||
          room.host.socket !== socket
        ) {
          throw error(
            'host_only',
            'Seul le créateur du salon peut lancer le match.',
            403,
          );
        }
        if (room.status === 'playing') {
          throw error('already_started', 'Le match a déjà commencé.', 409);
        }
        if (room.status === 'finished') {
          throw error(
            'match_finished',
            'Le match est terminé : utilise la revanche.',
            409,
          );
        }
        if (!room.guest || !room.guest.connected) {
          throw error(
            'player_missing',
            'Attends que ton adversaire rejoigne le salon.',
            409,
          );
        }
        const sim = createSimulation(room);
        const t = now();
        room.sim = sim;
        room.status = 'playing';
        room.startedAt = t;
        room.rematchAt = 0;
        room.lastActiveAt = t;
        room.snapshotTick = 0;
        room.endedEmitted = false;
        room.frozen = false;
        const snapshot = sim.snapshot();
        io.to(channelOf(room.code)).emit('football:started', {
          code: room.code,
          snapshot,
          rematch: false,
        });
        reply(ack, { success: true, snapshot });
      } catch (cause) {
        sendError(socket, ack, cause);
      }
    });

    socket.on('football:rematch', (payload = {}, ack) => {
      try {
        const userId = requireUser(socket);
        const ref = socketSeats.get(socket.id);
        const room = ref
          ? rooms.get(ref.code)
          : rooms.get(String(payload?.code ?? ''));
        if (
          !room ||
          !ref ||
          (room.host.userId !== userId && room.guest?.userId !== userId)
        ) {
          throw error('not_in_room', 'Tu n’es pas dans ce salon.', 403);
        }
        if (room.status === 'waiting') {
          throw error('not_ready', 'Le match n’a pas encore commencé.', 409);
        }
        const t = now();
        if (room.status === 'playing') {
          if (t - room.rematchAt < 5000) {
            reply(ack, { success: true, alreadyStarted: true });
            return;
          }
          throw error('match_running', 'Le match est déjà en cours.', 409);
        }
        if (!room.guest || !room.guest.connected || !room.host.connected) {
          throw error(
            'opponent_offline',
            'Ton adversaire n’est pas connecté.',
            409,
          );
        }
        const sim = createSimulation(room);
        const previous = room.sim;
        room.sim = sim;
        if (previous && typeof previous.dispose === 'function') {
          try {
            previous.dispose();
          } catch (_) {
            // Ancienne simulation déjà libérée.
          }
        }
        room.status = 'playing';
        room.startedAt = t;
        room.rematchAt = t;
        room.lastActiveAt = t;
        room.snapshotTick = 0;
        room.endedEmitted = false;
        room.frozen = false;
        const snapshot = sim.snapshot();
        io.to(channelOf(room.code)).emit('football:started', {
          code: room.code,
          snapshot,
          rematch: true,
        });
        reply(ack, { success: true, snapshot });
      } catch (cause) {
        sendError(socket, ack, cause);
      }
    });

    socket.on('football:input', (payload = {}) => {
      try {
        const userId = socket.data?.userId;
        if (!userId) return;
        const ref = socketSeats.get(socket.id);
        if (!ref) return;
        const room = rooms.get(ref.code);
        if (
          !room ||
          room.status !== 'playing' ||
          !room.sim ||
          room.frozen
        ) {
          return;
        }
        const seat = ref.team === 0 ? room.host : room.guest;
        if (!seat || seat.socket !== socket || !seat.connected) return;
        const t = now();
        const recent = seat.inputTimes.filter((time) => t - time < 1000);
        seat.inputTimes = recent;
        if (recent.length >= inputsPerSecond) {
          room.rateLimited = (room.rateLimited || 0) + 1;
          return;
        }
        recent.push(t);
        room.lastActiveAt = t;
        const data = payload && typeof payload === 'object' ? payload : {};
        const action = ACTIONS.has(data.action) ? data.action : null;
        const control = {
          x: clamp(Number(data.x) || 0, -1, 1),
          z: clamp(Number(data.z) || 0, -1, 1),
          sprint: data.sprint === true,
          seq: Math.max(0, Math.floor(Number(data.seq) || 0)),
          action,
        };
        if (action) {
          control.charge = clamp(Number(data.charge) || 0, 0, 1);
          if (data.index !== undefined && Number.isFinite(Number(data.index))) {
            control.index = clamp(Math.floor(Number(data.index)), 0, 2);
          }
        }
        room.sim.input(seat.team, control);
      } catch (_) {
        // Flux haute fréquence sans accusé : un paquet invalide est ignoré.
      }
    });

    // Anciens événements du relais hôte : ignorés, la simulation est serveur.
    socket.on('football:snapshot', () => {});
    socket.on('football:host-input', () => {});

    socket.on('football:leave', (_payload = {}, ack) => {
      try {
        const ref = socketSeats.get(socket.id);
        if (ref) {
          const room = rooms.get(ref.code);
          if (room) {
            const seat = ref.team === 0 ? room.host : room.guest;
            if (seat && seat.socket === socket) {
              if (ref.team === 0) {
                clearRoom(room, 'host_left');
              } else if (room.status === 'waiting') {
                socketSeats.delete(socket.id);
                seat.socket = null;
                seat.socketId = null;
                seat.connected = false;
                seat.graceUntil = null;
                seat.inputTimes = [];
                try {
                  socket.leave(channelOf(room.code));
                } catch (_) {
                  // Ignoré.
                }
                room.guest = null;
                room.lastActiveAt = now();
                seatEmit(room.host, 'football:player-left', {
                  team: 1,
                  reconnectable: false,
                });
              } else {
                clearRoom(room, 'guest_left');
              }
            }
          }
        }
        reply(ack, { success: true });
      } catch (cause) {
        sendError(socket, ack, cause);
      }
    });

    socket.on('disconnect', () => {
      const ref = socketSeats.get(socket.id);
      if (!ref) return;
      socketSeats.delete(socket.id);
      const room = rooms.get(ref.code);
      if (!room) return;
      const seat = ref.team === 0 ? room.host : room.guest;
      if (!seat || seat.socket !== socket) return;
      const t = now();
      seat.socket = null;
      seat.socketId = null;
      seat.connected = false;
      seat.graceUntil = t + graceMs;
      seat.inputTimes = [];
      room.lastActiveAt = t;
      if (room.status === 'playing') room.frozen = true;
      const other = otherSeat(room, ref.team);
      seatEmit(other, 'football:player-left', {
        team: ref.team,
        reconnectable: true,
        graceMs,
      });
    });
  };

  io.on('connection', onConnection);

  // Horloge réelle : un intervalle court rattrape les pas fixes de 60 Hz.
  let pumpTimer = null;
  let lastPump = now();
  let accumulator = 0;
  if (autoTick) {
    const pumpIntervalMs = Math.max(4, Math.min(25, tickMs / 2));
    pumpTimer = setIntervalFn(() => {
      const t = now();
      let delta = t - lastPump;
      lastPump = t;
      if (!Number.isFinite(delta) || delta < 0) delta = 0;
      if (delta > 250) delta = 250;
      accumulator += delta;
      let steps = 0;
      while (accumulator >= tickMs && steps < 8) {
        accumulator -= tickMs;
        steps += 1;
      }
      if (steps > 0) {
        try {
          tick(steps);
        } catch (_) {
          // Une erreur de simulation ne doit pas arrêter les autres salons.
        }
      }
    }, pumpIntervalMs);
    pumpTimer?.unref?.();
  }

  return {
    tick,
    dispose() {
      if (pumpTimer) {
        clearIntervalFn(pumpTimer);
        pumpTimer = null;
      }
      io.off?.('connection', onConnection);
      for (const room of Array.from(rooms.values())) {
        clearRoom(room, 'server_shutdown');
      }
    },
  };
}

module.exports = { attachFootballRealtime };
