'use strict';

// Jeu Aviator (crash) : le multiplicateur monte tant que l'avion vole.
// Le point de crash est décidé à l'ouverture de la manche avec un tirage
// cryptographique, puis révélé après le crash pour vérification.
//
// Le moteur est volontairement pur : aucune horloge implicite, aucun accès au
// portefeuille. `server.js` le fait avancer et `src/api.js` enregistre les
// mouvements d'argent via la couche de données. Les tests peuvent donc piloter
// le temps manuellement.

const crypto = require('node:crypto');

const { ApiError } = require('./store');
const {
  MAX_PAYOUT_GNF,
  toBetAmount,
} = require('./casino');

const WAITING_MS = 8_000;
const CRASHED_MS = 4_500;
const GROWTH_PER_SECOND = 0.12;
const HOUSE_EDGE = 0.03;
const MIN_CRASH_CENTS = 100;
const MAX_CRASH_CENTS = 1_000_000; // 10 000×
const MIN_AUTO_CASHOUT_CENTS = 101; // 1,01×
const MAX_AUTO_CASHOUT_CENTS = 1_000_000; // 10 000×
const HISTORY_LIMIT = 60;
// Nombre de manches passées et de paris publiés dans chaque état.
const PUBLISHED_HISTORY = 20;
const PUBLISHED_BETS = 40;

/** Multiplicateur (en centièmes) atteint après `elapsedMs` de vol. */
function multiplierCentsAt(elapsedMs, growthPerSecond = GROWTH_PER_SECOND) {
  const elapsed = Number(elapsedMs);
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 100;
  const raw = Math.exp(growthPerSecond * (elapsed / 1000)) * 100;
  return Math.max(100, Math.floor(raw));
}

/** Durée de vol nécessaire pour atteindre un point de crash donné. */
function flightDurationMs(crashCents, growthPerSecond = GROWTH_PER_SECOND) {
  if (crashCents <= MIN_CRASH_CENTS) return 0;
  return Math.ceil(
    (Math.log(crashCents / 100) / growthPerSecond) * 1000,
  );
}

/**
 * Transforme un tirage uniforme [0, 1) en point de crash.
 *
 * P(crash ≥ m) = (1 - marge) / m : la maison conserve 3 % en moyenne, quel que
 * soit le niveau d'encaissement choisi par le joueur.
 */
function crashCentsFromUnit(unit, { houseEdge = HOUSE_EDGE } = {}) {
  const value = Number(unit);
  const clamped = Number.isFinite(value)
    ? Math.min(0.999999999999, Math.max(0, value))
    : 0;
  // Le rapport est un multiplicateur : on le convertit en centièmes.
  const raw = Math.floor(((1 - houseEdge) / (1 - clamped)) * 100);
  return Math.max(MIN_CRASH_CENTS, Math.min(MAX_CRASH_CENTS, raw));
}

/** Point de crash vérifiable : HMAC(seed, roundId). */
function crashCentsFromSeed(seed, roundId) {
  const digest = crypto
    .createHmac('sha256', String(seed))
    .update(String(roundId))
    .digest();
  const unit = digest.readUIntBE(0, 6) / 2 ** 48;
  return crashCentsFromUnit(unit);
}

/** Valide un encaissement automatique exprimé en multiplicateur. */
function toAutoCashoutCents(value) {
  if (value == null || value === '') return null;
  const multiplier = Number(value);
  if (
    !Number.isFinite(multiplier) ||
    multiplier < MIN_AUTO_CASHOUT_CENTS / 100 ||
    multiplier > MAX_AUTO_CASHOUT_CENTS / 100
  ) {
    throw new ApiError(
      'invalid_auto_cashout',
      'Encaissement automatique invalide (1,01× à 10 000×)',
    );
  }
  return Math.round(multiplier * 100);
}

