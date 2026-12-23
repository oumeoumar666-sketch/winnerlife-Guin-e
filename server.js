'use strict';

// Point d'entrée du backend WinnerLife.
//
//   npm start                     → stockage en mémoire (développement)
//   DATABASE_URL=postgres://… npm start → PostgreSQL (Render, Supabase, VPS)
//
// Les routes sont montées deux fois : sous /api (chemin officiel) et à la
// racine, pour que les anciennes versions de l'application qui appellent
// /wallet/... continuent de recevoir une vraie réponse au lieu d'un 404.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');

const { createStore } = require('./src/store');
const { createApi } = require('./src/api');
const { createCors } = require('./src/cors');
const { createRateLimiter } = require('./src/rate_limit');
const { createSmsSenderFromEnv } = require('./src/sms');
const { createEmailSenderFromEnv } = require('./src/email');
const { createFirebaseFromEnv } = require('./src/firebase_auth');
const { AviatorEngine, createAviatorRunner } = require('./src/aviator');
const { createAviatorRealtime } = require('./src/aviator_realtime');
const { GameManager } = require('./src/games');
const { createGamesApi } = require('./src/games_api');
const { attachRealtime } = require('./src/realtime');
const { createAiProxy } = require('./src/ai_proxy');
const { createPaymentsProxy } = require('./src/payments_proxy');

// Délai de grâce après une coupure : une perte de réseau de quelques secondes
// ne doit pas coûter la partie. Au-delà, le joueur est déclaré forfait.
const DISCONNECT_GRACE_MS = Number(process.env.DISCONNECT_GRACE_MS || 30_000);

/**
 * Construit l'application sans l'écouter (utilisable dans les tests).
 */
