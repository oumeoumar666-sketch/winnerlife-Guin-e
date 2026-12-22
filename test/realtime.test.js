'use strict';

// Tests de la couche temps réel, sans ouvrir de port : de faux sockets
// permettent de vérifier les règles de sécurité qui comptent.

const test = require('node:test');
const assert = require('node:assert/strict');

const { GameManager } = require('../src/games');
const { attachRealtime, roomOf } = require('../src/realtime');

const TOKENS = {
  'tok-alice': 'user_alice',
  'tok-bob': 'user_bob',
  'tok-mallory': 'user_mallory',
};

function fakeStore() {
  return {
    async findUserByToken(token) {
      const id = TOKENS[token];
      return id ? { id } : null;
    },
  };
}

/** Faux Socket.IO : enregistre les diffusions au lieu de les envoyer. */
function fakeIo() {
  const broadcasts = [];
  const connectionHandlers = [];
  let middleware = null;
  return {
    broadcasts,
    use(fn) {
      middleware = fn;
    },
    on(event, fn) {
      if (event === 'connection') connectionHandlers.push(fn);
    },
    off() {},
    to(room) {
      return {
        emit(event, payload) {
          broadcasts.push({ room, event, payload });
        },
      };
    },
    async connect(token) {
      const socket = fakeSocket(token);
      if (middleware) {
        await new Promise((resolve, reject) => {
          middleware(socket, (error) => (error ? reject(error) : resolve()));
        });
      }
      for (const handler of connectionHandlers) handler(socket);
      return socket;
    },
  };
}

function fakeSocket(token) {
  const handlers = new Map();
  const emitted = [];
  const rooms = new Set();
  return {
    data: {},
    handshake: { auth: token ? { token } : {} },
    emitted,
    rooms,
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
    join(room) {
      rooms.add(room);
    },
    leave(room) {
      rooms.delete(room);
    },
    to(room) {
      return {
        emit: (event, payload) => emitted.push({ event, payload, to: room }),
      };
    },
    async call(event, payload) {
      const handler = handlers.get(event);
      assert.ok(handler, `événement ${event} non géré`);
      let response;
      handler(payload, (value) => {
        response = value;
      });
      return response;
    },
    disconnect() {
      handlers.get('disconnect')?.();
    },
  };
}

function setup(options = {}) {
  const io = fakeIo();
  const games = new GameManager();
  const realtime = attachRealtime({
    io,
    games,
    store: fakeStore(),
    disconnectGraceMs: 10,
    ...options,
  });
  return { io, games, realtime };
}

test('Authentification du socket', async (t) => {
  await t.test('un jeton valide identifie le joueur', async () => {
    const { io, realtime } = setup();
    const socket = await io.connect('tok-alice');
    assert.equal(socket.data.userId, 'user_alice');
    realtime.dispose();
  });

  await t.test('un jeton inconnu laisse le socket anonyme', async () => {
    const { io, realtime } = setup();
    const socket = await io.connect('tok-invente');
    assert.equal(socket.data.userId, undefined);
    realtime.dispose();
  });

  await t.test('créer une partie sans jeton est refusé', async () => {
    const { io, realtime } = setup();
    const socket = await io.connect(null);
    const response = await socket.call('game_create', {});
    assert.equal(response.success, false);
    assert.equal(response.code, 'auth_required');
    assert.equal(
      socket.emitted.some((e) => e.event === 'game_error'),
      true,
    );
    realtime.dispose();
  });
});

