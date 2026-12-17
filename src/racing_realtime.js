'use strict';

// Canal temps réel des compétitions de course.
//
// Le serveur est l'unique autorité : le client envoie ses commandes, jamais sa
// position. Un pilote déconnecté continue sur son élan mais ne peut plus
// accélérer ; il peut revenir en cours de manche.

const { racingRoom } = require('./racing');

const RACING_EVENTS = [
  'racing_race',
  'racing_snapshot',
  'racing_round_result',
  'racing_finished',
  'racing_cancelled',
  'racing_event',
  'racing_combat',
];

function attachRacingRealtime({ io, racing }) {
  io.use(async (socket, _next) => {
    // Le jeton est déjà validé par la couche des parties ; on ne refait pas
    // de requête ici. Ce middleware ne sert qu'à préparer l'état local.
    socket.data.racingRooms = socket.data.racingRooms ?? new Set();
    _next();
  });

  const onConnection = (socket) => {
    const requireUser = () => {
      const id = socket.data?.userId;
      if (!id) {
        const error = new Error('Authentification requise pour piloter.');
        error.code = 'auth_required';
        error.httpStatus = 401;
        throw error;
      }
      return id;
    };

    const fail = (ack, error) => {
      const payload = {
        success: false,
        code: error?.code ?? 'racing_error',
        message:
          (error?.httpStatus ?? 500) < 500
            ? error.message
            : 'Erreur interne du serveur.',
      };
      socket.emit('racing_error', payload);
      if (typeof ack === 'function') ack(payload);
    };

    const join = (payload = {}, ack) => {
      try {
        requireUser();
        const tournamentId = String(payload?.tournamentId ?? '');
        if (!tournamentId) {
          const error = new Error('Compétition manquante.');
          error.code = 'tournament_required';
          error.httpStatus = 400;
          throw error;
        }
        const state = racing.get(tournamentId);
        const room = racingRoom(tournamentId);
        if (!socket.rooms.has(room)) socket.join(room);
        socket.data.racingRooms.add(tournamentId);
        const response = {
          success: true,
          tournamentId,
          status: state.status,
          stage: state.stage,
          race: racing.publicRace(state),
          snapshot: racing.snapshot(tournamentId),
          serverTime: Date.now(),
        };
        socket.emit('racing_joined', response);
        if (typeof ack === 'function') ack(response);
      } catch (error) {
        fail(ack, error);
      }
    };

    // Ancien nom conservé pour les premières versions du client WebGL.
    socket.on('racing_join', join);
    socket.on('race_join', join);

    socket.on('racing_input', (payload = {}, ack) => {
      try {
        const userId = requireUser();
        const tournamentId = String(payload?.tournamentId ?? '');
        if (!socket.data.racingRooms.has(tournamentId)) {
          const error = new Error('Rejoignez la course avant de piloter.');
          error.code = 'not_in_room';
          error.httpStatus = 409;
          throw error;
        }
        racing.setInput(tournamentId, userId, payload);
        if (typeof ack === 'function') ack({ success: true });
      } catch (error) {
        fail(ack, error);
      }
    });

    // Course à la mort : tir, dépôt de piège, soin ou bouclier. Le serveur
    // reste seul juge de l’inventaire, de la cible et des dégâts.
    socket.on('racing_action', (payload = {}, ack) => {
      try {
        const userId = requireUser();
        const tournamentId = String(payload?.tournamentId ?? '');
        if (!socket.data.racingRooms.has(tournamentId)) {
          const error = new Error('Rejoignez la course avant de piloter.');
          error.code = 'not_in_room';
          error.httpStatus = 409;
          throw error;
        }
        const result = racing.performAction(tournamentId, userId, payload.action);
        if (typeof ack === 'function') ack({ success: true, ...result });
      } catch (error) {
        fail(ack, error);
      }
    });

    socket.on('racing_sync', (payload = {}, ack) => {
      try {
        requireUser();
        const tournamentId = String(payload?.tournamentId ?? '');
        const state = racing.get(tournamentId);
        socket.join(racingRoom(tournamentId));
        socket.data.racingRooms.add(tournamentId);
        const response = {
          success: true,
          race: racing.publicRace(state),
          snapshot: racing.snapshot(tournamentId),
          serverTime: Date.now(),
        };
        socket.emit('racing_joined', response);
        if (typeof ack === 'function') ack(response);
      } catch (error) {
        fail(ack, error);
      }
    });

    socket.on('disconnect', () => {
      const userId = socket.data?.userId;
      if (!userId) return;
      for (const tournamentId of socket.data.racingRooms ?? []) {
        racing.markDisconnected(tournamentId, userId);
      }
    });
  };

  io.on('connection', onConnection);

  return {
    events: RACING_EVENTS,
    dispose() {
      io.off?.('connection', onConnection);
    },
  };
}

module.exports = { attachRacingRealtime, RACING_EVENTS };
