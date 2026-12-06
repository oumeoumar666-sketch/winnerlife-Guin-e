'use strict';

// Couche HTTP. Aucune règle métier ici : la validation d'argent et les
// écritures vivent dans src/store.js. Ce fichier ne fait que traduire
// requêtes → appels de store → réponses JSON.

const express = require('express');
const { ApiError } = require('./store');
const casino = require('./casino');
const {
  depositInstructions,
  publicPaymentConfig,
} = require('./payments');

function iso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function serializeTransaction(transaction) {
  return {
    id: transaction.id,
    kind: transaction.kind,
    amountGNF: transaction.amountGNF,
    status: transaction.status,
    reference: transaction.reference ?? null,
    createdAt: iso(transaction.createdAt),
    settledAt: iso(transaction.settledAt),
  };
}

/** Vue administrateur : ajoute le joueur et les coordonnées Mobile Money. */
function serializeAdminTransaction(transaction) {
  return {
    id: transaction.id,
    userId: transaction.userId,
    phone: transaction.phone ?? null,
    displayName: transaction.displayName ?? null,
    kind: transaction.kind,
    amountGNF: transaction.amountGNF,
    status: transaction.status,
    operator: transaction.operator ?? null,
    phoneNumber: transaction.phoneNumber ?? null,
    reference: transaction.reference ?? null,
    createdAt: iso(transaction.createdAt),
    settledAt: iso(transaction.settledAt),
  };
}

function serializePlayer(player) {
  return {
    id: player.id,
    phone: player.phone,
    displayName: player.displayName,
    balanceGNF: player.balanceGNF,
    kycStatus: player.kycStatus,
    blocked: Boolean(player.blocked),
    blockedReason: player.blockedReason ?? null,
    blockedAt: iso(player.blockedAt),
    createdAt: iso(player.createdAt),
  };
}

function serializeTournamentEntry(entry) {
  return {
    userId: entry.userId,
    displayName: entry.displayName,
    phone: entry.phone,
    balanceGNF: entry.balanceGNF,
    kycStatus: entry.kycStatus,
    paidTransactionId: entry.paidTransactionId ?? null,
    joinedAt: iso(entry.joinedAt),
  };
}

/** Réponse d'un pari : le détail stocké fait foi, même en cas de rejeu. */
function serializeCasinoBet(stored) {
  return {
    success: true,
    ...stored.bet.details,
    duplicated: stored.duplicated,
    newBalanceGNF: stored.balanceGNF,
    transaction: stored.transaction
      ? serializeTransaction(stored.transaction)
      : null,
  };
}

function serializeTournament(tournament) {
  return {
    id: tournament.id,
    name: tournament.name,
    game: tournament.game,
    format: tournament.format,
    entryFeeGNF: tournament.entryFeeGnf,
    maxPlayers: tournament.maxPlayers,
    players: tournament.players,
    rounds: tournament.rounds,
    moveTimeMs: tournament.moveTimeMs,
    status: tournament.status,
    prizePoolGNF: tournament.prizePoolGnf,
    startsAt: iso(tournament.startsAt),
    createdAt: iso(tournament.createdAt),
  };
}

/** Dossier KYC exposé au joueur ou à l'administrateur : jamais la pièce jointe. */
function serializeKyc(submission) {
  if (!submission) return null;
  return {
    id: submission.id,
    userId: submission.userId,
    phone: submission.phone ?? null,
    displayName: submission.displayName ?? null,
    status: submission.status,
    fullName: submission.fullName,
    dateOfBirth: submission.dateOfBirth,
    idType: submission.idType,
    idNumberLast4: submission.idNumberLast4,
    documentMimeType: submission.documentMimeType,
    rejectionReason: submission.rejectionReason ?? null,
    submittedAt: iso(submission.submittedAt),
    reviewedAt: iso(submission.reviewedAt),
  };
}

function idempotencyKeyOf(req) {
  return req.get('idempotency-key') ?? req.body?.idempotencyKey ?? null;
}

/**
 * @param {object} options
 * @param {object} options.store      couche de données (MemoryStore ou PostgresStore)
 * @param {string|null} options.adminToken jeton des routes d'administration
 * @param {boolean} options.exposeCodes   renvoyer le code SMS dans la réponse (dev)
 */
