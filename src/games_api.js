'use strict';

// API HTTP des parties.
//
// Le Socket.IO est le canal normal pendant une partie, mais une partie doit
// aussi pouvoir être créée, rejointe et consultée en HTTP : c'est ce qui
// permet de reprendre une partie après une coupure réseau, et de vérifier un
// résultat depuis n'importe quel client.

const express = require('express');

const { GameError } = require('./games');

function bearerToken(req) {
  const header = req.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

function isoOrNull(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  return value;
}

/**
 * Archive compacte pour l'historique : l'état complet de la partie reste en
 * base (pièce à conviction) mais n'est pas renvoyé à chaque chargement.
 */
function serializeHistoryGame(game) {
  return {
    id: game.id,
    game: game.game,
    whiteUserId: game.whiteUserId,
    blackUserId: game.blackUserId,
    whiteName: game.whiteName ?? null,
    blackName: game.blackName ?? null,
    resultStatus: game.resultStatus,
    resultReason: game.resultReason,
    winner: game.winner,
    moveCount: game.moveCount,
    startedAt: isoOrNull(game.startedAt),
    finishedAt: isoOrNull(game.finishedAt),
  };
}

/**
 * @param {object} deps
 * @param {import('./games').GameManager} deps.games
 * @param {{findUserByToken: Function}} deps.store
 */
function createGamesApi({ games, store }) {
  const router = express.Router();

  /** Identifie le joueur. Aucune route de jeu n'accepte d'identifiant anonyme. */
  async function requireUser(req) {
    const token = bearerToken(req);
    const user = token ? await store.findUserByToken(token) : null;
    if (!user) {
      throw new GameError(
        'Authentification requise pour jouer.',
        'auth_required',
        401,
      );
    }
    return user;
  }

  const route = (handler) => (req, res, next) =>
    Promise.resolve(handler(req, res)).catch(next);

  const sendState = (res, state) =>
    res.json({ success: true, game: state });

  // Créer une partie. Le créateur prend les blancs (il commence).
  router.post(
    '/games',
    route(async (req, res) => {
      const user = await requireUser(req);
      const opponentId =
        typeof req.body?.opponentId === 'string' ? req.body.opponentId : null;
      const state = games.createGame({
        gameType: req.body?.gameType,
        whiteUserId: user.id,
        blackUserId: opponentId,
        perMoveMs: req.body?.perMoveMs,
      });
      res.status(201);
      sendState(res, state);
    }),
  );

  // Mes parties (en cours et terminées).
  router.get(
    '/games/mine',
    route(async (req, res) => {
      const user = await requireUser(req);
      res.json({ success: true, games: games.listGamesFor(user.id) });
    }),
  );

  // Historique des parties terminées, archivé côté serveur.
  router.get(
    '/games/mine/history',
    route(async (req, res) => {
      const user = await requireUser(req);
      const limit = Number(req.query.limit) || 20;
      const history = await store.listGames(user.id, { limit });
      res.json({ success: true, games: history.map(serializeHistoryGame) });
    }),
  );

  // Statistiques personnelles et rang dans le classement.
  router.get(
    '/games/mine/stats',
    route(async (req, res) => {
      const user = await requireUser(req);
      const [stats, leaderboard] = await Promise.all([
        store.getPlayerStats(user.id),
        store.listLeaderboard({ limit: 200 }),
      ]);
      const rank = leaderboard.find((row) => row.userId === user.id)?.rank ?? null;
      res.json({ success: true, stats, rank });
    }),
  );

  // Classement général : victoire = 3 points, nulle = 1 point.
  router.get(
    '/games/leaderboard',
    route(async (req, res) => {
      const leaderboard = await store.listLeaderboard({
        limit: req.query.limit,
      });
      res.json({ success: true, leaderboard });
    }),
  );

  // Salon public : les parties en attente d'un adversaire. Route déclarée
  // avant `/games/:id`, sinon « open » serait pris pour un identifiant.
  router.get(
    '/games/open',
    route(async (req, res) => {
      await requireUser(req);
      res.json({
        success: true,
        games: games.listOpenGames({
          limit: req.query.limit,
          gameType: req.query.gameType ?? null,
        }),
      });
    }),
  );

  router.get(
    '/games/:id',
    route(async (req, res) => {
      await requireUser(req);
      sendState(res, games.getGame(req.params.id));
    }),
  );

  router.post(
    '/games/:id/join',
    route(async (req, res) => {
      const user = await requireUser(req);
      sendState(res, games.joinGame(req.params.id, user.id));
    }),
  );

  router.post(
    '/games/:id/moves',
    route(async (req, res) => {
      const user = await requireUser(req);
      const move = req.body?.move;
      if (!move || typeof move !== 'object' || Array.isArray(move)) {
        throw new GameError('Coup invalide.', 'invalid_move_payload');
      }
      sendState(res, games.playMove(req.params.id, user.id, move));
    }),
  );

  router.post(
    '/games/:id/resign',
    route(async (req, res) => {
      const user = await requireUser(req);
      sendState(res, games.resign(req.params.id, user.id));
    }),
  );

  // Nulle : proposition (`offer`), acceptation (`accept`) ou refus (`decline`).
  // Le serveur applique la règle et archive la partie si elle se termine.
  router.post(
    '/games/:id/draw',
    route(async (req, res) => {
      const user = await requireUser(req);
      const action = req.body?.action;
      let state;
      if (action === 'offer') {
        state = games.offerDraw(req.params.id, user.id);
      } else if (action === 'accept' || action === 'decline') {
        state = games.respondDraw(req.params.id, user.id, action === 'accept');
      } else {
        throw new GameError(
          'Action invalide : utilisez offer, accept ou decline.',
          'invalid_draw_action',
        );
      }
      sendState(res, state);
    }),
  );

  // Quitter une partie en attente l'annule ; une partie en cours doit être
  // abandonnée explicitement (route ci-dessus).
  router.post(
    '/games/:id/leave',
    route(async (req, res) => {
      const user = await requireUser(req);
      res.json({
        success: true,
        ...games.leaveGame(req.params.id, user.id),
      });
    }),
  );

  // Revanche : nouvelle partie, mêmes joueurs, couleurs inversées.
  router.post(
    '/games/:id/rematch',
    route(async (req, res) => {
      const user = await requireUser(req);
      res.status(201);
      sendState(res, games.rematch(req.params.id, user.id));
    }),
  );

  // Gestionnaires d'erreurs : les erreurs de jeu sont des erreurs client,
  // pas des 500. Un code stable permet au client de réagir (rejouer, avertir).
  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.httpStatus ?? (error instanceof GameError ? 400 : 500);
    if (status >= 500) console.error('[games_api]', error);
    return res.status(status).json({
      success: false,
      error: status >= 500 ? 'Erreur interne.' : error.message,
      code: error.code ?? 'internal_error',
    });
  });

  return router;
}

module.exports = { createGamesApi };
