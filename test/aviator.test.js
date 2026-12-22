'use strict';

// Tests du moteur Aviator : distribution du crash, transitions de manche,
// paris, encaissement manuel ou automatique. Horloge simulée, aucun réseau.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  AviatorEngine,
  crashCentsFromUnit,
  crashCentsFromSeed,
  flightDurationMs,
  maxCashoutCentsFor,
  multiplierCentsAt,
  payoutFor,
} = require('../src/aviator');

function makeEngine(overrides = {}) {
  const clock = { now: 1_000_000 };
  const engine = new AviatorEngine({
    now: () => clock.now,
    waitingMs: 1_000,
    crashedMs: 500,
    growthPerSecond: 1,
    crashCents: 200,
    ...overrides,
  });
  return { engine, clock };
}

test('multiplicateur : départ à 1,00× puis croissance exponentielle', () => {
  assert.equal(multiplierCentsAt(0), 100);
  assert.equal(multiplierCentsAt(-50), 100);
  assert.equal(multiplierCentsAt(1_000, 1), 271); // e ≈ 2,718
  assert.ok(multiplierCentsAt(2_000, 1) > multiplierCentsAt(1_000, 1));
  assert.equal(flightDurationMs(100, 1), 0);
  assert.equal(flightDurationMs(200, 1), 694);
});

test('crash : tirage uniforme, marge maison de 3 % et plafond', () => {
  assert.equal(crashCentsFromUnit(0), 100);
  assert.equal(crashCentsFromUnit(0.5), 194);
  const capped = crashCentsFromUnit(0.999999999);
  assert.ok(capped <= 1_000_000);

  const samples = 100_000;
  for (const target of [1.5, 2, 5, 10]) {
    let wins = 0;
    for (let index = 0; index < samples; index += 1) {
      const unit = (index + 0.5) / samples;
      if (crashCentsFromUnit(unit) >= target * 100) wins += 1;
    }
    const rtp = (target * wins) / samples;
    assert.ok(
      rtp > 0.95 && rtp < 0.99,
      `rendement inattendu à ${target}× : ${rtp}`,
    );
  }
});

test('crash : la graine et la manche donnent un point reproductible', () => {
  const first = crashCentsFromSeed('graine-test', 'av_1');
  const second = crashCentsFromSeed('graine-test', 'av_1');
  const other = crashCentsFromSeed('graine-test', 'av_2');
  assert.equal(first, second);
  assert.notEqual(first, other);
  assert.ok(first >= 100 && first <= 1_000_000);
});

test('gain : plafond de 100 M GNF, quel que soit le multiplicateur', () => {
  assert.equal(maxCashoutCentsFor(1_000), 10_000_000); // 100 000×
  assert.equal(maxCashoutCentsFor(500_000), 20_000); // 200×
  assert.equal(payoutFor(500_000, 20_000), 100_000_000);
  assert.equal(payoutFor(500_000, 300_000), 100_000_000);
  assert.equal(payoutFor(1_000, 164), 1_640);
});

test('manche : attente, vol, crash, révélation de la graine et manche suivante', () => {
  const { engine, clock } = makeEngine();
  const round = engine.current;
  assert.equal(engine.phase, 'waiting');
  assert.match(round.seedHash, /^[0-9a-f]{64}$/);

  let snapshot = engine.snapshot(clock.now);
  assert.equal(snapshot.phase, 'waiting');
  assert.equal(snapshot.multiplier, 1);
  assert.equal(snapshot.seed, null);
  assert.equal(snapshot.seedHash, round.seedHash);
  assert.equal(snapshot.countdownMs, 1_000);

  clock.now += 1_000;
  let events = engine.tick(clock.now);
  assert.ok(events.startedFlight);
  assert.equal(engine.phase, 'flying');
  snapshot = engine.snapshot(clock.now + 500);
  assert.ok(snapshot.multiplier > 1.6 && snapshot.multiplier < 1.7);

  clock.now += 700; // 700 ms de vol : le crash à 2,00× survient à 694 ms
  events = engine.tick(clock.now);
  assert.ok(events.crashed);
  assert.equal(events.crashed.crashCents, 200);
  assert.equal(engine.phase, 'crashed');
  snapshot = engine.snapshot(clock.now);
  assert.equal(snapshot.phase, 'crashed');
  assert.equal(snapshot.crashMultiplier, 2);
  assert.equal(snapshot.seed, round.seed);
  assert.equal(snapshot.history[0].crashMultiplier, 2);

  clock.now += 500;
  events = engine.tick(clock.now);
  assert.ok(events.newRound);
  assert.equal(engine.phase, 'waiting');
  assert.notEqual(engine.current.id, round.id);
});

