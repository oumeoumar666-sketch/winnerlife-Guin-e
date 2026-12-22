'use strict';

// Tests HTTP du pilotage complet de l'application joueur depuis Gestion
// WinnerLife : réglages globaux (maintenance, annonce, activation des jeux),
// fiche joueur détaillée, ajustement manuel de solde, révocation des sessions
// et journal d'audit. La suite tourne sur stockage mémoire puis PostgreSQL.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');

const ADMIN = 'jeton-admin-settings';
const DEFAULT_MAINTENANCE_MESSAGE =
  'L’application est momentanément en maintenance. Revenez dans quelques instants.';
const DEFAULT_GAMES = {
  chess: true,
  roulette: true,
  slots: true,
  aviator: true,
  football: true,
  tournaments: true,
};

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function createPgMemPool() {
  const { newDb } = require('pg-mem');
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  return new Pool();
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop(built) {
  built.io.close();
  await new Promise((resolve) => built.server.close(resolve));
}

async function call(base, method, path, { token, body, admin, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(admin ? { 'x-admin-token': admin } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, body: payload };
}

async function registerUser(base, phone) {
  const requested = await call(base, 'POST', '/api/auth/request-code', {
    body: { phone },
  });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  const verified = await call(base, 'POST', '/api/auth/verify-code', {
    body: { phone, code: requested.body.devCode },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body;
}

async function fundedUser(base, phone, amount = 100000) {
  const user = await registerUser(base, phone);
  const deposit = await call(base, 'POST', '/api/wallet/deposit', {
    token: user.token,
    body: { amountGNF: amount, operator: 'Orange Money', phoneNumber: phone },
  });
  assert.equal(deposit.status, 200, JSON.stringify(deposit.body));
  const confirmed = await call(
    base,
    'POST',
    `/api/admin/transactions/${deposit.body.transactionId}/confirm`,
    { admin: ADMIN },
  );
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.newBalanceGNF, amount);
  return user;
}

function futureIso(minutes = 60) {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

async function createFootballMatch(base, overrides = {}) {
  const created = await call(base, 'POST', '/api/admin/football/matches', {
    admin: ADMIN,
    body: {
      homeTeam: 'Horoya AC',
      awayTeam: 'Hafia FC',
      competition: 'Ligue 1 Guinée',
      startsAt: futureIso(),
      totalsLine: 2.5,
      odds: {
        home: 1.85,
        draw: 3.4,
        away: 4.2,
        homeOrDraw: 1.25,
        homeOrAway: 1.45,
        drawOrAway: 1.7,
        over: 1.9,
        under: 1.9,
      },
      ...overrides,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.match;
}

async function createTournament(base) {
  const created = await call(base, 'POST', '/api/admin/tournaments', {
    admin: ADMIN,
    body: {
      name: 'Coupe Réglages',
      game: 'chess',
      format: 'knockout',
      entryFeeGnf: 5000,
      maxPlayers: 8,
      rounds: 3,
      moveTimeMs: 30000,
      prizePoolGnf: 0,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.tournament;
}

async function auditEntries(base, query) {
  const listing = await call(base, 'GET', `/api/admin/audit?${query}`, {
    admin: ADMIN,
  });
  assert.equal(listing.status, 200, JSON.stringify(listing.body));
  return listing.body.entries;
}

function suite(name, options) {
  describe(name, () => {
    let built;
    let base;

    before(async () => {
      built = await buildServer({
        pool: options?.pool ?? null,
        seed: true,
        exposeCodes: true,
        adminToken: ADMIN,
      });
      base = await listen(built.server);
    });

    after(async () => stop(built));

    test('réglages globaux : lecture, mise à jour partielle, validation et audit', async () => {
      const anonymous = await call(base, 'GET', '/api/admin/settings');
      assert.equal(anonymous.status, 403);
      assert.equal(anonymous.body.code, 'forbidden');

      const initial = await call(base, 'GET', '/api/admin/settings', {
        admin: ADMIN,
      });
      assert.equal(initial.status, 200, JSON.stringify(initial.body));
      assert.equal(initial.body.settings.maintenanceEnabled, false);
      assert.equal(
        initial.body.settings.maintenanceMessage,
        DEFAULT_MAINTENANCE_MESSAGE,
      );
      assert.equal(initial.body.settings.announcement, '');
      assert.deepEqual(initial.body.settings.games, DEFAULT_GAMES);
      assert.equal(initial.body.settings.updatedAt, null);
      assert.equal(initial.body.settings.updatedBy, null);

      const publicInitial = await call(base, 'GET', '/api/settings/public');
      assert.equal(publicInitial.status, 200);
      assert.equal(publicInitial.body.success, true);
      assert.equal(publicInitial.body.maintenanceEnabled, false);
      assert.equal(publicInitial.body.announcement, '');
      assert.deepEqual(publicInitial.body.games, DEFAULT_GAMES);
      assert.equal('updatedBy' in publicInitial.body, false);

      const unknownField = await call(base, 'PUT', '/api/admin/settings', {
        admin: ADMIN,
        body: { maintenanceEnabled: true, inconnu: 1 },
      });
      assert.equal(unknownField.status, 400);
      assert.equal(unknownField.body.code, 'invalid_config');

      const wrongType = await call(base, 'PUT', '/api/admin/settings', {
        admin: ADMIN,
        body: { maintenanceEnabled: 'oui' },
      });
      assert.equal(wrongType.status, 400);
      assert.equal(wrongType.body.code, 'invalid_config');

      const tooLongAnnouncement = await call(base, 'PUT', '/api/admin/settings', {
        admin: ADMIN,
        body: { announcement: 'a'.repeat(281) },
      });
      assert.equal(tooLongAnnouncement.status, 400);
      assert.equal(tooLongAnnouncement.body.code, 'invalid_config');

      const tooLongMessage = await call(base, 'PUT', '/api/admin/settings', {
        admin: ADMIN,
        body: { maintenanceMessage: 'm'.repeat(301) },
      });
      assert.equal(tooLongMessage.status, 400);
      assert.equal(tooLongMessage.body.code, 'invalid_config');

      const unknownGame = await call(base, 'PATCH', '/api/admin/settings', {
        admin: ADMIN,
        body: { games: { poker: false } },
      });
      assert.equal(unknownGame.status, 400);
      assert.equal(unknownGame.body.code, 'invalid_config');

      const badGameValue = await call(base, 'PATCH', '/api/admin/settings', {
        admin: ADMIN,
        body: { games: { football: 'non' } },
      });
      assert.equal(badGameValue.status, 400);
      assert.equal(badGameValue.body.code, 'invalid_config');

      const actor = 'Aïssatou — caisse';
      const updated = await call(base, 'PUT', '/api/admin/settings', {
        admin: ADMIN,
        headers: { 'x-admin-actor': encodeURIComponent(actor) },
        body: {
          announcement: '  Grand   tournoi samedi !  ',
          maintenanceMessage: '   ',
          games: { roulette: false },
        },
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      const settings = updated.body.settings;
      assert.equal(settings.maintenanceEnabled, false);
      assert.equal(settings.announcement, 'Grand tournoi samedi !');
      assert.equal(settings.maintenanceMessage, DEFAULT_MAINTENANCE_MESSAGE);
      assert.deepEqual(settings.games, { ...DEFAULT_GAMES, roulette: false });
      assert.equal(settings.updatedBy, actor);
      assert.ok(settings.updatedAt);

      const publicUpdated = await call(base, 'GET', '/api/settings/public');
      assert.equal(publicUpdated.status, 200);
      assert.equal(publicUpdated.body.announcement, 'Grand tournoi samedi !');
      assert.equal(publicUpdated.body.games.roulette, false);
      assert.equal(publicUpdated.body.games.chess, true);
      assert.equal('updatedBy' in publicUpdated.body, false);
      assert.ok(publicUpdated.body.updatedAt);

      // PATCH : seule l'annonce change, le reste est conservé.
      const patched = await call(base, 'PATCH', '/api/admin/settings', {
        admin: ADMIN,
        headers: { 'x-admin-actor': 'operateur-patch' },
        body: { announcement: 'Bienvenue sur WinnerLife' },
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      assert.equal(patched.body.settings.announcement, 'Bienvenue sur WinnerLife');
      assert.equal(patched.body.settings.games.roulette, false);
      assert.equal(patched.body.settings.updatedBy, 'operateur-patch');

      const entries = await auditEntries(
        base,
        'action=settings.update&targetId=default&limit=20',
      );
      const successes = entries.filter((entry) => entry.statusCode === 200);
      const putEntry = successes.find(
        (entry) => entry.details?.announcementLength === 'Grand tournoi samedi !'.length,
      );
      assert.ok(putEntry, 'audit settings.update du PUT introuvable');
      assert.equal(putEntry.actor, actor);
      assert.equal(putEntry.targetType, 'settings');
      assert.equal(putEntry.targetId, 'default');
      assert.deepEqual(putEntry.details.fields.sort(), [
        'announcement',
        'games',
        'maintenanceMessage',
      ]);
      assert.equal(putEntry.details.maintenanceEnabled, false);
      assert.equal(putEntry.details.previousMaintenanceEnabled, false);
      assert.deepEqual(putEntry.details.disabledGames, ['roulette']);

      const patchEntry = successes.find(
        (entry) => entry.actor === 'operateur-patch',
      );
      assert.ok(patchEntry, 'audit settings.update du PATCH introuvable');
      assert.deepEqual(patchEntry.details.fields, ['announcement']);
      assert.deepEqual(patchEntry.details.disabledGames, ['roulette']);

      const failures = entries.filter(
        (entry) => entry.statusCode === 400 && entry.details?.error?.code === 'invalid_config',
      );
      assert.ok(failures.length >= 5, 'les refus de validation doivent être audités');

      // Remise à l'état par défaut pour la suite de la suite de tests.
      const reset = await call(base, 'PUT', '/api/admin/settings', {
        admin: ADMIN,
        body: {
          announcement: '',
          maintenanceMessage: DEFAULT_MAINTENANCE_MESSAGE,
          games: DEFAULT_GAMES,
        },
      });
      assert.equal(reset.status, 200, JSON.stringify(reset.body));
      assert.deepEqual(reset.body.settings.games, DEFAULT_GAMES);
    });

    test('maintenance globale : 503 sauf configuration, santé et administration', async () => {
      const player = await fundedUser(base, '621100001', 20000);
      try {
        const enabled = await call(base, 'PUT', '/api/admin/settings', {
          admin: ADMIN,
          headers: { 'x-admin-actor': 'caisse-maintenance' },
          body: {
            maintenanceEnabled: true,
            maintenanceMessage: 'Retour prévu à 18 h.',
          },
        });
        assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
        assert.equal(enabled.body.settings.maintenanceEnabled, true);

        const publicSettings = await call(base, 'GET', '/api/settings/public');
        assert.equal(publicSettings.status, 200);
        assert.equal(publicSettings.body.maintenanceEnabled, true);
        assert.equal(publicSettings.body.maintenanceMessage, 'Retour prévu à 18 h.');

        for (const path of [
          '/api/health',
          '/api/auth/config',
          '/api/payments/config',
          '/api/football/config',
          '/api/casino/config',
        ]) {
          const response = await call(base, 'GET', path);
          assert.equal(response.status, 200, `${path} : ${JSON.stringify(response.body)}`);
        }

        const profile = await call(base, 'GET', '/api/me', { token: player.token });
        assert.equal(profile.status, 503);
        assert.equal(profile.body.code, 'maintenance');
        assert.equal(profile.body.success, false);
        assert.equal(profile.body.error, 'Retour prévu à 18 h.');

        const matches = await call(base, 'GET', '/api/football/matches');
        assert.equal(matches.status, 503);
        assert.equal(matches.body.code, 'maintenance');

        const login = await call(base, 'POST', '/api/auth/request-code', {
          body: { phone: '621100009' },
        });
        assert.equal(login.status, 503);
        assert.equal(login.body.code, 'maintenance');

        const adminStats = await call(base, 'GET', '/api/admin/stats', {
          admin: ADMIN,
        });
        assert.equal(adminStats.status, 200);
        const adminSettings = await call(base, 'GET', '/api/admin/settings', {
          admin: ADMIN,
        });
        assert.equal(adminSettings.status, 200);
      } finally {
        const disabled = await call(base, 'PATCH', '/api/admin/settings', {
          admin: ADMIN,
          body: { maintenanceEnabled: false },
        });
        assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
      }

      const restored = await call(base, 'GET', '/api/me', { token: player.token });
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
      assert.equal(restored.body.balanceGNF, 20000);

      const entries = await auditEntries(
        base,
        'action=settings.update&targetId=default&limit=20',
      );
      const lifting = entries.find(
        (entry) =>
          entry.statusCode === 200 &&
          entry.details?.maintenanceEnabled === false &&
          entry.details?.previousMaintenanceEnabled === true,
      );
      assert.ok(lifting, 'la levée de maintenance doit être auditée');
      assert.deepEqual(lifting.details.fields, ['maintenanceEnabled']);
    });

    test('jeux désactivés : refus 403 game_disabled puis réactivation', async () => {
      const player = await fundedUser(base, '621100003', 50000);
      const tournament = await createTournament(base);
      const match = await createFootballMatch(base);
      const everythingOff = {
        chess: false,
        roulette: false,
        slots: false,
        aviator: false,
        football: false,
        tournaments: false,
      };

      const disabled = await call(base, 'PUT', '/api/admin/settings', {
        admin: ADMIN,
        headers: { 'x-admin-actor': 'caisse-jeux' },
        body: { games: everythingOff },
      });
      assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
      assert.deepEqual(disabled.body.settings.games, everythingOff);

      const publicSettings = await call(base, 'GET', '/api/settings/public');
      assert.equal(publicSettings.status, 200);
      assert.deepEqual(publicSettings.body.games, everythingOff);

      const roulette = await call(base, 'POST', '/api/casino/roulette/bet', {
        token: player.token,
        headers: { 'idempotency-key': 'off-roulette' },
        body: { amountGNF: 100, color: 'red' },
      });
      assert.equal(roulette.status, 403, JSON.stringify(roulette.body));
      assert.equal(roulette.body.code, 'game_disabled');
      assert.equal(roulette.body.game, 'roulette');

      const slots = await call(base, 'POST', '/api/casino/slots/spin', {
        token: player.token,
        headers: { 'idempotency-key': 'off-slots' },
        body: { amountGNF: 100 },
      });
      assert.equal(slots.status, 403, JSON.stringify(slots.body));
      assert.equal(slots.body.code, 'game_disabled');
      assert.equal(slots.body.game, 'slots');

      const aviator = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: player.token,
        headers: { 'idempotency-key': 'off-aviator' },
        body: { amountGNF: 100 },
      });
      assert.equal(aviator.status, 403, JSON.stringify(aviator.body));
      assert.equal(aviator.body.code, 'game_disabled');
      assert.equal(aviator.body.game, 'aviator');

      const matches = await call(base, 'GET', '/api/football/matches');
      assert.equal(matches.status, 403);
      assert.equal(matches.body.code, 'game_disabled');
      assert.equal(matches.body.game, 'football');

      const matchDetail = await call(base, 'GET', `/api/football/matches/${match.id}`);
      assert.equal(matchDetail.status, 403);
      assert.equal(matchDetail.body.code, 'game_disabled');

      const footballBet = await call(base, 'POST', '/api/football/bets', {
        token: player.token,
        headers: { 'idempotency-key': 'off-football' },
        body: {
          matchId: match.id,
          market: 'matchResult',
          selection: 'home',
          amountGNF: 1000,
        },
      });
      assert.equal(footballBet.status, 403, JSON.stringify(footballBet.body));
      assert.equal(footballBet.body.code, 'game_disabled');
      assert.equal(footballBet.body.game, 'football');

      const join = await call(base, 'POST', `/api/tournaments/${tournament.id}/join`, {
        token: player.token,
        body: {},
      });
      assert.equal(join.status, 403, JSON.stringify(join.body));
      assert.equal(join.body.code, 'game_disabled');
      assert.equal(join.body.game, 'tournaments');

      const chessCreate = await call(base, 'POST', '/api/games', {
        token: player.token,
        body: { gameType: 'chess' },
      });
      assert.equal(chessCreate.status, 403, JSON.stringify(chessCreate.body));
      assert.equal(chessCreate.body.code, 'game_disabled');
      assert.equal(chessCreate.body.game, 'chess');

      const chessList = await call(base, 'GET', '/api/games/mine', {
        token: player.token,
      });
      assert.equal(chessList.status, 403);
      assert.equal(chessList.body.code, 'game_disabled');

      // Le reste de l'application continue de fonctionner.
      const profile = await call(base, 'GET', '/api/me', { token: player.token });
      assert.equal(profile.status, 200);
      assert.equal(profile.body.balanceGNF, 50000);
      const config = await call(base, 'GET', '/api/football/config');
      assert.equal(config.status, 200);

      const audit = await auditEntries(
        base,
        'action=settings.update&targetId=default&limit=10',
      );
      const offEntry = audit.find((entry) => entry.actor === 'caisse-jeux');
      assert.ok(offEntry, 'audit de désactivation introuvable');
      assert.deepEqual(
        [...offEntry.details.disabledGames].sort(),
        Object.keys(everythingOff).sort(),
      );

      const restored = await call(base, 'PATCH', '/api/admin/settings', {
        admin: ADMIN,
        body: { games: DEFAULT_GAMES },
      });
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
      assert.deepEqual(restored.body.settings.games, DEFAULT_GAMES);

      const reopened = await call(base, 'GET', '/api/football/matches');
      assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
      assert.ok(reopened.body.matches.some((entry) => entry.id === match.id));

      const chessOpened = await call(base, 'POST', '/api/games', {
        token: player.token,
        body: { gameType: 'chess' },
      });
      assert.equal(chessOpened.status, 201, JSON.stringify(chessOpened.body));
      assert.equal(chessOpened.body.success, true);
    });

    test('fiche joueur : identité, KYC, transactions, paris et échecs', async () => {
      const player = await fundedUser(base, '621100004', 60000);
      const document = Buffer.concat([TINY_PNG, Buffer.alloc(200, 1)]);
      const submitted = await call(base, 'POST', '/api/kyc', {
        token: player.token,
        body: {
          fullName: 'Mamadou Camara',
          dateOfBirth: '1992-08-03',
          idType: 'national_id',
          idNumber: 'CNI-9988776',
          phone: '621100004',
          documentMimeType: 'image/png',
          documentBase64: document.toString('base64'),
        },
      });
      assert.equal(submitted.status, 201, JSON.stringify(submitted.body));

      const match = await createFootballMatch(base, {
        homeTeam: 'AS Kaloum',
        awayTeam: 'CI Kamsar',
      });
      const betPlaced = await call(base, 'POST', '/api/football/bets', {
        token: player.token,
        headers: { 'idempotency-key': 'fiche-joueur-bet' },
        body: {
          matchId: match.id,
          market: 'matchResult',
          selection: 'home',
          amountGNF: 1000,
        },
      });
      assert.equal(betPlaced.status, 200, JSON.stringify(betPlaced.body));

      const gameCreated = await call(base, 'POST', '/api/games', {
        token: player.token,
        body: { gameType: 'chess' },
      });
      assert.equal(gameCreated.status, 201, JSON.stringify(gameCreated.body));

      const anonymous = await call(base, 'GET', `/api/admin/players/${player.userId}`);
      assert.equal(anonymous.status, 403);

      const detail = await call(base, 'GET', `/api/admin/players/${player.userId}`, {
        admin: ADMIN,
      });
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      assert.equal(detail.body.player.id, player.userId);
      assert.equal(detail.body.player.balanceGNF, 59000);
      assert.equal(detail.body.player.kycStatus, 'pending');
      assert.equal(detail.body.player.blocked, false);

      assert.equal(detail.body.kyc.status, 'pending');
      assert.equal(detail.body.kyc.fullName, 'Mamadou Camara');
      assert.equal('documentBase64' in detail.body.kyc, false);
      assert.equal(detail.body.kycSubmissions.length, 1);

      const depositTx = detail.body.transactions.find(
        (tx) => tx.kind === 'deposit' && tx.amountGNF === 60000,
      );
      assert.ok(depositTx);
      assert.equal(depositTx.status, 'completed');
      const betTx = detail.body.transactions.find(
        (tx) => tx.kind === 'football_bet' && tx.amountGNF === -1000,
      );
      assert.ok(betTx);
      assert.equal(betTx.status, 'completed');

      assert.equal(detail.body.footballBets.length, 1);
      const bet = detail.body.footballBets[0];
      assert.equal(bet.id, betPlaced.body.bet.id);
      assert.equal(bet.stakeGNF, 1000);
      assert.equal(bet.status, 'pending');
      assert.equal(bet.match.id, match.id);
      assert.equal(bet.match.homeTeam, 'AS Kaloum');
      assert.equal(bet.match.awayTeam, 'CI Kamsar');

      const footballStats = detail.body.footballStats;
      assert.equal(footballStats.totalBets, 1);
      assert.equal(footballStats.pendingBets, 1);
      assert.equal(footballStats.wonBets, 0);
      assert.equal(footballStats.lostBets, 0);
      assert.equal(footballStats.refundedBets, 0);
      assert.equal(footballStats.stakesGNF, 1000);
      assert.equal(footballStats.payoutsGNF, 0);
      // Une mise en attente est déjà comptée comme engagée dans le bilan net.
      assert.equal(footballStats.netGNF, -1000);

      assert.ok(Array.isArray(detail.body.games));
      assert.ok(
        detail.body.games.some(
          (game) =>
            game.id === gameCreated.body.game.gameId &&
            game.resultStatus !== 'finished' &&
            game.whiteUserId === player.userId,
        ),
        'la partie d’échecs en attente doit apparaître dans la fiche joueur',
      );

      const missing = await call(base, 'GET', '/api/admin/players/user_inconnu', {
        admin: ADMIN,
      });
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'user_not_found');
    });

    test('ajustement de solde : crédit, débit, idempotence, garde-fous et audit', async () => {
      const player = await fundedUser(base, '621100005', 10000);
      const path = `/api/admin/players/${player.userId}/balance`;
      const adjust = (body, { key, actor = 'caisse' } = {}) =>
        call(base, 'POST', path, {
          admin: ADMIN,
          headers: {
            'x-admin-actor': actor,
            ...(key ? { 'idempotency-key': key } : {}),
          },
          body,
        });

      const anonymous = await call(base, 'POST', path, {
        body: { direction: 'credit', amountGNF: 1000, reason: 'Test motif' },
      });
      assert.equal(anonymous.status, 403);

      const unknown = await call(
        base,
        'POST',
        '/api/admin/players/user_inconnu/balance',
        {
          admin: ADMIN,
          body: { direction: 'credit', amountGNF: 1000, reason: 'Test motif' },
        },
      );
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.code, 'user_not_found');

      const badDirection = await adjust(
        { direction: 'transfer', amountGNF: 1000, reason: 'Test motif' },
        { key: 'adj-bad-direction' },
      );
      assert.equal(badDirection.status, 400);
      assert.equal(badDirection.body.code, 'invalid_direction');

      const zero = await adjust(
        { direction: 'credit', amountGNF: 0, reason: 'Test motif' },
        { key: 'adj-zero' },
      );
      assert.equal(zero.status, 400);
      assert.equal(zero.body.code, 'invalid_amount');

      const decimal = await adjust(
        { direction: 'credit', amountGNF: 10.5, reason: 'Test motif' },
        { key: 'adj-decimal' },
      );
      assert.equal(decimal.status, 400);
      assert.equal(decimal.body.code, 'invalid_amount');

      const missingReason = await adjust(
        { direction: 'credit', amountGNF: 1000 },
        { key: 'adj-missing-reason' },
      );
      assert.equal(missingReason.status, 400);
      assert.equal(missingReason.body.code, 'missing_reason');

      const shortReason = await adjust(
        { direction: 'credit', amountGNF: 1000, reason: 'ab' },
        { key: 'adj-short-reason' },
      );
      assert.equal(shortReason.status, 400);
      assert.equal(shortReason.body.code, 'invalid_reason');

      const credit = await adjust(
        {
          direction: 'credit',
          amountGNF: 25000,
          reason: '  Geste   commercial  ',
        },
        { key: 'adj-credit-1' },
      );
      assert.equal(credit.status, 200, JSON.stringify(credit.body));
      assert.equal(credit.body.newBalanceGNF, 35000);
      assert.equal(credit.body.balanceGNF, 35000);
      assert.equal(credit.body.duplicated, false);
      assert.equal(credit.body.transaction.kind, 'admin_adjustment');
      assert.equal(credit.body.transaction.amountGNF, 25000);
      assert.equal(credit.body.transaction.status, 'completed');
      assert.equal(credit.body.transaction.reference, 'Geste commercial');
      assert.equal(credit.body.transaction.phone, '+224621100005');
      assert.equal(credit.body.transaction.userId, player.userId);
      assert.match(credit.body.transaction.id, /^tx_/);
      const creditTxId = credit.body.transaction.id;

      const profile = await call(base, 'GET', '/api/me', { token: player.token });
      assert.equal(profile.body.balanceGNF, 35000);

      const ledger = await call(
        base,
        'GET',
        `/api/wallet/${player.userId}/transactions`,
        { token: player.token },
      );
      assert.equal(ledger.status, 200);
      const ledgerLine = ledger.body.transactions.find(
        (tx) => tx.id === creditTxId,
      );
      assert.ok(ledgerLine, 'la ligne comptable doit apparaître dans le portefeuille');
      assert.equal(ledgerLine.kind, 'admin_adjustment');
      assert.equal(ledgerLine.amountGNF, 25000);
      assert.equal(ledgerLine.status, 'completed');

      const replay = await adjust(
        {
          direction: 'credit',
          amountGNF: 25000,
          reason: '  Geste   commercial  ',
        },
        { key: 'adj-credit-1' },
      );
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.duplicated, true);
      assert.equal(replay.body.transaction.id, creditTxId);
      assert.equal(replay.body.newBalanceGNF, 35000);

      const tooMuch = await adjust(
        { direction: 'debit', amountGNF: 50000, reason: 'Correction erreur' },
        { key: 'adj-debit-too-much' },
      );
      assert.equal(tooMuch.status, 400);
      assert.equal(tooMuch.body.code, 'insufficient_funds');
      const stillThere = await call(base, 'GET', '/api/me', { token: player.token });
      assert.equal(stillThere.body.balanceGNF, 35000);

      const debit = await adjust(
        { direction: 'debit', amountGNF: 5000, reason: 'Correction erreur' },
        { key: 'adj-debit-1' },
      );
      assert.equal(debit.status, 200, JSON.stringify(debit.body));
      assert.equal(debit.body.newBalanceGNF, 30000);
      assert.equal(debit.body.duplicated, false);
      assert.equal(debit.body.transaction.amountGNF, -5000);
      assert.equal(debit.body.transaction.reference, 'Correction erreur');

      // Un débit peut vider le solde, mais jamais le rendre négatif.
      const empty = await adjust(
        { direction: 'debit', amountGNF: 30000, reason: 'Clôture du compte' },
        { key: 'adj-debit-2' },
      );
      assert.equal(empty.status, 200, JSON.stringify(empty.body));
      assert.equal(empty.body.newBalanceGNF, 0);

      const belowZero = await adjust(
        { direction: 'debit', amountGNF: 1, reason: 'Clôture du compte' },
        { key: 'adj-debit-3' },
      );
      assert.equal(belowZero.status, 400);
      assert.equal(belowZero.body.code, 'insufficient_funds');
      const zeroBalance = await call(base, 'GET', '/api/me', {
        token: player.token,
      });
      assert.equal(zeroBalance.body.balanceGNF, 0);

      const entries = await auditEntries(
        base,
        `action=player.balance_adjust&targetId=${player.userId}&limit=50`,
      );
      const successes = entries.filter((entry) => entry.statusCode === 200);
      const creditEntry = successes.find(
        (entry) =>
          entry.details?.transactionId === creditTxId && entry.details?.duplicated === false,
      );
      assert.ok(creditEntry, 'audit du crédit introuvable');
      assert.equal(creditEntry.actor, 'caisse');
      assert.equal(creditEntry.targetType, 'player');
      assert.equal(creditEntry.targetId, player.userId);
      assert.equal(creditEntry.details.direction, 'credit');
      assert.equal(creditEntry.details.amountGNF, 25000);
      assert.equal(creditEntry.details.reason, 'Geste commercial');
      assert.equal(creditEntry.details.newBalanceGNF, 35000);

      const replayEntry = successes.find(
        (entry) =>
          entry.details?.transactionId === creditTxId && entry.details?.duplicated === true,
      );
      assert.ok(replayEntry, 'audit du rejeu idempotent introuvable');

      const debitEntry = successes.find(
        (entry) =>
          entry.details?.direction === 'debit' &&
          entry.details?.amountGNF === 5000,
      );
      assert.ok(debitEntry, 'audit du débit introuvable');
      assert.equal(debitEntry.details.reason, 'Correction erreur');
      assert.equal(debitEntry.details.newBalanceGNF, 30000);

      const failedEntry = entries.find(
        (entry) =>
          entry.statusCode === 400 &&
          entry.details?.error?.code === 'insufficient_funds',
      );
      assert.ok(failedEntry, 'les refus doivent aussi être audités');
      const missingReasonEntry = entries.find(
        (entry) =>
          entry.statusCode === 400 &&
          entry.details?.error?.code === 'missing_reason',
      );
      assert.ok(missingReasonEntry);
    });

    test('révocation des sessions : jeton invalidé, reconnexion et audit', async () => {
      const player = await fundedUser(base, '621100006', 15000);
      const path = `/api/admin/players/${player.userId}/revoke-sessions`;

      const before = await call(base, 'GET', '/api/me', { token: player.token });
      assert.equal(before.status, 200);

      const anonymous = await call(base, 'POST', path);
      assert.equal(anonymous.status, 403);

      const revoked = await call(base, 'POST', path, {
        admin: ADMIN,
        headers: { 'x-admin-actor': 'support-sessions' },
      });
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
      assert.equal(revoked.body.revoked, true);

      const after = await call(base, 'GET', '/api/me', { token: player.token });
      assert.equal(after.status, 401);
      assert.equal(after.body.code, 'unauthorized');

      const wallet = await call(base, 'GET', `/api/wallet/${player.userId}`, {
        token: player.token,
      });
      assert.equal(wallet.status, 401);

      const again = await call(base, 'POST', path, { admin: ADMIN });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.revoked, false);

      const unknown = await call(
        base,
        'POST',
        '/api/admin/players/user_inconnu/revoke-sessions',
        { admin: ADMIN },
      );
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.code, 'user_not_found');

      // Le joueur peut de nouveau demander un code après la révocation (le
      // délai anti-abus entre deux demandes reste appliqué : on vérifie ici
      // seulement que le compte n'est ni bloqué ni supprimé).
      const profile = await call(base, 'GET', `/api/admin/players/${player.userId}`, {
        admin: ADMIN,
      });
      assert.equal(profile.status, 200, JSON.stringify(profile.body));
      assert.equal(profile.body.player.balanceGNF, 15000);
      assert.equal(profile.body.player.blocked, false);

      const entries = await auditEntries(
        base,
        `action=player.sessions_revoke&targetId=${player.userId}&limit=20`,
      );
      const success = entries.find(
        (entry) => entry.statusCode === 200 && entry.details?.revoked === true,
      );
      assert.ok(success, 'audit de la révocation introuvable');
      assert.equal(success.actor, 'support-sessions');
      assert.equal(success.targetType, 'player');
      assert.equal(success.targetId, player.userId);
      const noop = entries.find(
        (entry) => entry.statusCode === 200 && entry.details?.revoked === false,
      );
      assert.ok(noop, 'audit du second appel (aucune session) introuvable');
    });
  });
}

suite('réglages et contrôle joueur — stockage en mémoire');
suite('réglages et contrôle joueur — stockage PostgreSQL (pg-mem)', {
  pool: createPgMemPool(),
});
