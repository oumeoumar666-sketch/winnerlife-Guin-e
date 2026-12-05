'use strict';

// Tests HTTP des jeux de casino. La même suite tourne sur le stockage mémoire
// et sur PostgreSQL (pg-mem), car le débit/crédit doit être atomique dans les
// deux implémentations.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');

const ADMIN = 'jeton-admin-casino';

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

    test('la configuration et les courses sont publiques', async () => {
      const config = await call(base, 'GET', '/api/casino/config');
      assert.equal(config.status, 200);
      assert.equal(config.body.success, true);
      assert.equal(config.body.minBetGNF, 100);
      assert.equal(config.body.maxBetGNF, 500000);
      assert.equal(config.body.racing.length, 3);

      const events = await call(base, 'GET', '/api/casino/racing/events');
      assert.equal(events.status, 200);
      assert.equal(events.body.events.length, 3);
      assert.equal(events.body.events[0].participants.length, 6);
    });

    test('refuse un pari sans authentification', async () => {
      const response = await call(base, 'POST', '/api/casino/roulette/bet', {
        body: { betType: 'red', amountGNF: 1000 },
      });
      assert.equal(response.status, 401);
      assert.equal(response.body.code, 'unauthorized');
    });

    test('roulette : débite la mise, crédite le gain et reste idempotente', async () => {
      const user = await fundedUser(base, '623100001');
      const key = 'roulette-test-1';
      const first = await call(base, 'POST', '/api/casino/roulette/bet', {
        token: user.token,
        headers: { 'idempotency-key': key },
        body: { betType: 'red', amountGNF: 1000 },
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.success, true);
      assert.equal(first.body.game, 'roulette');
      assert.ok(Number.isInteger(first.body.number));
      assert.ok(first.body.number >= 0 && first.body.number <= 36);
      assert.equal(first.body.stakeGNF, 1000);
      const expectedPayout = first.body.color === 'red' ? 2000 : 0;
      assert.equal(first.body.payoutGNF, expectedPayout);
      assert.equal(first.body.newBalanceGNF, 100000 - 1000 + expectedPayout);
      assert.equal(first.body.transaction.kind, 'casino_bet');

      const wallet = await call(base, 'GET', `/api/wallet/${user.userId}`, {
        token: user.token,
      });
      assert.equal(wallet.body.balanceGNF, first.body.newBalanceGNF);

      const replay = await call(base, 'POST', '/api/casino/roulette/bet', {
        token: user.token,
        headers: { 'idempotency-key': key },
        body: { betType: 'red', amountGNF: 1000 },
      });
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.duplicated, true);
      assert.equal(replay.body.number, first.body.number);
      assert.equal(replay.body.payoutGNF, first.body.payoutGNF);
      assert.equal(replay.body.newBalanceGNF, first.body.newBalanceGNF);

      const walletAfterReplay = await call(base, 'GET', `/api/wallet/${user.userId}`, {
        token: user.token,
      });
      assert.equal(walletAfterReplay.body.balanceGNF, first.body.newBalanceGNF);

      const transactions = await call(
        base,
        'GET',
        `/api/wallet/${user.userId}/transactions`,
        { token: user.token },
      );
      assert.equal(transactions.status, 200);
      const betLine = transactions.body.transactions.find(
        (transaction) => transaction.kind === 'casino_bet',
      );
      assert.ok(betLine, 'le pari doit apparaître dans le journal');
      assert.equal(betLine.amountGNF, expectedPayout - 1000);
      assert.equal(betLine.status, 'completed');
    });

    test('machine à sous : trois rouleaux, gain cohérent et solde à jour', async () => {
      const user = await fundedUser(base, '623100002');
      const spin = await call(base, 'POST', '/api/casino/slots/spin', {
        token: user.token,
        headers: { 'idempotency-key': 'slots-test-1' },
        body: { amountGNF: 2000 },
      });
      assert.equal(spin.status, 200, JSON.stringify(spin.body));
      assert.equal(spin.body.game, 'slots');
      assert.equal(spin.body.reels.length, 3);
      assert.equal(spin.body.symbols.length, 3);
      assert.equal(spin.body.payoutGNF, 2000 * spin.body.multiplier);
      assert.equal(
        spin.body.newBalanceGNF,
        100000 - 2000 + spin.body.payoutGNF,
      );

      const wallet = await call(base, 'GET', `/api/wallet/${user.userId}`, {
        token: user.token,
      });
      assert.equal(wallet.body.balanceGNF, spin.body.newBalanceGNF);
    });

    test('courses : le gagnant fait partie de l’ordre et le gain suit la cote', async () => {
      const user = await fundedUser(base, '623100003');
      const events = await call(base, 'GET', '/api/casino/racing/events');
      const moto = events.body.events.find((event) => event.id === 'moto');
      assert.ok(moto);
      const pick = moto.participants[0];
      const race = await call(base, 'POST', '/api/casino/racing/bet', {
        token: user.token,
        headers: { 'idempotency-key': 'race-test-1' },
        body: {
          eventType: 'moto',
          participantId: pick.id,
          amountGNF: 3000,
        },
      });
      assert.equal(race.status, 200, JSON.stringify(race.body));
      assert.equal(race.body.game, 'racing');
      assert.equal(race.body.eventType, 'moto');
      assert.equal(race.body.order.length, 6);
      assert.equal(new Set(race.body.order).size, 6);
      assert.equal(race.body.order[0], race.body.winnerId);
      const expectedPayout =
        race.body.winnerId === pick.id ? Math.round(3000 * pick.odds) : 0;
      assert.equal(race.body.payoutGNF, expectedPayout);
      assert.equal(
        race.body.newBalanceGNF,
        100000 - 3000 + expectedPayout,
      );
    });

    test('refuse les mises invalides, la clé manquante et le solde insuffisant', async () => {
      const user = await fundedUser(base, '623100004');
      const tooSmall = await call(base, 'POST', '/api/casino/roulette/bet', {
        token: user.token,
        headers: { 'idempotency-key': 'invalid-1' },
        body: { betType: 'red', amountGNF: 50 },
      });
      assert.equal(tooSmall.status, 400);
      assert.equal(tooSmall.body.code, 'invalid_bet');

      const unknownBet = await call(base, 'POST', '/api/casino/roulette/bet', {
        token: user.token,
        headers: { 'idempotency-key': 'invalid-2' },
        body: { betType: 'violet', amountGNF: 1000 },
      });
      assert.equal(unknownBet.status, 400);
      assert.equal(unknownBet.body.code, 'invalid_bet');

      const noKey = await call(base, 'POST', '/api/casino/roulette/bet', {
        token: user.token,
        body: { betType: 'red', amountGNF: 1000 },
      });
      assert.equal(noKey.status, 400);
      assert.equal(noKey.body.code, 'idempotency_required');

      const broke = await registerUser(base, '623100005');
      const insufficient = await call(base, 'POST', '/api/casino/roulette/bet', {
        token: broke.token,
        headers: { 'idempotency-key': 'invalid-3' },
        body: { betType: 'red', amountGNF: 1000 },
      });
      assert.equal(insufficient.status, 400);
      assert.equal(insufficient.body.code, 'insufficient_funds');
    });
  });
}

suite('casino — stockage en mémoire');
suite('casino — stockage PostgreSQL (pg-mem)', { pool: createPgMemPool() });