/** Plafond de multiplicateur pour qu'un gain ne dépasse jamais 100 M GNF. */
function maxCashoutCentsFor(stakeGNF) {
  const stake = Number(stakeGNF);
  if (!Number.isFinite(stake) || stake <= 0) return MIN_CRASH_CENTS;
  return Math.max(
    MIN_AUTO_CASHOUT_CENTS,
    Math.floor((MAX_PAYOUT_GNF * 100) / stake),
  );
}

function payoutFor(stakeGNF, cashoutCents) {
  const payout = Math.round((stakeGNF * cashoutCents) / 100);
  if (!Number.isSafeInteger(payout) || payout < 0) {
    throw new ApiError('invalid_payout', 'Gain calculé hors limites');
  }
  return Math.min(payout, MAX_PAYOUT_GNF);
}

function centsToMultiplier(cents) {
  return cents == null ? null : cents / 100;
}

class AviatorEngine {
  constructor({
    now = () => Date.now(),
    waitingMs = WAITING_MS,
    crashedMs = CRASHED_MS,
    growthPerSecond = GROWTH_PER_SECOND,
    crashCents = null,
    historyLimit = HISTORY_LIMIT,
  } = {}) {
    this.now = now;
    this.waitingMs = Math.max(500, Number(waitingMs) || WAITING_MS);
    this.crashedMs = Math.max(250, Number(crashedMs) || CRASHED_MS);
    this.growthPerSecond =
      Number(growthPerSecond) > 0 ? Number(growthPerSecond) : GROWTH_PER_SECOND;
    this.fixedCrashCents =
      Number.isInteger(crashCents) &&
      crashCents >= MIN_CRASH_CENTS &&
      crashCents <= MAX_CRASH_CENTS
        ? crashCents
        : null;
    this.historyLimit = Math.max(1, Number(historyLimit) || HISTORY_LIMIT);
    this.bets = new Map(); // userId -> pari de la manche courante
    this.history = [];
    this.current = null;
    this.roundCount = 0;
    this._startRound(this.now());
  }

  _startRound(now) {
    const roundId = `av_${crypto.randomUUID()}`;
    const seed = crypto.randomBytes(16).toString('hex');
    const crashCents =
      this.fixedCrashCents ??
      crashCentsFromSeed(seed, roundId);
    this.roundCount += 1;
    this.current = {
      id: roundId,
      seed,
      seedHash: crypto.createHash('sha256').update(seed).digest('hex'),
      crashCents,
      status: 'waiting',
      waitingStartedAt: now,
      waitingEndsAt: now + this.waitingMs,
      flightStartedAt: null,
      crashAt: null,
      crashedAt: null,
    };
    this.bets.clear();
    return this.current;
  }

  get roundId() {
    return this.current?.id ?? null;
  }

  get phase() {
    return this.current?.status ?? null;
  }

  get config() {
    return {
      waitingMs: this.waitingMs,
      crashedMs: this.crashedMs,
      growthPerSecond: this.growthPerSecond,
      houseEdgePercent: HOUSE_EDGE * 100,
      maxMultiplier: MAX_CRASH_CENTS / 100,
      minAutoCashout: MIN_AUTO_CASHOUT_CENTS / 100,
      maxAutoCashout: MAX_AUTO_CASHOUT_CENTS / 100,
    };
  }

  start(now = this.now()) {
    if (!this.current) this._startRound(now);
    return this.current;
  }

