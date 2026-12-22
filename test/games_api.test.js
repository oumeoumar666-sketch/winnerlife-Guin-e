'use strict';

// Tests d'intégration HTTP des parties : authentification, création, tour de
// jeu, refus des triches, abandon et archivage du résultat.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');
const { newDb } = require('pg-mem');

let built;
let base;

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function callAt(baseUrl, method, path, { token, body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, body: payload };
}

const call = (method, path, options) => callAt(base, method, path, options);

async function registerUserAt(baseUrl, phone) {
  const requested = await callAt(baseUrl, 'POST', '/api/auth/request-code', {
    body: { phone },
  });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  const verified = await callAt(baseUrl, 'POST', '/api/auth/verify-code', {
    body: { phone, code: requested.body.devCode },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body;
}

const registerUser = (phone) => registerUserAt(base, phone);

before(async () => {
  built = await buildServer({ exposeCodes: true, seed: false });
  base = await listen(built.server);
});

after(async () => {
  built.io.close();
  await new Promise((resolve) => built.server.close(resolve));
});

test("une partie ne peut pas être créée sans jeton", async () => {
  const response = await call('POST', '/api/games', { body: {} });
  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'auth_required');
});

test('créer, rejoindre et jouer un coup de part et d’autre', async (t) => {
  const alice = await registerUser('622000101');
  const bob = await registerUser('622000102');
  let gameId;

  await t.test('le créateur attend un adversaire', async () => {
    const created = await call('POST', '/api/games', { token: alice.token, body: {} });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.game.status, 'waiting');
    assert.equal(created.body.game.players.white, alice.userId);
    assert.equal(created.body.game.deadlineAt, null);

    gameId = created.body.game.gameId;
  });

  await t.test('le second joueur rejoint et la partie démarre', async () => {
    const joined = await call('POST', `/api/games/${gameId}/join`, {
      token: bob.token,
      body: {},
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(joined.body.game.status, 'playing');
    assert.equal(joined.body.game.players.black, bob.userId);
    assert.equal(joined.body.game.sideToMove, 'white');
    assert.ok(joined.body.game.deadlineAt > 0);
  });

  await t.test('un coup illégal est refusé', async () => {
    const state = await call('GET', `/api/games/${gameId}`, { token: alice.token });
    assert.equal(state.status, 200);
    const rejected = await call('POST', `/api/games/${gameId}/moves`, {
      token: alice.token,
      body: { move: { from: 0, to: 1 } },
    });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.code, 'illegal_move');
  });

  await t.test('un coup légal passe la main aux noirs', async () => {
    const state = await call('GET', `/api/games/${gameId}`, { token: alice.token });
    const move = state.body.game.legalMoves[0];
    const played = await call('POST', `/api/games/${gameId}/moves`, {
      token: alice.token,
      body: { move },
    });
    assert.equal(played.status, 200, JSON.stringify(played.body));
    assert.equal(played.body.game.sideToMove, 'black');
    assert.equal(played.body.game.moveCount, 1);
    assert.equal(played.body.game.lastMove.from, move.from);
    assert.equal(played.body.game.lastMove.to, move.to);
  });

  await t.test('jouer à la place de l’adversaire est refusé', async () => {
    const state = await call('GET', `/api/games/${gameId}`, { token: bob.token });
    const move = state.body.game.legalMoves[0];
    const cheating = await call('POST', `/api/games/${gameId}/moves`, {
      token: alice.token,
      body: { move },
    });
    assert.equal(cheating.status, 409);
    assert.equal(cheating.body.code, 'not_your_turn');
  });

  await t.test('un spectateur est refusé', async () => {
    const mallory = await registerUser('622000103');
    const state = await call('GET', `/api/games/${gameId}`, { token: mallory.token });
    const move = state.body.game.legalMoves[0];
    const attempt = await call('POST', `/api/games/${gameId}/moves`, {
      token: mallory.token,
      body: { move },
    });
    assert.equal(attempt.status, 403);
    assert.equal(attempt.body.code, 'not_seated');
  });

  await t.test('un abandon termine la partie et l’archive', async () => {
    const resigned = await call('POST', `/api/games/${gameId}/resign`, {
      token: bob.token,
      body: {},
    });
    assert.equal(resigned.status, 200);
    assert.equal(resigned.body.game.status, 'finished');
    assert.equal(resigned.body.game.result.reason, 'resignation');
    assert.equal(resigned.body.game.result.winner, 'white');
    assert.deepEqual(resigned.body.game.legalMoves, []);

    // La persistance est asynchrone et non bloquante : on laisse la boucle
    // d'événements vider sa file.
    await new Promise((resolve) => setImmediate(resolve));

    const history = await call('GET', '/api/games/mine/history', {
      token: alice.token,
    });
    assert.equal(history.status, 200);
    assert.equal(history.body.games.length, 1);
    assert.equal(history.body.games[0].id, gameId);
    assert.equal(history.body.games[0].winner, 'white');
    assert.equal(history.body.games[0].state, undefined, 'pas d’état complet dans l’historique');
    assert.equal(history.body.games[0].whiteName, alice.displayName);
    assert.equal(history.body.games[0].blackName, bob.displayName);

    const stats = await call('GET', '/api/games/mine/stats', {
      token: alice.token,
    });
    assert.equal(stats.status, 200);
    assert.equal(stats.body.stats.games, 1);
    assert.equal(stats.body.stats.wins, 1);
    assert.equal(stats.body.stats.points, 3);
    assert.equal(stats.body.rank, 1);

    const leaderboard = await call('GET', '/api/games/leaderboard', {
      token: alice.token,
    });
    assert.equal(leaderboard.status, 200);
    assert.equal(leaderboard.body.leaderboard[0].userId, alice.userId);
    assert.equal(leaderboard.body.leaderboard[0].wins, 1);
  });

  await t.test('une partie terminée refuse les coups', async () => {
    const state = await call('GET', `/api/games/${gameId}`, { token: alice.token });
    const attempt = await call('POST', `/api/games/${gameId}/moves`, {
      token: alice.token,
      body: { move: state.body.game.lastMove },
    });
    assert.equal(attempt.status, 409);
    assert.equal(attempt.body.code, 'game_finished');
  });
});

test('partie inconnue : 404', async () => {
  const user = await registerUser('622000104');
  const response = await call('GET', '/api/games/game_inexistant', { token: user.token });
  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'game_not_found');
});

