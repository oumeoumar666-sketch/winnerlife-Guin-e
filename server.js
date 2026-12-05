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

const { createStore } = require(path.join(__dirname, 'src/store'));
const { createApi } = require(path.join(__dirname, 'src/api'));
const { GameManager } = require(path.join(__dirname, 'src/games'));
const { createGamesApi } = require(path.join(__dirname, 'src/games_api'));
const { attachRealtime } = require(path.join(__dirname, 'src/realtime'));

// Délai de grâce après une coupure : une perte de réseau de quelques secondes
// ne doit pas coûter la partie. Au-delà, le joueur est déclaré forfait.
const DISCONNECT_GRACE_MS = Number(process.env.DISCONNECT_GRACE_MS || 30_000);

/**
 * Construit l'application sans l'écouter (utilisable dans les tests).
 */
async function buildServer({
  databaseUrl = process.env.DATABASE_URL ?? null,
  pool = null,
  seed = true,
  exposeCodes = process.env.SMS_DEV_MODE === '1' || !process.env.SMS_PROVIDER,
  adminToken = process.env.ADMIN_TOKEN ?? null,
  migrateSchema = true,
  requireKyc =
    process.env.KYC_REQUIRED === '1' ||
    (process.env.KYC_REQUIRED !== '0' && process.env.NODE_ENV === 'production'),
} = {}) {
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

  const api = createApi({ store, adminToken, exposeCodes });
  app.use('/api', api);
  app.use('/', api);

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

  // Chaque action de jeu exige un joueur authentifié. Le jeton est vérifié à
  // la connexion ; l'identifiant envoyé par le client n'est jamais cru.
  const realtime = attachRealtime({
    io,
    games,
    store,
    disconnectGraceMs: DISCONNECT_GRACE_MS,
  });

  server.on('close', () => {
    realtime.dispose();
    games.dispose();
  });

  return { app, server, io, store, games, kind };
}

async function start() {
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