  /**
   * Recharge l'historique public depuis la base au démarrage : les manches
   * terminées avant un redémarrage restent visibles et vérifiables.
   * Les entrées vides, invalides, non terminées ou déjà connues sont ignorées.
   */
  restoreHistory(rounds = []) {
    const known = new Set(this.history.map((entry) => entry.roundId));
    const incoming = [];
    for (const round of Array.isArray(rounds) ? rounds : []) {
      const roundId = String(round?.roundId ?? round?.id ?? '');
      if (!roundId || known.has(roundId)) continue;
      if (round.status && round.status !== 'crashed') continue;
      const crashCents = Number(round?.crashCents);
      const seed = round?.seed;
      const seedHash = round?.seedHash ?? round?.seed_hash;
      if (
        !Number.isInteger(crashCents) ||
        crashCents < MIN_CRASH_CENTS ||
        crashCents > MAX_CRASH_CENTS
      ) {
        continue;
      }
      if (typeof seed !== 'string' || !seed) continue;
      if (typeof seedHash !== 'string' || !seedHash) continue;
      const rawAt = round?.crashedAt;
      const crashedAt =
        rawAt instanceof Date
          ? rawAt.getTime()
          : Number.isFinite(Number(rawAt))
            ? Number(rawAt)
            : 0;
      known.add(roundId);
      incoming.push({ roundId, seed, seedHash, crashCents, crashedAt });
    }
    if (incoming.length > 0) {
      this.history = [...this.history, ...incoming]
        .sort((a, b) => a.crashedAt - b.crashedAt)
        .slice(-this.historyLimit);
    }
    return incoming.length;
  }

  _queueAutoCashout(bet, targetCents, events) {
    bet.status = 'settling';
    bet.cashoutCents = targetCents;
    events.autoCashouts.push({
      betId: bet.id,
      userId: bet.userId,
      stakeGNF: bet.stakeGNF,
      cashoutCents: bet.cashoutCents,
      payoutGNF: payoutFor(bet.stakeGNF, bet.cashoutCents),
    });
  }

  _findBetById(betId) {
    for (const bet of this.bets.values()) {
      if (bet.id === betId) return bet;
    }
    return null;
  }

  _crash(round, at) {
    round.status = 'crashed';
    round.crashedAt = at;
    for (const bet of this.bets.values()) {
      if (bet.status === 'pending') {
        bet.status = 'lost';
        bet.settledAt = at;
      }
    }
    const record = {
      roundId: round.id,
      seed: round.seed,
      seedHash: round.seedHash,
      crashCents: round.crashCents,
      crashedAt: at,
    };
    this.history.push(record);
    if (this.history.length > this.historyLimit) this.history.shift();
    return record;
  }

  /**
   * Avance la manche. Retourne les transitions à persister par l'appelant.
   */
  tick(now = this.now()) {
    const events = {
      startedFlight: null,
      crashed: null,
      autoCashouts: [],
      newRound: null,
    };
    let round = this.current;
    if (!round) {
      round = this._startRound(now);
      events.newRound = this._roundRecord(round);
      return events;
    }

    if (round.status === 'waiting' && now >= round.waitingEndsAt) {
      round.status = 'flying';
      round.flightStartedAt = round.waitingEndsAt;
      round.crashAt =
        round.flightStartedAt +
        flightDurationMs(round.crashCents, this.growthPerSecond);
      events.startedFlight = {
        roundId: round.id,
        flightStartedAt: round.flightStartedAt,
        crashAt: round.crashAt,
      };
    }

    if (round.status === 'flying') {
      if (now >= round.crashAt) {
        // Le crash peut survenir entre deux ticks : tout encaissement
        // automatique dont la cible est atteinte avant le crash (cible ≤
        // point de crash) est honoré, puis les mises restantes sont perdues.
        for (const bet of this.bets.values()) {
          if (bet.status !== 'pending' || bet.autoCashoutCents == null) {
            continue;
          }
          const targetCents = Math.min(
            bet.autoCashoutCents,
            maxCashoutCentsFor(bet.stakeGNF),
          );
          if (targetCents <= round.crashCents) {
            this._queueAutoCashout(bet, targetCents, events);
          }
        }
        events.crashed = this._crash(round, round.crashAt);
      } else {
        const multiplierCents = Math.min(
          multiplierCentsAt(now - round.flightStartedAt, this.growthPerSecond),
          round.crashCents,
        );
        for (const bet of this.bets.values()) {
          if (bet.status !== 'pending' || bet.autoCashoutCents == null) {
            continue;
          }
          const targetCents = Math.min(
            bet.autoCashoutCents,
            maxCashoutCentsFor(bet.stakeGNF),
          );
          if (targetCents <= multiplierCents) {
            this._queueAutoCashout(bet, targetCents, events);
          }
        }
      }
    }

    if (
      round.status === 'crashed' &&
      now >= round.crashedAt + this.crashedMs
    ) {
      round = this._startRound(now);
      events.newRound = this._roundRecord(round);
    }

    return events;
  }

