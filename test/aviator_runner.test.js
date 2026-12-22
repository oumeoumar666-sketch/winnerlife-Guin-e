'use strict';

// Tests du runner Aviator : reprise de l'historique, ordre des écritures au
// crash (encaissements automatiques avant les pertes) et diffusion des
// transitions. Aucune horloge réelle, aucun réseau.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { AviatorEngine, createAviatorRunner } = require('../src/aviator');

const START = 1_700_000_000_000;

function makeStore(overrides = {}) {
  const calls = [];
  return {
    calls,
    async refundPendingAviatorBets() {
      calls.push(['refund']);
      return overrides.refunded ?? 0;
    },
    async closeStaleAviatorRounds() {
      calls.push(['close']);
      return 0;
    },
    async recentAviatorRounds(limit) {
      calls.push(['recent', limit]);
      return overrides.rounds ?? [];
    },
    async createAviatorRound(round) {
      calls.push(['create', round.id]);
    },
    async recordAviatorFlight(roundId) {
      calls.push(['flight', roundId]);
    },
    async recordAviatorCrash(roundId, payload) {
      calls.push(['crash', roundId, payload.crashCents]);
    },
    async loseAviatorBets(roundId) {
      calls.push(['lose', roundId]);
      return 0;
    },
    async settleAviatorBet({ betId, cashoutCents }) {
      calls.push(['settle', betId, cashoutCents]);
      if (overrides.settleError) throw overrides.settleError;
      return { balanceGNF: 12_345 };
    },
  };
}

function makeEngine() {
  const clock = { now: START };
  const engine = new AviatorEngine({
    now: () => clock.now,
    waitingMs: 1_000,
    crashedMs: 500,
    growthPerSecond: 1,
    crashCents: 200,
  });
  return { engine, clock };
}

test('démarrage : rembourse, clôt les manches mortes, recharge l’historique', async () => {
  const { engine, clock } = makeEngine();
  const store = makeStore({
    refunded: 2,
    rounds: [
      {
        roundId: 'av_avant_redemarrage',
        seed: 'graine-avant',
        seedHash: 'f'.repeat(64),
        crashCents: 175,
        status: 'crashed',
        crashedAt: START - 60_000,
      },
    ],
  });
  const logger = { error() {}, warn() {} };
  const runner = createAviatorRunner({ engine, store, logger });

  await runner.boot();

  assert.deepEqual(
    store.calls.map((call) => call[0]),
    ['refund', 'close', 'recent', 'create'],
  );
  assert.equal(store.calls[2][1], engine.historyLimit);
  assert.equal(store.calls[3][1], engine.current.id);
  assert.equal(engine.snapshot(clock.now).history[0].roundId, 'av_avant_redemarrage');
});

test('crash : l’encaissement automatique est crédité avant les pertes', async () => {
  const { engine, clock } = makeEngine();
  const store = makeStore();
  const broadcasts = [];
  const runner = createAviatorRunner({
    engine,
    store,
    onEvents: (events) => broadcasts.push(events),
  });

  await runner.boot();
  store.calls.length = 0;
  engine.placeBet({
    userId: 'user_1',
    name: 'Aïcha',
    stakeGNF: 2_000,
    autoCashoutCents: 150,
  });
  engine.placeBet({
    userId: 'user_2',
    name: 'Sékou',
    stakeGNF: 1_000,
    autoCashoutCents: 300,
  });

  clock.now += 1_000;
  await runner.tick();
  assert.equal(engine.phase, 'flying');
  assert.equal(broadcasts.length, 1);
  assert.ok(broadcasts[0].startedFlight);

  // Le tick arrive après le crash : l'auto-encaissement à 1,50× doit être
  // réglé, puis la mise restante perdue.
  clock.now = engine.current.crashAt + 50;
  await runner.tick();

  const settleIndex = store.calls.findIndex((call) => call[0] === 'settle');
  const loseIndex = store.calls.findIndex((call) => call[0] === 'lose');
  const crashIndex = store.calls.findIndex((call) => call[0] === 'crash');
  assert.ok(settleIndex >= 0, 'settleAviatorBet doit être appelé');
  assert.ok(loseIndex > settleIndex, 'les pertes passent après le crédit');
  assert.ok(crashIndex >= 0);
  assert.equal(store.calls[settleIndex][2], 150);
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet.status, 'won');
  assert.equal(engine.snapshot(clock.now, 'user_2').myBet.status, 'lost');

  const crashBroadcast = broadcasts.at(-1);
  assert.ok(crashBroadcast.crashed);
  assert.equal(crashBroadcast.autoCashouts.length, 1);
  assert.equal(crashBroadcast.autoCashouts[0].userId, 'user_1');
  assert.equal(crashBroadcast.autoCashouts[0].balanceGNF, 12_345);
});

test('tick ordinaire : aucune écriture ni diffusion inutile', async () => {
  const { engine, clock } = makeEngine();
  const store = makeStore();
  const broadcasts = [];
  const runner = createAviatorRunner({
    engine,
    store,
    onEvents: (events) => broadcasts.push(events),
  });

  await runner.boot();
  store.calls.length = 0;
  engine.placeBet({ userId: 'user_1', name: 'Aïcha', stakeGNF: 1_000 });

  clock.now += 1_000;
  await runner.tick(); // décollage : une écriture et une diffusion
  assert.equal(store.calls.length, 1);
  assert.equal(broadcasts.length, 1);

  clock.now += 100;
  await runner.tick(); // vol sans transition
  assert.equal(store.calls.length, 1);
  assert.equal(broadcasts.length, 1);
});

test('diffusion : une erreur du listener ne bloque pas la manche suivante', async () => {
  const { engine, clock } = makeEngine();
  const store = makeStore();
  const errors = [];
  const runner = createAviatorRunner({
    engine,
    store,
    onEvents: () => {
      throw new Error('client cassé');
    },
    logger: { error: (...args) => errors.push(args), warn() {} },
  });

  await runner.boot();
  clock.now += 1_000;
  await runner.tick();
  assert.equal(engine.phase, 'flying');
  assert.ok(errors.some((args) => String(args[0]).includes('diffusion')));

  clock.now = engine.current.crashAt;
  await runner.tick();
  assert.equal(engine.phase, 'crashed');

  clock.now += 500;
  await runner.tick();
  assert.equal(engine.phase, 'waiting');
  assert.ok(store.calls.some((call) => call[0] === 'create'));
});

test('échec de crédit automatique : le pari est annulé, la perte est écrite', async () => {
  const { engine, clock } = makeEngine();
  const store = makeStore({ settleError: new Error('base indisponible') });
  const runner = createAviatorRunner({
    engine,
    store,
    logger: { error() {}, warn() {} },
  });

  await runner.boot();
  engine.placeBet({
    userId: 'user_1',
    name: 'Aïcha',
    stakeGNF: 1_000,
    autoCashoutCents: 150,
  });

  clock.now += 1_000;
  await runner.tick();
  clock.now = engine.current.crashAt + 10;
  await runner.tick();

  assert.ok(store.calls.some((call) => call[0] === 'settle'));
  assert.ok(store.calls.some((call) => call[0] === 'lose'));
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet.status, 'pending');
});
