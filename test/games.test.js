'use strict';

// Tests de l'autorité de jeu : c'est ici que se joue la sécurité réelle.
// Chaque test correspond à une triche possible si le serveur ne vérifiait pas.

const test = require('node:test');
const assert = require('node:assert/strict');

const { GameManager, GameError, SESSION_STATUS } = require('../src/games');
const { STATUS, REASON, SIDE_WHITE, SIDE_BLACK } = require('../src/draughts');

/** Horloge contrôlée : les tests ne dépendent pas du temps réel. */
function withClock(start = 1_000_000) {
  let now = start;
  const manager = new GameManager({ now: () => now });
  return {
    manager,
    advance: (ms) => {
      now += ms;
    },
    at: () => now,
    dispose: () => manager.dispose(),
  };
}

/** Partie à deux joueurs déjà commencée. */
function startedGame(clock, options = {}) {
  return clock.manager.createGame({
    whiteUserId: 'alice',
    blackUserId: 'bob',
    ...options,
  });
}

test('Création et démarrage', async (t) => {
  await t.test('deux joueurs connus : la partie démarre, blanc au trait', () => {
    const clock = withClock();
    const state = startedGame(clock);
    assert.equal(state.status, SESSION_STATUS.PLAYING);
    assert.equal(state.sideToMove, SIDE_WHITE);
    assert.equal(state.players.white, 'alice');
    assert.equal(state.players.black, 'bob');
    assert.equal(state.deadlineAt, clock.at() + state.perMoveMs);
    clock.dispose();
  });

  await t.test('un seul joueur : la partie attend son adversaire', () => {
    const clock = withClock();
    const state = clock.manager.createGame({ whiteUserId: 'alice' });
    assert.equal(state.status, SESSION_STATUS.WAITING);
    assert.equal(state.deadlineAt, null);

    const afterJoin = clock.manager.joinGame(state.gameId, 'bob');
    assert.equal(afterJoin.status, SESSION_STATUS.PLAYING);
    assert.equal(afterJoin.players.black, 'bob');
    clock.dispose();
  });

  await t.test('rejoindre deux fois ne change pas de camp', () => {
    const clock = withClock();
    const state = clock.manager.createGame({ whiteUserId: 'alice' });
    clock.manager.joinGame(state.gameId, 'bob');
    const again = clock.manager.joinGame(state.gameId, 'bob');
    assert.equal(again.players.white, 'alice');
    assert.equal(again.players.black, 'bob');
    clock.dispose();
  });

  await t.test('un troisième joueur est refusé', () => {
    const clock = withClock();
    const state = startedGame(clock);
    assert.throws(
      () => clock.manager.joinGame(state.gameId, 'mallory'),
      (error) => error instanceof GameError && error.code === 'game_full',
    );
    clock.dispose();
  });

  await t.test('un joueur ne peut pas jouer contre lui-même', () => {
    const clock = withClock();
    assert.throws(
      () => clock.manager.createGame({ whiteUserId: 'alice', blackUserId: 'alice' }),
      (error) => error.code === 'same_player',
    );
    clock.dispose();
  });

  await t.test('partie inconnue : 404', () => {
    const clock = withClock();
    assert.throws(
      () => clock.manager.getGame('game_inexistant'),
      (error) => error.code === 'game_not_found' && error.httpStatus === 404,
    );
    clock.dispose();
  });
});

test('Validation des coups', async (t) => {
  await t.test('un coup légal fait avancer la partie', () => {
    const clock = withClock();
    const state = startedGame(clock);
    const move = state.legalMoves[0];
    const next = clock.manager.playMove(state.gameId, 'alice', move);
    assert.equal(next.sideToMove, SIDE_BLACK);
    assert.equal(next.moveCount, 1);
    assert.deepEqual(next.lastMove.path, move.path);
    clock.dispose();
  });

  await t.test('jouer hors de son tour est refusé', () => {
    const clock = withClock();
    const state = startedGame(clock);
    assert.throws(
      () => clock.manager.playMove(state.gameId, 'bob', { path: [80, 70] }),
      (error) => error.code === 'not_your_turn' && error.httpStatus === 409,
    );
    clock.dispose();
  });

  await t.test('un coup inventé est refusé et ne change rien', () => {
    const clock = withClock();
    const state = startedGame(clock);
    assert.throws(
      () => clock.manager.playMove(state.gameId, 'alice', { path: [1, 55] }),
      (error) => error.code === 'illegal_move' && error.httpStatus === 422,
    );
    const after = clock.manager.getGame(state.gameId);
    assert.deepEqual(after.cells, state.cells);
    assert.equal(after.moveCount, 0);
    clock.dispose();
  });

  await t.test('un spectateur ne peut pas jouer', () => {
    const clock = withClock();
    const state = startedGame(clock);
    assert.throws(
      () => clock.manager.playMove(state.gameId, 'mallory', state.legalMoves[0]),
      (error) => error.code === 'not_seated' && error.httpStatus === 403,
    );
    clock.dispose();
  });

  await t.test('jouer dans une partie en attente est refusé', () => {
    const clock = withClock();
    const state = clock.manager.createGame({ whiteUserId: 'alice' });
    assert.throws(
      () => clock.manager.playMove(state.gameId, 'alice', { path: [80, 70] }),
      (error) => error.code === 'game_waiting',
    );
    clock.dispose();
  });

  await t.test('chaque coup remet le temps à plein pour le joueur suivant', () => {
    const clock = withClock();
    const state = startedGame(clock, { perMoveMs: 30_000 });
    clock.advance(12_000);
    const next = clock.manager.playMove(state.gameId, 'alice', state.legalMoves[0]);
    assert.equal(next.deadlineAt, clock.at() + 30_000);
    clock.dispose();
  });
});