async function buildServer(options = {}) {
  const {
    databaseUrl = process.env.DATABASE_URL ?? null,
    pool = null,
    seed = true,
    sms = undefined,
    email = undefined,
    smsLoginEnabled = undefined,
    exposeCodes = false,
    adminToken = process.env.ADMIN_TOKEN ?? null,
    migrateSchema = true,
    requireKyc =
      process.env.KYC_REQUIRED === '1' ||
      (process.env.KYC_REQUIRED !== '0' && process.env.NODE_ENV === 'production'),
    aviator: aviatorOptions = {},
    firebase = undefined,
    firebasePublicConfig = undefined,
    // Proxy vers le service Python d'agrégation de paiements (payments/).
    // `undefined` = construit depuis PAYMENTS_SERVICE_URL ; `null` = désactivé.
    payments = undefined,
    // Jeton protégeant les routes internes appelées par l'agrégateur.
    paymentsServiceToken = process.env.PAYMENTS_SERVICE_TOKEN ?? null,
    // Origines autorisées pour le web (voir src/cors.js). « * » par défaut.
    corsOrigins = process.env.CORS_ORIGINS ?? '*',
    // Limitation de débit des routes /api. `false` la désactive, un objet
    // `{ windowMs, max }` la configure (tests et déploiements dédiés).
    rateLimit = undefined,
    // Build Flutter web servi à la racine s'il existe (backend/public).
    webAppDir = process.env.WEB_APP_DIR ?? path.join(__dirname, 'public'),
  } = options;

  // Le code ne revient jamais à l'application joueur.
  const smsSender = sms === undefined ? createSmsSenderFromEnv() : sms;
  const emailSender =
    email === undefined ? createEmailSenderFromEnv() : email;
  // Firebase Authentication est facultatif. Tant que FIREBASE_PROJECT_ID
  // n'est pas renseigné, le vérificateur est désactivé et l'OTP local reste
  // le seul chemin de connexion.
  const firebaseEnv =
    firebase === undefined ? createFirebaseFromEnv() : null;
  const firebaseVerifier = firebase === undefined ? firebaseEnv.verifier : firebase;
  const firebaseConfig =
    firebasePublicConfig === undefined
      ? firebaseEnv?.publicConfig ?? null
      : firebasePublicConfig;
  // La connexion SMS est bloquée par défaut en production (coût Orange).
  // Elle reste activable par SMS_LOGIN_ENABLED=1 pour les tests ou un retour
  // temporaire. En développement, elle reste disponible sauf SMS_LOGIN_ENABLED=0.
  const allowSmsLogin =
    smsLoginEnabled !== undefined
      ? Boolean(smsLoginEnabled)
      : process.env.SMS_LOGIN_ENABLED === '1' ||
        (process.env.NODE_ENV !== 'production' &&
          process.env.SMS_LOGIN_ENABLED !== '0');
  // Réservé aux tests du backend ; le serveur lancé normalement ne l'active pas.
  const testCodeExposure =
    process.env.NODE_ENV !== 'production' && exposeCodes === true;

  const { store, kind } = await createStore({
    databaseUrl,
    pool,
    seed,
    migrateSchema,
    requireKyc,
  });

  const app = express();
  // CORS d'abord : les en-têtes Access-Control-* doivent être posés avant les
  // routes (y compris les réponses d'erreur) et les préflights OPTIONS
  // reçoivent une réponse immédiate.
  const cors = createCors(corsOrigins);
  app.use(cors.middleware);
  // Limitation de débit des appels API. Elle est posée avant les parseurs
  // JSON pour qu'un corps volumineux ne soit jamais analysé au-delà du quota.
  // Les fichiers du build web (assets, CanvasKit) ne sont pas comptés.
  const apiRateLimit =
    rateLimit === false ? null : createRateLimiter(rateLimit ?? {});
  if (apiRateLimit) app.use('/api', apiRateLimit);
  // Les pièces KYC peuvent être des photos volumineuses : limite dédiée,
  // appliquée avant le parseur JSON global (32 Ko) qui les rejetterait.
  app.use(['/api/kyc', '/kyc'], express.json({ limit: '6mb' }));
  app.use(express.json({ limit: '32kb' }));

  // Aviator tourne en continu : une manche d'attente, un vol, un crash, puis
  // la manche suivante. Le moteur ne touche jamais au portefeuille lui-même.
  const aviatorEngine = new AviatorEngine({ ...aviatorOptions });
  // Créé dès que Socket.IO est disponible ; le runner et l'API le préviennent
  // sans jamais dépendre de lui (le jeu continue si la diffusion échoue).
  let aviatorRealtime = null;
  const aviatorRunner = createAviatorRunner({
    engine: aviatorEngine,
    store,
    onEvents: (events) => {
      const reason = events.crashed
        ? 'crash'
        : events.newRound
          ? 'new_round'
          : events.startedFlight
            ? 'flight'
            : 'auto_cashout';
      aviatorRealtime?.publish({ reason });
    },
  });

  // Service Python d'IA autonome (dossier ai/) : facultatif. Sans
  // AI_SERVICE_URL, les routes /api/admin/ai/... répondent 503 ai_disabled et
  // le reste de l'application fonctionne normalement.
  const aiProxy = createAiProxy({
    baseUrl: process.env.AI_SERVICE_URL,
    token: process.env.AI_SERVICE_TOKEN ?? null,
  });

  // Service Python d'agrégation de paiements (dossier payments/) : facultatif.
  // Sans PAYMENTS_SERVICE_URL (ou sans PAYMENTS_SERVICE_TOKEN), le flux
  // Mobile Money manuel reste le seul chemin et /api/admin/payments répond 503.
  const paymentsProxy =
    payments !== undefined
      ? payments
      : createPaymentsProxy({
          baseUrl: process.env.PAYMENTS_SERVICE_URL,
          token: process.env.PAYMENTS_SERVICE_TOKEN ?? null,
        });

  const api = createApi({
    store,
    adminToken,
    sms: smsSender,
    email: emailSender,
    smsLoginEnabled: allowSmsLogin,
    exposeCodes: testCodeExposure,
    devCodes: testCodeExposure,
    aviator: aviatorEngine,
    notifyAviator: (payload) => aviatorRealtime?.publish(payload),
    firebase: firebaseVerifier,
    firebasePublicConfig: firebaseConfig,
    ai: aiProxy,
    payments: paymentsProxy,
    paymentsServiceToken,
  });
  app.use('/api', api);
  app.use('/', api);

  // Derrière Render, Caddy ou un autre proxy de confiance, req.ip doit être
  // l'adresse réelle du client pour le journal d'audit.
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

  // Les parties sont arbitrées par le serveur : le client propose un chemin
  // de coup, le serveur décide s'il est légal et qui a gagné.
  const games = new GameManager({
    perMoveMs: Number(process.env.MOVE_TIME_MS || 60_000),
    persist: (state) => store.recordGame(state),
  });

  // Reprise après redémarrage : les parties non terminées sont rechargées
  // depuis la base avec une horloge neuve. Sans cela, un redéploiement Render
  // effacerait toutes les parties en cours.
  try {
    const active = await store.listActiveGames();
    let restored = 0;
    for (const saved of active) {
      if (games.restore(saved)) restored += 1;
    }
    if (restored > 0) {
      console.log(`[games] ${restored} partie(s) reprise(s) après redémarrage.`);
    }
  } catch (error) {
    // La reprise ne doit jamais empêcher le serveur de démarrer.
    console.error('[games] reprise impossible :', error);
  }

  // Le jeu d'échecs peut être fermé depuis Gestion WinnerLife : on refuse
  // alors toute lecture/écriture de partie. La maintenance globale est déjà
  // appliquée en amont par le routeur de l'API (voir src/api.js).
  app.use(['/api/games', '/games'], async (req, res, next) => {
    try {
      const config = await store.getAppConfig();
      if (config.games && config.games.chess === false) {
        return res.status(403).json({
          success: false,
          error: 'Échecs est temporairement désactivé.',
          code: 'game_disabled',
          game: 'chess',
        });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  });

  const gamesApi = createGamesApi({ games, store });
  app.use('/api', gamesApi);
  app.use('/', gamesApi);

  // Application web Flutter : si le dossier contient index.html, il est servi
  // à la racine. Le web et l'API partagent alors la même origine (pas de CORS
  // à configurer). Sans dossier, le comportement reste inchangé : l'API seule.
  const webRoot =
    webAppDir && fs.existsSync(path.join(webAppDir, 'index.html'))
      ? webAppDir
      : null;
  if (webRoot) {
    // Les fichiers qui changent à chaque déploiement ne doivent pas rester en
    // cache ; les assets versionnés peuvent l'être librement.
    const noCache = new Set([
      'index.html',
      'flutter_bootstrap.js',
      'flutter_service_worker.js',
      'manifest.json',
      'version.json',
    ]);
    app.use(
      express.static(webRoot, {
        index: 'index.html',
        setHeaders(res, filePath) {
          if (noCache.has(path.basename(filePath))) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    // Repli des adresses propres (/settings, /games/...) : seules les
    // navigations de page (Accept: text/html) reçoivent index.html. Une route
    // d'API inconnue reste un 404 JSON, jamais une page HTML.
    app.get(/^\/(?!api(?:\/|$)).*/, (req, res, next) => {
      const accept = String(req.headers.accept || '');
      if (!accept.includes('text/html')) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webRoot, 'index.html'));
    });
  }

  app.use((req, res) => {
    res.status(404).json({ success: false, error: 'Route inconnue', code: 'not_found' });
  });

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: {
      origin: cors.socketOrigin,
      methods: ['GET', 'POST'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
    },
    // Les navigateurs n'imposent pas le CORS aux WebSockets : on vérifie
    // aussi Origin à la poignée de main quand CORS_ORIGINS est restreint.
    allowRequest: cors.allowRequest,
  });

  // Chaque action de jeu exige un joueur authentifié. Le jeton est vérifié à
  // la connexion ; l'identifiant envoyé par le client n'est jamais cru.
  const realtime = attachRealtime({
    io,
    games,
    store,
    disconnectGraceMs: DISCONNECT_GRACE_MS,
  });

  // Abonnement Aviator : salle commune, état personnalisé (pari et solde).
  aviatorRealtime = createAviatorRealtime({
    io,
    engine: aviatorEngine,
    store,
  });

  // Démarre Aviator une fois les routes et la diffusion montées : les
  // premières écritures en base ont lieu immédiatement, sans attendre la
  // première connexion, et chaque transition est déjà diffusée.
  await aviatorRunner.boot();
  aviatorRunner.start();

  server.on('close', () => {
    aviatorRunner.dispose();
    aviatorRealtime?.dispose();
    realtime.dispose();
    games.dispose();
    apiRateLimit?.dispose();
  });

  return {
    app,
    server,
    io,
    store,
    games,
    aviator: aviatorEngine,
    aviatorRunner,
    aviatorRealtime,
    kind,
    sms: smsSender,
    email: emailSender,
    smsLoginEnabled: allowSmsLogin,
    firebase: firebaseVerifier,
    payments: paymentsProxy,
    cors,
    rateLimit: apiRateLimit,
    webRoot,
  };
}

async function start() {
  // Le serveur lancé normalement n'expose jamais un code OTP au client.
  // L'option exposeCodes reste disponible uniquement pour les tests isolés.
  const built = await buildServer();
  const port = Number(process.env.PORT || 3000);

  if (built.kind === 'memory') {
    console.warn(
      '[DB] Aucune DATABASE_URL : stockage EN MÉMOIRE. ' +
        'Tout est perdu au redémarrage — à ne jamais utiliser pour un tournoi réel.',
    );
  } else {
    console.log('[DB] PostgreSQL connecté, schéma appliqué.');
  }

  if (built.sms) {
    console.log(`[SMS] fournisseur configuré : ${built.sms.name}`);
  } else {
    console.warn(
      '[SMS] aucun fournisseur configuré : /api/auth/request-code répondra ' +
        '503 en production (aucun code ne sera exposé).',
    );
  }

  if (built.email) {
    console.log(`[EMAIL] fournisseur configuré : ${built.email.name}`);
  } else {
    console.warn(
      '[EMAIL] aucun fournisseur configuré : /api/auth/request-email-code ' +
        'répondra 503 (configurez EMAIL_PROVIDER, par exemple brevo).',
    );
  }

  if (built.firebase?.enabled) {
    console.log(
      `[FIREBASE] connexion e-mail + mot de passe active (projet ${built.firebase.projectId}).`,
    );
  } else {
    console.log(
      '[FIREBASE] désactivé : connexion par code e-mail OTP. ' +
        'Renseignez FIREBASE_PROJECT_ID pour activer Firebase Authentication.',
    );
  }

  if (!built.smsLoginEnabled) {
    console.log('[SMS] connexion par SMS désactivée (connexion par e-mail active).');
  }

  await new Promise((resolve) => built.server.listen(port, resolve));
  console.log(`WinnerLife backend à l'écoute sur le port ${port} (${built.kind})`);
  if (built.webRoot) {
    console.log(`[WEB] application web servie à la racine depuis ${built.webRoot}`);
  } else {
    console.log(
      '[WEB] aucun build web dans backend/public : API seule. ' +
        'Lancer build-web.bat pour servir aussi le site.',
    );
  }
  return built;
}

if (require.main === module) {
  start().catch((error) => {
    console.error('Démarrage impossible :', error);
    process.exitCode = 1;
  });
}

module.exports = { buildServer, start };
