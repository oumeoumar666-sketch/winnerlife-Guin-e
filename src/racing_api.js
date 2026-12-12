'use strict';

// API HTTP des compétitions de course 3D.
//
// Les routes joueur utilisent le jeton Bearer habituel ; les routes
// d'administration exigent `x-admin-token`. Les soldes passent toujours par
// `store` : aucune écriture de portefeuille n'est faite ici.

const express = require('express');

const { ApiError } = require('./store');
const { VEHICLES, TRACKS, vehiclesFor, MIN_LAPS, MAX_LAPS, FIELD_SIZE } = require('./racing');

function iso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function maskPhone(phone) {
  const digits = String(phone ?? '');
  if (digits.length < 5) return null;
  return `${digits.slice(0, 3)}•••${digits.slice(-2)}`;
}

function actorOf(req) {
  const raw = String(req.get('x-admin-actor') ?? '').trim();
  let declared = raw;
  if (raw.includes('%')) {
    try {
      declared = decodeURIComponent(raw);
    } catch {
      declared = raw;
    }
  }
  return [...(declared || 'admin').replace(/[\u0000-\u001f\u007f]/g, ' ')]
    .slice(0, 80)
    .join('');
}

function bearerOf(req) {
  const header = req.get('authorization') ?? '';
  if (!header.toLowerCase().startsWith('bearer ')) return null;
  return header.slice(7).trim() || null;
}

function publicRound(round) {
  return {
    index: round.index,
    name: round.name,
    status: round.status,
    participantIds: round.participantIds ?? [],
    results: round.results ?? null,
    startedAt: iso(round.startedAt),
    finishedAt: iso(round.finishedAt),
    interruptedReason: round.interruptedReason ?? null,
  };
}

/**
 * @param {object} deps
 * @param {import('./racing').RacingManager} deps.racing
 * @param {object} deps.store
 * @param {string|null} deps.adminToken
 */
