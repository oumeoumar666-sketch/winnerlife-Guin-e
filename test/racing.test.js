'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TRACKS,
  VEHICLES,
  vehiclesFor,
  getTrack,
  createRacingManager,
  survivorTarget,
  rankCars,
  stepCar,
  createCar,
  FINISH_GRACE_MS,
} = require('../src/racing');

function createFakeStore() {
  const tournaments = new Map();
  const entries = new Map();
  const settlements = [];
  let sequence = 0;

  const api = {
    tournaments,
    entries,
    settlements,
    async createTournament(input) {
      sequence += 1;
      const tournament = {
        id: `tournament_test_${sequence}`,
        name: input.name,
        game: input.game,
        format: input.format,
        entryFeeGnf: input.entryFeeGnf ?? 0,
        maxPlayers: input.maxPlayers ?? 16,
        rounds: input.rounds ?? 4,
        moveTimeMs: input.moveTimeMs ?? 60000,
        status: 'open',
        prizePoolGnf: input.prizePoolGnf ?? 0,
        startsAt: null,
        createdAt: new Date(),
      };
      tournaments.set(tournament.id, tournament);
      return tournament;
    },
    async getTournament(tournamentId) {
      const tournament = tournaments.get(tournamentId);
      if (!tournament) throw Object.assign(new Error('Tournoi inconnu'), { httpStatus: 404 });
      return {
        ...tournament,
        players: [...entries.values()].filter((entry) => entry.tournamentId === tournamentId)
          .length,
      };
    },
    async updateTournament(tournamentId, patch) {
      const tournament = tournaments.get(tournamentId);
      Object.assign(tournament, patch);
      return api.getTournament(tournamentId);
    },
    async listTournamentEntries(tournamentId) {
      return [...entries.values()].filter((entry) => entry.tournamentId === tournamentId);
    },
    async refundTournamentEntry(tournamentId, userId) {
      entries.delete(`${tournamentId}|${userId}`);
    },
    async settleTournament(tournamentId, { winners }) {
      const tournament = tournaments.get(tournamentId);
      tournament.status = 'finished';
      settlements.push({ tournamentId, winners });
      return {
        tournament,
        payouts: winners.map((winner, index) => ({ ...winner, transactionId: `tx_${index}` })),
        totalPaidGNF: winners.reduce((sum, winner) => sum + winner.amountGNF, 0),
        remainingPrizePoolGNF: 0,
      };
    },
    async closeTournament(tournamentId) {
      const tournament = tournaments.get(tournamentId);
      tournament.status = 'finished';
      return tournament;
    },
    async recordAdminAudit() {},
  };
  return api;
}

function addEntries(store, tournamentId, names, { fee = 0 } = {}) {
  const userIds = [];
  names.forEach((name, index) => {
    const userId = `user_${index + 1}`;
    userIds.push(userId);
    store.entries.set(`${tournamentId}|${userId}`, {
      tournamentId,
      userId,
      displayName: name,
      phone: `62200000${index}`,
      paidTransactionId: null,
      joinedAt: new Date(),
    });
  });
  const tournament = store.tournaments.get(tournamentId);
  if (tournament) tournament.prizePoolGnf = fee * userIds.length;
  return userIds;
}

function createHarness({ countdownMs = 5000, finishGraceMs = FINISH_GRACE_MS } = {}) {
  let now = 1_800_000_000_000;
  const events = [];
  const store = createFakeStore();
  const racing = createRacingManager({
    store,
    clock: () => now,
    broadcast: (tournamentId, event, payload) => {
      events.push({ tournamentId, event, payload });
    },
    manualTicks: true,
    countdownMs,
    finishGraceMs,
  });
  return {
    racing,
    store,
    events,
    advance(ms) {
      now += ms;
    },
    now: () => now,
  };
}