test('paris : un seul pari par manche, fermeture au décollage', () => {
  const { engine, clock } = makeEngine();
  const bet = engine.placeBet({
    userId: 'user_1',
    name: 'Aïcha',
    stakeGNF: 1_000,
  });
  assert.equal(bet.status, 'pending');
  assert.throws(
    () =>
      engine.placeBet({
        userId: 'user_1',
        name: 'Aïcha',
        stakeGNF: 2_000,
      }),
    (error) => error.code === 'bet_exists',
  );
  engine.placeBet({
    userId: 'user_2',
    name: 'Sékou',
    stakeGNF: 5_000,
    autoCashoutCents: 150,
  });

  clock.now += 1_000;
  engine.tick(clock.now);
  assert.throws(
    () =>
      engine.placeBet({
        userId: 'user_3',
        name: 'Mariam',
        stakeGNF: 1_000,
      }),
    (error) => error.code === 'betting_closed',
  );
});

test('encaissement manuel : multiplicateur courant, gain et clôture', () => {
  const { engine, clock } = makeEngine({ crashCents: 500 });
  engine.placeBet({
    userId: 'user_1',
    name: 'Aïcha',
    stakeGNF: 1_000,
  });
  engine.placeBet({
    userId: 'user_2',
    name: 'Sékou',
    stakeGNF: 2_000,
  });

  clock.now += 1_000;
  engine.tick(clock.now);
  clock.now += 500; // ≈ 1,65×
  const quote = engine.cashOut('user_1');
  assert.equal(quote.duplicated, false);
  assert.ok(quote.cashoutCents > 150 && quote.cashoutCents < 170);
  const expected = Math.round((1_000 * quote.cashoutCents) / 100);
  assert.equal(quote.payoutGNF, expected);
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet.status, 'settling');

  engine.confirmCashout(quote.betId);
  const won = engine.snapshot(clock.now, 'user_1').myBet;
  assert.equal(won.status, 'won');
  assert.equal(won.payoutGNF, expected);

  // Rejouer le même encaissement ne crédite pas deux fois.
  const replay = engine.cashOut('user_1');
  assert.equal(replay.duplicated, true);
  assert.equal(replay.payoutGNF, expected);

  // L'autre joueur attend le crash : son pari est perdu à l'instant exact.
  clock.now = engine.current.crashAt;
  engine.tick(clock.now);
  assert.equal(engine.snapshot(clock.now, 'user_2').myBet.status, 'lost');
  assert.throws(
    () => engine.cashOut('user_2'),
    (error) => error.code === 'bet_closed' || error.code === 'round_crashed',
  );

  // Après le délai d'affichage, une nouvelle manche repart à zéro.
  clock.now += 500;
  engine.tick(clock.now);
  assert.equal(engine.phase, 'waiting');
  assert.equal(engine.snapshot(clock.now, 'user_2').myBet, null);
});

test('encaissement automatique : déclenché dès la cible atteinte', () => {
  const { engine, clock } = makeEngine({ crashCents: 500 });
  engine.placeBet({
    userId: 'user_1',
    name: 'Aïcha',
    stakeGNF: 2_000,
    autoCashoutCents: 150,
  });
  clock.now += 1_000;
  engine.tick(clock.now);

  clock.now += 300; // 1,35× : trop tôt
  let events = engine.tick(clock.now);
  assert.equal(events.autoCashouts.length, 0);

  clock.now += 200; // 1,65× : la cible de 1,50× est atteinte
  events = engine.tick(clock.now);
  assert.equal(events.autoCashouts.length, 1);
  assert.equal(events.autoCashouts[0].cashoutCents, 150);
  assert.equal(events.autoCashouts[0].payoutGNF, 3_000);
  assert.equal(
    engine.snapshot(clock.now, 'user_1').myBet.status,
    'settling',
  );

  engine.confirmCashout(events.autoCashouts[0].betId);
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet.status, 'won');
});

test('encaissement automatique au tick de crash : cible atteinte honorée', () => {
  const { engine, clock } = makeEngine({ crashCents: 200 });
  engine.placeBet({
    userId: 'user_1',
    name: 'Aïcha',
    stakeGNF: 2_000,
    autoCashoutCents: 150,
  });
  // Cible au-delà du crash : la mise doit être perdue.
  engine.placeBet({
    userId: 'user_2',
    name: 'Sékou',
    stakeGNF: 1_000,
    autoCashoutCents: 250,
  });

  clock.now += 1_000;
  engine.tick(clock.now);
  // Le tick suivant arrive après le crash : aucun tick intermédiaire n'a
  // déclenché l'encaissement automatique.
  clock.now = engine.current.crashAt + 120;
  const events = engine.tick(clock.now);

  assert.ok(events.crashed);
  assert.equal(events.crashed.crashCents, 200);
  assert.equal(events.autoCashouts.length, 1);
  assert.equal(events.autoCashouts[0].userId, 'user_1');
  assert.equal(events.autoCashouts[0].cashoutCents, 150);
  assert.equal(events.autoCashouts[0].payoutGNF, 3_000);
  assert.equal(
    engine.snapshot(clock.now, 'user_1').myBet.status,
    'settling',
  );
  assert.equal(engine.snapshot(clock.now, 'user_2').myBet.status, 'lost');

  engine.confirmCashout(events.autoCashouts[0].betId);
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet.status, 'won');
});

