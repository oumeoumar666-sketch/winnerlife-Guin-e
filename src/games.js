'use strict';

// Parties en ligne autoritaires.
//
// Le principe est simple et non négociable : le client n'envoie qu'une
// intention de coup (départ/arrivée aux échecs, avec promotion éventuelle) ;
// c'est ce module qui vérifie que le joueur est bien assis à la bonne place,
// que c'est son tour, que le coup est légal, et que son temps n'est pas
// écoulé. Le client ne reçoit jamais le droit de décider qui gagne.
//
// L'horloge est aussi côté serveur : un temps fixe par coup, matérialisé par
// une échéance absolue (`deadlineAt`). Le minuteur n'est qu'une optimisation
// pour prévenir à temps — même s'il arrive en retard, `playMove` revérifie
// l'échéance avant d'accepter un coup.

const crypto = require('node:crypto');

const {
  ChessGame,
  REASON,
  STATUS,
  SIDE_WHITE,
  SIDE_BLACK,
  opponentOf,
} = require('./chess');

const GAME_TYPES = Object.freeze({
  CHESS: 'chess',
});

const ENGINE_FACTORIES = {
  [GAME_TYPES.CHESS]: {
    create: () => ChessGame.initial(),
    restore: (json) => ChessGame.fromJSON(json),
  },
};

function normalizeGameType(value) {
  if (value === undefined || value === null || value === '') {
    return GAME_TYPES.CHESS;
  }
  const type = String(value);
  return ENGINE_FACTORIES[type] ? type : null;
}

const SESSION_STATUS = Object.freeze({
  WAITING: 'waiting',
  PLAYING: 'playing',
  FINISHED: 'finished',
});

const DEFAULT_PER_MOVE_MS = 60_000;
const MAX_PER_MOVE_MS = 10 * 60_000;

// Une partie jamais rejointe n'a aucune raison de rester éternellement en
// mémoire (et en base). Au-delà de ce délai, elle est oubliée : personne n'a
// joué, il n'y a donc rien à archiver.
const DEFAULT_WAITING_TTL_MS = 30 * 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

class GameError extends Error {
  constructor(message, code = 'game_error', httpStatus = 400) {
    super(message);
    this.name = 'GameError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function cleanUserId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
}

function cleanPerMove(value, fallback = DEFAULT_PER_MOVE_MS) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(Math.round(number), MAX_PER_MOVE_MS);
}

class GameManager {
  /**
   * @param {object} options
   * @param {() => number} [options.now] Horloge injectable (tests déterministes).
   * @param {Function|null} [options.persist] Appelé à chaque sauvegarde d'état.
   * @param {Function|null} [options.remove] Supprime une partie devenue inutile.
   * @param {number} [options.perMoveMs] Temps par coup par défaut.
   * @param {number} [options.waitingTtlMs] Durée de vie d'une partie en attente.
   * @param {number} [options.sweepIntervalMs] Fréquence du balayage des expirées.
   */
  constructor({
    now = () => Date.now(),
    persist = null,
    remove = null,
    perMoveMs = DEFAULT_PER_MOVE_MS,
    maxGames = 5_000,
    waitingTtlMs = DEFAULT_WAITING_TTL_MS,
    sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  } = {}) {
    this._now = now;
    this._persist = persist;
    this._remove = remove;
    this._defaultPerMoveMs = cleanPerMove(perMoveMs);
    this._maxGames = maxGames;
    this._waitingTtlMs = Math.max(1_000, Number(waitingTtlMs) || DEFAULT_WAITING_TTL_MS);
    this._sessions = new Map();
    this._timers = new Map();
    this._listeners = new Set();
    // Écritures en cours, par partie : elles doivent partir dans l'ordre.
    this._saveChains = new Map();

    // Balayage périodique : les parties expirées ne doivent pas attendre
    // qu'un joueur ouvre le salon pour disparaître.
    if (sweepIntervalMs > 0) {
      this._sweepTimer = setInterval(
        () => this.pruneExpired(),
        Math.max(1_000, Number(sweepIntervalMs) || DEFAULT_SWEEP_INTERVAL_MS),
      );
      if (typeof this._sweepTimer.unref === 'function') this._sweepTimer.unref();
    }
  }