test('Horloge serveur', async (t) => {
  await t.test('le joueur au trait perd quand son temps est écoulé', () => {
    const clock = withClock();
    const state = startedGame(clock, { perMoveMs: 1_000 });
    clock.advance(1_500);

    // Le minuteur n'a pas eu le temps de tourner (horloge simulée) : c'est la
    // vérification à l'arrivée du coup qui doit trancher.
    clock.manager.playMove(state.gameId, 'alice', state.legalMoves[0]);

    const after = clock.manager.getGame(state.gameId);
    assert.equal(after.status, SESSION_STATUS.FINISHED);
    assert.equal(after.result.status, STATUS.BLACK_WINS);
    assert.equal(after.result.reason, REASON.TIMEOUT);
    assert.equal(after.result.winner, SIDE_BLACK);
    clock.dispose();
  });

  await t.test('après expiration, plus aucun coup n’est accepté', () => {
    const clock = withClock();
    const state = startedGame(clock, { perMoveMs: 1_000 });
    clock.advance(2_000);
    clock.manager.playMove(state.gameId, 'alice', state.legalMoves[0]);
    assert.throws(
      () => clock.manager.playMove(state.gameId, 'bob', { path: [1, 12] }),
      (error) => error.code === 'game_finished',
    );
    clock.dispose();
  });
});

test('Fin de partie', async (t) => {
  await t.test('un abandon termine la partie au profit de l’adversaire', () => {
    const clock = withClock();
    const state = startedGame(clock);
    const after = clock.manager.resign(state.gameId, 'alice');
    assert.equal(after.status, SESSION_STATUS.FINISHED);
    assert.equal(after.result.status, STATUS.BLACK_WINS);
    assert.equal(after.result.reason, REASON.RESIGNATION);
    assert.equal(after.deadlineAt, null);
    clock.dispose();
  });

  await t.test('une déconnexion définitive donne la victoire par forfait', () => {
    const clock = withClock();
    const state = startedGame(clock);
    const after = clock.manager.abandon(state.gameId, 'bob');
    assert.equal(after.result.status, STATUS.WHITE_WINS);
    assert.equal(after.result.reason, REASON.ABANDONMENT);
    clock.dispose();
  });

  await t.test('un spectateur ne peut pas abandonner pour un joueur', () => {
    const clock = withClock();
    const state = startedGame(clock);
    assert.throws(
      () => clock.manager.resign(state.gameId, 'mallory'),
      (error) => error.code === 'not_seated',
    );
    clock.dispose();
  });
});

test('Événements et persistance', async (t) => {
  await t.test('les événements décrivent les coups et la fin de partie', () => {
    const clock = withClock();
    const events = [];
    clock.manager.subscribe((event) => events.push(event));

    const state = startedGame(clock);
    clock.manager.playMove(state.gameId, 'alice', state.legalMoves[0]);
    clock.manager.resign(state.gameId, 'bob');

    const moves = events.filter((event) => event.type === 'move');
    const finished = events.filter((event) => event.type === 'finished');
    assert.equal(moves.length, 1);
    assert.equal(moves[0].side, SIDE_WHITE);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].result.winner, SIDE_WHITE);
    clock.dispose();
  });

  await t.test('un observateur en erreur ne casse pas la partie', () => {
    const clock = withClock();
    clock.manager.subscribe(() => {
      throw new Error('observateur fautif');
    });
    const state = startedGame(clock);
    const next = clock.manager.playMove(state.gameId, 'alice', state.legalMoves[0]);
    assert.equal(next.moveCount, 1);
    clock.dispose();
  });

  await t.test('la partie terminée est archivée avec son historique', async () => {
    const archived = [];
    let now = 5_000;
    const manager = new GameManager({
      now: () => now,
      persist: (state) => {
        archived.push(state);
      },
    });
    const state = manager.createGame({
      whiteUserId: 'alice',
      blackUserId: 'bob',
    });
    manager.playMove(state.gameId, 'alice', state.legalMoves[0]);
    now += 1_000;
    manager.resign(state.gameId, 'bob');

    // La persistance est volontairement asynchrone et non bloquante.
    await new Promise((resolve) => setImmediate(resolve));

    // Chaque tour est sauvegardé (reprise après redémarrage) ; seule la
    // dernière écriture correspond à l'archive finale.
    const finished = archived.filter((saved) => saved.status === 'finished');
    assert.equal(finished.length, 1);
    assert.ok(archived.length > 1, 'les états intermédiaires sont sauvegardés');

    const archive = finished[0];
    assert.equal(archive.gameId, state.gameId);
    assert.equal(archive.result.winner, SIDE_WHITE);
    assert.equal(archive.history.length, 1);
    assert.equal(archive.engine.cells.length, 100);
    manager.dispose();
  });
});