  placeBet({
    userId,
    name = 'Joueur',
    stakeGNF,
    autoCashoutCents = null,
    now = this.now(),
  }) {
    const round = this.current;
    if (!round || round.status !== 'waiting' || now >= round.waitingEndsAt) {
      throw new ApiError(
        'betting_closed',
        'Les paris sont fermés pour cette manche',
        409,
      );
    }
    if (this.bets.has(userId)) {
      throw new ApiError(
        'bet_exists',
        'Un seul pari par manche. Attendez la prochaine.',
        409,
      );
    }
    const stake = toBetAmount(stakeGNF);
    const auto =
      autoCashoutCents == null
        ? null
        : Math.round(Number(autoCashoutCents));
    if (
      auto != null &&
      (!Number.isInteger(auto) ||
        auto < MIN_AUTO_CASHOUT_CENTS ||
        auto > MAX_AUTO_CASHOUT_CENTS)
    ) {
      throw new ApiError(
        'invalid_auto_cashout',
        'Encaissement automatique invalide (1,01× à 10 000×)',
      );
    }
    const bet = {
      id: `avbet_${crypto.randomUUID()}`,
      userId,
      name: String(name || 'Joueur'),
      stakeGNF: stake,
      autoCashoutCents: auto,
      status: 'pending',
      cashoutCents: null,
      payoutGNF: 0,
      createdAt: now,
      settledAt: null,
    };
    this.bets.set(userId, bet);
    return bet;
  }

  /** Annule un pari enregistré en mémoire quand l'écriture en base échoue. */
  removeBet(userId) {
    const bet = this.bets.get(userId);
    if (bet && bet.status === 'pending') this.bets.delete(userId);
  }

  /**
   * Réserve un encaissement au multiplicateur courant. Le crédit en base est
   * effectué par l'appelant, puis `confirmCashout` (ou `cancelCashout`).
   */
  cashOut(userId, now = this.now()) {
    const round = this.current;
    const bet = this.bets.get(userId);
    if (!bet) {
      throw new ApiError('no_bet', 'Aucun pari engagé sur cette manche', 409);
    }
    if (bet.status === 'won') {
      return {
        betId: bet.id,
        userId,
        stakeGNF: bet.stakeGNF,
        cashoutCents: bet.cashoutCents,
        payoutGNF: bet.payoutGNF,
        duplicated: true,
      };
    }
    if (bet.status !== 'pending') {
      throw new ApiError('bet_closed', 'Ce pari est déjà réglé', 409);
    }
    if (!round || round.status !== 'flying') {
      throw new ApiError('no_flight', 'La manche n’est pas en vol', 409);
    }
    if (now >= round.crashAt) {
      // Ne pas appeler tick() ici : les transitions (crash, pertes, nouveaux
      // encaissements automatiques) seraient consommées sans être persistées
      // par le runner. Il s'en charge au prochain tick.
      throw new ApiError('round_crashed', 'L’avion s’est écrasé', 409);
    }
    const multiplierCents = Math.min(
      multiplierCentsAt(now - round.flightStartedAt, this.growthPerSecond),
      round.crashCents,
      maxCashoutCentsFor(bet.stakeGNF),
    );
    bet.status = 'settling';
    bet.cashoutCents = multiplierCents;
    return {
      betId: bet.id,
      userId,
      stakeGNF: bet.stakeGNF,
      cashoutCents: multiplierCents,
      payoutGNF: payoutFor(bet.stakeGNF, multiplierCents),
      duplicated: false,
    };
  }