  /** Abonne un observateur (le serveur Socket.IO) aux événements de partie. */
  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(event) {
    for (const listener of this._listeners) {
      try {
        listener(event);
      } catch (error) {
        // Un abonné fautif ne doit jamais interrompre une partie.
        console.error('[games] observateur en erreur :', error);
      }
    }
  }

  /** Crée une partie. Les deux joueurs peuvent être fournis d'emblée. */
  createGame({
    gameType = GAME_TYPES.CHESS,
    whiteUserId = null,
    blackUserId = null,
    perMoveMs,
  } = {}) {
    return this.publicState(
      this._createSession({ gameType, whiteUserId, blackUserId, perMoveMs }),
    );
  }

  _createSession({
    gameType = GAME_TYPES.CHESS,
    whiteUserId = null,
    blackUserId = null,
    perMoveMs,
    rematchOf = null,
  } = {}) {
    // Une partie expirée ne doit pas empêcher d'en créer une nouvelle.
    this.pruneExpired();
    const type = normalizeGameType(gameType);
    if (!type) {
      throw new GameError('Type de jeu inconnu.', 'unknown_game_type', 400);
    }
    if (this._sessions.size >= this._maxGames) {
      throw new GameError('Trop de parties en cours.', 'too_many_games', 503);
    }
    const white = cleanUserId(whiteUserId);
    const black = cleanUserId(blackUserId);
    if (white && black && white === black) {
      throw new GameError(
        'Un joueur ne peut pas occuper les deux camps.',
        'same_player',
      );
    }

    const id = `game_${crypto.randomUUID()}`;
    const session = {
      id,
      gameType: type,
      engine: ENGINE_FACTORIES[type].create(),
      players: { white, black },
      perMoveMs: cleanPerMove(perMoveMs, this._defaultPerMoveMs),
      status: SESSION_STATUS.WAITING,
      deadlineAt: null,
      turnSeq: 0,
      createdAt: this._now(),
      startedAt: null,
      finishedAt: null,
      result: null,
      moveCount: 0,
      drawOffer: null,
      rematchOf,
      rematchGameId: null,
    };

    this._sessions.set(id, session);
    if (white && black) {
      this._start(session);
    } else {
      // Une partie « en attente » doit aussi être sauvegardée : sinon un
      // redémarrage ferait disparaître le code partagé avec l'adversaire.
      this._save(session);
    }
    return session;
  }