test('Partie en temps réel', async (t) => {
  await t.test('créer puis rejoindre depuis deux sockets', async () => {
    const { io, games, realtime } = setup();
    const alice = await io.connect('tok-alice');
    const bob = await io.connect('tok-bob');

    const created = await alice.call('game_create', {});
    assert.equal(created.success, true);
    assert.equal(created.game.status, 'waiting');
    assert.equal(alice.rooms.has(roomOf(created.game.gameId)), true);

    const joined = await bob.call('game_join', { gameId: created.game.gameId });
    assert.equal(joined.success, true);
    assert.equal(joined.game.status, 'playing');
    assert.equal(joined.game.players.black, 'user_bob');
    assert.equal(bob.rooms.has(roomOf(created.game.gameId)), true);

    // La diffusion passe par le GameManager, pas par le client.
    const states = io.broadcasts.filter((b) => b.event === 'game_state');
    assert.ok(states.length >= 1);
    assert.equal(states.at(-1).room, roomOf(created.game.gameId));

    realtime.dispose();
    games.dispose();
  });

  await t.test('un coup légal est diffusé aux deux joueurs', async () => {
    const { io, games, realtime } = setup();
    const alice = await io.connect('tok-alice');
    const bob = await io.connect('tok-bob');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });
    assert.equal(created.game.status, 'playing');

    const move = created.game.legalMoves[0];
    const played = await alice.call('game_move', {
      gameId: created.game.gameId,
      move,
    });
    assert.equal(played.success, true);
    assert.equal(played.game.sideToMove, 'black');

    const moves = io.broadcasts.filter((b) => b.event === 'move_played');
    assert.equal(moves.length, 1);
    assert.equal(moves[0].payload.side, 'white');
    assert.equal(moves[0].payload.move.from, move.from);
    assert.equal(moves[0].payload.move.to, move.to);

    realtime.dispose();
    games.dispose();
  });

  await t.test('un coup illégal renvoie game_error', async () => {
    const { io, games, realtime } = setup();
    const alice = await io.connect('tok-alice');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });

    const rejected = await alice.call('game_move', {
      gameId: created.game.gameId,
      move: { from: 0, to: 1 },
    });
    assert.equal(rejected.success, false);
    assert.equal(rejected.code, 'illegal_move');
    assert.equal(
      alice.emitted.some((e) => e.event === 'game_error' && e.payload.code === 'illegal_move'),
      true,
    );

    realtime.dispose();
    games.dispose();
  });

  await t.test('un socket ne peut pas usurper un autre joueur', async () => {
    const { io, games, realtime } = setup();
    const alice = await io.connect('tok-alice');
    const mallory = await io.connect('tok-mallory');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });

    const attempt = await mallory.call('game_move', {
      gameId: created.game.gameId,
      move: created.game.legalMoves[0],
      userId: 'user_alice', // champ ignoré : le jeton fait foi
    });
    assert.equal(attempt.success, false);
    assert.equal(attempt.code, 'not_seated');

    realtime.dispose();
    games.dispose();
  });

  await t.test('l’ancien événement player_move est toujours validé', async () => {
    const { io, games, realtime } = setup();
    const alice = await io.connect('tok-alice');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });

    const played = await alice.call('player_move', {
      gameId: created.game.gameId,
      moveData: created.game.legalMoves[0],
    });
    assert.equal(played.success, true);
    assert.equal(played.game.moveCount, 1);

    realtime.dispose();
    games.dispose();
  });

  await t.test('la nulle passe par le serveur et se diffuse', async () => {
    const { io, games, realtime } = setup();
    const alice = await io.connect('tok-alice');
    const bob = await io.connect('tok-bob');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });
    const gameId = created.game.gameId;

    const offered = await alice.call('game_draw', { gameId, action: 'offer' });
    assert.equal(offered.success, true);
    assert.equal(offered.game.drawOffer.by, 'user_alice');
    assert.ok(
      io.broadcasts.some(
        (b) => b.event === 'game_state' && b.payload.drawOffer?.by === 'user_alice',
      ),
    );
    assert.ok(io.broadcasts.some((b) => b.event === 'draw_offer'));

    // Le proposeur ne peut pas accepter sa propre offre.
    const own = await alice.call('game_draw', { gameId, action: 'accept' });
    assert.equal(own.success, false);
    assert.equal(own.code, 'own_draw_offer');

    const accepted = await bob.call('game_draw', { gameId, action: 'accept' });
    assert.equal(accepted.success, true);
    assert.equal(accepted.game.status, 'finished');
    assert.equal(accepted.game.result.reason, 'agreement');
    assert.ok(
      io.broadcasts.some(
        (b) => b.event === 'game_over' && b.payload.result.reason === 'agreement',
      ),
    );

    realtime.dispose();
    games.dispose();
  });

  await t.test('la revanche bascule les joueurs dans une nouvelle partie', async () => {
    const { io, games, realtime } = setup();
    const alice = await io.connect('tok-alice');
    const bob = await io.connect('tok-bob');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });
    const gameId = created.game.gameId;
    await alice.call('game_resign', { gameId });

    const rematch = await bob.call('game_rematch', { gameId });
    assert.equal(rematch.success, true);
    assert.notEqual(rematch.game.gameId, gameId);
    assert.equal(rematch.game.players.white, 'user_bob');
    assert.equal(rematch.game.players.black, 'user_alice');
    assert.equal(rematch.game.status, 'playing');
    assert.ok(
      io.broadcasts.some(
        (b) =>
          b.event === 'rematch_created' &&
          b.payload.rematchGameId === rematch.game.gameId,
      ),
    );
    assert.ok(bob.rooms.has(roomOf(rematch.game.gameId)));

    realtime.dispose();
    games.dispose();
  });

  await t.test('se reconnecter annule l’abandon programmé', async () => {
    const { io, games, realtime } = setup({ disconnectGraceMs: 5 });
    const alice = await io.connect('tok-alice');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });

    alice.disconnect();
    const again = await io.connect('tok-alice');
    await again.call('game_join', { gameId: created.game.gameId });

    await new Promise((resolve) => setTimeout(resolve, 30));
    const state = games.getGame(created.game.gameId);
    assert.equal(state.status, 'playing');

    realtime.dispose();
    games.dispose();
  });

  await t.test('une déconnexion durable donne la victoire par forfait', async () => {
    const { io, games, realtime } = setup({ disconnectGraceMs: 5 });
    const alice = await io.connect('tok-alice');
    const created = await alice.call('game_create', { opponentId: 'user_bob' });

    alice.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const state = games.getGame(created.game.gameId);
    assert.equal(state.status, 'finished');
    assert.equal(state.result.reason, 'abandonment');
    assert.equal(state.result.winner, 'black');

    realtime.dispose();
    games.dispose();
  });
});
