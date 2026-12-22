'use strict';

// Tests HTTP d'Aviator : le moteur tourne sur une horloge simulée pour que les
// manches soient déterministes. La suite vérifie le débit, l'encaissement, la
// perte au crash, l'encaissement automatique et le remboursement au redémarrage,
// sur stockage mémoire puis PostgreSQL (pg-mem).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: ioClient } = require('socket.io-client');

const { buildServer } = require('../server');

const ADMIN = 'jeton-admin-aviator';
const START = 1_700_000_000_000;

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
  return user;
}

async function wallet(base, user) {
  const response = await call(base, 'GET', `/api/wallet/${user.userId}`, {
    token: user.token,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.balanceGNF;
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Condition temps réel non atteinte');
}

function suite(name, options) {
  describe(name, () => {
    let built;
    let base;
    const clock = { now: START };

    /** Avance jusqu'à une nouvelle manche en attente. */
    async function freshRound() {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const engine = built.aviator;
        if (engine.phase === 'waiting' && engine.current.waitingEndsAt > clock.now) {
          return;
        }
        if (engine.phase === 'waiting') {
          clock.now = engine.current.waitingStartedAt;
        } else if (engine.phase === 'flying') {
          clock.now = engine.current.crashAt;
        } else if (engine.phase === 'crashed') {
          clock.now = engine.current.crashedAt + engine.crashedMs;
        }
        await built.aviatorRunner.tick();
      }
      throw new Error('Impossible d’ouvrir une manche Aviator');
    }

    before(async () => {
      built = await buildServer({
        pool: options?.pool ?? null,
        seed: true,
        exposeCodes: true,
        adminToken: ADMIN,
        aviator: {
          now: () => clock.now,
          waitingMs: 1_000,
          crashedMs: 500,
          growthPerSecond: 1,
          crashCents: 500,
        },
      });
      base = await listen(built.server);
    });

    after(async () => stop(built));

    test('configuration et état : Aviator visible, pari refusé sans session', async () => {
      const config = await call(base, 'GET', '/api/casino/config');
      assert.equal(config.status, 200);
      assert.equal(config.body.aviator.maxMultiplier, 10000);
      assert.equal(config.body.aviator.minAutoCashout, 1.01);

      const anonymous = await call(base, 'GET', '/api/casino/aviator/state');
      assert.equal(anonymous.status, 401);

      const user = await fundedUser(base, '623200001');
      const state = await call(base, 'GET', '/api/casino/aviator/state', {
        token: user.token,
      });
      assert.equal(state.status, 200, JSON.stringify(state.body));
      assert.equal(state.body.phase, 'waiting');
      assert.match(state.body.seedHash, /^[0-9a-f]{64}$/);
      assert.equal(state.body.seed, null);
      assert.equal(state.body.multiplier, 1);
      assert.equal(state.body.balanceGNF, 100000);
      assert.equal(state.body.myBet, null);
    });

    test('pari : débit unique, une mise par manche, encaissement manuel', async () => {
      await freshRound();
      const alice = await fundedUser(base, '623200002');
      const bob = await fundedUser(base, '623200003');

      const bet = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: alice.token,
        headers: { 'idempotency-key': 'aviator-manual-1' },
        body: { amountGNF: 1_000 },
      });
      assert.equal(bet.status, 200, JSON.stringify(bet.body));
      assert.equal(bet.body.bet.stakeGNF, 1_000);
      assert.equal(bet.body.newBalanceGNF, 99_000);
      assert.equal(bet.body.duplicated, false);

      const replay = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: alice.token,
        headers: { 'idempotency-key': 'aviator-manual-1' },
        body: { amountGNF: 1_000 },
      });
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.duplicated, true);
      assert.equal(replay.body.newBalanceGNF, 99_000);

      const second = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: alice.token,
        headers: { 'idempotency-key': 'aviator-manual-2' },
        body: { amountGNF: 1_000 },
      });
      assert.equal(second.status, 409);
      assert.equal(second.body.code, 'bet_exists');
      assert.equal(await wallet(base, alice), 99_000);

      const bobBet = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: bob.token,
        headers: { 'idempotency-key': 'aviator-manual-bob' },
        body: { amountGNF: 2_000 },
      });
      assert.equal(bobBet.status, 200, JSON.stringify(bobBet.body));

      clock.now = built.aviator.current.waitingEndsAt;
      await built.aviatorRunner.tick();
      assert.equal(built.aviator.phase, 'flying');

      const flying = await call(base, 'GET', '/api/casino/aviator/state', {
        token: alice.token,
      });
      assert.equal(flying.body.phase, 'flying');
      assert.equal(flying.body.myBet.status, 'pending');
      assert.equal(flying.body.balanceGNF, 99_000);

      // Paris fermés dès le décollage.
      const late = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: (await fundedUser(base, '623200004')).token,
        headers: { 'idempotency-key': 'aviator-late' },
        body: { amountGNF: 1_000 },
      });
      assert.equal(late.status, 409);
      assert.equal(late.body.code, 'betting_closed');

      clock.now += 500;
      const cashout = await call(base, 'POST', '/api/casino/aviator/cashout', {
        token: alice.token,
      });
      assert.equal(cashout.status, 200, JSON.stringify(cashout.body));
      assert.equal(cashout.body.duplicated, false);
      assert.ok(cashout.body.multiplier > 1.5 && cashout.body.multiplier < 1.7);
      const expectedPayout = Math.round(1_000 * cashout.body.multiplier);
      assert.equal(cashout.body.payoutGNF, expectedPayout);
      assert.equal(cashout.body.newBalanceGNF, 99_000 + expectedPayout);
      assert.equal(cashout.body.transaction.kind, 'casino_bet');

      const replayCashout = await call(
        base,
        'POST',
        '/api/casino/aviator/cashout',
        { token: alice.token },
      );
      assert.equal(replayCashout.status, 200);
      assert.equal(replayCashout.body.duplicated, true);
      assert.equal(replayCashout.body.payoutGNF, expectedPayout);
      assert.equal(replayCashout.body.newBalanceGNF, 99_000 + expectedPayout);
      assert.equal(await wallet(base, alice), 99_000 + expectedPayout);

      // Bob n'a pas encaissé : le crash perd sa mise, sans nouveau débit.
      clock.now = built.aviator.current.crashAt;
      await built.aviatorRunner.tick();
      assert.equal(built.aviator.phase, 'crashed');

      const afterCrash = await call(base, 'GET', '/api/casino/aviator/state', {
        token: bob.token,
      });
      assert.equal(afterCrash.body.phase, 'crashed');
      assert.equal(afterCrash.body.myBet.status, 'lost');
      assert.equal(afterCrash.body.myBet.payoutGNF, 0);
      assert.equal(afterCrash.body.crashMultiplier, 5);
      assert.equal(typeof afterCrash.body.seed, 'string');
      assert.equal(afterCrash.body.nextRoundInMs >= 0, true);
      assert.equal(await wallet(base, bob), 98_000);

      const noCash = await call(base, 'POST', '/api/casino/aviator/cashout', {
        token: bob.token,
      });
      assert.equal(noCash.status, 409);
      assert.ok(['bet_closed', 'round_crashed'].includes(noCash.body.code));
    });

    test('encaissement automatique : cible atteinte, crédit unique', async () => {
      await freshRound();
      const user = await fundedUser(base, '623200005');
      const bet = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: user.token,
        headers: { 'idempotency-key': 'aviator-auto-1' },
        body: { amountGNF: 2_000, autoCashout: 1.5 },
      });
      assert.equal(bet.status, 200, JSON.stringify(bet.body));
      assert.equal(bet.body.bet.autoCashout, 1.5);
      assert.equal(bet.body.newBalanceGNF, 98_000);

      clock.now = built.aviator.current.waitingEndsAt;
      await built.aviatorRunner.tick();
      clock.now += 300; // 1,35× : cible non atteinte
      await built.aviatorRunner.tick();
      assert.equal(await wallet(base, user), 98_000);

      clock.now += 200; // 1,65× : encaissement automatique à 1,50×
      await built.aviatorRunner.tick();
      assert.equal(await wallet(base, user), 101_000);

      const state = await call(base, 'GET', '/api/casino/aviator/state', {
        token: user.token,
      });
      assert.equal(state.body.myBet.status, 'won');
      assert.equal(state.body.myBet.cashoutMultiplier, 1.5);
      assert.equal(state.body.myBet.payoutGNF, 3_000);

      // Un tick supplémentaire ne recrédite pas.
      await built.aviatorRunner.tick();
      assert.equal(await wallet(base, user), 101_000);
    });

    test('temps réel : l’état poussé suit pari, encaissement et crash', async () => {
      await freshRound();
      const user = await fundedUser(base, '623200009');
      const socket = ioClient(base, {
        transports: ['websocket'],
        reconnection: false,
        auth: { token: user.token },
        timeout: 3_000,
      });
      const states = [];
      const errors = [];
      socket.on('aviator_state', (state) => states.push(state));
      socket.on('aviator_error', (error) => errors.push(error));

      try {
        await new Promise((resolve, reject) => {
          socket.on('connect', resolve);
          socket.on('connect_error', reject);
        });
        const ack = await new Promise((resolve) =>
          socket.emit('aviator_subscribe', {}, resolve),
        );
        assert.equal(ack.success, true, JSON.stringify(errors));

        await waitFor(() => states.length > 0);
        let state = states.at(-1);
        assert.equal(state.phase, 'waiting');
        assert.equal(state.balanceGNF, 100_000);
        assert.equal(state.myBet, null);

        const bet = await call(base, 'POST', '/api/casino/aviator/bet', {
          token: user.token,
          headers: { 'idempotency-key': 'aviator-realtime-1' },
          body: { amountGNF: 1_000 },
        });
        assert.equal(bet.status, 200, JSON.stringify(bet.body));

        await waitFor(() => states.at(-1)?.myBet?.status === 'pending');
        state = states.at(-1);
        assert.equal(state.reason, 'bet');
        assert.equal(state.myBet.stakeGNF, 1_000);
        assert.equal(state.balanceGNF, 99_000);

        clock.now = built.aviator.current.waitingEndsAt;
        await built.aviatorRunner.tick();
        await waitFor(() => states.at(-1)?.phase === 'flying');

        clock.now += 400;
        const cashout = await call(
          base,
          'POST',
          '/api/casino/aviator/cashout',
          { token: user.token },
        );
        assert.equal(cashout.status, 200, JSON.stringify(cashout.body));

        await waitFor(() => states.at(-1)?.myBet?.status === 'won');
        state = states.at(-1);
        assert.equal(state.reason, 'cashout');
        assert.equal(state.myBet.cashoutMultiplier, cashout.body.multiplier);
        assert.equal(state.balanceGNF, cashout.body.newBalanceGNF);

        clock.now = built.aviator.current.crashAt;
        await built.aviatorRunner.tick();
        await waitFor(() => states.at(-1)?.phase === 'crashed');
        state = states.at(-1);
        assert.equal(state.reason, 'crash');
        assert.equal(state.crashMultiplier, 5);
        assert.equal(typeof state.seed, 'string');
      } finally {
        socket.close();
      }
    });

    test('remboursement : un pari en attente est restitué une seule fois', async () => {
      await freshRound();
      const user = await fundedUser(base, '623200006');
      const placed = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: user.token,
        headers: { 'idempotency-key': 'aviator-refund-1' },
        body: { amountGNF: 5_000 },
      });
      assert.equal(placed.status, 200, JSON.stringify(placed.body));
      assert.equal(await wallet(base, user), 95_000);

      const refunded = await built.store.refundPendingAviatorBets();
      assert.equal(refunded, 1);
      assert.equal(await wallet(base, user), 100_000);
      assert.equal(await built.store.refundPendingAviatorBets(), 0);
      assert.equal(await wallet(base, user), 100_000);

      const history = await call(
        base,
        'GET',
        `/api/wallet/${user.userId}/transactions`,
        { token: user.token },
      );
      const refundLine = history.body.transactions.find(
        (transaction) =>
          transaction.kind === 'casino_bet' && transaction.amountGNF === 5_000,
      );
      assert.ok(refundLine, 'le remboursement doit apparaître au journal');
    });

    test('refus : auto-encaissement hors bornes, mise invalide, solde insuffisant', async () => {
      await freshRound();
      const user = await fundedUser(base, '623200007');

      const autoTooLow = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: user.token,
        headers: { 'idempotency-key': 'aviator-invalid-auto' },
        body: { amountGNF: 1_000, autoCashout: 1 },
      });
      assert.equal(autoTooLow.status, 400);
      assert.equal(autoTooLow.body.code, 'invalid_auto_cashout');

      const tooSmall = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: user.token,
        headers: { 'idempotency-key': 'aviator-invalid-stake' },
        body: { amountGNF: 50 },
      });
      assert.equal(tooSmall.status, 400);
      assert.equal(tooSmall.body.code, 'invalid_bet');

      const noKey = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: user.token,
        body: { amountGNF: 1_000 },
      });
      assert.equal(noKey.status, 400);
      assert.equal(noKey.body.code, 'idempotency_required');

      const broke = await registerUser(base, '623200008');
      const insufficient = await call(base, 'POST', '/api/casino/aviator/bet', {
        token: broke.token,
        headers: { 'idempotency-key': 'aviator-insufficient' },
        body: { amountGNF: 1_000 },
      });
      assert.equal(insufficient.status, 400);
      assert.equal(insufficient.body.code, 'insufficient_funds');

      // Aucune de ces tentatives n'a débité le joueur financé.
      assert.equal(await wallet(base, user), 100_000);
    });
  });
}

suite('aviator — stockage en mémoire');
suite('aviator — stockage PostgreSQL (pg-mem)', { pool: createPgMemPool() });
