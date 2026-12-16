'use strict';

// Point d'entrée du backend WinnerLife.
//
//   npm start                     → stockage en mémoire (développement)
//   DATABASE_URL=postgres://… npm start → PostgreSQL (Render, Supabase, VPS)
//
// Les routes sont montées deux fois : sous /api (chemin officiel) et à la
// racine, pour que les anciennes versions de l'application qui appellent
// /wallet/... continuent de recevoir une vraie réponse au lieu d'un 404.

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');

const { createStore } = require('./src/store');
const { createApi } = require('./src/api');
const { createSmsSenderFromEnv } = require('./src/sms');
const { createEmailSenderFromEnv } = require('./src/email');
const { createFirebaseFromEnv } = require('./src/firebase_auth');
const { AviatorEngine, createAviatorRunner } = require('./src/aviator');
const { GameManager } = require('./src/games');
const { createGamesApi } = require('./src/games_api');
const { attachRealtime } = require('./src/realtime');
const {
  createRacingManager,
  racingRoom,
} = require('./src/racing');
const { createRacingApi } = require('./src/racing_api');
const { attachRacingRealtime } = require('./src/racing_realtime');
const { attachFootballRealtime } = require('./src/football_realtime');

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
  // Les pièces KYC peuvent être des photos volumineuses : limite dédiée,
  // appliquée avant le parseur JSON global (32 Ko) qui les rejetterait.
  app.use(['/api/kyc', '/kyc'], express.json({ limit: '6mb' }));
  app.use(express.json({ limit: '32kb' }));

  // Aviator tourne en continu : une manche d'attente, un vol, un crash, puis
  // la manche suivante. Le moteur ne touche jamais au portefeuille lui-même.
  const aviatorEngine = new AviatorEngine({ ...aviatorOptions });
  const aviatorRunner = createAviatorRunner({
    engine: aviatorEngine,
    store,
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
    firebase: firebaseVerifier,
    firebasePublicConfig: firebaseConfig,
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

  const gamesApi = createGamesApi({ games, store });
  app.use('/api', gamesApi);
  app.use('/', gamesApi);

  // Compétitions de course 3D (F1 / MotoGP). Le gestionnaire diffuse ses
  // instantanés vers la salle Socket.IO de la compétition.
  let ioRef = null;
  const racing = createRacingManager({
    store,
    broadcast: (tournamentId, event, payload) => {
      if (ioRef) ioRef.to(racingRoom(tournamentId)).emit(event, payload);
    },
  });
  await racing.init();

  const racingApi = createRacingApi({
    racing,
    store,
    adminToken,
  });
  app.use('/api', racingApi);
  app.use('/', racingApi);

  // Client 3D WebGL servi par le backend : il peut être mis à jour sans
  // reconstruire l'APK, et il se connecte au même hôte que l'API.
  app.use(
    '/game',
    express.static(path.join(__dirname, 'game'), {
      etag: true,
      maxAge: '5m',
      setHeaders: (res, filePath) => {
        // Les fichiers du football en ligne évoluent souvent : on force la
        // revalidation pour que la WebView charge immédiatement la nouvelle
        // version (protocole autoritaire, règles, HUD…).
        const normalized = filePath.replace(/\\/g, '/');
        if (normalized.endsWith('index.html') || normalized.includes('/football/')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }),
  );

  // Démarre Aviator une fois les routes montées : les premières écritures en
  // base ont lieu immédiatement, sans attendre la première connexion.
  await aviatorRunner.boot();
  aviatorRunner.start();

  app.use((req, res) => {
    res.status(404).json({ success: false, error: 'Route inconnue', code: 'not_found' });
  });

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });
  ioRef = io;

  // Chaque action de jeu exige un joueur authentifié. Le jeton est vérifié à
  // la connexion ; l'identifiant envoyé par le client n'est jamais cru.
  const realtime = attachRealtime({
    io,
    games,
    store,
    disconnectGraceMs: DISCONNECT_GRACE_MS,
  });

  const racingRealtime = attachRacingRealtime({ io, racing });
  const footballRealtime = attachFootballRealtime({ io });

  server.on('close', () => {
    aviatorRunner.dispose();
    realtime.dispose();
    racingRealtime.dispose();
    footballRealtime.dispose();
    racing.dispose();
    games.dispose();
  });

  return {
    app,
    server,
    io,
    store,
    games,
    racing,
    aviator: aviatorEngine,
    aviatorRunner,
    kind,
    sms: smsSender,
    email: emailSender,
    smsLoginEnabled: allowSmsLogin,
    firebase: firebaseVerifier,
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
  return built;
}

if (require.main === module) {
  start().catch((error) => {
    console.error('Démarrage impossible :', error);
    process.exitCode = 1;
  });
}

module.exports = { buildServer, start };