  /**
   * Recharge une partie active sauvegardée (reprise après redémarrage).
   *
   * L'horloge du joueur au trait repart à plein : une panne du serveur ne doit
   * pas coûter la partie à un joueur. Les parties terminées ne sont pas
   * rechargées, elles sont déjà archivées.
   *
   * @param {object} raw Ligne de stockage (`{ state }`) ou état archivé direct.
   * @returns {object|null} L'état public, ou `null` si la partie est ignorée.
   */
  restore(raw) {
    const state = raw?.state ?? raw;
    if (!state?.gameId || !state.engine) return null;
    if (this._sessions.has(state.gameId)) {
      return this.publicState(this._sessions.get(state.gameId));
    }
    if (state.status === SESSION_STATUS.FINISHED) return null;
    if (this._sessions.size >= this._maxGames) return null;

    const createdAt = Number(state.createdAt) || this._now();
    // Une partie en attente trop vieille est oubliée au lieu d'être reprise :
    // son créateur a depuis longtemps quitté le salon.
    if (
      state.status === SESSION_STATUS.WAITING &&
      this._now() - createdAt >= this._waitingTtlMs
    ) {
      this._deletePersisted(state.gameId);
      return null;
    }

    const gameType = normalizeGameType(state.gameType ?? state.game);
    if (!gameType) {
      console.error(`[games] partie ${state.gameId} : type de jeu inconnu.`);
      return null;
    }

    let engine;
    try {
      engine = ENGINE_FACTORIES[gameType].restore(state.engine);
    } catch (error) {
      console.error(`[games] partie ${state.gameId} illisible :`, error.message);
      return null;
    }

    const playing = state.status === SESSION_STATUS.PLAYING;
    const session = {
      id: state.gameId,
      gameType,
      engine,
      players: {
        white: cleanUserId(state.players?.white),
        black: cleanUserId(state.players?.black),
      },
      perMoveMs: cleanPerMove(state.perMoveMs, this._defaultPerMoveMs),
      status: playing ? SESSION_STATUS.PLAYING : SESSION_STATUS.WAITING,
      deadlineAt: null,
      turnSeq: 0,
      createdAt,
      startedAt: Number(state.startedAt) || (playing ? this._now() : null),
      finishedAt: null,
      result: null,
      moveCount: Number(state.moveCount) || 0,
      drawOffer: null,
      rematchOf: state.rematchOf ?? null,
      rematchGameId: null,
    };

    // Une proposition de nulle encore en attente survit au redémarrage.
    if (playing && state.drawOffer && typeof state.drawOffer === 'object') {
      const white = session.players.white;
      const black = session.players.black;
      if (state.drawOffer.by === white && white) {
        session.drawOffer = { by: white, side: SIDE_WHITE, at: Number(state.drawOffer.at) || createdAt };
      } else if (state.drawOffer.by === black && black) {
        session.drawOffer = { by: black, side: SIDE_BLACK, at: Number(state.drawOffer.at) || createdAt };
      }
    }

    this._sessions.set(session.id, session);
    if (playing) {
      this._startTurn(session);
    } else {
      this._save(session);
    }
    return this.publicState(session);
  }

  /**
   * Asseoit un joueur. Idempotent : rejoindre deux fois la même partie ne
   * crée pas de doublon et ne change pas de camp.
   */
  joinGame(gameId, userId) {
    this.pruneExpired();
    const session = this._require(gameId);
    const id = cleanUserId(userId);
    if (!id) throw new GameError('Joueur invalide.', 'invalid_player');

    if (session.players.white === id) return this.publicState(session);
    if (session.players.black === id) return this.publicState(session);
    if (session.status === SESSION_STATUS.FINISHED) {
      throw new GameError('Cette partie est terminée.', 'game_finished', 409);
    }

    if (session.players.white === null) session.players.white = id;
    else if (session.players.black === null) session.players.black = id;
    else throw new GameError('La partie est complète.', 'game_full', 409);

    if (session.players.white && session.players.black) {
      this._start(session);
    } else {
      this._save(session);
    }
    this._emit({ type: 'state', gameId: session.id, state: this.publicState(session) });
    return this.publicState(session);
  }

  /** Coup d'un joueur. Renvoie l'état résultant ou lève une `GameError`. */
  playMove(gameId, userId, move) {
    const session = this._require(gameId);
    const id = cleanUserId(userId);
    const side = this._sideOf(session, id);

    if (session.status === SESSION_STATUS.FINISHED) {
      throw new GameError('La partie est terminée.', 'game_finished', 409);
    }
    if (session.status !== SESSION_STATUS.PLAYING) {
      throw new GameError(
        "La partie n'a pas encore commencé : il manque un joueur.",
        'game_waiting',
        409,
      );
    }
    if (!side) throw new GameError('Vous ne jouez pas cette partie.', 'not_seated', 403);

    // L'échéance passe avant la légalité : un joueur en retard perd, même si
    // son coup était valable.
    if (this._expireIfDue(session)) {
      return this.publicState(session);
    }
    if (side !== session.engine.sideToMove) {
      throw new GameError("Ce n'est pas votre tour.", 'not_your_turn', 409);
    }

    // Le moteur valide la forme du coup : départ et arrivée aux échecs.
    if (!Number.isInteger(move?.from) || !Number.isInteger(move?.to)) {
      throw new GameError(
        'Coup invalide : départ et arrivée sont obligatoires.',
        'invalid_move_payload',
      );
    }

    const accepted = session.engine.play(move);
    if (!accepted) {
      throw new GameError('Coup illégal.', 'illegal_move', 422);
    }

    // Jouer un coup quand l'adversaire avait proposé la nulle vaut refus.
    // Si c'est le proposeur qui joue, sa proposition reste valable.
    if (session.drawOffer && session.drawOffer.side !== side) {
      session.drawOffer = null;
    }

    session.moveCount++;
    this._emit({
      type: 'move',
      gameId: session.id,
      userId: id,
      side,
      move: session.engine.lastMove,
      state: this.publicState(session),
    });

    this._afterMove(session);
    return this.publicState(session);
  }

