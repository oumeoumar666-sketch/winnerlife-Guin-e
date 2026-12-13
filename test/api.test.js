'use strict';

// Tests HTTP du backend. La même suite tourne sur les deux implémentations
// de stockage : mémoire et PostgreSQL (via pg-mem, un Postgres en mémoire).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');

const ADMIN = 'jeton-admin-de-test';

// PNG 1×1 valide, complété pour dépasser la taille minimale d'une pièce.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function kycBody(overrides = {}) {
  const document = Buffer.concat([TINY_PNG, Buffer.alloc(200, 1)]);
  return {
    fullName: 'Aïssatou Diallo',
    dateOfBirth: '1995-04-12',
    idType: 'national_id',
    idNumber: 'CNI-4455667',
    phone: '622999001',
    documentMimeType: 'image/png',
    documentBase64: document.toString('base64'),
    ...overrides,
  };
}

async function submitKyc(base, user, overrides) {
  return call(base, 'POST', '/api/kyc', {
    token: user.token,
    body: kycBody(overrides),
  });
}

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
  const requested = await call(base, 'POST', '/api/auth/request-code', { body: { phone } });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  assert.ok(requested.body.devCode, 'le code doit être exposé en mode test');

  const verified = await call(base, 'POST', '/api/auth/verify-code', {
    body: { phone, code: requested.body.devCode },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.ok(verified.body.token, 'un jeton doit être émis');
  return verified.body;
}

async function fundedUser(base, phone, amount = 50000) {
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

    test('répond à /api/health', async () => {
      const res = await call(base, 'GET', '/api/health');
      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
    });

    test('refuse un portefeuille sans authentification', async () => {
      const res = await call(base, 'GET', '/api/wallet/user_inconnu');
      assert.equal(res.status, 401);
      assert.equal(res.body.code, 'unauthorized');
    });

    test('refuse un code SMS erroné', async () => {
      await call(base, 'POST', '/api/auth/request-code', { body: { phone: '622100001' } });
      const res = await call(base, 'POST', '/api/auth/verify-code', {
        body: { phone: '622100001', code: '000000' },
      });
      assert.equal(res.status, 401);
      assert.equal(res.body.code, 'invalid_code');
    });

    test('inscription par SMS puis lecture du portefeuille', async () => {
      const user = await registerUser(base, '622100002');
      assert.equal(user.balanceGNF, 0);

      const wallet = await call(base, 'GET', `/api/wallet/${user.userId}`, {
        token: user.token,
      });
      assert.equal(wallet.status, 200);
      assert.equal(wallet.body.balanceGNF, 0);
    });

    test('un joueur ne peut pas lire le portefeuille d\'un autre', async () => {
      const alice = await registerUser(base, '622100003');
      const bob = await registerUser(base, '622100004');
      const res = await call(base, 'GET', `/api/wallet/${bob.userId}`, {
        token: alice.token,
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'forbidden');
    });

    test('un dépôt reste en attente et ne crédite rien avant confirmation', async () => {
      const user = await registerUser(base, '622100005');
      const deposit = await call(base, 'POST', '/api/wallet/deposit', {
        token: user.token,
        body: { amountGNF: 50000, operator: 'Orange Money', phoneNumber: '622100005' },
      });
      assert.equal(deposit.status, 200);
      assert.equal(deposit.body.status, 'pending');
      assert.equal(deposit.body.newBalanceGNF, 0, 'aucun crédit sans validation');

      const confirmed = await call(
        base,
        'POST',
        `/api/admin/transactions/${deposit.body.transactionId}/confirm`,
        { admin: ADMIN },
      );
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.body.newBalanceGNF, 50000);

      const again = await call(
        base,
        'POST',
        `/api/admin/transactions/${deposit.body.transactionId}/confirm`,
        { admin: ADMIN },
      );
      assert.equal(again.status, 409, 'une confirmation ne peut pas être rejouée');
    });

    test('rejouer un dépôt avec la même clé d\'idempotence ne crédite qu\'une fois', async () => {
      const user = await registerUser(base, '622100006');
      const key = 'depot-unique-1';
      const first = await call(base, 'POST', '/api/wallet/deposit', {
        token: user.token,
        headers: { 'idempotency-key': key },
        body: { amountGNF: 20000 },
      });
      const second = await call(base, 'POST', '/api/wallet/deposit', {
        token: user.token,
        headers: { 'idempotency-key': key },
        body: { amountGNF: 20000 },
      });
      assert.equal(first.body.transactionId, second.body.transactionId);
      assert.equal(second.body.duplicated, true);
    });

    test('le dépôt Orange Money fournit le code USSD et accepte une référence unique', async () => {
      const config = await call(base, 'GET', '/api/payments/config');
      assert.equal(config.status, 200);
      assert.equal(config.body.success, true);
      const orange = config.body.operators.find(
        (operator) => operator.name === 'Orange Money',
      );
      assert.equal(orange.merchantNumber, '625339916');
      assert.equal(config.body.referenceRequired, true);

      const user = await registerUser(base, '622400001');
      const deposit = await call(base, 'POST', '/api/wallet/deposit', {
        token: user.token,
        body: {
          amountGNF: 25000,
          operator: 'Orange Money',
          phoneNumber: '622400001',
        },
      });
      assert.equal(deposit.status, 200, JSON.stringify(deposit.body));
      assert.equal(deposit.body.status, 'pending');
      assert.equal(deposit.body.payment.merchantNumber, '625339916');
      assert.equal(deposit.body.payment.ussdCode, '*144*1*1*625339916*25000#');
      assert.equal(deposit.body.payment.referenceRequired, true);
      assert.match(deposit.body.payment.instructions.join(' '), /code secret/i);

      const invalid = await call(
        base,
        'POST',
        `/api/wallet/deposits/${deposit.body.transactionId}/reference`,
        { token: user.token, body: { reference: '??' } },
      );
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'invalid_reference');

      const attached = await call(
        base,
        'POST',
        `/api/wallet/deposits/${deposit.body.transactionId}/reference`,
        { token: user.token, body: { reference: ' om 987654321 ' } },
      );
      assert.equal(attached.status, 200, JSON.stringify(attached.body));
      assert.equal(attached.body.reference, 'OM987654321');

      const replay = await call(
        base,
        'POST',
        `/api/wallet/deposits/${deposit.body.transactionId}/reference`,
        { token: user.token, body: { reference: 'OM987654321' } },
      );
      assert.equal(replay.status, 200);
      assert.equal(replay.body.reference, 'OM987654321');

      const history = await call(
        base,
        'GET',
        `/api/wallet/${user.userId}/transactions`,
        { token: user.token },
      );
      assert.equal(history.body.transactions[0].reference, 'OM987654321');

      const admin = await call(
        base,
        'GET',
        `/api/admin/transactions?kind=deposit&userId=${user.userId}`,
        { admin: ADMIN },
      );
      assert.equal(admin.status, 200);
      assert.equal(admin.body.transactions[0].reference, 'OM987654321');

      const confirmed = await call(
        base,
        'POST',
        `/api/admin/transactions/${deposit.body.transactionId}/confirm`,
        { admin: ADMIN },
      );
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.body.newBalanceGNF, 25000);

      const after = await call(
        base,
        'POST',
        `/api/wallet/deposits/${deposit.body.transactionId}/reference`,
        { token: user.token, body: { reference: 'OM000000001' } },
      );
      assert.equal(after.status, 409);
      assert.equal(after.body.code, 'invalid_state');
    });

    test('un identifiant de transaction ne peut pas être réutilisé par un autre dépôt', async () => {
      const alice = await registerUser(base, '622400002');
      const bob = await registerUser(base, '622400003');
      const first = await call(base, 'POST', '/api/wallet/deposit', {
        token: alice.token,
        body: { amountGNF: 10000, operator: 'Orange Money' },
      });
      const second = await call(base, 'POST', '/api/wallet/deposit', {
        token: bob.token,
        body: { amountGNF: 10000, operator: 'Orange Money' },
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(second.status, 200, JSON.stringify(second.body));

      const attached = await call(
        base,
        'POST',
        `/api/wallet/deposits/${first.body.transactionId}/reference`,
        { token: alice.token, body: { reference: 'OM555555555' } },
      );
      assert.equal(attached.status, 200, JSON.stringify(attached.body));

      const reused = await call(
        base,
        'POST',
        `/api/wallet/deposits/${second.body.transactionId}/reference`,
        { token: bob.token, body: { reference: 'om555555555' } },
      );
      assert.equal(reused.status, 409);
      assert.equal(reused.body.code, 'duplicate_reference');

      const stolen = await call(
        base,
        'POST',
        `/api/wallet/deposits/${second.body.transactionId}/reference`,
        { token: alice.token, body: { reference: 'OM666666666' } },
      );
      assert.equal(stolen.status, 404, 'un joueur ne modifie que ses dépôts');
    });

    test('un retrait réserve les fonds et les rend si annulé', async () => {
      const user = await fundedUser(base, '622100007', 50000);
      const withdraw = await call(base, 'POST', '/api/wallet/withdraw', {
        token: user.token,
        body: { amountGNF: 20000, phoneNumber: '622100007' },
      });
      assert.equal(withdraw.status, 200);
      assert.equal(withdraw.body.newBalanceGNF, 30000, 'fonds retenus');

      const cancelled = await call(
        base,
        'POST',
        `/api/admin/transactions/${withdraw.body.transactionId}/cancel`,
        { admin: ADMIN },
      );
      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.body.newBalanceGNF, 50000, 'fonds rendus');
    });

    test('un retrait supérieur au solde est refusé', async () => {
      const user = await registerUser(base, '622100008');
      const res = await call(base, 'POST', '/api/wallet/withdraw', {
        token: user.token,
        body: { amountGNF: 5000 },
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'insufficient_funds');
    });

    test('le KYC commence sans dossier puis passe en attente', async () => {
      const user = await registerUser(base, '622200001');
      const initial = await call(base, 'GET', '/api/kyc', { token: user.token });
      assert.equal(initial.status, 200);
      assert.equal(initial.body.kycStatus, 'not_submitted');
      assert.equal(initial.body.submission, null);

      const submitted = await submitKyc(base, user);
      assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
      assert.equal(submitted.body.kycStatus, 'pending');
      assert.equal(submitted.body.submission.idNumberLast4, '5667');
      assert.equal(submitted.body.submission.documentBase64, undefined);
      assert.equal(submitted.body.submission.documentMime, undefined);

      const me = await call(base, 'GET', '/api/me', { token: user.token });
      assert.equal(me.body.kycStatus, 'pending');

      const duplicate = await submitKyc(base, user);
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.code, 'kyc_pending');
    });

    test('une pièce dont la signature ne correspond pas au format est refusée', async () => {
      const user = await registerUser(base, '622200002');
      const res = await submitKyc(base, user, {
        documentMimeType: 'application/pdf',
        documentBase64: Buffer.concat([
          Buffer.from('pas une vraie pièce jointe'),
          Buffer.alloc(200, 0x41),
        ]).toString('base64'),
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'invalid_document_type');
    });

    test('un dossier est vérifié par l\'administration et débloque le statut', async () => {
      const user = await registerUser(base, '622200003');
      const submitted = await submitKyc(base, user);
      assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
      const submissionId = submitted.body.submission.id;

      const queue = await call(base, 'GET', '/api/admin/kyc?status=pending', {
        admin: ADMIN,
      });
      assert.equal(queue.status, 200);
      assert.ok(queue.body.submissions.some((item) => item.id === submissionId));

      const document = await fetch(`${base}/api/admin/kyc/${submissionId}/document`, {
        headers: { 'x-admin-token': ADMIN },
      });
      assert.equal(document.status, 200);
      assert.equal(document.headers.get('content-type'), 'image/png');
      assert.ok((await document.arrayBuffer()).byteLength > 100);

      const verified = await call(
        base,
        'POST',
        `/api/admin/kyc/${submissionId}/verify`,
        { admin: ADMIN },
      );
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
      assert.equal(verified.body.kycStatus, 'verified');

      const me = await call(base, 'GET', '/api/me', { token: user.token });
      assert.equal(me.body.kycStatus, 'verified');

      const again = await submitKyc(base, user);
      assert.equal(again.status, 409);
      assert.equal(again.body.code, 'kyc_already_verified');
    });

    test('un refus motivé permet de soumettre un nouveau dossier', async () => {
      const user = await registerUser(base, '622200004');
      const submitted = await submitKyc(base, user);
      const submissionId = submitted.body.submission.id;

      const noReason = await call(
        base,
        'POST',
        `/api/admin/kyc/${submissionId}/reject`,
        { admin: ADMIN, body: {} },
      );
      assert.equal(noReason.status, 400);
      assert.equal(noReason.body.code, 'missing_reason');

      const rejected = await call(
        base,
        'POST',
        `/api/admin/kyc/${submissionId}/reject`,
        { admin: ADMIN, body: { reason: 'Photo illisible' } },
      );
      assert.equal(rejected.status, 200);
      assert.equal(rejected.body.kycStatus, 'rejected');
      assert.equal(rejected.body.submission.rejectionReason, 'Photo illisible');

      const resubmitted = await submitKyc(base, user);
      assert.equal(resubmitted.status, 201, JSON.stringify(resubmitted.body));
      assert.equal(resubmitted.body.kycStatus, 'pending');
    });

    test('les tournois exposent les frais et la capacité de 32 joueurs', async () => {
      const res = await call(base, 'GET', '/api/tournaments');
      assert.equal(res.status, 200);
      const tournament = res.body.tournaments.find((t) => t.id === 'dames_tournoi_1');
      assert.ok(tournament, 'le tournoi de dames doit exister');
      assert.equal(tournament.entryFeeGNF, 10000);
      assert.equal(tournament.maxPlayers, 32);
      assert.equal(tournament.players, 0);
    });

    test('inscription au tournoi : débit des frais et compteur de joueurs', async () => {
      const user = await fundedUser(base, '622100009', 50000);
      const join = await call(base, 'POST', '/api/tournaments/dames_tournoi_1/join', {
        token: user.token,
        body: {},
      });
      assert.equal(join.status, 200, JSON.stringify(join.body));
      assert.equal(join.body.newBalanceGNF, 40000);
      assert.equal(join.body.tournament.players, 1);
    });

    test('une double inscription est refusée', async () => {
      const user = await fundedUser(base, '622100010', 50000);
      const first = await call(base, 'POST', '/api/tournaments/dames_tournoi_1/join', {
        token: user.token,
        body: {},
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));

      const second = await call(base, 'POST', '/api/tournaments/dames_tournoi_1/join', {
        token: user.token,
        body: {},
      });
      assert.equal(second.status, 409);
      assert.equal(second.body.code, 'already_joined');
    });

    test('rejouer l\'inscription avec la même clé ne débite pas deux fois', async () => {
      const user = await fundedUser(base, '622100011', 50000);
      const key = 'inscription-unique-1';
      const first = await call(base, 'POST', '/api/tournaments/dames_tournoi_1/join', {
        token: user.token,
        headers: { 'idempotency-key': key },
        body: {},
      });
      const second = await call(base, 'POST', '/api/tournaments/dames_tournoi_1/join', {
        token: user.token,
        headers: { 'idempotency-key': key },
        body: {},
      });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(second.body.duplicated, true);
      assert.equal(second.body.newBalanceGNF, 40000, 'un seul débit');
    });

    test('inscription refusée sans solde suffisant', async () => {
      const user = await registerUser(base, '622100012');
      const res = await call(base, 'POST', '/api/tournaments/dames_tournoi_1/join', {
        token: user.token,
        body: {},
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'insufficient_funds');
    });

    test('les mouvements de solde sont tracés dans le journal', async () => {
      const user = await fundedUser(base, '622100013', 30000);
      const res = await call(base, 'GET', `/api/wallet/${user.userId}/transactions`, {
        token: user.token,
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.transactions.length, 1);
      assert.equal(res.body.transactions[0].kind, 'deposit');
      assert.equal(res.body.transactions[0].status, 'completed');
      assert.equal(res.body.transactions[0].amountGNF, 30000);
    });

    test('historique, statistiques et classement après une partie', async () => {
      const alice = await registerUser(base, '622100014');
      const bob = await registerUser(base, '622100015');

      const created = await call(base, 'POST', '/api/games', {
        token: alice.token,
        body: {},
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const gameId = created.body.game.gameId;

      const joined = await call(base, 'POST', `/api/games/${gameId}/join`, {
        token: bob.token,
        body: {},
      });
      assert.equal(joined.status, 200, JSON.stringify(joined.body));

      const resigned = await call(base, 'POST', `/api/games/${gameId}/resign`, {
        token: bob.token,
        body: {},
      });
      assert.equal(resigned.status, 200, JSON.stringify(resigned.body));

      // L'archivage est asynchrone : laisser la boucle d'événements le finir.
      await new Promise((resolve) => setImmediate(resolve));

      const history = await call(base, 'GET', '/api/games/mine/history', {
        token: alice.token,
      });
      assert.equal(history.status, 200, JSON.stringify(history.body));
      assert.equal(history.body.games.length, 1);
      assert.equal(history.body.games[0].id, gameId);
      assert.equal(history.body.games[0].winner, 'white');
      assert.equal(history.body.games[0].state, undefined);

      const stats = await call(base, 'GET', '/api/games/mine/stats', {
        token: alice.token,
      });
      assert.equal(stats.status, 200, JSON.stringify(stats.body));
      assert.equal(stats.body.stats.wins, 1);
      assert.equal(stats.body.stats.points, 3);

      const leaderboard = await call(base, 'GET', '/api/games/leaderboard', {
        token: alice.token,
      });
      assert.equal(leaderboard.status, 200, JSON.stringify(leaderboard.body));
      const row = leaderboard.body.leaderboard.find((entry) => entry.userId === alice.userId);
      assert.ok(row, 'le vainqueur doit figurer au classement');
      assert.equal(row.wins, 1);
      assert.equal(row.points, 3);
    });
    test('une partie d’échecs est créée, arbitrée et archivée avec son type', async () => {
      const alice = await registerUser(base, '622100016');
      const bob = await registerUser(base, '622100017');

      const created = await call(base, 'POST', '/api/games', {
        token: alice.token,
        body: { gameType: 'chess' },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const game = created.body.game;
      assert.equal(game.gameType, 'chess');
      assert.equal(game.cells[12], 'P', 'un pion blanc occupe e2');
      assert.equal(game.cells[60], 'k', 'le roi noir occupe e8');

      const chessLobby = await call(base, 'GET', '/api/games/open?gameType=chess', {
        token: bob.token,
      });
      assert.equal(chessLobby.status, 200, JSON.stringify(chessLobby.body));
      assert.ok(
        chessLobby.body.games.some((entry) => entry.gameId === game.gameId),
        'la partie d’échecs doit apparaître dans le salon des échecs',
      );

      const draughtsLobby = await call(base, 'GET', '/api/games/open?gameType=draughts10', {
        token: bob.token,
      });
      assert.equal(draughtsLobby.status, 200);
      assert.ok(
        !draughtsLobby.body.games.some((entry) => entry.gameId === game.gameId),
        'la partie d’échecs ne doit pas apparaître dans le salon des dames',
      );

      const unknownLobby = await call(base, 'GET', '/api/games/open?gameType=go', {
        token: bob.token,
      });
      assert.equal(unknownLobby.status, 400);
      assert.equal(unknownLobby.body.code, 'unknown_game_type');

      const joined = await call(base, 'POST', `/api/games/${game.gameId}/join`, {
        token: bob.token,
        body: {},
      });
      assert.equal(joined.status, 200, JSON.stringify(joined.body));
      assert.equal(joined.body.game.gameType, 'chess');
      assert.equal(joined.body.game.legalMoves.length, 20);

      // e2-e4 : le serveur déplace le pion lui-même.
      const whiteMove = await call(base, 'POST', `/api/games/${game.gameId}/moves`, {
        token: alice.token,
        body: { move: { from: 12, to: 28 } },
      });
      assert.equal(whiteMove.status, 200, JSON.stringify(whiteMove.body));
      assert.equal(whiteMove.body.game.cells[28], 'P');
      assert.equal(whiteMove.body.game.cells[12], null);
      assert.equal(whiteMove.body.game.sideToMove, 'black');

      // Un coup blanc envoyé par les noirs est refusé.
      const illegal = await call(base, 'POST', `/api/games/${game.gameId}/moves`, {
        token: bob.token,
        body: { move: { from: 12, to: 28 } },
      });
      assert.equal(illegal.status, 422);
      assert.equal(illegal.body.code, 'illegal_move');

      const missingSquare = await call(base, 'POST', `/api/games/${game.gameId}/moves`, {
        token: bob.token,
        body: { move: { path: [12, 20, 28] } },
      });
      assert.equal(missingSquare.status, 400);
      assert.equal(missingSquare.body.code, 'invalid_move_payload');

      // e7-e5 : les noirs répondent.
      const blackMove = await call(base, 'POST', `/api/games/${game.gameId}/moves`, {
        token: bob.token,
        body: { move: { from: 52, to: 36 } },
      });
      assert.equal(blackMove.status, 200, JSON.stringify(blackMove.body));
      assert.equal(blackMove.body.game.cells[36], 'p');
      assert.equal(blackMove.body.game.sideToMove, 'white');

      const resigned = await call(base, 'POST', `/api/games/${game.gameId}/resign`, {
        token: alice.token,
        body: {},
      });
      assert.equal(resigned.status, 200, JSON.stringify(resigned.body));
      assert.equal(resigned.body.game.result.status, 'blackWins');
      assert.equal(resigned.body.game.result.reason, 'resignation');

      await new Promise((resolve) => setImmediate(resolve));

      const history = await call(base, 'GET', '/api/games/mine/history', {
        token: alice.token,
      });
      assert.equal(history.status, 200, JSON.stringify(history.body));
      const archived = history.body.games.find((entry) => entry.id === game.gameId);
      assert.ok(archived, 'la partie d’échecs doit être archivée');
      assert.equal(archived.game, 'chess');
      assert.equal(archived.winner, 'black');
    });

    test('refuse un type de jeu inconnu à la création', async () => {
      const user = await registerUser(base, '622100018');
      const res = await call(base, 'POST', '/api/games', {
        token: user.token,
        body: { gameType: 'go' },
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'unknown_game_type');
    });
  });
}

suite('stockage en mémoire');
suite('stockage PostgreSQL (pg-mem)', { pool: createPgMemPool() });

describe('retraits bloqués sans KYC', () => {
  let built;
  let base;

  before(async () => {
    built = await buildServer({
      seed: true,
      exposeCodes: true,
      adminToken: ADMIN,
      requireKyc: true,
    });
    base = await listen(built.server);
  });

  after(async () => stop(built));

  test('un retrait est refusé tant que l\'identité n\'est pas vérifiée', async () => {
    const user = await fundedUser(base, '622300001', 50000);
    const blocked = await call(base, 'POST', '/api/wallet/withdraw', {
      token: user.token,
      body: { amountGNF: 20000 },
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'kyc_required');

    const submitted = await submitKyc(base, user);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    await call(
      base,
      'POST',
      `/api/admin/kyc/${submitted.body.submission.id}/verify`,
      { admin: ADMIN },
    );

    const allowed = await call(base, 'POST', '/api/wallet/withdraw', {
      token: user.token,
      body: { amountGNF: 20000 },
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.newBalanceGNF, 30000);
  });
});