test('un troisième joueur ne peut pas prendre une place', async () => {
  const alice = await registerUser('622000105');
  const bob = await registerUser('622000106');
  const mallory = await registerUser('622000107');

  const created = await call('POST', '/api/games', { token: alice.token, body: {} });
  const gameId = created.body.game.gameId;
  const joined = await call('POST', `/api/games/${gameId}/join`, { token: bob.token, body: {} });
  assert.equal(joined.status, 200);

  const third = await call('POST', `/api/games/${gameId}/join`, {
    token: mallory.token,
    body: {},
  });
  assert.equal(third.status, 409);
  assert.equal(third.body.code, 'game_full');
});

test('le départ et l’arrivée du coup sont obligatoires', async () => {
  const alice = await registerUser('622000108');
  const bob = await registerUser('622000109');
  const created = await call('POST', '/api/games', { token: alice.token, body: {} });
  assert.equal(created.body.game.gameType, 'chess');
  const gameId = created.body.game.gameId;
  await call('POST', `/api/games/${gameId}/join`, { token: bob.token, body: {} });

  const response = await call('POST', `/api/games/${gameId}/moves`, {
    token: alice.token,
    body: { move: { path: [52, 36] } },
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'invalid_move_payload');
});

test('la nulle se propose, se refuse et s’accepte par l’API', async () => {
  const alice = await registerUser('622000191');
  const bob = await registerUser('622000192');
  const created = await call('POST', '/api/games', { token: alice.token, body: {} });
  const gameId = created.body.game.gameId;
  await call('POST', `/api/games/${gameId}/join`, { token: bob.token, body: {} });

  const invalid = await call('POST', `/api/games/${gameId}/draw`, {
    token: alice.token,
    body: { action: 'peut-être' },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'invalid_draw_action');

  const offered = await call('POST', `/api/games/${gameId}/draw`, {
    token: alice.token,
    body: { action: 'offer' },
  });
  assert.equal(offered.status, 200, JSON.stringify(offered.body));
  assert.equal(offered.body.game.drawOffer.by, alice.userId);

  const declined = await call('POST', `/api/games/${gameId}/draw`, {
    token: bob.token,
    body: { action: 'decline' },
  });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.game.drawOffer, null);
  assert.equal(declined.body.game.status, 'playing');

  await call('POST', `/api/games/${gameId}/draw`, {
    token: alice.token,
    body: { action: 'offer' },
  });
  const accepted = await call('POST', `/api/games/${gameId}/draw`, {
    token: bob.token,
    body: { action: 'accept' },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.game.status, 'finished');
  assert.equal(accepted.body.game.result.status, 'draw');
  assert.equal(accepted.body.game.result.reason, 'agreement');
  assert.deepEqual(accepted.body.game.legalMoves, []);
});

test('le salon liste les parties ouvertes, puis les retire une fois rejointes', async () => {
  const alice = await registerUser('622000110');
  const bob = await registerUser('622000111');
  const created = await call('POST', '/api/games', { token: alice.token, body: {} });
  const gameId = created.body.game.gameId;

  const anonymous = await call('GET', '/api/games/open', {});
  assert.equal(anonymous.status, 401);

  const open = await call('GET', '/api/games/open', { token: bob.token });
  assert.equal(open.status, 200, JSON.stringify(open.body));
  const summary = open.body.games.find((game) => game.gameId === gameId);
  assert.ok(summary, 'la partie en attente doit apparaître dans le salon');
  assert.equal(summary.status, 'waiting');
  assert.equal(summary.createdBy, alice.userId);
  assert.equal(summary.players.black, null);
  assert.ok(summary.perMoveMs > 0);

  const joined = await call('POST', `/api/games/${gameId}/join`, {
    token: bob.token,
    body: {},
  });
  assert.equal(joined.status, 200);

  const after = await call('GET', '/api/games/open', { token: bob.token });
  assert.equal(
    after.body.games.some((game) => game.gameId === gameId),
    false,
    'une partie complète ne doit plus être proposée',
  );
});

test('une partie active survit à un redémarrage du serveur', async () => {
  // Deux serveurs successifs sur la même base : c'est le scénario d'un
  // redéploiement Render en pleine partie.
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();

  // exposeCodes : ce test crée deux comptes par SMS, donc il lui faut le
  // mode test explicite (la connexion réelle par SMS est suspendue).
  const first = await buildServer({
    pool,
    seed: false,
    exposeCodes: true,
    smsLoginEnabled: true,
  });
  const firstBase = await listen(first.server);
  const alice = await registerUserAt(firstBase, '622000112');
  const bob = await registerUserAt(firstBase, '622000113');

  const created = await callAt(firstBase, 'POST', '/api/games', {
    token: alice.token,
    body: {},
  });
  const gameId = created.body.game.gameId;
  await callAt(firstBase, 'POST', `/api/games/${gameId}/join`, {
    token: bob.token,
    body: {},
  });
  const before = await callAt(firstBase, 'GET', `/api/games/${gameId}`, {
    token: alice.token,
  });
  await callAt(firstBase, 'POST', `/api/games/${gameId}/moves`, {
    token: alice.token,
    body: { move: before.body.game.legalMoves[0] },
  });

  // La sauvegarde est asynchrone : on la laisse atteindre la base.
  await new Promise((resolve) => setTimeout(resolve, 100));

  first.io.close();
  await new Promise((resolve) => first.server.close(resolve));

  const second = await buildServer({
    pool,
    seed: false,
    migrateSchema: false,
    exposeCodes: true,
    smsLoginEnabled: true,
  });
  const secondBase = await listen(second.server);

  const restored = await callAt(secondBase, 'GET', `/api/games/${gameId}`, {
    token: alice.token,
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.game.status, 'playing');
  assert.equal(restored.body.game.moveCount, 1);
  assert.equal(restored.body.game.sideToMove, 'black');
  assert.ok(
    restored.body.game.deadlineAt > 0,
    'le joueur au trait retrouve un temps plein',
  );

  // La partie doit rester jouable, pas seulement consultable.
  const played = await callAt(secondBase, 'POST', `/api/games/${gameId}/moves`, {
    token: bob.token,
    body: { move: restored.body.game.legalMoves[0] },
  });
  assert.equal(played.status, 200, JSON.stringify(played.body));
  assert.equal(played.body.game.moveCount, 2);

  second.io.close();
  await new Promise((resolve) => second.server.close(resolve));
});