  /**
   * Propose la nulle. La proposition reste en attente jusqu'à ce que
   * l'adversaire l'accepte, la refuse, ou joue un coup (refus implicite).
   * Reproposter sa propre offre est idempotent.
   */
  offerDraw(gameId, userId) {
    const session = this._require(gameId);
    const id = cleanUserId(userId);
    const side = this._sideOf(session, id);
    if (!side) throw new GameError('Vous ne jouez pas cette partie.', 'not_seated', 403);
    if (session.status === SESSION_STATUS.FINISHED) {
      throw new GameError('La partie est terminée.', 'game_finished', 409);
    }
    if (session.status !== SESSION_STATUS.PLAYING) {
      throw new GameError(
        "La partie n'a pas encore commencé : il manque un joueur.",
        'game_waiting',
        409,
      );
    }
    if (this._expireIfDue(session)) return this.publicState(session);

    if (session.drawOffer) {
      if (session.drawOffer.side === side) return this.publicState(session);
      throw new GameError(
        'Une proposition de nulle est déjà en attente.',
        'draw_offer_pending',
        409,
      );
    }

    session.drawOffer = { by: id, side, at: this._now() };
    this._save(session);
    this._emit({
      type: 'draw_offer',
      gameId: session.id,
      by: id,
      side,
      state: this.publicState(session),
    });
    return this.publicState(session);
  }

  /** Répond à une proposition de nulle : `accept === true` pour accepter. */
  respondDraw(gameId, userId, accept) {
    const session = this._require(gameId);
    const id = cleanUserId(userId);
    const side = this._sideOf(session, id);
    if (!side) throw new GameError('Vous ne jouez pas cette partie.', 'not_seated', 403);
    if (session.status === SESSION_STATUS.FINISHED) {
      throw new GameError('La partie est terminée.', 'game_finished', 409);
    }
    if (session.status !== SESSION_STATUS.PLAYING) {
      throw new GameError(
        "La partie n'a pas encore commencé : il manque un joueur.",
        'game_waiting',
        409,
      );
    }
    if (this._expireIfDue(session)) return this.publicState(session);

    const offer = session.drawOffer;
    if (!offer) {
      throw new GameError(
        'Aucune proposition de nulle en attente.',
        'no_draw_offer',
        409,
      );
    }
    if (offer.side === side) {
      throw new GameError(
        'Vous ne pouvez pas répondre à votre propre proposition.',
        'own_draw_offer',
        409,
      );
    }

    if (accept) {
      session.engine.agreeDraw(REASON.AGREEMENT);
      this._finish(session);
      return this.publicState(session);
    }

    session.drawOffer = null;
    this._save(session);
    this._emit({
      type: 'draw_declined',
      gameId: session.id,
      by: id,
      side,
      state: this.publicState(session),
    });
    return this.publicState(session);
  }

  /** Abandon explicite. */
  resign(gameId, userId) {
    const session = this._require(gameId);
    const side = this._sideOf(session, cleanUserId(userId));
    if (!side) throw new GameError('Vous ne jouez pas cette partie.', 'not_seated', 403);
    if (session.status === SESSION_STATUS.FINISHED) {
      return this.publicState(session);
    }
    session.engine.loseBy(side, REASON.RESIGNATION);
    this._finish(session);
    return this.publicState(session);
  }