test('encaissement manuel : le tick de crash n’est pas consommé par cashOut', () => {
  const { engine, clock } = makeEngine({ crashCents: 500 });
  engine.placeBet({ userId: 'user_1', name: 'Aïcha', stakeGNF: 1_000 });
  engine.placeBet({ userId: 'user_2', name: 'Sékou', stakeGNF: 2_000 });

  clock.now += 1_000;
  engine.tick(clock.now);
  clock.now = engine.current.crashAt;

  // À l'instant exact du crash, le serveur refuse sans faire avancer la
  // manche : le runner doit encore voir et persister la transition.
  assert.throws(
    () => engine.cashOut('user_1'),
    (error) => error.code === 'round_crashed',
  );
  assert.equal(engine.phase, 'flying');
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet.status, 'pending');

  // Juste avant le crash, l'encaissement manuel reste possible.
  clock.now = engine.current.crashAt - 1;
  const quote = engine.cashOut('user_2');
  assert.equal(quote.cashoutCents, 499);
  engine.confirmCashout(quote.betId);

  clock.now = engine.current.crashAt;
  const events = engine.tick(clock.now);
  assert.ok(events.crashed);
  assert.equal(engine.phase, 'crashed');
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet.status, 'lost');
  assert.equal(engine.snapshot(clock.now, 'user_2').myBet.status, 'won');
});

test('historique : reprise triée, bornée et sans doublon', () => {
  const { engine, clock } = makeEngine();
  const restored = engine.restoreHistory([
    {
      roundId: 'av_old',
      seed: 'graine-1',
      seedHash: 'a'.repeat(64),
      crashCents: 150,
      crashedAt: 1_000,
    },
    {
      id: 'av_new',
      seed: 'graine-2',
      seedHash: 'b'.repeat(64),
      crashCents: 250,
      crashedAt: 3_000,
    },
    {
      roundId: 'av_mid',
      seed: 'graine-3',
      seedHash: 'c'.repeat(64),
      crashCents: 200,
      crashedAt: 2_000,
    },
    // Entrées ignorées : incomplète, non terminée, multiplicateur invalide.
    { roundId: 'av_bad_1', crashCents: 200, crashedAt: 4_000 },
    {
      roundId: 'av_bad_2',
      seed: 'graine-4',
      seedHash: 'd'.repeat(64),
      crashCents: 200,
      status: 'flying',
      crashedAt: 4_000,
    },
    {
      roundId: 'av_bad_3',
      seed: 'graine-5',
      seedHash: 'e'.repeat(64),
      crashCents: 0,
      crashedAt: 4_000,
    },
  ]);
  assert.equal(restored, 3);
  assert.equal(engine.restoreHistory([]), 0);
  assert.equal(
    engine.restoreHistory([
      {
        roundId: 'av_old',
        seed: 'graine-1',
        seedHash: 'a'.repeat(64),
        crashCents: 150,
        crashedAt: 1_000,
      },
    ]),
    0,
  );

  const history = engine.snapshot(clock.now).history;
  assert.deepEqual(
    history.map((entry) => entry.roundId),
    ['av_new', 'av_mid', 'av_old'],
  );
  assert.equal(history[0].seed, 'graine-2');
  assert.equal(history[0].crashMultiplier, 2.5);
});

test('instantané : joueurs, mises cumulées et graine révélée au crash', () => {
  const { engine, clock } = makeEngine({ crashCents: 500 });
  engine.placeBet({ userId: 'user_1', name: 'Aïcha', stakeGNF: 1_000 });
  engine.placeBet({ userId: 'user_2', name: 'Sékou', stakeGNF: 2_500 });

  let snapshot = engine.snapshot(clock.now, 'user_1');
  assert.equal(snapshot.playersCount, 2);
  assert.equal(snapshot.totalStakedGNF, 3_500);
  assert.equal(snapshot.bets.length, 2);
  assert.equal(snapshot.myBet.name, 'Aïcha');
  assert.equal(snapshot.crashedAt, null);

  clock.now += 1_000;
  engine.tick(clock.now);
  clock.now = engine.current.crashAt;
  engine.tick(clock.now);
  snapshot = engine.snapshot(clock.now, 'user_1');
  assert.equal(snapshot.phase, 'crashed');
  assert.equal(snapshot.crashedAt, engine.current.crashedAt);
  assert.equal(typeof snapshot.seed, 'string');
  assert.equal(snapshot.seed.length, 32);
  assert.equal(snapshot.bets.every((bet) => bet.status === 'lost'), true);
});

test('annulation : un incident de crédit remet le pari en attente', () => {
  const { engine, clock } = makeEngine({ crashCents: 500 });
  engine.placeBet({
    userId: 'user_1',
    name: 'Aïcha',
    stakeGNF: 1_000,
  });
  clock.now += 1_000;
  engine.tick(clock.now);
  clock.now += 200;
  const quote = engine.cashOut('user_1');
  engine.cancelCashout(quote.betId);
  const bet = engine.snapshot(clock.now, 'user_1').myBet;
  assert.equal(bet.status, 'pending');
  assert.equal(bet.cashoutMultiplier, null);

  engine.removeBet('user_1');
  assert.equal(engine.snapshot(clock.now, 'user_1').myBet, null);
});