function createApi({ store, adminToken = null, exposeCodes = false }) {
  const router = express.Router();

  const requireAuth = async (req, res, next) => {
    try {
      const header = req.get('authorization') ?? '';
      const token = header.toLowerCase().startsWith('bearer ')
        ? header.slice(7).trim()
        : null;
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

  const requireSelf = (req, res, next) => {
    if (req.params.userId && req.params.userId !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: 'Accès refusé : ce portefeuille n\'est pas le vôtre',
        code: 'forbidden',
      });
    }
    return next();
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

  router.get('/health', (req, res) => {
    res.json({
      success: true,
      storage: store.constructor.name,
      devCodes: exposeCodes,
      time: new Date().toISOString(),
    });
  });

  // --- Authentification par SMS -------------------------------------------

  router.post('/auth/request-code', async (req, res, next) => {
    try {
      const { phone, code } = await store.requestLoginCode(req.body?.phone);
      const response = {
        success: true,
        phone,
        message: 'Code envoyé par SMS',
      };
      // Hors production, ou sans fournisseur SMS configuré, le code revient
      // dans la réponse pour pouvoir tester l'application.
      if (exposeCodes) {
        response.devCode = code;
        response.message = 'Mode développement : code affiché dans la réponse';
      }
      res.json(response);
    } catch (error) {
      next(error);
    }
  });

  router.post('/auth/verify-code', async (req, res, next) => {
    try {
      const result = await store.verifyLoginCode(req.body?.phone, req.body?.code);
      res.json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  router.get('/me', requireAuth, (req, res) => {
    res.json({
      success: true,
      userId: req.user.id,
      phone: req.user.phone,
      displayName: req.user.displayName,
      balanceGNF: req.user.balanceGNF,
      kycStatus: req.user.kycStatus ?? 'not_submitted',
    });
  });

  // --- Vérification d'identité (KYC) --------------------------------------

  router.get('/kyc', requireAuth, async (req, res, next) => {
    try {
      const submission = await store.getKycSubmission(req.user.id);
      res.json({
        success: true,
        kycStatus: submission?.status ?? 'not_submitted',
        submission: serializeKyc(submission),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/kyc', requireAuth, async (req, res, next) => {
    try {
      const submission = await store.submitKyc({
        userId: req.user.id,
        fullName: req.body?.fullName,
        dateOfBirth: req.body?.dateOfBirth,
        idType: req.body?.idType,
        idNumber: req.body?.idNumber,
        documentMimeType: req.body?.documentMimeType,
        documentBase64: req.body?.documentBase64,
      });
      res.status(201).json({
        success: true,
        kycStatus: submission.status,
        submission: serializeKyc(submission),
        message: 'Dossier transmis : en attente de vérification',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Paiements Mobile Money ---------------------------------------------

  // Configuration publique : numéros marchands et disponibilité du code
  // USSD. Aucun secret n'y figure.
  router.get('/payments/config', (req, res) => {
    res.json({ success: true, ...publicPaymentConfig() });
  });

  // --- Portefeuille -------------------------------------------------------

  router.get('/wallet/:userId', requireAuth, requireSelf, async (req, res, next) => {
    try {
      const balanceGNF = await store.getWallet(req.params.userId);
      res.json({ success: true, userId: req.params.userId, balanceGNF });
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/wallet/:userId/transactions',
    requireAuth,
    requireSelf,
    async (req, res, next) => {
      try {
        const transactions = await store.listTransactions(req.params.userId);
        res.json({ success: true, transactions: transactions.map(serializeTransaction) });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/wallet/deposit', requireAuth, async (req, res, next) => {
    try {
      const amount = Number(req.body?.amountGNF);
      const result = await store.createDeposit({
        userId: req.user.id,
        amountGNF: amount,
        operator: req.body?.operator,
        phoneNumber: req.body?.phoneNumber,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json({
        success: true,
        status: result.transaction.status,
        transactionId: result.transaction.id,
        reference: result.transaction.reference ?? null,
        newBalanceGNF: result.balanceGNF,
        duplicated: result.duplicated,
        payment: depositInstructions({
          operator: result.transaction.operator,
          amountGNF: result.transaction.amountGNF,
        }),
        message: result.duplicated
          ? 'Ce dépôt a déjà été enregistré'
          : 'Dépôt enregistré : effectuez le transfert Mobile Money puis indiquez l’identifiant de la transaction',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/wallet/deposits/:id/reference', requireAuth, async (req, res, next) => {
    try {
      const transaction = await store.attachDepositReference({
        userId: req.user.id,
        depositId: req.params.id,
        reference: req.body?.reference,
      });
      res.json({
        success: true,
        status: transaction.status,
        transactionId: transaction.id,
        reference: transaction.reference,
        message:
          'Référence enregistrée. Un administrateur va vérifier le paiement avant de créditer votre compte.',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/wallet/withdraw', requireAuth, async (req, res, next) => {
    try {
      const result = await store.createWithdrawal({
        userId: req.user.id,
        amountGNF: Number(req.body?.amountGNF),
        phoneNumber: req.body?.phoneNumber,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json({
        success: true,
        status: result.transaction.status,
        transactionId: result.transaction.id,
        newBalanceGNF: result.balanceGNF,
        duplicated: result.duplicated,
        message: result.duplicated
          ? 'Ce retrait a déjà été enregistré'
          : 'Retrait en cours de traitement',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Tournois -----------------------------------------------------------

  router.get('/tournaments', async (req, res, next) => {
    try {
      const tournaments = await store.listTournaments();
      res.json({ success: true, tournaments: tournaments.map(serializeTournament) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/tournaments/:id', async (req, res, next) => {
    try {
      const tournament = await store.getTournament(req.params.id);
      res.json({ success: true, tournament: serializeTournament(tournament) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/tournaments/:id/join', requireAuth, async (req, res, next) => {
    try {
      const result = await store.joinTournament({
        userId: req.user.id,
        tournamentId: req.params.id,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json({
        success: true,
        duplicated: result.duplicated,
        newBalanceGNF: result.balanceGNF,
        transaction: serializeTransaction(result.transaction),
        tournament: serializeTournament(result.tournament),
        message: result.duplicated
          ? 'Inscription déjà enregistrée'
          : `Inscription validée (${result.tournament.players}/${result.tournament.maxPlayers})`,
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Casino et courses virtuelles --------------------------------------

  router.get('/casino/config', (req, res) => {
    res.json({ success: true, ...casino.publicConfig() });
  });

  router.get('/casino/racing/events', (req, res) => {
    res.json({ success: true, events: casino.listRacingEvents() });
  });

  router.post('/casino/roulette/bet', requireAuth, async (req, res, next) => {
    try {
      const outcome = casino.playRoulette(req.body);
      const stored = await store.placeCasinoBet({
        userId: req.user.id,
        amountGNF: outcome.stakeGNF,
        payoutGNF: outcome.payoutGNF,
        game: 'roulette',
        details: outcome,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json(serializeCasinoBet(stored));
    } catch (error) {
      next(error);
    }
  });

  router.post('/casino/slots/spin', requireAuth, async (req, res, next) => {
    try {
      const outcome = casino.playSlots(req.body);
      const stored = await store.placeCasinoBet({
        userId: req.user.id,
        amountGNF: outcome.stakeGNF,
        payoutGNF: outcome.payoutGNF,
        game: 'slots',
        details: outcome,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json(serializeCasinoBet(stored));
    } catch (error) {
      next(error);
    }
  });

  router.post('/casino/racing/bet', requireAuth, async (req, res, next) => {
    try {
      const outcome = casino.playRace(req.body);
      const stored = await store.placeCasinoBet({
        userId: req.user.id,
        amountGNF: outcome.stakeGNF,
        payoutGNF: outcome.payoutGNF,
        game: 'racing',
        details: outcome,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json(serializeCasinoBet(stored));
    } catch (error) {
      next(error);
    }
  });

  // --- Administration (confirmation des paiements Mobile Money) -----------

  router.post('/admin/transactions/:id/confirm', requireAdmin, async (req, res, next) => {
    try {
      const result = await store.confirmTransaction(req.params.id);
      res.json({
        success: true,
        transaction: serializeTransaction(result.transaction),
        newBalanceGNF: result.balanceGNF,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/transactions/:id/cancel', requireAdmin, async (req, res, next) => {
    try {
      const result = await store.cancelTransaction(req.params.id);
      res.json({
        success: true,
        transaction: serializeTransaction(result.transaction),
        newBalanceGNF: result.balanceGNF,
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Administration KYC -------------------------------------------------

  router.get('/admin/kyc', requireAdmin, async (req, res, next) => {
    try {
      const status = ['pending', 'verified', 'rejected'].includes(req.query.status)
        ? req.query.status
        : null;
      const submissions = await store.listKycSubmissions({
        status,
        limit: req.query.limit,
      });
      res.json({
        success: true,
        submissions: submissions.map(serializeKyc),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/kyc/:id/document', requireAdmin, async (req, res, next) => {
    try {
      const document = await store.getKycDocument(req.params.id);
      res.set('Content-Type', document.mimeType);
      res.set('Content-Disposition', 'inline; filename="piece-identite"');
      res.set('Cache-Control', 'private, no-store');
      res.send(document.data);
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/kyc/:id/verify', requireAdmin, async (req, res, next) => {
    try {
      const submission = await store.reviewKyc(req.params.id, {
        decision: 'verified',
      });
      res.json({
        success: true,
        kycStatus: submission.status,
        submission: serializeKyc(submission),
        message: 'Identité vérifiée',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/kyc/:id/reject', requireAdmin, async (req, res, next) => {
    try {
      const submission = await store.reviewKyc(req.params.id, {
        decision: 'rejected',
        reason: req.body?.reason,
      });
      res.json({
        success: true,
        kycStatus: submission.status,
        submission: serializeKyc(submission),
        message: 'Dossier rejeté',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Administration : tableau de bord et joueurs ------------------------

  router.get('/admin/stats', requireAdmin, async (req, res, next) => {
    try {
      const stats = await store.getAdminStats();
      res.json({ success: true, stats });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/transactions', requireAdmin, async (req, res, next) => {
    try {
      const status = ['pending', 'completed', 'cancelled'].includes(req.query.status)
        ? req.query.status
        : null;
      const transactions = await store.listAllTransactions({
        status,
        kind: req.query.kind || null,
        userId: req.query.userId || null,
        limit: req.query.limit,
      });
      res.json({
        success: true,
        transactions: transactions.map(serializeAdminTransaction),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/players', requireAdmin, async (req, res, next) => {
    try {
      const players = await store.listPlayers({
        search: req.query.search || null,
        limit: req.query.limit,
      });
      res.json({ success: true, players: players.map(serializePlayer) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/players/:id/block', requireAdmin, async (req, res, next) => {
    try {
      const player = await store.setPlayerBlocked(req.params.id, {
        blocked: true,
        reason: req.body?.reason,
      });
      res.json({
        success: true,
        player: serializePlayer(player),
        message: 'Compte bloqué',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/players/:id/unblock', requireAdmin, async (req, res, next) => {
    try {
      const player = await store.setPlayerBlocked(req.params.id, { blocked: false });
      res.json({
        success: true,
        player: serializePlayer(player),
        message: 'Compte débloqué',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Administration : tournois -----------------------------------------

  router.post('/admin/tournaments', requireAdmin, async (req, res, next) => {
    try {
      const tournament = await store.createTournament(req.body ?? {});
      res.status(201).json({
        success: true,
        tournament: serializeTournament(tournament),
        message: 'Tournoi créé',
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/admin/tournaments/:id', requireAdmin, async (req, res, next) => {
    try {
      const tournament = await store.updateTournament(req.params.id, req.body ?? {});
      res.json({
        success: true,
        tournament: serializeTournament(tournament),
        message: 'Tournoi mis à jour',
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/tournaments/:id/entries', requireAdmin, async (req, res, next) => {
    try {
      const entries = await store.listTournamentEntries(req.params.id);
      res.json({
        success: true,
        entries: entries.map(serializeTournamentEntry),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/tournaments/:id/settle', requireAdmin, async (req, res, next) => {
    try {
      const result = await store.settleTournament(req.params.id, {
        winners: Array.isArray(req.body?.winners) ? req.body.winners : [],
      });
      res.json({
        success: true,
        tournament: serializeTournament(result.tournament),
        payouts: result.payouts,
        totalPaidGNF: result.totalPaidGNF,
        remainingPrizePoolGNF: result.remainingPrizePoolGNF,
        message: 'Tournoi clôturé et prix versés',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/tournaments/:id/cancel', requireAdmin, async (req, res, next) => {
    try {
      const result = await store.cancelTournament(req.params.id);
      res.json({
        success: true,
        tournament: serializeTournament(result.tournament),
        refunds: result.refunds,
        refundedGNF: result.refundedGNF,
        message: 'Tournoi annulé et inscriptions remboursées',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Erreurs ------------------------------------------------------------

  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, next) => {
    if (error?.type === 'entity.parse.failed') {
      return res.status(400).json({
        success: false,
        error: 'Corps de requête JSON invalide',
        code: 'invalid_json',
      });
    }
    if (error instanceof ApiError) {
      return res.status(error.httpStatus).json({
        success: false,
        error: error.message,
        code: error.code,
      });
    }
    console.error('[API] erreur inattendue:', error);
    return res.status(500).json({
      success: false,
      error: 'Erreur interne du serveur',
      code: 'internal_error',
    });
  });

  return router;
}

module.exports = { createApi, serializeKyc, serializeTournament, serializeTransaction };
