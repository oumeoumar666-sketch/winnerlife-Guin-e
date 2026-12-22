'use strict';

// Tests de la diffusion Aviator : abonnement à la salle, état personnalisé
// (pari et solde), et diffusion à chaque transition sans dépendre d'un tick.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { AviatorEngine } = require('../src/aviator');
const {
  AVIATOR_ROOM,
  createAviatorRealtime,
} = require('../src/aviator_realtime');

const START = 1_700_000_000_000;

function fakeSocket(userId = null) {
  const handlers = new Map();
  const emitted = [];
  const rooms = new Set();
  return {
    data: userId ? { userId } : {},
    emitted,
    rooms,
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
    join(room) {
      rooms.add(room);
    },
    leave(room) {
      rooms.delete(room);
    },
    async call(event, payload) {
      const handler = handlers.get(event);
      assert.ok(handler, `événement ${event} non géré`);
      let response;
      const result = handler(payload, (value) => {
        response = value;
      });
      if (result && typeof result.then === 'function') await result;
      return response;
    },
  };
}

function fakeIo() {
  const sockets = [];
  const connectionHandlers = [];
  return {
    sockets,
    on(event, fn) {
      if (event === 'connection') connectionHandlers.push(fn);
    },
    off() {},
    in(room) {
      return {
        async fetchSockets() {
          return sockets.filter((socket) => socket.rooms.has(room));
        },
      };
    },
    connect(userId = null) {
      const socket = fakeSocket(userId);
      sockets.push(socket);
      for (const handler of connectionHandlers) handler(socket);
      return socket;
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
    crashCents: 500,
  });
  return { engine, clock };
}

function setup({ wallets = {} } = {}) {
  const io = fakeIo();
  const { engine, clock } = makeEngine();
  const hub = createAviatorRealtime({
    io,
    engine,
    store: {
      async getWallet(userId) {
        return wallets[userId] ?? 0;
      },
    },
    logger: { error() {} },
  });
  return { io, engine, clock, hub };
}

const stateEvents = (socket) =>
  socket.emitted.filter((entry) => entry.event === 'aviator_state');

test('abonnement : état public sans jeton, état personnel avec jeton', async () => {
  const { io, engine, hub } = setup({
    wallets: { user_alice: 42_000 },
  });
  engine.placeBet({
    userId: 'user_alice',
    name: 'Aïcha',
    stakeGNF: 2_000,
    autoCashoutCents: 200,
  });

  const anonymous = io.connect(null);
  const ack = await anonymous.call('aviator_subscribe');
  assert.equal(ack.success, true);
  assert.equal(anonymous.rooms.has(AVIATOR_ROOM), true);

  let state = stateEvents(anonymous).at(-1).payload;
  assert.equal(state.phase, 'waiting');
  assert.equal(state.myBet, null);
  assert.equal(state.balanceGNF, null);
  assert.equal(state.bets.length, 1);

  const alice = io.connect('user_alice');
  const aliceAck = await alice.call('aviator_subscribe');
  assert.equal(aliceAck.success, true);
  state = stateEvents(alice).at(-1).payload;
  assert.equal(state.myBet.name, 'Aïcha');
  assert.equal(state.myBet.autoCashout, 2);
  assert.equal(state.balanceGNF, 42_000);
  assert.equal(state.bets.length, 1);

  hub.dispose();
});

test('diffusion : seul le joueur concerné reçoit son pari et son solde', async () => {
  const { io, engine, hub } = setup({
    wallets: { user_alice: 10_000, user_bob: 7_500 },
  });
  const alice = io.connect('user_alice');
  const bob = io.connect('user_bob');
  const spectator = io.connect(null);
  await alice.call('aviator_subscribe');
  await bob.call('aviator_subscribe');
  // Le spectateur ne s'abonne pas : il ne doit rien recevoir.

  engine.placeBet({
    userId: 'user_alice',
    name: 'Aïcha',
    stakeGNF: 1_000,
    autoCashoutCents: 150,
  });
  await hub.publish({ reason: 'bet' });

  const aliceState = stateEvents(alice).at(-1).payload;
  assert.equal(aliceState.reason, 'bet');
  assert.equal(aliceState.myBet.name, 'Aïcha');
  assert.equal(aliceState.balanceGNF, 10_000);

  const bobState = stateEvents(bob).at(-1).payload;
  assert.equal(bobState.reason, 'bet');
  assert.equal(bobState.myBet, null);
  assert.equal(bobState.balanceGNF, 7_500);
  assert.equal(bobState.bets.length, 1);

  assert.equal(stateEvents(spectator).length, 0);
  assert.equal(spectator.rooms.has(AVIATOR_ROOM), false);

  // Se désabonner coupe la diffusion.
  const before = stateEvents(bob).length;
  const left = await bob.call('aviator_unsubscribe');
  assert.equal(left.success, true);
  await hub.publish({ reason: 'update' });
  assert.equal(stateEvents(bob).length, before);
  assert.equal(stateEvents(alice).length > 1, true);

  hub.dispose();
});

test('diffusion : transitions de vol, crash et raison transmise', async () => {
  const { io, engine, clock, hub } = setup({
    wallets: { user_alice: 10_000 },
  });
  const alice = io.connect('user_alice');
  await alice.call('aviator_subscribe');
  engine.placeBet({
    userId: 'user_alice',
    name: 'Aïcha',
    stakeGNF: 1_000,
    autoCashoutCents: 150,
  });

  clock.now += 1_000;
  engine.tick(clock.now);
  clock.now += 100;
  await hub.publish({ reason: 'flight' });
  let state = stateEvents(alice).at(-1).payload;
  assert.equal(state.reason, 'flight');
  assert.equal(state.phase, 'flying');
  assert.ok(state.multiplier > 1);

  clock.now = engine.current.crashAt + 10;
  const events = engine.tick(clock.now);
  assert.equal(events.autoCashouts.length, 1);
  engine.confirmCashout(events.autoCashouts[0].betId);
  await hub.publish({ reason: 'crash' });

  state = stateEvents(alice).at(-1).payload;
  assert.equal(state.reason, 'crash');
  assert.equal(state.phase, 'crashed');
  assert.equal(state.crashMultiplier, 5);
  assert.equal(typeof state.seed, 'string');
  assert.equal(state.myBet.status, 'won');
  assert.equal(state.myBet.cashoutMultiplier, 1.5);
  assert.equal(state.myBet.payoutGNF, 1_500);

  hub.dispose();
});

test('diffusion : après dispose, plus aucun envoi', async () => {
  const { io, hub } = setup();
  const alice = io.connect('user_alice');
  await alice.call('aviator_subscribe');
  const count = stateEvents(alice).length;

  hub.dispose();
  await hub.publish({ reason: 'bet' });
  assert.equal(stateEvents(alice).length, count);
});

test('abonnement : une erreur de lecture du solde ne prive pas de l’état', async () => {
  const io = fakeIo();
  const { engine } = makeEngine();
  const hub = createAviatorRealtime({
    io,
    engine,
    store: {
      async getWallet() {
        throw new Error('wallet indisponible');
      },
    },
    logger: { error() {} },
  });
  const alice = io.connect('user_alice');
  const ack = await alice.call('aviator_subscribe');
  assert.equal(ack.success, true);
  const state = stateEvents(alice).at(-1).payload;
  assert.equal(state.balanceGNF, null);
  assert.equal(state.phase, 'waiting');
  hub.dispose();
});