function createRacingApi({ racing, store, adminToken = null }) {
  const router = express.Router();

  const requireAuth = async (req, res, next) => {
    try {
      const token = bearerOf(req);
      const user = await store.findUserByToken(token);
      if (!user) {
        return res.status(401).json({
          success: false,
          error: 'Authentification requise',
          code: 'unauthorized',
        });
      }
      if (user.blocked) {
        return res.status(403).json({
          success: false,
          error: 'Ce compte est bloqué. Contactez le support.',
          code: 'account_blocked',
        });
      }
      req.user = user;
      return next();
    } catch (error) {
      return next(error);
    }
  };

  const optionalUser = async (req) => {
    try {
      const token = bearerOf(req);
      if (!token) return null;
      const user = await store.findUserByToken(token);
      if (!user || user.blocked) return null;
      return user;
    } catch {
      return null;
    }
  };

  const requireAdmin = (req, res, next) => {
    if (!adminToken) {
      return res.status(503).json({
        success: false,
        error: 'Administration désactivée (ADMIN_TOKEN non configuré)',
        code: 'admin_disabled',
      });
    }
    if (req.get('x-admin-token') !== adminToken) {
      return res.status(403).json({
        success: false,
        error: 'Jeton administrateur invalide',
        code: 'forbidden',
      });
    }
    return next();
  };

  const audit = async (req, action, targetType, targetId, details, statusCode = 200) => {
    try {
      await store.recordAdminAudit({
        actor: actorOf(req),
        action,
        targetType,
        targetId,
        method: req.method,
        path: req.originalUrl,
        statusCode,
        details,
        ip: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });
    } catch (error) {
      // Le journal ne doit jamais bloquer une action déjà validée.
      console.error('[audit] écriture impossible :', error.message);
    }
  };

  function publicDetail(state, { me = null, admin = false } = {}) {
    const entries = (state.entries ?? []).map((entry) => ({
      userId: entry.userId,
      displayName: entry.displayName,
      phone: admin ? entry.phone ?? null : maskPhone(entry.phone),
      joinedAt: iso(entry.joinedAt),
    }));
    return {
      id: state.id,
      tournamentId: state.tournamentId,
      name: state.name,
      discipline: state.discipline,
      trackId: state.trackId,
      trackName: state.trackName,
      trackCity: state.trackCity,
      laps: state.laps,
      maxPlayers: state.maxPlayers,
      entryFeeGNF: state.entryFeeGnf ?? state.entryFeeGNF ?? 0,
      prizePoolGNF: state.prizePoolGnf ?? state.prizePoolGNF ?? 0,
      moneyStatus: state.moneyStatus ?? null,
      players: state.players ?? entries.length,
      prizeSplit: state.prizeSplit,
      fillWithBots: state.fillWithBots,
      status: state.status,
      stage: state.stage,
      selectedUserIds: state.selectedUserIds ?? [],
      vehicles: state.vehicles ?? {},
      racers: (state.racers ?? []).map((racer) => ({
        racerId: racer.racerId,
        userId: racer.userId,
        bot: racer.bot,
        name: racer.name,
        vehicleId: racer.vehicleId,
      })),
      rounds: (state.rounds ?? []).map(publicRound),
      champion: state.champion ?? null,
      eliminated: state.eliminated ?? [],
      payouts: admin ? (state.payouts ?? null) : undefined,
      settled: Boolean(state.settled),
      settlementError: admin ? state.settlementError ?? null : undefined,
      entries,
      me,
      createdAt: iso(state.createdAt),
      updatedAt: iso(state.updatedAt),
    };
  }

  function meFor(state, user) {
    if (!user) return null;
    const racerId = `user:${user.id}`;
    const registered = (state.entries ?? []).some((entry) => entry.userId === user.id);
    const selected = state.selectedUserIds?.length
      ? state.selectedUserIds.includes(user.id)
      : registered;
    const eliminated = (state.eliminated ?? []).includes(racerId);
    const race = state.race;
    const racing = Boolean(
      race && race.cars.some((car) => car.userId === user.id) &&
        (race.status === 'countdown' || race.status === 'racing'),
    );
    return {
      userId: user.id,
      registered,
      selected,
      eliminated,
      racing,
      vehicleId: state.vehicles?.[user.id] ?? null,
    };
  }

  // --- Configuration publique ---------------------------------------------

  router.get('/racing/config', (req, res) => {
    res.json({
      success: true,
      fieldSize: FIELD_SIZE,
      minLaps: MIN_LAPS,
      maxLaps: MAX_LAPS,
      tracks: Object.values(TRACKS).map((track) => ({
        id: track.id,
        name: track.name,
        city: track.city,
        discipline: track.discipline,
        width: track.width,
        length: track.length,
        description: track.description,
      })),
      vehicles: {
        f1: vehiclesFor('f1'),
        moto: vehiclesFor('moto'),
      },
    });
  });

  // --- Liste et détail -----------------------------------------------------

  router.get('/racing/tournaments', async (req, res, next) => {
    try {
      const rows = await racing.listWithMoney();
      res.json({
        success: true,
        tournaments: rows.map((state) => ({
          ...publicDetail(state),
          entries: undefined,
          me: undefined,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/racing/tournaments/:id', async (req, res, next) => {
    try {
      const user = await optionalUser(req);
      const state = await racing.detail(req.params.id);
      res.json({
        success: true,
        racing: publicDetail(state, { me: meFor(state, user) }),
        race: racing.publicRace(state),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/racing/tournaments/:id/live', (req, res, next) => {
    try {
      const snapshot = racing.snapshot(req.params.id);
      res.json({ success: true, race: snapshot, serverTime: Date.now() });
    } catch (error) {
      next(error);
    }
  });

  // --- Choix du modèle -----------------------------------------------------

  router.post('/racing/tournaments/:id/vehicle', requireAuth, async (req, res, next) => {
    try {
      const state = await racing.detail(req.params.id);
      const registered = state.entries.some((entry) => entry.userId === req.user.id);
      if (!registered) {
        return res.status(403).json({
          success: false,
          error: 'Inscrivez-vous d’abord à cette compétition',
          code: 'not_registered',
        });
      }
      const result = await racing.setVehicle(req.params.id, req.user.id, req.body?.vehicleId);
      res.json({
        success: true,
        vehicleId: result.vehicleId,
        message: 'Modèle enregistré',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Administration ------------------------------------------------------

  router.get('/admin/racing/tournaments', requireAdmin, async (req, res, next) => {
    try {
      const rows = await racing.listWithMoney();
      res.json({
        success: true,
        tournaments: rows.map((state) => ({
          ...publicDetail(state, { admin: true }),
          entries: undefined,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/racing/tournaments', requireAdmin, async (req, res, next) => {
    try {
      const state = await racing.create(req.body ?? {}, { actor: actorOf(req) });
      await audit(req, 'racing.create', 'racing', state.id, {
        name: state.name,
        discipline: state.discipline,
        trackId: state.trackId,
        laps: state.laps,
        entryFeeGNF: state.entryFeeGnf,
        prizeSplit: state.prizeSplit,
      }, 201);
      res.status(201).json({
        success: true,
        racing: publicDetail(state, { admin: true }),
        message: 'Compétition créée',
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/racing/tournaments/:id', requireAdmin, async (req, res, next) => {
    try {
      const state = await racing.detail(req.params.id);
      res.json({
        success: true,
        racing: publicDetail(state, { admin: true }),
        race: racing.publicRace(state),
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/admin/racing/tournaments/:id', requireAdmin, async (req, res, next) => {
    try {
      const state = await racing.update(req.params.id, req.body ?? {});
      await audit(req, 'racing.update', 'racing', state.id, {
        fields: Object.keys(req.body ?? {}),
      });
      res.json({
        success: true,
        racing: publicDetail(state, { admin: true }),
        message: 'Compétition mise à jour',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/racing/tournaments/:id/grid', requireAdmin, async (req, res, next) => {
    try {
      const state = await racing.setGrid(req.params.id, req.body?.userIds ?? []);
      await audit(req, 'racing.grid', 'racing', state.id, {
        selected: state.selectedUserIds.length,
      });
      res.json({
        success: true,
        racing: publicDetail(state, { admin: true }),
        message: 'Grille de départ enregistrée',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/racing/tournaments/:id/launch', requireAdmin, async (req, res, next) => {
    try {
      const race = await racing.launch(req.params.id);
      const state = await racing.detail(req.params.id);
      await audit(req, 'racing.launch', 'racing', state.id, {
        round: race?.number,
        name: race?.name,
        racers: race?.roster?.length ?? 0,
      });
      res.json({
        success: true,
        race,
        racing: publicDetail(state, { admin: true }),
        message: 'Course lancée',
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/racing/tournaments/:id/live', requireAdmin, (req, res, next) => {
    try {
      const state = racing.get(req.params.id);
      const snapshot = racing.snapshot(req.params.id);
      const lastRound = state.rounds?.[state.rounds.length - 1] ?? null;
      res.json({
        success: true,
        race: snapshot,
        status: state.status,
        stage: state.stage,
        lastRound: lastRound ? publicRound(lastRound) : null,
        serverTime: Date.now(),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/racing/tournaments/:id/finalize', requireAdmin, async (req, res, next) => {
    try {
      const state = await racing.finalize(req.params.id);
      await audit(req, 'racing.finalize', 'racing', state.id, {
        payouts: state.payouts?.length ?? 0,
      });
      res.json({
        success: true,
        racing: publicDetail(state, { admin: true }),
        message: state.settled ? 'Compétition clôturée' : 'Clôture incomplète',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/racing/tournaments/:id/cancel', requireAdmin, async (req, res, next) => {
    try {
      const state = await racing.cancel(req.params.id);
      await audit(req, 'racing.cancel', 'racing', state.id, {
        status: state.status,
      });
      res.json({
        success: true,
        racing: publicDetail(state, { admin: true }),
        message: 'Compétition annulée et inscriptions remboursées',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Erreurs -------------------------------------------------------------

  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, next) => {
    if (error instanceof ApiError) {
      return res.status(error.httpStatus).json({
        success: false,
        error: error.message,
        code: error.code,
      });
    }
    console.error('[racing] erreur :', error);
    return res.status(500).json({
      success: false,
      error: 'Erreur interne du serveur.',
      code: 'internal_error',
    });
  });

  return router;
}

module.exports = { createRacingApi };