test('Vues', async (t) => {
  await t.test('la vue publique ne fuit pas les coups d’avance', () => {
    const clock = withClock();
    const state = startedGame(clock);
    assert.equal(state.cells.length, 100);
    assert.ok(state.legalMoves.length > 0);
    assert.equal(state.history, undefined);
    assert.equal(state.engine, undefined);
    clock.dispose();
  });

  await t.test('une partie terminée n’expose plus de coups légaux', () => {
    const clock = withClock();
    const state = startedGame(clock);
    clock.manager.resign(state.gameId, 'alice');
    const after = clock.manager.getGame(state.gameId);
    assert.deepEqual(after.legalMoves, []);
    assert.equal(after.outcome.isOver, true);
    clock.dispose();
  });

  await t.test('un joueur retrouve ses parties', () => {
    const clock = withClock();
    clock.manager.createGame({ whiteUserId: 'alice' });
    startedGame(clock);
    assert.equal(clock.manager.listGamesFor('alice').length, 2);
    assert.equal(clock.manager.listGamesFor('mallory').length, 0);
    clock.dispose();
  });
});

test('Reprise après redémarrage', async (t) => {
  // La sauvegarde est asynchrone : on laisse la boucle d'événements la vider.
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  await t.test('une partie en cours repart de la bonne position, horloge pleine', async () => {
    const saved = [];
    const clock = withClock();
    const manager = new GameManager({
      now: () => clock.at(),
      persist: (state) => saved.push(state),
    });
    const state = manager.createGame({ whiteUserId: 'alice', blackUserId: 'bob' });
    manager.playMove(state.gameId, 'alice', state.legalMoves[0]);
    await flush();

    const archive = saved.at(-1);
    assert.equal(archive.moveCount, 1);
    manager.dispose();

    // Le serveur est resté arrêté dix minutes : ce n'est pas au joueur de
    // payer cette panne, son horloge repart à plein.
    const restartedAt = clock.at() + 10 * 60_000;
    const reborn = new GameManager({ now: () => restartedAt });
    const restored = reborn.restore(archive);

    assert.ok(restored, 'la partie doit être rechargée');
    assert.equal(restored.gameId, state.gameId);
    assert.equal(restored.status, SESSION_STATUS.PLAYING);
    assert.equal(restored.moveCount, 1);
    assert.equal(restored.sideToMove, SIDE_BLACK);
    assert.deepEqual(restored.cells, archive.engine.cells);
    assert.equal(restored.deadlineAt, restartedAt + restored.perMoveMs);

    const reply = restored.legalMoves[0];
    const after = reborn.playMove(state.gameId, 'bob', reply);
    assert.equal(after.moveCount, 2);
    reborn.dispose();
  });

  await t.test('une partie en attente d’adversaire est rechargée', async () => {
    const saved = [];
    const clock = withClock();
    const manager = new GameManager({
      now: () => clock.at(),
      persist: (state) => saved.push(state),
    });
    const state = manager.createGame({ whiteUserId: 'alice' });
    await flush();
    const archive = saved.at(-1);
    assert.equal(archive.status, SESSION_STATUS.WAITING);
    manager.dispose();

    const reborn = new GameManager({ now: () => clock.at() });
    const restored = reborn.restore(archive);
    assert.equal(restored.status, SESSION_STATUS.WAITING);
    assert.equal(restored.players.white, 'alice');

    const joined = reborn.joinGame(state.gameId, 'bob');
    assert.equal(joined.status, SESSION_STATUS.PLAYING);
    assert.equal(joined.players.black, 'bob');
    reborn.dispose();
  });

  await t.test('une partie terminée n’est pas rechargée', async () => {
    const saved = [];
    const clock = withClock();
    const manager = new GameManager({
      now: () => clock.at(),
      persist: (state) => saved.push(state),
    });
    const state = manager.createGame({ whiteUserId: 'alice', blackUserId: 'bob' });
    manager.resign(state.gameId, 'bob');
    await flush();
    const archive = saved.at(-1);
    assert.equal(archive.status, SESSION_STATUS.FINISHED);
    manager.dispose();

    const reborn = new GameManager({ now: () => clock.at() });
    assert.equal(reborn.restore(archive), null);
    reborn.dispose();
  });

  await t.test('un état illisible est ignoré sans faire tomber le serveur', () => {
    const reborn = new GameManager();
    assert.equal(reborn.restore({ gameId: 'game_casse', engine: null }), null);
    assert.equal(reborn.restore(null), null);
    reborn.dispose();
  });
});