  /** Déconnexion définitive : le joueur resté seul gagne par forfait. */
  abandon(gameId, userId) {
    const session = this._sessions.get(String(gameId));
    if (!session) return null;
    const side = this._sideOf(session, cleanUserId(userId));
    if (!side || session.status !== SESSION_STATUS.PLAYING) return null;
    session.engine.loseBy(side, REASON.ABANDONMENT);
    this._finish(session);
    return this.publicState(session);
  }

  /**
   * Revanche : crée une nouvelle partie entre les deux mêmes joueurs, avec
   * les couleurs inversées. Les deux joueurs qui la demandent obtiennent la
   * même partie, jamais deux parties concurrentes.
   */
  rematch(gameId, userId) {
    const session = this._require(gameId);
    const side = this._sideOf(session, cleanUserId(userId));
    if (!side) {
      throw new GameError('Vous ne jouez pas cette partie.', 'not_seated', 403);
    }
    if (session.status !== SESSION_STATUS.FINISHED) {
      throw new GameError(
        "La partie n'est pas encore terminée.",
        'game_not_finished',
        409,
      );
    }
    if (!session.players.white || !session.players.black) {
      throw new GameError(
        'Il manque un joueur pour une revanche.',
        'game_incomplete',
        409,
      );
    }

    // Revanche déjà créée : on renvoie la même, pour que deux clics (ou deux
    // joueurs) convergent au lieu d'ouvrir deux parties.
    if (session.rematchGameId) {
      const existing = this._sessions.get(session.rematchGameId);
      if (existing) {
        // La revanche existe déjà (l'autre joueur l'avait demandée) : on
        // rediffuse son code pour que le premier demandeur la rejoigne aussi.
        this._emit({
          type: 'rematch',
          gameId: session.id,
          rematchGameId: existing.id,
        });
        return this.publicState(existing);
      }
      session.rematchGameId = null;
    }

    const created = this._createSession({
      gameType: session.gameType,
      whiteUserId: session.players.black,
      blackUserId: session.players.white,
      perMoveMs: session.perMoveMs,
      rematchOf: session.id,
    });
    session.rematchGameId = created.id;
    this._save(session);
    this._emit({
      type: 'rematch',
      gameId: session.id,
      rematchGameId: created.id,
    });
    return this.publicState(created);
  }

  /**
   * Quitte une partie. Une partie en attente est annulée (elle n'a jamais
   * commencé) ; une partie en cours exige un abandon explicite, pour qu'un
   * simple retour arrière ne fasse pas perdre la partie par surprise.
   */
  leaveGame(gameId, userId) {
    const session = this._require(gameId);
    const side = this._sideOf(session, cleanUserId(userId));
    if (!side) {
      throw new GameError('Vous ne jouez pas cette partie.', 'not_seated', 403);
    }
    if (session.status === SESSION_STATUS.PLAYING) {
      throw new GameError(
        'La partie est en cours : abandonnez-la plutôt.',
        'game_in_progress',
        409,
      );
    }
    if (session.status === SESSION_STATUS.FINISHED) {
      return { gameId: session.id, status: session.status, left: true };
    }

    this._discard(session, 'cancelled');
    return { gameId: session.id, status: 'cancelled', left: true };
  }

  /**
   * Oublie les parties en attente trop anciennes. Renvoie le nombre de
   * parties retirées. Appelé périodiquement et avant les accès au salon.
   */
  pruneExpired() {
    const now = this._now();
    let removed = 0;
    for (const session of [...this._sessions.values()]) {
      if (session.status !== SESSION_STATUS.WAITING) continue;
      if (now - session.createdAt < this._waitingTtlMs) continue;
      this._discard(session, 'expired');
      removed += 1;
    }
    return removed;
  }

  getGame(gameId) {
    this.pruneExpired();
    const session = this._require(gameId);
    return this.publicState(session);
  }