  confirmCashout(betId) {
    const bet = this._findBetById(betId);
    if (!bet) return null;
    if (bet.status === 'won') return bet;
    bet.status = 'won';
    bet.payoutGNF = payoutFor(bet.stakeGNF, bet.cashoutCents);
    bet.settledAt = this.now();
    return bet;
  }

  cancelCashout(betId) {
    const bet = this._findBetById(betId);
    if (bet && bet.status === 'settling') {
      bet.status = 'pending';
      bet.cashoutCents = null;
    }
    return bet;
  }

  _publicBet(bet) {
    return {
      id: bet.id,
      name: bet.name,
      stakeGNF: bet.stakeGNF,
      autoCashout: centsToMultiplier(bet.autoCashoutCents),
      status: bet.status,
      cashoutMultiplier: centsToMultiplier(bet.cashoutCents),
      payoutGNF: bet.payoutGNF ?? 0,
    };
  }

  snapshot(now = this.now(), userId = null) {
    const round = this.current;
    if (!round) {
      throw new Error('Aucune manche Aviator ouverte');
    }
    const flying = round.status === 'flying';
    const crashed = round.status === 'crashed';
    const multiplierCents = crashed
      ? round.crashCents
      : flying
        ? Math.min(
            multiplierCentsAt(now - round.flightStartedAt, this.growthPerSecond),
            round.crashCents,
          )
        : 100;
    const myBet = userId ? this.bets.get(userId) ?? null : null;
    const bets = [...this.bets.values()];
    const totalStakedGNF = bets.reduce((sum, bet) => sum + bet.stakeGNF, 0);
    return {
      phase: round.status,
      roundId: round.id,
      serverTime: now,
      waitingMs: this.waitingMs,
      crashedMs: this.crashedMs,
      growthPerSecond: this.growthPerSecond,
      waitingEndsAt: round.waitingEndsAt,
      countdownMs:
        round.status === 'waiting'
          ? Math.max(0, round.waitingEndsAt - now)
          : 0,
      flightStartedAt: round.flightStartedAt,
      crashedAt: crashed ? round.crashedAt : null,
      multiplierCents,
      multiplier: multiplierCents / 100,
      crashMultiplier: crashed ? round.crashCents / 100 : null,
      seedHash: round.seedHash,
      seed: crashed ? round.seed : null,
      nextRoundInMs: crashed
        ? Math.max(0, round.crashedAt + this.crashedMs - now)
        : 0,
      history: this.history
        .slice(-PUBLISHED_HISTORY)
        .reverse()
        .map((entry) => ({
          roundId: entry.roundId,
          crashMultiplier: entry.crashCents / 100,
          seed: entry.seed,
          seedHash: entry.seedHash,
          crashedAt: entry.crashedAt,
        })),
      playersCount: bets.length,
      totalStakedGNF,
      bets: bets.slice(-PUBLISHED_BETS).map((bet) => this._publicBet(bet)),
      myBet: myBet ? this._publicBet(myBet) : null,
    };
  }

  _roundRecord(round) {
    return {
      id: round.id,
      seed: round.seed,
      seedHash: round.seedHash,
      crashCents: round.crashCents,
      status: round.status,
      waitingStartedAt: round.waitingStartedAt,
    };
  }
}

/**
 * Fait tourner le moteur et persiste les mouvements. Toutes les 100 ms, sans
 * jamais exécuter deux ticks en parallèle.
 */