function simulateRace(harness, tournamentId, { maxTicks = 8000 } = {}) {
  const { racing, advance } = harness;
  const state = racing.get(tournamentId);
  if (!state.race) return null;
  // Consomme le compte à rebours.
  advance(6000);
  return (async () => {
    await racing.tick(tournamentId);
    let ticks = 0;
    while (racing.get(tournamentId).race && ticks < maxTicks) {
      advance(50);
      await racing.tick(tournamentId);
      ticks += 1;
    }
    const rounds = racing.get(tournamentId).rounds;
    return rounds[rounds.length - 1];
  })();
}

test('les quatre circuits sont fermés et ont une longueur réaliste', () => {
  assert.equal(Object.keys(TRACKS).length, 4);
  for (const track of Object.values(TRACKS)) {
    assert.ok(track.length > 800 && track.length < 1400, `${track.id} : ${track.length}`);
    assert.ok(track.points.length > 100);
    assert.ok(track.width >= 10);
    const first = track.points[0];
    const second = track.points[1];
    const last = track.points[track.points.length - 1];
    assert.ok(Math.hypot(first.x - last.x, first.z - last.z) < 12);
    assert.ok(Math.hypot(first.x - second.x, first.z - second.z) > 1);
  }
});

test('huit modèles équilibrés par discipline', () => {
  assert.equal(vehiclesFor('f1').length, 8);
  assert.equal(vehiclesFor('moto').length, 8);
  for (const vehicle of Object.values(VEHICLES)) {
    assert.ok(vehicle.accel >= 16 && vehicle.accel <= 22);
    assert.ok(vehicle.vmax >= 50 && vehicle.vmax <= 58);
    assert.match(vehicle.color, /^#[0-9A-F]{6}$/i);
  }
});

test('le format de tournoi élimine 8, 4, 2 puis 1 pilote', () => {
  assert.equal(survivorTarget(0, 16), 8);
  assert.equal(survivorTarget(1, 8), 4);
  assert.equal(survivorTarget(2, 4), 2);
  assert.equal(survivorTarget(3, 2), 1);
});

test('la physique serveur accélère, freine et compte les tours', () => {
  const track = getTrack('baie_conakry');
  const car = createCar({
    racer: { racerId: 'user:a', userId: 'a', bot: false, name: 'A', vehicleId: 'f1_rossa' },
    slot: 0,
    track,
  });
  const race = { track, laps: 5, startedAt: 0 };
  car.input = { steer: 0, throttle: 1, brake: 0 };
  for (let i = 0; i < 40; i += 1) stepCar(car, 0.05, race);
  const afterAcceleration = car.speed;
  assert.ok(afterAcceleration > 20);
  car.input = { steer: 0, throttle: 0, brake: 1 };
  for (let i = 0; i < 20; i += 1) stepCar(car, 0.05, race);
  assert.ok(car.speed < afterAcceleration);
  assert.ok(car.lateral >= -(track.width / 2));
  assert.ok(car.lateral <= track.width / 2);
});

test('une course complète de 16 IA va jusqu’au champion en 4 manches', async () => {
  const harness = createHarness({ countdownMs: 1000 });
  const detail = await harness.racing.create({
    name: 'Grand Prix de test',
    discipline: 'f1',
    trackId: 'baie_conakry',
    laps: 5,
    entryFeeGnf: 0,
    fillWithBots: true,
  });
  const id = detail.id;

  let launches = 0;
  while (harness.racing.get(id).status !== 'finished' && launches < 6) {
    await harness.racing.launch(id);
    launches += 1;
    await simulateRace(harness, id, { maxTicks: 9000 });
  }

  const state = harness.racing.get(id);
  assert.equal(state.status, 'finished');
  assert.equal(state.rounds.length, 4);
  assert.ok(state.champion);
  assert.equal(state.rounds[0].results.length, 16);
  assert.equal(state.rounds[0].qualified.length, 8);
  assert.equal(state.rounds[1].qualified.length, 4);
  assert.equal(state.rounds[2].qualified.length, 2);
  assert.equal(state.rounds[3].qualified.length, 1);
  assert.equal(state.eliminated.length, 15);
  assert.equal(state.settled, true);
  assert.equal(state.payouts.length, 0);
  assert.equal(harness.store.tournaments.get(state.tournamentId).status, 'finished');
});

test('les prix vont aux trois premiers humains, jamais aux IA', async () => {
  const harness = createHarness({ countdownMs: 1000 });
  const detail = await harness.racing.create({
    name: 'Coupe des humains',
    discipline: 'moto',
    trackId: 'fouta_djallon',
    laps: 5,
    entryFeeGnf: 1000,
    prizeSplit: [60, 25, 15],
    fillWithBots: true,
  });
  const id = detail.id;
  const humans = addEntries(
    harness.store,
    detail.tournamentId,
    ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'],
    { fee: 1000 },
  );
  await harness.racing.setGrid(id, humans);
  harness.store.tournaments.get(detail.tournamentId).prizePoolGnf = humans.length * 1000;

  let launches = 0;
  while (harness.racing.get(id).status !== 'finished' && launches < 6) {
    await harness.racing.launch(id);
    launches += 1;
    await simulateRace(harness, id, { maxTicks: 9000 });
  }

  const state = harness.racing.get(id);
  assert.equal(state.status, 'finished');
  assert.ok(state.champion);
  assert.equal(harness.store.settlements.length, 1);
  const winners = harness.store.settlements[0].winners;
  assert.equal(winners.length, 3);
  for (const winner of winners) {
    assert.ok(humans.includes(winner.userId));
    assert.ok(winner.amountGNF > 0);
  }
  assert.deepEqual(
    winners.map((winner) => winner.amountGNF),
    [4800, 2000, 1200],
  );
});

test('les commandes d’un pilote sont validées et ne viennent jamais d’un inconnu', async () => {
  const harness = createHarness({ countdownMs: 500 });
  const detail = await harness.racing.create({
    name: 'Course pilotée',
    discipline: 'f1',
    trackId: 'kaloum_night',
    laps: 5,
    entryFeeGnf: 0,
    fillWithBots: true,
  });
  const id = detail.id;
  const [userId] = addEntries(harness.store, detail.tournamentId, ['Pilote humain']);
  await harness.racing.setGrid(id, [userId]);
  await harness.racing.setVehicle(id, userId, 'f1_papaya');
  await harness.racing.launch(id);

  harness.advance(1000);
  await harness.racing.tick(id);
  assert.equal(harness.racing.get(id).race.status, 'racing');

  const before = harness.racing
    .get(id)
    .race.cars.find((car) => car.userId === userId).traveled;
  assert.equal(
    harness.racing.setInput(id, userId, { steer: 0.3, throttle: 1, brake: 0 }),
    true,
  );
  for (let i = 0; i < 20; i += 1) {
    harness.advance(50);
    await harness.racing.tick(id);
  }
  const after = harness.racing
    .get(id)
    .race.cars.find((car) => car.userId === userId).traveled;
  assert.ok(after > before);

  assert.throws(
    () => harness.racing.setInput(id, 'user_inconnu', { throttle: 1 }),
    (error) => error.code === 'not_a_driver',
  );
});

test('un remboursement libère la place et la cagnotte', async () => {
  const { MemoryStore } = require('../src/store');
  const store = new MemoryStore({ seed: false });
  const user = store._getOrCreateUser('622000001');
  store.wallets.set(user.id, 10000);
  const tournament = await store.createTournament({
    name: 'Course payante',
    game: 'racing_f1',
    entryFeeGnf: 5000,
    maxPlayers: 16,
    rounds: 4,
    moveTimeMs: 60000,
  });
  await store.joinTournament({
    userId: user.id,
    tournamentId: tournament.id,
    idempotencyKey: 'join-1',
  });
  let stored = await store.getTournament(tournament.id);
  assert.equal(stored.prizePoolGnf, 5000);
  assert.equal(store.wallets.get(user.id), 5000);

  const refund = await store.refundTournamentEntry(tournament.id, user.id);
  assert.equal(refund.amountGNF, 5000);
  stored = await store.getTournament(tournament.id);
  assert.equal(stored.prizePoolGnf, 0);
  assert.equal(stored.players, 0);
  assert.equal(store.wallets.get(user.id), 10000);
});
