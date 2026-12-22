'use strict';

// Tests du moteur de casino : règles de paiement, tirages injectés et
// rendement théorique. Aucun réseau, aucune base : uniquement les fonctions
// pures de src/casino.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const casino = require('../src/casino');

test('roulette : un numéro plein paie 36 fois la mise', () => {
  const result = casino.playRoulette(
    { betType: 'number', betValue: 17, amountGNF: 1000 },
    { draw: () => 17 },
  );
  assert.equal(result.number, 17);
  assert.equal(result.color, 'black');
  assert.equal(result.multiplier, 36);
  assert.equal(result.payoutGNF, 36000);
  assert.equal(result.netGNF, 35000);
  assert.equal(result.won, true);
});

test('roulette : le zéro fait perdre les paris extérieurs', () => {
  for (const betType of ['red', 'black', 'even', 'odd', 'low', 'high']) {
    const result = casino.playRoulette(
      { betType, amountGNF: 1000 },
      { draw: () => 0 },
    );
    assert.equal(result.number, 0);
    assert.equal(result.color, 'green');
    assert.equal(result.payoutGNF, 0, `${betType} doit perdre sur le zéro`);
  }
  assert.equal(
    casino.playRoulette(
      { betType: 'number', betValue: 0, amountGNF: 1000 },
      { draw: () => 0 },
    ).payoutGNF,
    36000,
  );
});

test('roulette : couleurs, pair/impair et douzaines', () => {
  assert.equal(
    casino.playRoulette({ betType: 'red', amountGNF: 500 }, { draw: () => 16 }).payoutGNF,
    1000,
  );
  assert.equal(
    casino.playRoulette({ betType: 'black', amountGNF: 500 }, { draw: () => 17 }).payoutGNF,
    1000,
  );
  assert.equal(
    casino.playRoulette({ betType: 'even', amountGNF: 500 }, { draw: () => 18 }).payoutGNF,
    1000,
  );
  assert.equal(
    casino.playRoulette({ betType: 'odd', amountGNF: 500 }, { draw: () => 17 }).payoutGNF,
    1000,
  );
  assert.equal(
    casino.playRoulette({ betType: 'low', amountGNF: 500 }, { draw: () => 18 }).payoutGNF,
    1000,
  );
  assert.equal(
    casino.playRoulette({ betType: 'high', amountGNF: 500 }, { draw: () => 19 }).payoutGNF,
    1000,
  );
  assert.equal(
    casino.playRoulette(
      { betType: 'dozen', betValue: 2, amountGNF: 500 },
      { draw: () => 17 },
    ).payoutGNF,
    1500,
  );
  assert.equal(
    casino.playRoulette(
      { betType: 'column', betValue: 2, amountGNF: 500 },
      { draw: () => 17 },
    ).payoutGNF,
    1500,
  );
});

test('roulette : refuse les paris et les mises invalides', () => {
  assert.throws(
    () => casino.playRoulette({ betType: 'violet', amountGNF: 1000 }),
    (error) => error.code === 'invalid_bet',
  );
  assert.throws(
    () => casino.playRoulette({ betType: 'number', betValue: 37, amountGNF: 1000 }),
    (error) => error.code === 'invalid_bet',
  );
  assert.throws(
    () => casino.playRoulette({ betType: 'dozen', betValue: 4, amountGNF: 1000 }),
    (error) => error.code === 'invalid_bet',
  );
  assert.throws(
    () => casino.playRoulette({ betType: 'red', amountGNF: 99 }),
    (error) => error.code === 'invalid_bet',
  );
  assert.throws(
    () => casino.playRoulette({ betType: 'red', amountGNF: 1.5 }),
    (error) => error.code === 'invalid_bet',
  );
  assert.throws(
    () => casino.playRoulette({ betType: 'red', amountGNF: 500001 }),
    (error) => error.code === 'invalid_bet',
  );
});

test('machine à sous : trois symboles identiques', () => {
  const seven = casino.playSlots(
    { amountGNF: 1000 },
    { drawSymbol: () => 'sept' },
  );
  assert.equal(seven.multiplier, 25);
  assert.equal(seven.payoutGNF, 25000);

  const diamond = casino.playSlots(
    { amountGNF: 1000 },
    { drawSymbol: () => 'diamant' },
  );
  assert.equal(diamond.multiplier, 50);
  assert.equal(diamond.payoutGNF, 50000);
});

test('machine à sous : paires et absence de paire', () => {
  const symbols = ['cerise', 'cerise', 'citron'];
  assert.equal(casino.slotsMultiplier(symbols), 2);
  assert.equal(casino.slotsMultiplier(['citron', 'citron', 'cerise']), 1);
  assert.equal(casino.slotsMultiplier(['cerise', 'citron', 'cloche']), 0);
  assert.equal(casino.slotsMultiplier(['cerise', 'citron', 'cerise']), 2);
});

test('machine à sous : refuse un symbole inconnu', () => {
  assert.throws(() => casino.slotsMultiplier(['cerise', 'inconnu', 'citron']));
});

test('machine à sous : rendement théorique proche de 96 %', () => {
  const total = casino.SLOT_SYMBOLS.reduce(
    (sum, symbol) => sum + symbol.weight,
    0,
  );
  const probabilities = new Map(
    casino.SLOT_SYMBOLS.map((symbol) => [symbol.code, symbol.weight / total]),
  );
  const triple = casino.SLOT_SYMBOLS.reduce(
    (sum, symbol) =>
      sum + probabilities.get(symbol.code) ** 3 * symbol.tripleMultiplier,
    0,
  );
  const cherryPair = 3 * probabilities.get('cerise') ** 2 * (1 - probabilities.get('cerise')) * 2;
  const otherPair =
    3 *
    casino.SLOT_SYMBOLS.filter((symbol) => symbol.code !== 'cerise').reduce(
      (sum, symbol) => sum + probabilities.get(symbol.code) ** 2 * (1 - probabilities.get(symbol.code)),
      0,
    ) *
    1;
  const rtp = triple + cherryPair + otherPair;
  assert.ok(rtp > 0.9 && rtp < 1, `RTP inattendu : ${rtp}`);
});

test('la configuration publique ne propose plus de courses', () => {
  const config = casino.publicConfig();
  assert.equal(config.minBetGNF, 100);
  assert.equal(config.maxBetGNF, 500000);
  assert.equal(config.racing, undefined);
  assert.equal(casino.RACING_EVENTS, undefined);
  assert.equal(casino.playRace, undefined);
});