function createAviatorRunner({
  engine,
  store,
  intervalMs = 100,
  logger = console,
  // Appelé après chaque tick ayant changé l'état public (départ, crash,
  // manche suivante, encaissement automatique réglé). Sert à la diffusion
  // temps réel ; une erreur du listener ne doit jamais bloquer le jeu.
  onEvents = null,
}) {
  let timer = null;
  let busy = false;
  let disposed = false;
  let warnedPersistence = false;

  function warn(error, context) {
    if (!warnedPersistence) {
      warnedPersistence = true;
      logger.error(`[aviator] ${context} :`, error);
    }
  }

  async function boot() {
    try {
      if (typeof store.refundPendingAviatorBets === 'function') {
        const refunded = await store.refundPendingAviatorBets();
        if (refunded > 0) {
          logger.warn(
            `[aviator] ${refunded} pari(s) remboursé(s) après redémarrage.`,
          );
        }
      }
    } catch (error) {
      warn(error, 'remboursement au démarrage');
    }
    try {
      if (typeof store.closeStaleAviatorRounds === 'function') {
        await store.closeStaleAviatorRounds();
      }
    } catch (error) {
      warn(error, 'clôture des manches interrompues');
    }
    try {
      if (typeof store.recentAviatorRounds === 'function') {
        const rounds = await store.recentAviatorRounds(engine.historyLimit);
        engine.restoreHistory(rounds);
      }
    } catch (error) {
      warn(error, 'reprise de l’historique');
    }
    try {
      await store.createAviatorRound(engine.current);
    } catch (error) {
      warn(error, 'création de la première manche');
    }
  }

  async function tick() {
    if (busy || disposed) return;
    busy = true;
    try {
      const events = engine.tick(engine.now());
      if (events.startedFlight) {
        try {
          await store.recordAviatorFlight(
            events.startedFlight.roundId,
            new Date(events.startedFlight.flightStartedAt),
          );
        } catch (error) {
          warn(error, 'départ de vol');
        }
      }
      // Les encaissements automatiques passent avant l'enregistrement du
      // crash : quand le crash survient entre deux ticks, ils ont été
      // déclenchés au tick même et doivent être crédités avant que
      // loseAviatorBets ne perde les mises restantes.
      const settledAutoCashouts = [];
      for (const auto of events.autoCashouts) {
        try {
          const stored = await store.settleAviatorBet({
            betId: auto.betId,
            cashoutCents: auto.cashoutCents,
            payoutGNF: auto.payoutGNF,
          });
          engine.confirmCashout(auto.betId);
          settledAutoCashouts.push({
            ...auto,
            balanceGNF: stored?.balanceGNF ?? null,
          });
        } catch (error) {
          engine.cancelCashout(auto.betId);
          logger.error('[aviator] encaissement automatique :', error);
        }
      }
      if (events.crashed) {
        try {
          await store.recordAviatorCrash(events.crashed.roundId, {
            crashCents: events.crashed.crashCents,
            crashedAt: new Date(events.crashed.crashedAt),
          });
          await store.loseAviatorBets(events.crashed.roundId);
        } catch (error) {
          warn(error, 'enregistrement du crash');
        }
      }
      if (events.newRound) {
        try {
          await store.createAviatorRound(events.newRound);
        } catch (error) {
          warn(error, 'création de la manche suivante');
        }
      }
      if (
        typeof onEvents === 'function' &&
        (events.startedFlight ||
          events.crashed ||
          events.newRound ||
          settledAutoCashouts.length > 0)
      ) {
        try {
          onEvents({
            startedFlight: events.startedFlight,
            crashed: events.crashed,
            newRound: events.newRound,
            autoCashouts: settledAutoCashouts,
          });
        } catch (error) {
          logger.error('[aviator] diffusion :', error);
        }
      }
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer || disposed) return;
    timer = setInterval(() => {
      tick().catch((error) => logger.error('[aviator] tick :', error));
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function dispose() {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { boot, tick, start, dispose };
}

module.exports = {
  WAITING_MS,
  CRASHED_MS,
  GROWTH_PER_SECOND,
  HOUSE_EDGE,
  MIN_CRASH_CENTS,
  MAX_CRASH_CENTS,
  MIN_AUTO_CASHOUT_CENTS,
  MAX_AUTO_CASHOUT_CENTS,
  PUBLISHED_HISTORY,
  PUBLISHED_BETS,
  multiplierCentsAt,
  flightDurationMs,
  crashCentsFromUnit,
  crashCentsFromSeed,
  toAutoCashoutCents,
  maxCashoutCentsFor,
  payoutFor,
  AviatorEngine,
  createAviatorRunner,
};