  /** Parties d'un joueur, de la plus récente à la plus ancienne. */
  listGamesFor(userId) {
    this.pruneExpired();
    const id = cleanUserId(userId);
    if (!id) return [];
    const result = [];
    for (const session of this._sessions.values()) {
      if (session.players.white === id || session.players.black === id) {
        result.push(this.publicState(session));
      }
    }
    return result.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Parties ouvertes, c'est-à-dire en attente d'un adversaire, les plus
   * récentes d'abord. On renvoie un résumé et non l'état complet : un salon
   * public n'a pas besoin de connaître le plateau ni les coups légaux.
   */
  listOpenGames({ limit = 20, gameType = null } = {}) {
    this.pruneExpired();
    const wanted = gameType ? normalizeGameType(gameType) : null;
    if (gameType && !wanted) {
      throw new GameError('Type de jeu inconnu.', 'unknown_game_type', 400);
    }
    const max = Math.max(1, Math.min(Number(limit) || 20, 100));
    return [...this._sessions.values()]
      .filter(
        (session) =>
          session.status === SESSION_STATUS.WAITING &&
          (!wanted || session.gameType === wanted),
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, max)
      .map((session) => ({
        gameId: session.id,
        gameType: session.gameType,
        status: session.status,
        createdAt: session.createdAt,
        perMoveMs: session.perMoveMs,
        createdBy: session.players.white,
        players: { ...session.players },
      }));
  }

  /** Arrête tous les minuteurs (tests, extinction du serveur). */
  dispose() {
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._sweepTimer = null;
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    this._listeners.clear();
    this._saveChains.clear();
  }

  // -------------------------------------------------------------------
  // Interne
  // -------------------------------------------------------------------

  _require(gameId) {
    const session = this._sessions.get(String(gameId));
    if (!session) throw new GameError('Partie introuvable.', 'game_not_found', 404);
    return session;
  }

  _sideOf(session, userId) {
    if (!userId) return null;
    if (session.players.white === userId) return SIDE_WHITE;
    if (session.players.black === userId) return SIDE_BLACK;
    return null;
  }

  _start(session) {
    session.status = SESSION_STATUS.PLAYING;
    session.startedAt = this._now();
    session.engine.sideToMove = SIDE_WHITE;
    this._startTurn(session);
    this._emit({ type: 'state', gameId: session.id, state: this.publicState(session) });
  }

  _startTurn(session) {
    const perMoveMs = this._currentPlayerPerMove(session);
    session.deadlineAt = this._now() + perMoveMs;
    session.turnSeq++;
    this._schedule(session);
    // Chaque nouveau tour est sauvegardé : après un redémarrage, la partie
    // repart de la bonne position avec une horloge neuve.
    this._save(session);
  }

  _currentPlayerPerMove(session) {
    return session.perMoveMs;
  }

  _schedule(session) {
    this._clearTimer(session.id);
    const seq = session.turnSeq;
    const delay = Math.max(0, session.deadlineAt - this._now());
    const timer = setTimeout(() => {
      if (session.turnSeq !== seq) return; // coup joué entre-temps
      if (!this._expireIfDue(session)) this._schedule(session);
    }, delay + 5);
    if (typeof timer.unref === 'function') timer.unref();
    this._timers.set(session.id, timer);
  }

  _clearTimer(gameId) {
    const timer = this._timers.get(gameId);
    if (timer) clearTimeout(timer);
    this._timers.delete(gameId);
  }

  /**
   * Si l'échéance est dépassée, le joueur au trait perd au temps. Renvoie true
   * si la partie vient d'être terminée par cette vérification.
   */
  _expireIfDue(session) {
    if (session.status !== SESSION_STATUS.PLAYING) return false;
    if (session.deadlineAt === null || this._now() < session.deadlineAt) {
      return false;
    }
    session.engine.loseBy(session.engine.sideToMove, REASON.TIMEOUT);
    this._finish(session);
    return true;
  }

  _afterMove(session) {
    if (session.engine.outcome.isOver) {
      this._finish(session);
      return;
    }
    this._startTurn(session);
  }

  _finish(session) {
    if (session.status === SESSION_STATUS.FINISHED) return;
    session.status = SESSION_STATUS.FINISHED;
    session.finishedAt = this._now();
    session.deadlineAt = null;
    session.drawOffer = null;
    this._clearTimer(session.id);

    const outcome = session.engine.outcome;
    session.result = {
      status: outcome.status,
      reason: outcome.reason,
      winner: outcome.winner,
      moveCount: session.moveCount,
    };

    this._emit({
      type: 'finished',
      gameId: session.id,
      result: session.result,
      state: this.publicState(session),
    });

    if (this._persist) {
      this._save(session);
    }
  }

  /**
   * Sauvegarde l'état complet, sans bloquer le jeu (fire-and-forget).
   *
   * Les écritures d'une même partie sont enchaînées : sans cela, deux coups
   * rapprochés pourraient arriver en base dans le désordre et un état ancien
   * écraserait un état récent.
   */
  _save(session) {
    if (!this._persist) return;
    const state = this.archivedState(session);
    const previous = this._saveChains.get(session.id) ?? Promise.resolve();
    const next = previous
      .then(() => this._persist(state))
      .catch((error) =>
        console.error('[games] sauvegarde impossible :', error),
      );
    this._saveChains.set(session.id, next);
    next.finally(() => {
      if (this._saveChains.get(session.id) === next) {
        this._saveChains.delete(session.id);
      }
    });
  }

  /**
   * Retire une partie qui n'a jamais vraiment existé (en attente annulée ou
   * expirée) : mémoire et stockage, sans archiver un résultat inexistant.
   */
  _discard(session, reason) {
    this._clearTimer(session.id);
    this._sessions.delete(session.id);
    this._emit({ type: 'expired', gameId: session.id, reason });
    this._deletePersisted(session.id);
  }

  /** Suppression persistée, ordonnée après les éventuelles écritures en cours. */
  _deletePersisted(gameId) {
    if (!this._remove) return;
    const previous = this._saveChains.get(gameId) ?? Promise.resolve();
    const next = previous
      .then(() => this._remove(gameId))
      .catch((error) =>
        console.error('[games] suppression impossible :', error),
      );
    this._saveChains.set(gameId, next);
    next.finally(() => {
      if (this._saveChains.get(gameId) === next) {
        this._saveChains.delete(gameId);
      }
    });
  }

  /** Vue destinée au client. Ne contient que ce qu'un joueur peut voir. */
  publicState(session) {
    const engine = session.engine;
    const state = {
      gameType: session.gameType,
      gameId: session.id,
      status: session.status,
      perMoveMs: session.perMoveMs,
      deadlineAt: session.deadlineAt,
      serverTime: this._now(),
      players: { ...session.players },
      sideToMove: engine.sideToMove,
      cells: engine.cells,
      moveCount: session.moveCount,
      lastMove: engine.lastMove,
      // Liste des coups joués (notation algébrique comprise) pour l'affichage
      // de la partie et des pièces capturées. L'état moteur complet reste
      // réservé à l'archive.
      moves: engine.history,
      drawOffer: session.drawOffer
        ? { by: session.drawOffer.by, side: session.drawOffer.side, at: session.drawOffer.at }
        : null,
      legalMoves:
        session.status === SESSION_STATUS.PLAYING
          ? engine.legalMoves().map((move) => (move.toJSON ? move.toJSON() : move))
          : [],
      outcome: engine.outcome.toJSON(),
      result: session.result,
      rematchOf: session.rematchOf ?? null,
      createdAt: session.createdAt,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt,
    };

    state.check = engine.inCheck(engine.sideToMove);
    state.castling = engine.castling;
    state.enPassant = engine.enPassant;
    state.halfmoveClock = engine.halfmoveClock;
    state.fullmoveNumber = engine.fullmoveNumber;
    return state;
  }

  /** Vue complète, pour la persistance et l'administration. */
  archivedState(session) {
    return {
      ...this.publicState(session),
      history: session.engine.history,
      engine: session.engine.toJSON(),
    };
  }
}

module.exports = {
  GameManager,
  GameError,
  SESSION_STATUS,
  GAME_TYPES,
  DEFAULT_PER_MOVE_MS,
  DEFAULT_WAITING_TTL_MS,
  MAX_PER_MOVE_MS,
  opponentOf,
  STATUS,
};
