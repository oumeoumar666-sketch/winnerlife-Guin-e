'use strict';

// Couche HTTP. Aucune règle métier ici : la validation d'argent et les
// écritures vivent dans src/store.js. Ce fichier ne fait que traduire
// requêtes → appels de store → réponses JSON.

const crypto = require('node:crypto');
const express = require('express');
const { ApiError } = require('./store');
const casino = require('./casino');
const football = require('./football');
const { toAutoCashoutCents } = require('./aviator');
const { loginSmsMessage } = require('./sms');
const {
  loginEmailSubject,
  loginEmailText,
  loginEmailHtml,
} = require('./email');
const {
  depositInstructions,
  publicPaymentConfig,
} = require('./payments');

function iso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

/** Trace d'audit : jamais l'adresse e-mail complète dans le journal. */
function maskEmail(email) {
  const [local, domain] = String(email ?? '').split('@');
  if (!domain) return '•••';
  return `${local.slice(0, 1)}•••@${domain}`;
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

/** Vue interne (service de paiements) : identifiants et montants signés. */
function serializeInternalTransaction(transaction) {
  return {
    ...serializeTransaction(transaction),
    userId: transaction.userId ?? null,
    phoneNumber: transaction.phoneNumber ?? null,
    operator: transaction.operator ?? null,
  };
}

function serializePlayer(player) {
  return {
    id: player.id,
    phone: player.phone ?? null,
    email: player.email ?? null,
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

/** Pari Aviator relu depuis la base (rejeu idempotent). */
function serializeStoredAviatorBet(bet) {
  if (!bet) return null;
  return {
    id: bet.id,
    stakeGNF: bet.stakeGNF,
    autoCashout:
      bet.autoCashoutCents == null ? null : bet.autoCashoutCents / 100,
    status: bet.status,
    cashoutMultiplier:
      bet.cashoutCents == null ? null : bet.cashoutCents / 100,
    payoutGNF: bet.payoutGNF ?? 0,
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
    email: submission.email ?? null,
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

/** Configuration globale : vue administrateur (avec l'auteur de la dernière modification). */
function serializeAppConfig(config) {
  return {
    maintenanceEnabled: Boolean(config.maintenanceEnabled),
    maintenanceMessage: config.maintenanceMessage ?? null,
    announcement: config.announcement ?? '',
    games: { ...(config.games ?? {}) },
    updatedAt: iso(config.updatedAt),
    updatedBy: config.updatedBy ?? null,
  };
}

/** Configuration globale : vue publique, sans l'identité de l'administrateur. */
function serializePublicAppConfig(config) {
  return {
    maintenanceEnabled: Boolean(config.maintenanceEnabled),
    maintenanceMessage: config.maintenanceMessage ?? null,
    announcement: config.announcement ?? '',
    games: { ...(config.games ?? {}) },
    updatedAt: iso(config.updatedAt),
  };
}

/** Partie archivée telle qu'exposée dans la fiche joueur administrateur. */
function serializePlayerGame(game) {
  const toTimestamp = (value) => {
    if (value == null) return null;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'number') return new Date(value).toISOString();
    return value;
  };
  return {
    id: game.id,
    game: game.game,
    whiteUserId: game.whiteUserId ?? null,
    blackUserId: game.blackUserId ?? null,
    whiteName: game.whiteName ?? null,
    blackName: game.blackName ?? null,
    resultStatus: game.resultStatus,
    resultReason: game.resultReason,
    winner: game.winner ?? null,
    moveCount: game.moveCount ?? 0,
    startedAt: toTimestamp(game.startedAt),
    finishedAt: toTimestamp(game.finishedAt),
    createdAt: toTimestamp(game.createdAt),
  };
}

function idempotencyKeyOf(req) {
  return req.get('idempotency-key') ?? req.body?.idempotencyKey ?? null;
}

/** Entrée du journal d'audit : jamais le jeton, seulement son porteur déclaré. */
function serializeAuditEntry(entry) {
  return {
    id: entry.id,
    actor: entry.actor,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    method: entry.method,
    path: entry.path,
    statusCode: entry.statusCode,
    details: entry.details ?? null,
    ip: entry.ip ?? null,
    userAgent: entry.userAgent ?? null,
    createdAt: iso(entry.createdAt),
  };
}

/**
 * @param {object} options
 * @param {object} options.store      couche de données (MemoryStore ou PostgresStore)
 * @param {string|null} options.adminToken jeton des routes d'administration
 * @param {boolean} options.exposeCodes   option réservée aux tests du backend
 * @param {object|null} options.sms       expéditeur SMS (null = non configuré)
 * @param {object|null} options.email     expéditeur e-mail (null = non configuré)
 * @param {boolean} options.smsLoginEnabled  connexion par SMS autorisée
 * @param {object|null} options.firebase  vérificateur Firebase Auth (null = désactivé)
 * @param {object|null} options.firebasePublicConfig configuration publique Firebase
 */
function createApi({
  store,
  adminToken = null,
  exposeCodes = false,
  devCodes = false,
  sms = null,
  email = null,
  smsLoginEnabled = true,
  smsBlockedMessage = 'Connexion indisponible. Réessayez par e-mail.',
  aviator = null,
  // Prévient la diffusion temps réel après une mise ou un encaissement.
  // Facultatif : sans hub, l'API HTTP reste entièrement fonctionnelle.
  notifyAviator = null,
  firebase = null,
  firebasePublicConfig = null,
  // Proxy vers le service Python d'IA autonome (voir src/ai_proxy.js).
  // Null quand AI_SERVICE_URL n'est pas configuré : les routes /admin/ai
  // répondent alors 503 ai_disabled.
  ai = null,
  // Proxy vers le service Python d'agrégation de paiements (payments/).
  // Null quand PAYMENTS_SERVICE_URL n'est pas configuré : les dépôts et
  // retraits restent en flux manuel et /admin/payments répond 503.
  payments = null,
  // Jeton partagé avec le service Python (PAYMENTS_SERVICE_TOKEN) : protège
  // les routes internes /internal/payments/... appelées par l'agrégateur.
  paymentsServiceToken = null,
}) {
  const router = express.Router();

  const announceAviator = (payload) => {
    if (typeof notifyAviator !== 'function') return;
    try {
      const result = notifyAviator(payload);
      if (result && typeof result.catch === 'function') {
        result.catch((error) =>
          console.error('[aviator] diffusion temps réel :', error),
        );
      }
    } catch (error) {
      console.error('[aviator] diffusion temps réel :', error);
    }
  };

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

  const adminActor = (req) => {
    // L'en-tête HTTP est limité à l'ASCII : l'application l'envoie encodé en
    // pourcentage, ce qui préserve les accents. Un client qui envoie du texte
    // brut reste accepté.
    const raw = String(req.get('x-admin-actor') ?? '').trim();
    let declared = raw;
    if (raw.includes('%')) {
      try {
        declared = decodeURIComponent(raw);
      } catch {
        declared = raw;
      }
    }
    return [...(declared || 'admin')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')]
      .slice(0, 80)
      .join('');
  };

  /**
   * Prépare une entrée d'audit pour une route d'administration. La route doit
   * appeler `recordAudit` avant d'envoyer sa réponse : une confirmation ne peut
   * pas réussir sans trace. Le gestionnaire d'erreurs écrit aussi les échecs.
   */
  const auditAdmin = (
    action,
    targetType,
    {
      targetId = (req) => req.params?.id ?? null,
      details = null,
    } = {},
  ) => {
    return (req, res, next) => {
      res.locals.audit = {
        action,
        targetType,
        targetId: targetId(req) ?? null,
        actor: adminActor(req),
        details,
      };
      next();
    };
  };

  const recordAudit = async (
    req,
    res,
    { details = undefined, statusCode = undefined } = {},
  ) => {
    const meta = res.locals.audit;
    if (!meta) return null;
    try {
      return await store.recordAdminAudit({
        actor: meta.actor,
        action: meta.action,
        targetType: meta.targetType,
        targetId: meta.targetId,
        method: req.method,
        path: req.originalUrl,
        statusCode: statusCode ?? res.statusCode,
        details: details === undefined ? meta.details : details,
        ip: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });
    } catch (error) {
      // Le journal ne doit jamais bloquer une opération métier déjà validée.
      console.error('[audit] écriture impossible :', error.message);
      return null;
    }
  };

  // --- Pilotage global : maintenance et activation des jeux ---------------
  //
  // Les réglages viennent de Gestion WinnerLife (table `app_settings`). Les
  // routes publiques de configuration restent accessibles pendant une
  // maintenance pour que l'application joueur puisse afficher le message ;
  // l'administration n'est jamais bloquée.

  const PUBLIC_DURING_MAINTENANCE = new Set([
    '/health',
    '/auth/config',
    '/settings/public',
    '/payments/config',
    '/football/config',
    '/casino/config',
  ]);

  router.use(async (req, res, next) => {
    try {
      if (req.path === '/admin' || req.path.startsWith('/admin/')) return next();
      // Les rappels internes de l'agrégateur de paiements (protégés par leur
      // propre jeton de service) doivent aboutir même en maintenance, sinon
      // un dépôt payé pendant la maintenance ne serait jamais crédité.
      if (req.path.startsWith('/internal/payments/')) return next();
      if (req.method === 'GET' && PUBLIC_DURING_MAINTENANCE.has(req.path)) {
        return next();
      }
      const config = await store.getAppConfig();
      if (!config.maintenanceEnabled) return next();
      return res.status(503).json({
        success: false,
        error:
          config.maintenanceMessage ||
          'L’application est momentanément en maintenance.',
        code: 'maintenance',
      });
    } catch (error) {
      return next(error);
    }
  });

  const GAME_LABELS = {
    football: 'Paris sportifs',
    roulette: 'Roulette',
    slots: 'Machines à sous',
    aviator: 'Aviator',
    chess: 'Échecs',
    tournaments: 'Tournois',
  };

  /** Refuse l'action quand l'administrateur a désactivé le jeu concerné. */
  const requireGame = (key) => async (req, res, next) => {
    try {
      const config = await store.getAppConfig();
      if (config.games && config.games[key] === false) {
        return res.status(403).json({
          success: false,
          error: `${GAME_LABELS[key] ?? 'Ce jeu'} est temporairement désactivé.`,
          code: 'game_disabled',
          game: key,
        });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };

  router.get('/health', (req, res) => {
    res.json({
      success: true,
      storage: store.constructor.name,
      sms: sms?.name ?? 'none',
      email: email?.name ?? 'none',
      firebase: firebase?.enabled ? firebase.projectId : 'none',
      smsLoginEnabled: Boolean(smsLoginEnabled),
      devCodes,
      time: new Date().toISOString(),
    });
  });

  // --- Configuration publique de la connexion -----------------------------

  router.get('/auth/config', (req, res) => {
    res.json({
      success: true,
      // La connexion par e-mail remplace le SMS, trop coûteux.
      emailLoginEnabled: true,
      smsLoginEnabled: Boolean(smsLoginEnabled),
      smsBlockedMessage,
      codeLength: 6,
      // Firebase Authentication est optionnel : tant que le projet n'est pas
      // configuré, l'application conserve la connexion par code OTP.
      firebaseLoginEnabled: Boolean(firebase?.enabled),
      firebase: firebase?.enabled ? firebasePublicConfig : null,
    });
  });

  // Réglages globaux décidés par l'administration : l'application joueur les
  // lit au démarrage pour afficher l'annonce, un éventuel bandeau de
  // maintenance et masquer/désactiver les jeux fermés. Aucune donnée sensible.
  router.get('/settings/public', async (req, res, next) => {
    try {
      const config = await store.getAppConfig();
      res.json({ success: true, ...serializePublicAppConfig(config) });
    } catch (error) {
      next(error);
    }
  });

  // --- Authentification par e-mail ----------------------------------------

  router.post('/auth/request-email-code', async (req, res, next) => {
    try {
      const realSender = email && email.name !== 'dev' ? email : null;
      const allowDev =
        process.env.NODE_ENV !== 'production' &&
        process.env.EMAIL_DEV_MODE === '1';
      if (!realSender && !exposeCodes && !allowDev) {
        return res.status(503).json({
          success: false,
          error: 'Envoi d’e-mail indisponible. Réessayez plus tard.',
          code: 'email_unavailable',
        });
      }

      const { email: address, code } = await store.requestEmailLoginCode(
        req.body?.email,
      );

      if (realSender) {
        try {
          await realSender.send({
            to: address,
            subject: loginEmailSubject(),
            text: loginEmailText(code),
            html: loginEmailHtml(code),
          });
        } catch (error) {
          console.error('[email] envoi impossible :', error.message);
          return res.status(502).json({
            success: false,
            error: 'L’e-mail n’a pas pu être envoyé. Réessayez dans un instant.',
            code: 'email_send_failed',
          });
        }
      }

      try {
        await store.recordAdminAudit({
          actor: 'système',
          action: 'auth.email_requested',
          targetType: 'auth',
          targetId: maskEmail(address),
          method: 'POST',
          path: '/auth/request-email-code',
          statusCode: 200,
          details: { email: maskEmail(address), channel: 'EMAIL' },
        });
      } catch (error) {
        console.error('[audit] notification e-mail impossible :', error.message);
      }

      const response = {
        success: true,
        email: address,
        message: realSender ? 'Code envoyé par e-mail' : 'Mode test backend',
      };
      if ((exposeCodes || allowDev) && !realSender) response.devCode = code;
      res.json(response);
    } catch (error) {
      next(error);
    }
  });

  router.post('/auth/verify-email-code', async (req, res, next) => {
    try {
      const result = await store.verifyEmailLoginCode(
        req.body?.email,
        req.body?.code,
      );
      res.json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  // --- Authentification Firebase (e-mail + mot de passe) -------------------
  //
  // Le client obtient un jeton d'identité auprès de Firebase, puis l'échange
  // ici contre une session WinnerLife. Le backend vérifie la signature, le
  // projet, l'expiration et l'adresse vérifiée avant toute écriture.
  router.post('/auth/firebase', async (req, res, next) => {
    try {
      if (!firebase?.enabled) {
        return res.status(503).json({
          success: false,
          error: 'La connexion Firebase n’est pas configurée.',
          code: 'firebase_unavailable',
        });
      }

      const identity = await firebase.verify(req.body?.idToken);
      const result = await store.loginWithFirebase(identity);

      try {
        await store.recordAdminAudit({
          actor: 'système',
          action: 'auth.firebase_login',
          targetType: 'auth',
          targetId: maskEmail(result.email),
          method: 'POST',
          path: '/auth/firebase',
          statusCode: 200,
          details: {
            email: maskEmail(result.email),
            channel: 'FIREBASE',
            firebaseProject: identity.projectId,
          },
        });
      } catch (error) {
        console.error('[audit] connexion Firebase non journalisée :', error.message);
      }

      return res.json({
        success: true,
        provider: 'firebase',
        ...result,
      });
    } catch (error) {
      return next(error);
    }
  });

  // --- Authentification par SMS (conservée, désactivable) -----------------

  router.post('/auth/request-code', async (req, res, next) => {
    try {
      const realSender = sms && sms.name !== 'dev' ? sms : null;
      // Même si SMS_DEV_MODE traîne dans l'environnement, la production ne
      // doit jamais renvoyer un code OTP au client.
      const allowDev =
        process.env.NODE_ENV !== 'production' &&
        process.env.SMS_DEV_MODE === '1';
      if (!realSender && !exposeCodes && !allowDev) {
        // Échec fermé : sans fournisseur réel, on n'invente pas un code que le
        // joueur ne pourrait jamais recevoir.
        return res.status(503).json({
          success: false,
          error: 'Envoi de SMS indisponible. Réessayez plus tard.',
          code: 'sms_unavailable',
        });
      }

      if (!smsLoginEnabled) {
        return res.status(403).json({
          success: false,
          error: smsBlockedMessage,
          code: 'sms_disabled',
        });
      }

      const { phone, code } = await store.requestLoginCode(req.body?.phone);

      if (realSender) {
        try {
          await realSender.send({ to: phone, message: loginSmsMessage(code) });
        } catch (error) {
          // Le détail technique reste dans les logs serveur : la réponse au
          // joueur ne doit pas révéler la configuration du fournisseur.
          console.error('[sms] envoi impossible :', error.message);
          return res.status(502).json({
            success: false,
            error: 'Le SMS n’a pas pu être envoyé. Réessayez dans un instant.',
            code: 'sms_send_failed',
          });
        }
      }

      // L'espace de gestion reçoit une trace de la demande, jamais le code ni
      // le numéro complet. La notification est visible dans le journal admin.
      try {
        await store.recordAdminAudit({
          actor: 'système',
          action: 'auth.sms_requested',
          targetType: 'auth',
          targetId: `${phone.slice(0, 3)}•••${phone.slice(-2)}`,
          method: 'POST',
          path: '/auth/request-code',
          statusCode: 200,
          details: { phone: `${phone.slice(0, 3)}•••${phone.slice(-2)}`, channel: 'SMS' },
        });
      } catch (error) {
        console.error('[audit] notification SMS impossible :', error.message);
      }

      const response = {
        success: true,
        phone,
        message: realSender
          ? 'Code envoyé par SMS'
          : 'Mode test backend',
      };
      if ((exposeCodes || allowDev) && !realSender) response.devCode = code;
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
      phone: req.user.phone ?? null,
      email: req.user.email ?? null,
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
        phone: req.body?.phone,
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

  // --- Agrégateur de paiements : routes internes ---------------------------
  //
  // Appelées uniquement par le service Python `payments/` avec le jeton
  // PAYMENTS_SERVICE_TOKEN (jamais par le navigateur). Le service y demande
  // la confirmation (dépôt crédité / retrait payé) ou l'annulation d'une
  // transaction ; le backend reste l'unique autorité du portefeuille.

  const paymentsConfigured = () =>
    Boolean(payments) && payments.tokenConfigured !== false;

  const requirePaymentsService = (req, res, next) => {
    if (!paymentsServiceToken) {
      return res.status(503).json({
        success: false,
        error:
          'Intégration paiements désactivée : PAYMENTS_SERVICE_TOKEN non configuré côté backend.',
        code: 'payments_service_disabled',
      });
    }
    const provided = String(req.get('authorization') ?? '');
    const expected = `Bearer ${paymentsServiceToken}`;
    let allowed = false;
    if (provided.length === expected.length) {
      try {
        allowed = crypto.timingSafeEqual(
          Buffer.from(provided),
          Buffer.from(expected),
        );
      } catch {
        allowed = false;
      }
    }
    if (!allowed) {
      return res.status(401).json({
        success: false,
        error: 'Jeton de service paiements invalide ou absent',
        code: 'unauthorized',
      });
    }
    return next();
  };

  const validateInternalPayment = (transaction, body) => {
    const payload = body && typeof body === 'object' ? body : {};
    const declaredKind =
      payload.kind === undefined || payload.kind === null
        ? null
        : String(payload.kind).trim();
    if (declaredKind && declaredKind !== transaction.kind) {
      throw new ApiError(
        'kind_mismatch',
        'Le type de transaction ne correspond pas à l’opération demandée',
        409,
      );
    }
    if (payload.amountGNF !== undefined && payload.amountGNF !== null) {
      const expected = Math.abs(Number(transaction.amountGNF));
      const provided = Number(payload.amountGNF);
      if (!Number.isFinite(provided) || provided !== expected) {
        throw new ApiError(
          'amount_mismatch',
          'Le montant transmis ne correspond pas à la transaction',
          409,
        );
      }
    }
    return payload;
  };

  router.get(
    '/internal/payments/transactions/:id',
    requirePaymentsService,
    async (req, res, next) => {
      try {
        const transaction = await store.getTransaction(req.params.id);
        res.json({
          success: true,
          transaction: serializeInternalTransaction(transaction),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/internal/payments/transactions/:id/confirm',
    requirePaymentsService,
    async (req, res, next) => {
      try {
        const transaction = await store.getTransaction(req.params.id);
        const payload = validateInternalPayment(transaction, req.body);
        res.locals.audit = {
          action: 'transaction.auto_confirm',
          targetType: 'transaction',
          targetId: transaction.id,
          actor: 'Agrégateur de paiements',
          details: {
            intentId: payload.intentId ?? null,
            reference: payload.reference ?? null,
            providerRef: payload.providerRef ?? null,
          },
        };
        if (transaction.status === 'completed') {
          const balanceGNF = await store.getWallet(transaction.userId);
          await recordAudit(req, res, {
            details: {
              ...res.locals.audit.details,
              duplicated: true,
              kind: transaction.kind,
              amountGNF: transaction.amountGNF,
              status: transaction.status,
              newBalanceGNF: balanceGNF,
            },
          });
          return res.json({
            success: true,
            duplicated: true,
            transaction: serializeInternalTransaction(transaction),
            newBalanceGNF: balanceGNF,
          });
        }
        if (transaction.status !== 'pending') {
          throw new ApiError(
            'invalid_state',
            'Cette transaction a déjà été annulée',
            409,
          );
        }
        const result = await store.confirmTransaction(transaction.id);
        const balanceGNF =
          result.balanceGNF ?? (await store.getWallet(transaction.userId));
        await recordAudit(req, res, {
          details: {
            ...res.locals.audit.details,
            duplicated: false,
            kind: result.transaction.kind,
            amountGNF: result.transaction.amountGNF,
            status: result.transaction.status,
            newBalanceGNF: balanceGNF,
          },
        });
        return res.json({
          success: true,
          duplicated: false,
          transaction: serializeInternalTransaction(result.transaction),
          newBalanceGNF: balanceGNF,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/internal/payments/transactions/:id/cancel',
    requirePaymentsService,
    async (req, res, next) => {
      try {
        const transaction = await store.getTransaction(req.params.id);
        const payload = validateInternalPayment(transaction, req.body);
        const reason =
          String(payload.reason ?? '').trim().slice(0, 300) || null;
        res.locals.audit = {
          action: 'transaction.auto_cancel',
          targetType: 'transaction',
          targetId: transaction.id,
          actor: 'Agrégateur de paiements',
          details: {
            intentId: payload.intentId ?? null,
            reference: payload.reference ?? null,
            providerRef: payload.providerRef ?? null,
            reason,
          },
        };
        if (transaction.status === 'cancelled') {
          const balanceGNF = await store.getWallet(transaction.userId);
          await recordAudit(req, res, {
            details: {
              ...res.locals.audit.details,
              duplicated: true,
              kind: transaction.kind,
              amountGNF: transaction.amountGNF,
              status: transaction.status,
              newBalanceGNF: balanceGNF,
            },
          });
          return res.json({
            success: true,
            duplicated: true,
            transaction: serializeInternalTransaction(transaction),
            newBalanceGNF: balanceGNF,
          });
        }
        if (transaction.status !== 'pending') {
          throw new ApiError(
            'invalid_state',
            'Cette transaction a déjà été confirmée',
            409,
          );
        }
        const result = await store.cancelTransaction(transaction.id);
        const balanceGNF =
          result.balanceGNF ?? (await store.getWallet(transaction.userId));
        await recordAudit(req, res, {
          details: {
            ...res.locals.audit.details,
            duplicated: false,
            kind: result.transaction.kind,
            amountGNF: result.transaction.amountGNF,
            status: result.transaction.status,
            newBalanceGNF: balanceGNF,
          },
        });
        return res.json({
          success: true,
          duplicated: false,
          transaction: serializeInternalTransaction(result.transaction),
          newBalanceGNF: balanceGNF,
        });
      } catch (error) {
        next(error);
      }
    },
  );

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

  const walletBalance = async (userId) => {
    try {
      return await store.getWallet(userId);
    } catch {
      return null;
    }
  };

  const refreshWalletTransaction = async (transactionId) => {
    try {
      return await store.getTransaction(transactionId);
    } catch {
      return null;
    }
  };

  /**
   * Réponse d'un dépôt : flux automatique via l'agrégateur quand il est
   * configuré et que la passerelle accepte l'intention ; sinon repli sur les
   * instructions Mobile Money manuelles (code USSD + référence).
   */
  const buildDepositResponse = async (req, transaction, duplicated) => {
    const manualMessage = duplicated
      ? 'Ce dépôt a déjà été enregistré'
      : 'Dépôt enregistré : effectuez le transfert Mobile Money puis indiquez l’identifiant de la transaction';
    const response = {
      success: true,
      status: transaction.status,
      transactionId: transaction.id,
      reference: transaction.reference ?? null,
      newBalanceGNF: await walletBalance(req.user.id),
      duplicated,
      automatic: false,
      paymentStatus: 'manual',
      paymentUrl: null,
      paymentIntentId: null,
      paymentReference: null,
      paymentProvider: null,
      paymentExpiresAt: null,
      paymentInstructions: [],
      paymentError: null,
      payment: depositInstructions({
        operator: transaction.operator,
        amountGNF: transaction.amountGNF,
      }),
      message: manualMessage,
    };
    if (transaction.status !== 'pending' || !paymentsConfigured()) {
      return response;
    }
    let result;
    try {
      result = await payments.createDeposit({
        transactionId: transaction.id,
        userId: req.user.id,
        amountGNF: Math.abs(Number(transaction.amountGNF)),
        currency: 'GNF',
        phoneNumber: transaction.phoneNumber ?? undefined,
        operator: transaction.operator ?? undefined,
      });
    } catch (error) {
      if (!(error instanceof ApiError)) {
        console.error(
          '[payments] initiation dépôt automatique impossible :',
          error?.message ?? error,
        );
      }
      return {
        ...response,
        paymentFallbackReason:
          error instanceof ApiError ? error.code : 'payments_error',
      };
    }
    const intent = result?.intent ?? null;
    if (!intent) {
      return { ...response, paymentFallbackReason: 'invalid_response' };
    }
    if (
      !['pending', 'processing', 'succeeded', 'manual_review'].includes(
        intent.status,
      )
    ) {
      return {
        ...response,
        paymentStatus: intent.status ?? 'failed',
        paymentIntentId: intent.id ?? null,
        paymentReference: intent.reference ?? null,
        paymentError:
          intent.failureMessage ?? 'Le paiement automatique n’a pas pu être initié.',
        paymentFallbackReason: intent.failureCode ?? 'provider_failed',
      };
    }
    const current = (await refreshWalletTransaction(transaction.id)) ?? transaction;
    const balance = await walletBalance(req.user.id);
    const messages = {
      succeeded: 'Dépôt crédité automatiquement sur votre portefeuille',
      processing: 'Paiement en cours de traitement par l’opérateur',
      manual_review:
        intent.failureMessage ?? 'Paiement en cours de vérification manuelle',
      pending: result?.duplicated
        ? 'Ce dépôt est déjà en attente de paiement : ouvrez la page de paiement pour finaliser'
        : 'Dépôt automatique créé : ouvrez la page de paiement pour confirmer le débit Mobile Money',
    };
    return {
      ...response,
      status: current.status,
      newBalanceGNF: balance,
      automatic: true,
      paymentStatus: intent.status,
      paymentUrl: intent.paymentUrl ?? null,
      paymentIntentId: intent.id ?? null,
      paymentReference: intent.reference ?? null,
      paymentProvider: intent.provider ?? null,
      paymentExpiresAt: intent.expiresAt ?? null,
      paymentInstructions: Array.isArray(intent.instructions)
        ? intent.instructions
        : [],
      paymentError: intent.failureMessage ?? null,
      message: messages[intent.status] ?? messages.pending,
    };
  };

  /**
   * Réponse d'un retrait : les fonds sont déjà retenus par createWithdrawal.
   * En automatique, la passerelle verse le montant ou annule (le backend
   * recrédite alors le joueur via la route interne de cancel).
   */
  const buildWithdrawalResponse = async (req, transaction, duplicated) => {
    const response = {
      success: true,
      status: transaction.status,
      transactionId: transaction.id,
      newBalanceGNF: await walletBalance(req.user.id),
      duplicated,
      automatic: false,
      paymentStatus: 'manual',
      paymentIntentId: null,
      paymentReference: null,
      paymentProvider: null,
      paymentInstructions: [],
      paymentError: null,
      message: duplicated
        ? 'Ce retrait a déjà été enregistré'
        : 'Retrait en cours de traitement',
    };
    if (transaction.status !== 'pending' || !paymentsConfigured()) {
      return response;
    }
    let result;
    try {
      result = await payments.createWithdrawal({
        transactionId: transaction.id,
        userId: req.user.id,
        amountGNF: Math.abs(Number(transaction.amountGNF)),
        currency: 'GNF',
        phoneNumber: transaction.phoneNumber ?? undefined,
      });
    } catch (error) {
      if (!(error instanceof ApiError)) {
        console.error(
          '[payments] initiation retrait automatique impossible :',
          error?.message ?? error,
        );
      }
      return {
        ...response,
        paymentFallbackReason:
          error instanceof ApiError ? error.code : 'payments_error',
      };
    }
    const intent = result?.intent ?? null;
    if (!intent) {
      return { ...response, paymentFallbackReason: 'invalid_response' };
    }
    const current = (await refreshWalletTransaction(transaction.id)) ?? transaction;
    const balance = await walletBalance(req.user.id);
    const automatic = ['pending', 'processing', 'succeeded', 'manual_review'].includes(
      intent.status,
    );
    if (!automatic) {
      const refunded = current.status === 'cancelled';
      return {
        ...response,
        status: current.status,
        newBalanceGNF: balance,
        automatic: true,
        paymentStatus: intent.status ?? 'failed',
        paymentIntentId: intent.id ?? null,
        paymentReference: intent.reference ?? null,
        paymentProvider: intent.provider ?? null,
        paymentError: intent.failureMessage ?? 'Retrait refusé par l’opérateur',
        message: refunded
          ? 'Retrait refusé par l’opérateur : le montant a été recrédité sur votre portefeuille'
          : 'Retrait refusé par l’opérateur',
      };
    }
    const messages = {
      succeeded: 'Retrait payé automatiquement par l’opérateur',
      processing:
        'Retrait transmis automatiquement à l’opérateur : traitement en cours',
      pending:
        'Retrait transmis automatiquement à l’opérateur : traitement en cours',
      manual_review:
        intent.failureMessage ?? 'Retrait en cours de vérification manuelle',
    };
    return {
      ...response,
      status: current.status,
      newBalanceGNF: balance,
      automatic: true,
      paymentStatus: intent.status,
      paymentIntentId: intent.id ?? null,
      paymentReference: intent.reference ?? null,
      paymentProvider: intent.provider ?? null,
      paymentInstructions: Array.isArray(intent.instructions)
        ? intent.instructions
        : [],
      paymentError: intent.failureMessage ?? null,
      message: messages[intent.status] ?? messages.processing,
    };
  };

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
      res.json(
        await buildDepositResponse(req, result.transaction, result.duplicated),
      );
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
      res.json(
        await buildWithdrawalResponse(
          req,
          result.transaction,
          result.duplicated,
        ),
      );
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

  router.post('/tournaments/:id/join', requireAuth, requireGame('tournaments'), async (req, res, next) => {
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

  // --- Casino -------------------------------------------------------------

  router.get('/casino/config', (req, res) => {
    res.json({
      success: true,
      ...casino.publicConfig(),
      aviator: aviator ? aviator.config : null,
    });
  });

  router.post('/casino/roulette/bet', requireAuth, requireGame('roulette'), async (req, res, next) => {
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

  router.post('/casino/slots/spin', requireAuth, requireGame('slots'), async (req, res, next) => {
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

  // --- Aviator (crash) ---------------------------------------------------

  router.get('/casino/aviator/state', requireAuth, async (req, res, next) => {
    try {
      if (!aviator) {
        throw new ApiError(
          'aviator_unavailable',
          'Aviator est momentanément indisponible',
          503,
        );
      }
      const snapshot = aviator.snapshot(aviator.now(), req.user.id);
      const balanceGNF = await store.getWallet(req.user.id);
      res.json({ success: true, ...snapshot, balanceGNF });
    } catch (error) {
      next(error);
    }
  });

  // Seule la prise de pari est fermée quand Aviator est désactivé : les
  // joueurs déjà en vol doivent pouvoir encaisser leur gain.
  router.post('/casino/aviator/bet', requireAuth, requireGame('aviator'), async (req, res, next) => {
    try {
      if (!aviator) {
        throw new ApiError(
          'aviator_unavailable',
          'Aviator est momentanément indisponible',
          503,
        );
      }
      const key = idempotencyKeyOf(req);
      const existing = await store.findAviatorBetByKey(req.user.id, key);
      if (existing) {
        return res.json({
          success: true,
          bet: serializeStoredAviatorBet(existing),
          roundId: existing.roundId,
          newBalanceGNF: existing.balanceAfterGNF,
          duplicated: true,
          phase: aviator.phase,
        });
      }

      const autoCashoutCents = toAutoCashoutCents(req.body?.autoCashout);
      let placed;
      try {
        placed = aviator.placeBet({
          userId: req.user.id,
          name: req.user.displayName,
          stakeGNF: req.body?.amountGNF,
          autoCashoutCents,
        });
      } catch (error) {
        // Deux clics simultanés : le second retrouve le pari déjà validé.
        if (error.code === 'bet_exists') {
          const fallback = await store.findAviatorBetByKey(req.user.id, key);
          if (fallback) {
            return res.json({
              success: true,
              bet: serializeStoredAviatorBet(fallback),
              roundId: fallback.roundId,
              newBalanceGNF: fallback.balanceAfterGNF,
              duplicated: true,
              phase: aviator.phase,
            });
          }
        }
        throw error;
      }

      let stored;
      try {
        stored = await store.placeAviatorBet({
          userId: req.user.id,
          roundId: aviator.roundId,
          betId: placed.id,
          amountGNF: placed.stakeGNF,
          autoCashoutCents,
          idempotencyKey: key,
        });
      } catch (error) {
        aviator.removeBet(req.user.id);
        throw error;
      }

      if (stored.duplicated) {
        // Une requête concurrente a déjà enregistré ce pari : on aligne
        // l'identifiant en mémoire sur celui de la base.
        placed.id = stored.bet.id;
      }
      if (!stored.duplicated) {
        announceAviator({ reason: 'bet', userId: req.user.id });
      }
      res.json({
        success: true,
        bet: {
          ...serializeStoredAviatorBet(stored.bet),
          name: placed.name,
        },
        roundId: stored.bet.roundId,
        newBalanceGNF: stored.balanceGNF,
        duplicated: stored.duplicated,
        phase: aviator.phase,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/casino/aviator/cashout', requireAuth, async (req, res, next) => {
    let quote = null;
    try {
      if (!aviator) {
        throw new ApiError(
          'aviator_unavailable',
          'Aviator est momentanément indisponible',
          503,
        );
      }
      quote = aviator.cashOut(req.user.id);
      if (quote.duplicated) {
        return res.json({
          success: true,
          duplicated: true,
          betId: quote.betId,
          multiplier: quote.cashoutCents / 100,
          payoutGNF: quote.payoutGNF,
          newBalanceGNF: await store.getWallet(req.user.id),
          phase: aviator.phase,
        });
      }

      const stored = await store.settleAviatorBet({
        betId: quote.betId,
        cashoutCents: quote.cashoutCents,
        payoutGNF: quote.payoutGNF,
      });
      aviator.confirmCashout(quote.betId);
      if (!stored.duplicated) {
        announceAviator({ reason: 'cashout', userId: req.user.id });
      }
      res.json({
        success: true,
        duplicated: stored.duplicated,
        betId: quote.betId,
        stakeGNF: quote.stakeGNF,
        multiplier: quote.cashoutCents / 100,
        payoutGNF: quote.payoutGNF,
        newBalanceGNF: stored.balanceGNF,
        transaction: stored.transaction
          ? serializeTransaction(stored.transaction)
          : null,
        phase: aviator.phase,
      });
    } catch (error) {
      if (quote && !quote.duplicated) {
        aviator.cancelCashout(quote.betId);
      }
      next(error);
    }
  });

  // --- Paris sportifs football -------------------------------------------

  router.get('/football/config', (req, res) => {
    res.json({ success: true, ...football.publicConfig() });
  });

  router.get('/football/matches', requireGame('football'), async (req, res, next) => {
    try {
      const matches = await store.listFootballMatches({
        status: req.query.status ?? null,
        limit: req.query.limit,
        sport: req.query.sport ?? null,
      });
      res.json({
        success: true,
        matches: matches.map(football.serializeFootballMatch),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/football/matches/:id', requireGame('football'), async (req, res, next) => {
    try {
      const match = await store.getFootballMatch(req.params.id);
      if (!match) {
        throw new ApiError('match_not_found', 'Match inconnu', 404);
      }
      res.json({ success: true, match: football.serializeFootballMatch(match) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/football/bets/mine', requireAuth, async (req, res, next) => {
    try {
      const entries = await store.listFootballBetsByUser(req.user.id, {
        limit: req.query.limit,
      });
      const balanceGNF = await store.getWallet(req.user.id);
      res.json({
        success: true,
        bets: entries.map(({ bet, match, matches }) =>
          football.serializeFootballBet(bet, { match, matchesById: matches }),
        ),
        balanceGNF,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/football/bets', requireAuth, requireGame('football'), async (req, res, next) => {
    try {
      const stored = await store.placeFootballBet({
        userId: req.user.id,
        matchId: req.body?.matchId,
        market: req.body?.market,
        selection: req.body?.selection,
        amountGNF: req.body?.amountGNF,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json({
        success: true,
        bet: football.serializeFootballBet(stored.bet),
        match: football.serializeFootballMatch(stored.match),
        newBalanceGNF: stored.balanceGNF,
        duplicated: stored.duplicated,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/football/combos', requireAuth, requireGame('football'), async (req, res, next) => {
    try {
      const stored = await store.placeFootballCombo({
        userId: req.user.id,
        selections: req.body?.selections,
        amountGNF: req.body?.amountGNF,
        idempotencyKey: idempotencyKeyOf(req),
      });
      res.json({
        success: true,
        bet: football.serializeFootballBet(stored.bet, {
          matchesById: stored.matches,
        }),
        newBalanceGNF: stored.balanceGNF,
        duplicated: stored.duplicated,
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Administration (confirmation des paiements Mobile Money) -----------

  router.post('/admin/transactions/:id/confirm', requireAdmin, auditAdmin('transaction.confirm', 'transaction'), async (req, res, next) => {
    try {
      const result = await store.confirmTransaction(req.params.id);
      await recordAudit(req, res, {
        details: {
          kind: result.transaction.kind,
          amountGNF: result.transaction.amountGNF,
          status: result.transaction.status,
          newBalanceGNF: result.balanceGNF,
        },
      });
      res.json({
        success: true,
        transaction: serializeTransaction(result.transaction),
        newBalanceGNF: result.balanceGNF,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/transactions/:id/cancel', requireAdmin, auditAdmin('transaction.cancel', 'transaction'), async (req, res, next) => {
    try {
      const result = await store.cancelTransaction(req.params.id);
      await recordAudit(req, res, {
        details: {
          kind: result.transaction.kind,
          amountGNF: result.transaction.amountGNF,
          status: result.transaction.status,
          newBalanceGNF: result.balanceGNF,
        },
      });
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

  router.get('/admin/kyc/:id/document', requireAdmin, auditAdmin('kyc.document.view', 'kyc'), async (req, res, next) => {
    try {
      const document = await store.getKycDocument(req.params.id);
      await recordAudit(req, res, {
        details: { mimeType: document.mimeType, bytes: document.data?.length ?? 0 },
      });
      res.set('Content-Type', document.mimeType);
      res.set('Content-Disposition', 'inline; filename="piece-identite"');
      res.set('Cache-Control', 'private, no-store');
      res.send(document.data);
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/kyc/:id/verify', requireAdmin, auditAdmin('kyc.verify', 'kyc'), async (req, res, next) => {
    try {
      const submission = await store.reviewKyc(req.params.id, {
        decision: 'verified',
      });
      await recordAudit(req, res, {
        details: { status: submission.status, userId: submission.userId ?? null },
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

  router.post('/admin/kyc/:id/reject', requireAdmin, auditAdmin('kyc.reject', 'kyc'), async (req, res, next) => {
    try {
      const submission = await store.reviewKyc(req.params.id, {
        decision: 'rejected',
        reason: req.body?.reason,
      });
      await recordAudit(req, res, {
        details: {
          status: submission.status,
          userId: submission.userId ?? null,
          reason: submission.rejectionReason ?? null,
        },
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

  router.post('/admin/players/:id/block', requireAdmin, auditAdmin('player.block', 'player'), async (req, res, next) => {
    try {
      const player = await store.setPlayerBlocked(req.params.id, {
        blocked: true,
        reason: req.body?.reason,
      });
      await recordAudit(req, res, {
        details: { reason: player.blockedReason ?? null, blocked: player.blocked },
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

  router.post('/admin/players/:id/unblock', requireAdmin, auditAdmin('player.unblock', 'player'), async (req, res, next) => {
    try {
      const player = await store.setPlayerBlocked(req.params.id, { blocked: false });
      await recordAudit(req, res, { details: { blocked: false } });
      res.json({
        success: true,
        player: serializePlayer(player),
        message: 'Compte débloqué',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/admin/players/:id/send-login-code',
    requireAdmin,
    auditAdmin('auth.sms_sent', 'auth', {
      targetId: (req) => req.params.id,
    }),
    async (req, res, next) => {
      try {
        const matches = await store.listPlayers({ search: req.params.id, limit: 100 });
        const player = matches.find((candidate) => candidate.id === req.params.id);
        if (!player) {
          return res.status(404).json({
            success: false,
            error: 'Joueur introuvable',
            code: 'user_not_found',
          });
        }
        if (player.blocked) {
          return res.status(403).json({
            success: false,
            error: 'Ce compte est bloqué.',
            code: 'account_blocked',
          });
        }
        const realSender = sms && sms.name !== 'dev' ? sms : null;
        if (!realSender) {
          return res.status(503).json({
            success: false,
            error: 'Envoi de SMS indisponible. Configurez un fournisseur SMS.',
            code: 'sms_unavailable',
          });
        }

        const { phone, code } = await store.requestLoginCode(player.phone);
        try {
          await realSender.send({ to: phone, message: loginSmsMessage(code) });
        } catch (error) {
          console.error('[sms] envoi admin impossible :', error.message);
          return res.status(502).json({
            success: false,
            error: 'Le SMS n’a pas pu être envoyé. Réessayez plus tard.',
            code: 'sms_send_failed',
          });
        }

        await recordAudit(req, res, {
          details: {
            phone: `${phone.slice(0, 3)}•••${phone.slice(-2)}`,
            channel: 'SMS',
            codeExposed: false,
          },
        });
        res.json({
          success: true,
          message: `Code envoyé par SMS à ${phone.slice(0, 3)}•••${phone.slice(-2)}`,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // Fiche complète d'un joueur : identité, KYC, portefeuille, transactions,
  // paris football et historique des parties d'échecs.
  router.get('/admin/players/:id', requireAdmin, async (req, res, next) => {
    try {
      const detail = await store.getPlayerDetail(req.params.id, {
        limit: req.query.limit,
      });
      res.json({
        success: true,
        player: serializePlayer(detail.player),
        kyc: serializeKyc(detail.kyc),
        kycSubmissions: detail.kycSubmissions.map(serializeKyc),
        transactions: detail.transactions.map(serializeAdminTransaction),
        footballBets: detail.footballBets.map(({ bet, match, matches }) =>
          football.serializeFootballBet(bet, { match, matchesById: matches }),
        ),
        footballStats: detail.footballStats,
        games: detail.games.map(serializePlayerGame),
      });
    } catch (error) {
      next(error);
    }
  });

  // Ajustement manuel de solde : crédit ou débit motivé, idempotent, toujours
  // tracé dans le journal comptable (`admin_adjustment`) et dans l'audit.
  router.post(
    '/admin/players/:id/balance',
    requireAdmin,
    auditAdmin('player.balance_adjust', 'player'),
    async (req, res, next) => {
      try {
        const direction = req.body?.direction;
        const result = await store.adjustPlayerBalance({
          userId: req.params.id,
          direction,
          amountGNF: req.body?.amountGNF,
          reason: req.body?.reason,
          idempotencyKey: idempotencyKeyOf(req),
        });
        const player = await store.getPlayer(req.params.id);
        const transaction = serializeAdminTransaction({
          ...result.transaction,
          phone: player.phone,
          displayName: player.displayName,
        });
        await recordAudit(req, res, {
          details: {
            direction: direction === 'debit' ? 'debit' : 'credit',
            amountGNF: Math.abs(result.transaction.amountGNF),
            reason: result.transaction.reference ?? null,
            transactionId: result.transaction.id,
            newBalanceGNF: result.balanceGNF,
            duplicated: result.duplicated,
          },
        });
        res.json({
          success: true,
          transaction,
          newBalanceGNF: result.balanceGNF,
          balanceGNF: result.balanceGNF,
          duplicated: result.duplicated,
          message: result.duplicated
            ? 'Ajustement déjà enregistré'
            : direction === 'debit'
              ? 'Solde débité'
              : 'Solde crédité',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // Déconnecte le joueur partout : son jeton de session devient invalide.
  router.post(
    '/admin/players/:id/revoke-sessions',
    requireAdmin,
    auditAdmin('player.sessions_revoke', 'player'),
    async (req, res, next) => {
      try {
        const result = await store.revokePlayerSessions(req.params.id);
        await recordAudit(req, res, { details: { revoked: result.revoked } });
        res.json({
          success: true,
          revoked: result.revoked,
          message: result.revoked
            ? 'Sessions révoquées : le joueur devra se reconnecter'
            : 'Aucune session active à révoquer',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // --- Administration : tournois -----------------------------------------

  router.post('/admin/tournaments', requireAdmin, auditAdmin('tournament.create', 'tournament'), async (req, res, next) => {
    try {
      const tournament = await store.createTournament(req.body ?? {});
      await recordAudit(req, res, {
        statusCode: 201,
        details: {
          name: tournament.name,
          game: tournament.game,
          entryFeeGNF: tournament.entryFeeGnf,
          prizePoolGNF: tournament.prizePoolGnf,
        },
      });
      res.status(201).json({
        success: true,
        tournament: serializeTournament(tournament),
        message: 'Tournoi créé',
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/admin/tournaments/:id', requireAdmin, auditAdmin('tournament.update', 'tournament'), async (req, res, next) => {
    try {
      const tournament = await store.updateTournament(req.params.id, req.body ?? {});
      await recordAudit(req, res, {
        details: {
          fields: Object.keys(req.body ?? {}),
          status: tournament.status,
        },
      });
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

  router.post('/admin/tournaments/:id/settle', requireAdmin, auditAdmin('tournament.settle', 'tournament'), async (req, res, next) => {
    try {
      const result = await store.settleTournament(req.params.id, {
        winners: Array.isArray(req.body?.winners) ? req.body.winners : [],
      });
      await recordAudit(req, res, {
        details: {
          winners: Array.isArray(req.body?.winners) ? req.body.winners.length : 0,
          totalPaidGNF: result.totalPaidGNF,
          remainingPrizePoolGNF: result.remainingPrizePoolGNF,
        },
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

  router.post('/admin/tournaments/:id/cancel', requireAdmin, auditAdmin('tournament.cancel', 'tournament'), async (req, res, next) => {
    try {
      const result = await store.cancelTournament(req.params.id);
      await recordAudit(req, res, {
        details: {
          refunds: Array.isArray(result.refunds) ? result.refunds.length : 0,
          refundedGNF: result.refundedGNF,
        },
      });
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

  // --- Administration : paris sportifs football ---------------------------

  router.get('/admin/football/matches', requireAdmin, async (req, res, next) => {
    try {
      const matches = await store.listFootballMatches({
        status: req.query.status ?? 'all',
        limit: req.query.limit,
        sport: req.query.sport ?? null,
      });
      res.json({
        success: true,
        matches: matches.map(football.serializeFootballMatch),
      });
    } catch (error) {
      next(error);
    }
  });

  // Import idempotent d'un match par le service IA (source externe) : créé
  // s'il est inconnu, mis à jour tant qu'il est ouvert, jamais rouvert une
  // fois réglé ou annulé. `startsAt` peut être passé pour un match en direct.
  router.post(
    '/admin/football/matches/import',
    requireAdmin,
    auditAdmin('football.match.import', 'football_match'),
    async (req, res, next) => {
      try {
        const result = await store.importFootballMatch(req.body ?? {});
        if (res.locals.audit) res.locals.audit.targetId = result.match.id;
        await recordAudit(req, res, {
          statusCode: result.created ? 201 : 200,
          details: {
            source: result.match.source,
            externalId: result.match.externalId,
            sport: result.match.sport,
            created: result.created,
            homeTeam: result.match.homeTeam,
            awayTeam: result.match.awayTeam,
            status: result.match.status,
            startsAt: iso(result.match.startsAt),
            aiManaged: Boolean(result.match.aiManaged),
            live: result.match.live
              ? {
                  homeGoals: result.match.live.homeGoals,
                  awayGoals: result.match.live.awayGoals,
                  minute: result.match.live.minute,
                }
              : null,
          },
        });
        res.status(result.created ? 201 : 200).json({
          success: true,
          match: football.serializeFootballMatch(result.match),
          created: result.created,
          message: result.created ? 'Match importé' : 'Match importé (mis à jour)',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/football/matches',
    requireAdmin,
    auditAdmin('football.match.create', 'football_match'),
    async (req, res, next) => {
      try {
        const match = await store.createFootballMatch(req.body ?? {});
        if (res.locals.audit) res.locals.audit.targetId = match.id;
        await recordAudit(req, res, {
          statusCode: 201,
          details: {
            sport: match.sport,
            homeTeam: match.homeTeam,
            awayTeam: match.awayTeam,
            startsAt: iso(match.startsAt),
            markets: {
              matchResult: match.markets.matchResult,
              doubleChance: match.markets.doubleChance,
              totals: match.markets.totals,
              handicap: match.markets.handicap,
              drawNoBet: match.markets.drawNoBet,
            },
          },
        });
        res.status(201).json({
          success: true,
          match: football.serializeFootballMatch(match),
          message: 'Match créé',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    '/admin/football/matches/:id',
    requireAdmin,
    auditAdmin('football.match.update', 'football_match'),
    async (req, res, next) => {
      try {
        const match = await store.updateFootballMatch(
          req.params.id,
          req.body ?? {},
        );
        await recordAudit(req, res, {
          details: {
            fields: Object.keys(req.body ?? {}),
            status: match.status,
          },
        });
        res.json({
          success: true,
          match: football.serializeFootballMatch(match),
          message: 'Match mis à jour',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/admin/football/matches/:id/bets',
    requireAdmin,
    async (req, res, next) => {
      try {
        const match = await store.getFootballMatch(req.params.id);
        if (!match) {
          throw new ApiError('match_not_found', 'Match inconnu', 404);
        }
        const entries = await store.listFootballBetsByMatch(req.params.id, {
          limit: req.query.limit,
        });
        res.json({
          success: true,
          match: football.serializeFootballMatch(match),
          bets: entries.map(({ bet, displayName, match, matches }) => ({
            ...football.serializeFootballBet(bet, {
              match,
              matchesById: matches,
            }),
            displayName: displayName ?? null,
          })),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/football/matches/:id/close',
    requireAdmin,
    auditAdmin('football.match.close', 'football_match'),
    async (req, res, next) => {
      try {
        const result = await store.closeFootballMatch(req.params.id);
        await recordAudit(req, res, {
          details: {
            status: result.match.status,
            duplicated: result.duplicated,
          },
        });
        res.json({
          success: true,
          match: football.serializeFootballMatch(result.match),
          duplicated: result.duplicated,
          message: result.duplicated
            ? 'Match déjà clôturé'
            : 'Match clôturé : paris fermés',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/football/matches/:id/settle',
    requireAdmin,
    auditAdmin('football.match.settle', 'football_match'),
    async (req, res, next) => {
      try {
        const result = await store.settleFootballMatch(req.params.id, {
          homeGoals: req.body?.homeGoals,
          awayGoals: req.body?.awayGoals,
        });
        await recordAudit(req, res, {
          details: {
            score: result.match.score,
            settledBets: result.settledBets,
            wonBets: result.wonBets,
            lostBets: result.lostBets,
            refundedBets: result.refundedBets ?? 0,
            refundedGNF: result.refundedGNF ?? 0,
            voidedComboLegs: result.voidedComboLegs ?? 0,
            totalPaidGNF: result.totalPayoutGNF,
            duplicated: result.duplicated,
          },
        });
        res.json({
          success: true,
          match: football.serializeFootballMatch(result.match),
          settledBets: result.settledBets,
          wonBets: result.wonBets,
          lostBets: result.lostBets,
          refundedBets: result.refundedBets ?? 0,
          refundedGNF: result.refundedGNF ?? 0,
          voidedComboLegs: result.voidedComboLegs ?? 0,
          totalPaidGNF: result.totalPayoutGNF,
          duplicated: result.duplicated,
          message: result.duplicated
            ? 'Match déjà réglé avec ce score'
            : 'Match réglé et gains crédités',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/football/matches/:id/cancel',
    requireAdmin,
    auditAdmin('football.match.cancel', 'football_match'),
    async (req, res, next) => {
      try {
        const result = await store.cancelFootballMatch(req.params.id, {
          reason: req.body?.reason ?? null,
        });
        await recordAudit(req, res, {
          details: {
            refundedBets: result.refundedBets,
            refundedGNF: result.refundedGNF,
            voidedComboLegs: result.voidedComboLegs ?? 0,
            duplicated: result.duplicated,
            reason: result.match.cancelReason ?? null,
          },
        });
        res.json({
          success: true,
          match: football.serializeFootballMatch(result.match),
          refundedBets: result.refundedBets,
          refundedGNF: result.refundedGNF,
          voidedComboLegs: result.voidedComboLegs ?? 0,
          duplicated: result.duplicated,
          message: result.duplicated
            ? 'Match déjà annulé'
            : 'Match annulé et mises remboursées',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // Score en direct poussé par le service IA : ferme les paris et expose le
  // score courant au joueur sans toucher aux soldes ni aux paris en attente.
  router.post(
    '/admin/football/matches/:id/live',
    requireAdmin,
    auditAdmin('football.match.live', 'football_match'),
    async (req, res, next) => {
      try {
        const result = await store.setFootballMatchLive(
          req.params.id,
          req.body ?? {},
        );
        await recordAudit(req, res, {
          details: {
            status: result.match.status,
            live: result.match.live
              ? {
                  homeGoals: result.match.live.homeGoals,
                  awayGoals: result.match.live.awayGoals,
                  minute: result.match.live.minute,
                  period: result.match.live.period,
                }
              : null,
          },
        });
        res.json({
          success: true,
          match: football.serializeFootballMatch(result.match),
          message: 'Score en direct mis à jour',
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // --- Administration : IA autonome (service Python séparé) ---------------
  //
  // Les routes /api/admin/ai/... relaient vers le service Python
  // (AI_SERVICE_URL) avec le jeton de service. Le jeton administrateur de
  // Gestion WinnerLife reste le seul exposé au navigateur ; chaque action de
  // contrôle (pause, reprise, scan, réglages) est inscrite au journal d'audit.

  const aiDisabled = (res) =>
    res.status(503).json({
      success: false,
      error:
        'Service IA autonome non configuré (AI_SERVICE_URL absent côté backend).',
      code: 'ai_disabled',
    });

  router.get('/admin/ai/status', requireAdmin, async (req, res, next) => {
    if (!ai) return aiDisabled(res);
    try {
      res.json(await ai.status());
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/ai/actions', requireAdmin, async (req, res, next) => {
    if (!ai) return aiDisabled(res);
    try {
      res.json(
        await ai.actions({
          limit: req.query.limit,
          action: req.query.action,
          success: req.query.success,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/ai/events', requireAdmin, async (req, res, next) => {
    if (!ai) return aiDisabled(res);
    try {
      res.json(await ai.events({ limit: req.query.limit }));
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/ai/config', requireAdmin, async (req, res, next) => {
    if (!ai) return aiDisabled(res);
    try {
      res.json(await ai.getConfig());
    } catch (error) {
      next(error);
    }
  });

  router.patch(
    '/admin/ai/config',
    requireAdmin,
    auditAdmin('ai.config.update', 'ai_service', {
      targetId: () => 'autonomous',
    }),
    async (req, res, next) => {
      if (!ai) return aiDisabled(res);
      try {
        const result = await ai.updateConfig(req.body ?? {});
        await recordAudit(req, res, {
          details: {
            fields: Object.keys(req.body ?? {}),
            config: result.config ?? result,
          },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/ai/pause',
    requireAdmin,
    auditAdmin('ai.pause', 'ai_service', {
      targetId: () => 'autonomous',
    }),
    async (req, res, next) => {
      if (!ai) return aiDisabled(res);
      try {
        const result = await ai.pause();
        await recordAudit(req, res, {
          details: { paused: result.paused ?? true },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/ai/resume',
    requireAdmin,
    auditAdmin('ai.resume', 'ai_service', {
      targetId: () => 'autonomous',
    }),
    async (req, res, next) => {
      if (!ai) return aiDisabled(res);
      try {
        const result = await ai.resume();
        await recordAudit(req, res, {
          details: { paused: result.paused ?? false },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/ai/run',
    requireAdmin,
    auditAdmin('ai.run', 'ai_service', {
      targetId: () => 'autonomous',
    }),
    async (req, res, next) => {
      if (!ai) return aiDisabled(res);
      try {
        const result = await ai.run();
        await recordAudit(req, res, {
          details: { started: Boolean(result.started) },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  // --- Administration : agrégateur de paiements (service Python) ----------
  //
  // Les routes /api/admin/payments/... relaient vers le service Python
  // (PAYMENTS_SERVICE_URL) avec le jeton PAYMENTS_SERVICE_TOKEN. Le jeton
  // administrateur de Gestion reste le seul exposé au navigateur ; chaque
  // action (rapprochement, renvoi de rappel, simulation sandbox) est inscrite
  // au journal d'audit.

  const paymentsDisabled = (res) =>
    res.status(503).json({
      success: false,
      error:
        payments && payments.tokenConfigured === false
          ? 'Service d’agrégation de paiements non configuré : PAYMENTS_SERVICE_TOKEN manquant côté backend.'
          : 'Service d’agrégation de paiements non configuré (PAYMENTS_SERVICE_URL absent côté backend).',
      code: 'payments_disabled',
    });

  const requirePayments = (req, res, next) => {
    if (!paymentsConfigured()) return paymentsDisabled(res);
    return next();
  };

  router.get('/admin/payments/status', requireAdmin, requirePayments, async (req, res, next) => {
    try {
      res.json(await payments.status());
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/payments/intents', requireAdmin, requirePayments, async (req, res, next) => {
    try {
      res.json(
        await payments.listIntents({
          kind: req.query.kind || null,
          status: req.query.status || null,
          callbackStatus: req.query.callbackStatus || null,
          limit: req.query.limit || null,
          offset: req.query.offset || null,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/payments/intents/:id', requireAdmin, requirePayments, async (req, res, next) => {
    try {
      res.json(await payments.getIntent(req.params.id));
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/payments/reconciliation', requireAdmin, requirePayments, async (req, res, next) => {
    try {
      res.json(await payments.reconciliationRuns({ limit: req.query.limit || null }));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/admin/payments/reconcile',
    requireAdmin,
    requirePayments,
    auditAdmin('payments.reconcile.run', 'payments_service', {
      targetId: () => 'all',
    }),
    async (req, res, next) => {
      try {
        const result = await payments.reconcileAll();
        const run = result?.run ?? {};
        await recordAudit(req, res, {
          details: {
            runId: run.id ?? null,
            checked: Number(run.checked) || 0,
            updated: Number(run.updated) || 0,
            manualReview: Number(run.manualReview) || 0,
            errors: Number(run.errors) || 0,
          },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/payments/intents/:id/reconcile',
    requireAdmin,
    requirePayments,
    auditAdmin('payments.intent.reconcile', 'payment_intent'),
    async (req, res, next) => {
      try {
        const result = await payments.reconcileIntent(req.params.id);
        const intent = result?.intent ?? null;
        await recordAudit(req, res, {
          details: {
            reference: intent?.reference ?? null,
            transactionId: intent?.transactionId ?? null,
            status: intent?.status ?? null,
            callbackStatus: intent?.callbackStatus ?? null,
          },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/payments/intents/:id/callback',
    requireAdmin,
    requirePayments,
    auditAdmin('payments.callback.resend', 'payment_intent'),
    async (req, res, next) => {
      try {
        const result = await payments.resendCallback(req.params.id);
        const intent = result?.intent ?? null;
        await recordAudit(req, res, {
          details: {
            reference: intent?.reference ?? null,
            status: intent?.status ?? null,
            callbackStatus: intent?.callbackStatus ?? null,
            callbackAttempts: Number(intent?.callbackAttempts) || 0,
            callbackLastError: intent?.callbackLastError ?? null,
          },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/admin/payments/intents/:id/simulate',
    requireAdmin,
    requirePayments,
    auditAdmin('payments.intent.simulate', 'payment_intent'),
    async (req, res, next) => {
      try {
        const outcome = String(req.body?.outcome ?? '').trim().toLowerCase();
        const result = await payments.simulateIntent(req.params.id, outcome);
        await recordAudit(req, res, {
          details: {
            outcome,
            result: result?.result ?? null,
            reference: result?.intent?.reference ?? null,
            status: result?.intent?.status ?? null,
          },
        });
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  // --- Administration : réglages globaux de l'application joueur ----------

  router.get('/admin/settings', requireAdmin, async (req, res, next) => {
    try {
      const config = await store.getAppConfig();
      res.json({ success: true, settings: serializeAppConfig(config) });
    } catch (error) {
      next(error);
    }
  });

  const updateSettingsHandler = async (req, res, next) => {
    try {
      const before = await store.getAppConfig();
      const config = await store.updateAppConfig(req.body ?? {}, {
        updatedBy: adminActor(req),
      });
      const disabledGames = Object.entries(config.games)
        .filter(([, enabled]) => enabled === false)
        .map(([key]) => key);
      await recordAudit(req, res, {
        details: {
          fields: Object.keys(req.body ?? {}),
          maintenanceEnabled: config.maintenanceEnabled,
          previousMaintenanceEnabled: Boolean(before.maintenanceEnabled),
          disabledGames,
          announcementLength: (config.announcement ?? '').length,
        },
      });
      res.json({
        success: true,
        settings: serializeAppConfig(config),
        message: config.maintenanceEnabled
          ? 'Réglages enregistrés : maintenance activée'
          : 'Réglages enregistrés',
      });
    } catch (error) {
      next(error);
    }
  };

  router.put(
    '/admin/settings',
    requireAdmin,
    auditAdmin('settings.update', 'settings', {
      targetId: () => 'default',
    }),
    updateSettingsHandler,
  );
  router.patch(
    '/admin/settings',
    requireAdmin,
    auditAdmin('settings.update', 'settings', {
      targetId: () => 'default',
    }),
    updateSettingsHandler,
  );

  // --- Administration : journal d'audit -----------------------------------

  router.get('/admin/audit', requireAdmin, auditAdmin('audit.view', 'audit'), async (req, res, next) => {
    try {
      const entries = await store.listAdminAudit({
        action: req.query.action || null,
        targetType: req.query.targetType || null,
        targetId: req.query.targetId || null,
        limit: req.query.limit,
        before: req.query.before || null,
      });
      await recordAudit(req, res, {
        details: {
          action: req.query.action || null,
          targetType: req.query.targetType || null,
          targetId: req.query.targetId || null,
          count: entries.length,
        },
      });
      res.json({ success: true, entries: entries.map(serializeAuditEntry) });
    } catch (error) {
      next(error);
    }
  });

  // --- Erreurs ------------------------------------------------------------

  // eslint-disable-next-line no-unused-vars
  router.use(async (error, req, res, next) => {
    if (error?.type === 'entity.parse.failed') {
      await recordAudit(req, res, {
        statusCode: 400,
        details: { error: { code: 'invalid_json', message: 'Corps JSON invalide' } },
      });
      return res.status(400).json({
        success: false,
        error: 'Corps de requête JSON invalide',
        code: 'invalid_json',
      });
    }
    if (error instanceof ApiError) {
      await recordAudit(req, res, {
        statusCode: error.httpStatus,
        details: { error: { code: error.code, message: error.message } },
      });
      return res.status(error.httpStatus).json({
        success: false,
        error: error.message,
        code: error.code,
      });
    }
    await recordAudit(req, res, {
      statusCode: 500,
      details: { error: { code: 'internal_error', message: 'Erreur interne' } },
    });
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
