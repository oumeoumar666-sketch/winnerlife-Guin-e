'use strict';

// Couche temps réel (Socket.IO) des parties.
//
// Séparée du point d'entrée HTTP pour deux raisons :
//  - elle est testable avec de faux sockets, sans ouvrir de port ;
//  - la règle de sécurité est visible à un seul endroit : *aucune* action de
//    jeu n'est acceptée sans jeton valide, et l'identifiant annoncé par le
//    client n'est jamais utilisé.

const { GameError } = require('./games');

const roomOf = (gameId) => `game:${gameId}`;

/**
 * @param {object} deps
 * @param {import('socket.io').Server} deps.io
 * @param {import('./games').GameManager} deps.games
 * @param {{findUserByToken: Function}} deps.store
 * @param {number} [deps.disconnectGraceMs] Délai avant forfait après coupure.
 */
function attachRealtime({ io, games, store, disconnectGraceMs = 30_000 }) {
  // Le jeton est vérifié à la connexion : ensuite chaque événement sait qui
  // parle. Un socket anonyme peut se connecter mais ne peut rien jouer.
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake?.auth?.token;
      if (token) {
        const user = await store.findUserByToken(token);
        if (user) socket.data.userId = user.id;
      }
      next();
    } catch (error) {
      next(error);
    }
  });

  // Diffusion : le GameManager est la seule source de vérité. Tous les clients
  // de la partie reçoivent le même état, y compris celui qui vient de jouer.
  const unsubscribe = games.subscribe((event) => {
    const room = roomOf(event.gameId);
    // Une partie en attente peut disparaître sans qu'aucun coup n'ait été joué
    // (annulée par son créateur ou expirée) : il n'y a pas d'état à diffuser.
    if (event.type === 'expired') {
      io.to(room).emit('game_expired', {
        gameId: event.gameId,
        reason: event.reason ?? 'expired',
        message:
          event.reason === 'cancelled'
            ? 'La partie a été annulée.'
            : "La partie a expiré : aucun adversaire ne l'a rejointe.",
      });
      return;
    }
    // Revanche : les deux joueurs de l'ancienne partie apprennent son code.
    if (event.type === 'rematch') {
      io.to(room).emit('rematch_created', {
        gameId: event.gameId,
        rematchGameId: event.rematchGameId,
      });
      return;
    }

    io.to(room).emit('game_state', event.state);
    if (event.type === 'move') {
      io.to(room).emit('move_played', {
        gameId: event.gameId,
        side: event.side,
        move: event.move,
        moveCount: event.state.moveCount,
      });
    } else if (event.type === 'draw_offer') {
      io.to(room).emit('draw_offer', {
        gameId: event.gameId,
        by: event.by,
        side: event.side,
      });
    } else if (event.type === 'draw_declined') {
      io.to(room).emit('draw_declined', {
        gameId: event.gameId,
        by: event.by,
        side: event.side,
      });
    } else if (event.type === 'finished') {
      io.to(room).emit('game_over', {
        gameId: event.gameId,
        result: event.result,
      });
    }
  });

  // Abandons différés : une coupure de quelques secondes ne doit pas coûter la
  // partie, une déconnexion durable si.
  const pendingAbandons = new Map();
  const abandonKey = (gameId, userId) => `${gameId}:${userId}`;

  function cancelPendingAbandon(gameId, userId) {
    const key = abandonKey(gameId, userId);
    const timer = pendingAbandons.get(key);
    if (timer) clearTimeout(timer);
    pendingAbandons.delete(key);
  }

  function scheduleAbandon(gameId, userId) {
    const key = abandonKey(gameId, userId);
    if (pendingAbandons.has(key)) return;
    const timer = setTimeout(() => {
      pendingAbandons.delete(key);
      try {
        games.abandon(gameId, userId);
      } catch (error) {
        console.error('[games] abandon impossible :', error);
      }
    }, disconnectGraceMs);
    if (typeof timer.unref === 'function') timer.unref();
    pendingAbandons.set(key, timer);
  }

  const onConnection = (socket) => {
    const currentUserId = () => socket.data?.userId ?? null;

    const requireUser = () => {
      const id = currentUserId();
      if (!id) {
        throw new GameError(
          'Authentification requise pour jouer.',
          'auth_required',
          401,
        );
      }
      return id;
    };

    const reply = (ack, payload) => {
      if (typeof ack === 'function') ack(payload);
    };

    const fail = (ack, error) => {
      const status = error?.httpStatus ?? 500;
      const code = error?.code ?? 'game_error';
      const message = status < 500 ? error.message : 'Erreur interne du serveur.';
      socket.emit('game_error', { code, message });
      reply(ack, { success: false, code, message });
    };

    // Créer une partie : le créateur prend les blancs.
    socket.on('game_create', (payload = {}, ack) => {
      try {
        const state = games.createGame({
          gameType: payload?.gameType,
          whiteUserId: requireUser(),
          blackUserId: payload?.opponentId ?? null,
          perMoveMs: payload?.perMoveMs,
        });
        socket.join(roomOf(state.gameId));
        socket.emit('game_state', state);
        reply(ack, { success: true, game: state });
      } catch (error) {
        fail(ack, error);
      }
    });

    // Rejoindre une partie. Idempotent : se reconnecter ne change pas de camp.
    const join = (payload = {}, ack) => {
      const gameId = String(payload?.gameId ?? '');
      let joinedRoom = false;
      try {
        const id = requireUser();
        cancelPendingAbandon(gameId, id);
        socket.join(roomOf(gameId));
        joinedRoom = true;
        const state = games.joinGame(gameId, id);
        socket.to(roomOf(gameId)).emit('player_joined', {
          userId: id,
          message:
            state.players.white && state.players.black
              ? 'Votre adversaire est prêt : la partie commence.'
              : 'Un joueur a rejoint la partie.',
        });
        reply(ack, { success: true, game: state });
      } catch (error) {
        if (joinedRoom) socket.leave(roomOf(gameId));
        fail(ack, error);
      }
    };
    socket.on('game_join', join);
    // Ancien nom : conservé pour les versions déjà installées. Le `userId`
    // envoyé par le client est ignoré au profit de celui du jeton.
    socket.on('join_game', join);

    // Resynchronisation après une coupure réseau.
    socket.on('game_sync', (payload = {}, ack) => {
      try {
        requireUser();
        const gameId = String(payload?.gameId ?? '');
        socket.join(roomOf(gameId));
        const state = games.getGame(gameId);
        socket.emit('game_state', state);
        reply(ack, { success: true, game: state });
      } catch (error) {
        fail(ack, error);
      }
    });

    // Un coup. `player_move` reste accepté, mais il est désormais validé au
    // lieu d'être relayé aveuglément.
    const move = (payload = {}, ack) => {
      try {
        const state = games.playMove(
          String(payload?.gameId ?? ''),
          requireUser(),
          payload?.move ?? payload?.moveData ?? null,
        );
        reply(ack, { success: true, game: state });
      } catch (error) {
        fail(ack, error);
      }
    };
    socket.on('game_move', move);
    socket.on('player_move', move);

    socket.on('game_resign', (payload = {}, ack) => {
      try {
        const state = games.resign(String(payload?.gameId ?? ''), requireUser());
        reply(ack, { success: true, game: state });
      } catch (error) {
        fail(ack, error);
      }
    });

    // Nulle : proposition, acceptation ou refus. Le serveur reste seul juge
    // de la fin de partie et diffuse le nouvel état à la salle.
    socket.on('game_draw', (payload = {}, ack) => {
      try {
        const gameId = String(payload?.gameId ?? '');
        const userId = requireUser();
        const action = String(payload?.action ?? 'offer');
        let state;
        if (action === 'offer') {
          state = games.offerDraw(gameId, userId);
        } else if (action === 'accept') {
          state = games.respondDraw(gameId, userId, true);
        } else if (action === 'decline') {
          state = games.respondDraw(gameId, userId, false);
        } else {
          throw new GameError(
            'Action de nulle inconnue.',
            'invalid_draw_action',
            400,
          );
        }
        reply(ack, { success: true, game: state });
      } catch (error) {
        fail(ack, error);
      }
    });

    // Revanche : le socket entre directement dans la nouvelle salle.
    socket.on('game_rematch', (payload = {}, ack) => {
      try {
        const state = games.rematch(String(payload?.gameId ?? ''), requireUser());
        socket.join(roomOf(state.gameId));
        socket.emit('game_state', state);
        reply(ack, { success: true, game: state });
      } catch (error) {
        fail(ack, error);
      }
    });

    // Quitter proprement : n'est accepté que pour une partie en attente.
    socket.on('game_leave', (payload = {}, ack) => {
      try {
        const result = games.leaveGame(
          String(payload?.gameId ?? ''),
          requireUser(),
        );
        socket.leave(roomOf(result.gameId));
        reply(ack, { success: true, ...result });
      } catch (error) {
        fail(ack, error);
      }
    });

    socket.on('disconnect', () => {
      const id = currentUserId();
      if (!id) return;
      for (const state of games.listGamesFor(id)) {
        if (state.status !== 'playing') continue;
        scheduleAbandon(state.gameId, id);
      }
    });
  };

  io.on('connection', onConnection);

  return {
    cancelPendingAbandon,
    dispose() {
      unsubscribe();
      for (const timer of pendingAbandons.values()) clearTimeout(timer);
      pendingAbandons.clear();
      io.off?.('connection', onConnection);
    },
  };
}

module.exports = { attachRealtime, roomOf };
