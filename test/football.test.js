'use strict';

// Règles pures du football (validation admin, cotes, évaluation des sélections,
// gains, libellés) et cas limites du stockage mémoire (fermeture au coup
// d'envoi, filtres de liste) sur horloge simulée.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const football = require('../src/football');
const { MemoryStore } = require('../src/store');

const FUTURE = new Date(Date.now() + 3_600_000).toISOString();

function matchInput(overrides = {}) {
  return {
    homeTeam: 'Horoya AC',
    awayTeam: 'Hafia FC',
    competition: 'Ligue 1 Guinée',
    startsAt: FUTURE,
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
  };
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    assert.ok(error instanceof Error);
    return true;
  });
}

describe('football — marchés, cotes et saisies administrateur', () => {
  test('création : les trois marchés sont activés par défaut', () => {
    const fields = football.resolveMatchFields(matchInput(), {
      now: Date.now(),
    });
    assert.equal(fields.homeTeam, 'Horoya AC');
    assert.equal(fields.awayTeam, 'Hafia FC');
    assert.equal(fields.competition, 'Ligue 1 Guinée');
    assert.equal(fields.markets.matchResult, true);
    assert.equal(fields.markets.doubleChance, true);
    assert.equal(fields.markets.totals, true);
    assert.equal(fields.markets.totalsLineMilli, 2500);
    assert.equal(fields.markets.oddsMilli.home, 1850);
    assert.equal(fields.markets.oddsMilli.homeOrDraw, 1250);
    assert.equal(fields.markets.oddsMilli.under, 1900);
  });

  test('création : marchés désactivables et cotes exigées pour chaque marché actif', () => {
    const fields = football.resolveMatchFields(
      {
        ...matchInput(),
        markets: { matchResult: true, doubleChance: false, totals: false },
        odds: { home: 1.85, draw: 3.4, away: 4.2 },
      },
      { now: Date.now() },
    );
    assert.equal(fields.markets.matchResult, true);
    assert.equal(fields.markets.doubleChance, false);
    assert.equal(fields.markets.totals, false);
    assert.equal(fields.markets.oddsMilli.home, 1850);
    assert.equal(fields.markets.oddsMilli.homeOrDraw, null);
    assert.equal(fields.markets.oddsMilli.over, null);

    expectCode(
      () =>
        football.resolveMatchFields(
          {
            ...matchInput(),
            markets: { matchResult: true, doubleChance: false, totals: false },
            odds: { home: 1.85, draw: 3.4 },
          },
          { now: Date.now() },
        ),
      'missing_odds',
    );

    expectCode(
      () =>
        football.resolveMatchFields(
          {
            ...matchInput(),
            markets: { matchResult: false, doubleChance: false, totals: false },
            odds: {},
          },
          { now: Date.now() },
        ),
      'no_markets',
    );

    expectCode(
      () =>
        football.resolveMatchFields(
          {
            ...matchInput(),
            markets: { matchResult: true, doubleChance: false, totals: false },
            odds: {
              home: 1.85,
              draw: 3.4,
              away: 4.2,
              over: 1.9,
            },
          },
          { now: Date.now() },
        ),
      'market_disabled',
    );
  });

  test('mise à jour : fusion partielle des marchés, cotes et ligne', () => {
    const previous = football.resolveMatchFields(matchInput(), {
      now: Date.now(),
    });
    const updated = football.resolveMatchFields(
      { odds: { home: 2.1 }, totalsLine: 3.5 },
      { previous, now: Date.now() },
    );
    assert.equal(updated.markets.matchResult, true);
    assert.equal(updated.markets.doubleChance, true);
    assert.equal(updated.markets.totals, true);
    assert.equal(updated.markets.totalsLineMilli, 3500);
    assert.equal(updated.markets.oddsMilli.home, 2100);
    assert.equal(updated.markets.oddsMilli.draw, 3400);
    assert.equal(updated.markets.oddsMilli.over, 1900);
    assert.equal(updated.homeTeam, 'Horoya AC');

    const reduced = football.resolveMatchFields(
      { markets: { doubleChance: false } },
      { previous, now: Date.now() },
    );
    assert.equal(reduced.markets.doubleChance, false);
    assert.equal(reduced.markets.oddsMilli.homeOrDraw, null);
    assert.equal(reduced.markets.oddsMilli.home, 1850);

    expectCode(
      () =>
        football.resolveMatchFields(
          { markets: { doubleChance: true } },
          { previous: reduced, now: Date.now() },
        ),
      'missing_odds',
    );

    const reopened = football.resolveMatchFields(
      {
        markets: { doubleChance: true },
        odds: { homeOrDraw: 1.3, homeOrAway: 1.5, drawOrAway: 1.8 },
      },
      { previous: reduced, now: Date.now() },
    );
    assert.equal(reopened.markets.oddsMilli.homeOrDraw, 1300);
  });

  test('validation des équipes, compétitions, dates et scores', () => {
    expectCode(
      () =>
        football.resolveMatchFields(
          matchInput({ homeTeam: 'A' }),
          { now: Date.now() },
        ),
      'invalid_team',
    );
    expectCode(
      () =>
        football.resolveMatchFields(
          matchInput({ awayTeam: '   ' }),
          { now: Date.now() },
        ),
      'invalid_team',
    );
    expectCode(
      () =>
        football.resolveMatchFields(
          matchInput({ homeTeam: 'Horoya AC', awayTeam: ' horoya   ac ' }),
          { now: Date.now() },
        ),
      'invalid_team',
    );
    expectCode(
      () =>
        football.resolveMatchFields(
          matchInput({ competition: 'X' }),
          { now: Date.now() },
        ),
      'invalid_competition',
    );
    const withoutCompetition = football.resolveMatchFields(
      matchInput({ competition: '  ' }),
      { now: Date.now() },
    );
    assert.equal(withoutCompetition.competition, null);
    expectCode(
      () =>
        football.resolveMatchFields(
          matchInput({ startsAt: new Date(Date.now() - 1000).toISOString() }),
          { now: Date.now() },
        ),
      'invalid_starts_at',
    );
    expectCode(
      () =>
        football.resolveMatchFields(matchInput({ startsAt: 'demain' }), {
          now: Date.now(),
        }),
      'invalid_starts_at',
    );

    assert.deepEqual(football.validateScore(2, 1), {
      homeGoals: 2,
      awayGoals: 1,
    });
    assert.deepEqual(football.validateScore('0', 30), {
      homeGoals: 0,
      awayGoals: 30,
    });
    for (const invalid of [
      [-1, 0],
      [0, 31],
      [1.5, 0],
      ['', 0],
      [null, 0],
      [true, 0],
      ['2-1', 0],
    ]) {
      expectCode(
        () => football.validateScore(invalid[0], invalid[1]),
        'invalid_score',
      );
    }
  });

  test('cotes et ligne de buts : bornes, précision et pas d’un demi-but', () => {
    assert.equal(football.parseOddsMilli(1.85), 1850);
    assert.equal(football.parseOddsMilli('2,10'), 2100);
    assert.equal(football.parseOddsMilli(1.01), 1010);
    assert.equal(football.parseOddsMilli(100), 100000);
    for (const invalid of [
      1.0,
      1.009,
      100.01,
      0,
      -2,
      'abc',
      '',
      null,
      undefined,
      true,
      Number.NaN,
    ]) {
      expectCode(() => football.parseOddsMilli(invalid), 'invalid_odds');
    }

    assert.equal(football.parseTotalsLineMilli(0.5), 500);
    assert.equal(football.parseTotalsLineMilli(2.5), 2500);
    assert.equal(football.parseTotalsLineMilli('3,5'), 3500);
    assert.equal(football.parseTotalsLineMilli(9.5), 9500);
    for (const invalid of [0, 2.25, 3, 9.7, 10, 'x', null, undefined]) {
      expectCode(
        () => football.parseTotalsLineMilli(invalid),
        'invalid_totals_line',
      );
    }

    expectCode(
      () =>
        football.resolveMatchFields(
          { ...matchInput(), odds: { ...matchInput().odds, home: 0.5 } },
          { now: Date.now() },
        ),
      'invalid_odds',
    );
    expectCode(
      () =>
        football.resolveMatchFields({ ...matchInput(), odds: { home: 1.9 } }, {
          now: Date.now(),
        }),
      'missing_odds',
    );
    expectCode(
      () =>
        football.resolveMatchFields(
          {
            ...matchInput(),
            odds: { ...matchInput().odds, inconnu: 2.0 },
          },
          { now: Date.now() },
        ),
      'invalid_odds',
    );
    expectCode(
      () =>
        football.resolveMatchFields(
          { ...matchInput(), markets: { foot: true } },
          { now: Date.now() },
        ),
      'invalid_markets',
    );
    expectCode(
      () =>
        football.resolveMatchFields(
          { ...matchInput(), markets: { totals: 'oui' } },
          { now: Date.now() },
        ),
      'invalid_markets',
    );
  });

  test('sélection, mise et motif d’annulation', () => {
    assert.deepEqual(
      football.normalizeBetSelection('matchResult', 'home'),
      { market: 'matchResult', selection: 'home' },
    );
    expectCode(
      () => football.normalizeBetSelection('inconnu', 'home'),
      'invalid_market',
    );
    expectCode(
      () => football.normalizeBetSelection('matchResult', 'over'),
      'invalid_selection',
    );
    expectCode(
      () => football.normalizeBetSelection('totals', 'home'),
      'invalid_selection',
    );

    assert.equal(football.normalizeBetAmount(100), 100);
    assert.equal(football.normalizeBetAmount('500000'), 500000);
    for (const invalid of [99, 500001, 10.5, 'x', null, undefined, '']) {
      expectCode(() => football.normalizeBetAmount(invalid), 'invalid_bet');
    }

    assert.equal(football.normalizeCancelReason(null), null);
    assert.equal(football.normalizeCancelReason('  '), null);
    assert.equal(
      football.normalizeCancelReason('  Match   reporté '),
      'Match reporté',
    );
    expectCode(
      () => football.normalizeCancelReason('x'.repeat(201)),
      'invalid_reason',
    );
    expectCode(() => football.normalizeCancelReason(42), 'invalid_reason');
  });
});

describe('football — évaluation des sélections, gains et libellés', () => {
  const scoreHome = { homeGoals: 2, awayGoals: 1 };
  const scoreDraw = { homeGoals: 1, awayGoals: 1 };
  const scoreAway = { homeGoals: 0, awayGoals: 1 };

  test('1X2 : seule l’issue exacte gagne', () => {
    const wins = (selection, score) =>
      football.selectionWins({ market: 'matchResult', selection }, score);
    assert.equal(wins('home', scoreHome), true);
    assert.equal(wins('draw', scoreHome), false);
    assert.equal(wins('away', scoreHome), false);
    assert.equal(wins('draw', scoreDraw), true);
    assert.equal(wins('home', scoreDraw), false);
    assert.equal(wins('away', scoreDraw), false);
    assert.equal(wins('away', scoreAway), true);
    assert.equal(wins('home', scoreAway), false);
  });

  test('double chance : deux issues sur trois', () => {
    const wins = (selection, score) =>
      football.selectionWins({ market: 'doubleChance', selection }, score);
    assert.equal(wins('homeOrDraw', scoreHome), true);
    assert.equal(wins('homeOrDraw', scoreDraw), true);
    assert.equal(wins('homeOrDraw', scoreAway), false);
    assert.equal(wins('homeOrAway', scoreHome), true);
    assert.equal(wins('homeOrAway', scoreDraw), false);
    assert.equal(wins('homeOrAway', scoreAway), true);
    assert.equal(wins('drawOrAway', scoreHome), false);
    assert.equal(wins('drawOrAway', scoreDraw), true);
    assert.equal(wins('drawOrAway', scoreAway), true);
  });

  test('totaux : la ligne figée sur le pari fait foi', () => {
    const wins = (selection, lineMilli, score) =>
      football.selectionWins(
        { market: 'totals', selection, lineMilli },
        score,
      );
    assert.equal(wins('over', 2500, scoreHome), true); // 3 buts
    assert.equal(wins('under', 2500, scoreHome), false);
    assert.equal(wins('over', 2500, scoreDraw), false); // 2 buts
    assert.equal(wins('under', 2500, scoreDraw), true);
    assert.equal(wins('over', 1500, scoreDraw), true); // ligne plus basse
    assert.equal(wins('under', 3500, scoreHome), true); // ligne plus haute
    assert.equal(wins('over', null, scoreHome), false);
  });

  test('gain : arrondi entier, plafonné par la mise et la cote', () => {
    assert.equal(football.footballPayoutGNF(1000, 1850), 1850);
    assert.equal(football.footballPayoutGNF(100, 1330), 133);
    assert.equal(football.footballPayoutGNF(333, 2100), 699);
    assert.equal(football.footballPayoutGNF(1000, 1335), 1335);
    assert.equal(football.footballPayoutGNF(500000, 100000), 50000000);
    assert.equal(football.footballPayoutGNF(0, 1850), 0);
    assert.equal(football.footballPayoutGNF(1000, 0), 0);
  });

  test('libellés français figés sur le pari', () => {
    const match = { homeTeam: 'Horoya AC', awayTeam: 'Hafia FC' };
    const label = (market, selection, lineMilli = null) =>
      football.selectionLabel({ market, selection, lineMilli }, match);
    assert.equal(label('matchResult', 'home'), 'Victoire Horoya AC');
    assert.equal(label('matchResult', 'draw'), 'Match nul');
    assert.equal(label('matchResult', 'away'), 'Victoire Hafia FC');
    assert.equal(label('doubleChance', 'homeOrDraw'), 'Horoya AC ou nul');
    assert.equal(label('doubleChance', 'homeOrAway'), 'Horoya AC ou Hafia FC');
    assert.equal(label('doubleChance', 'drawOrAway'), 'Nul ou Hafia FC');
    assert.equal(label('totals', 'over', 2500), 'Plus de 2,5 buts');
    assert.equal(label('totals', 'under', 3500), 'Moins de 3,5 buts');
    assert.equal(label('totals', 'under', 3000), 'Moins de 3 buts');
    assert.equal(football.formatLineMilli(500), '0,5');
    assert.equal(football.formatLineMilli(9500), '9,5');
  });

  test('sérialisation de match et de pari', () => {
    const now = new Date();
    const fields = football.resolveMatchFields(matchInput(), {
      now: now.getTime(),
    });
    const match = {
      id: 'match_1',
      ...fields,
      status: 'open',
      bettingOpen: true,
      score: null,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      settledAt: null,
      cancelledAt: null,
      cancelReason: null,
    };
    const serialized = football.serializeFootballMatch(match);
    assert.equal(serialized.id, 'match_1');
    assert.equal(serialized.bettingOpen, true);
    assert.equal(serialized.markets.matchResult.enabled, true);
    assert.deepEqual(serialized.markets.matchResult.odds, {
      home: 1.85,
      draw: 3.4,
      away: 4.2,
    });
    assert.deepEqual(serialized.markets.doubleChance.odds, {
      homeOrDraw: 1.25,
      homeOrAway: 1.45,
      drawOrAway: 1.7,
    });
    assert.equal(serialized.markets.totals.line, 2.5);
    assert.deepEqual(serialized.markets.totals.odds, { over: 1.9, under: 1.9 });
    assert.equal(serialized.score, null);
    assert.equal(serialized.result, null);

    const settled = football.serializeFootballMatch({
      ...match,
      status: 'settled',
      bettingOpen: false,
      score: { homeGoals: 2, awayGoals: 1 },
    });
    assert.deepEqual(settled.score, { homeGoals: 2, awayGoals: 1 });
    assert.deepEqual(settled.result, { outcome: 'home' });

    const disabled = football.serializeFootballMatch({
      ...match,
      markets: {
        ...fields.markets,
        doubleChance: false,
        totals: false,
        oddsMilli: { ...fields.markets.oddsMilli, homeOrDraw: null },
      },
    });
    assert.deepEqual(disabled.markets.doubleChance, {
      enabled: false,
      odds: null,
    });
    assert.deepEqual(disabled.markets.totals, {
      enabled: false,
      line: null,
      odds: null,
    });

    const bet = {
      id: 'fbbet_1',
      matchId: 'match_1',
      userId: 'user_1',
      market: 'totals',
      selection: 'over',
      selectionLabel: 'Plus de 2,5 buts',
      oddsMilli: 1900,
      lineMilli: 2500,
      stakeGNF: 1000,
      status: 'pending',
      payoutGNF: 0,
      netGNF: -1000,
      balanceAfterGNF: 9000,
      createdAt: now,
      settledAt: null,
    };
    const serializedBet = football.serializeFootballBet(bet, {
      match: { ...match, score: { homeGoals: 1, awayGoals: 0 } },
    });
    assert.equal(serializedBet.odds, 1.9);
    assert.equal(serializedBet.line, 2.5);
    assert.equal(serializedBet.potentialPayoutGNF, 1900);
    assert.equal(serializedBet.match.homeTeam, 'Horoya AC');
    assert.deepEqual(serializedBet.match.score, { homeGoals: 1, awayGoals: 0 });

    const config = football.publicConfig();
    assert.equal(config.minStakeGNF, 100);
    assert.equal(config.maxStakeGNF, 500000);
    assert.equal(config.minOdds, 1.01);
    assert.equal(config.maxOdds, 100);
    assert.deepEqual(config.markets, ['matchResult', 'doubleChance', 'totals']);
  });
});

describe('football — stockage mémoire sur horloge simulée', () => {
  test('les paris ferment au coup d’envoi même si le match reste « open »', async () => {
    let now = 1_700_000_000_000;
    const store = new MemoryStore({ clock: () => now, seed: false });
    const user = store._getOrCreateUser('+224623000001');
    store.wallets.set(user.id, 10000);

    const match = await store.createFootballMatch(
      matchInput({ startsAt: new Date(now + 60_000).toISOString() }),
    );
    assert.equal(match.bettingOpen, true);

    const placed = await store.placeFootballBet({
      userId: user.id,
      matchId: match.id,
      market: 'matchResult',
      selection: 'home',
      amountGNF: 1000,
      idempotencyKey: 'avant-coup-envoi',
    });
    assert.equal(placed.bet.status, 'pending');
    assert.equal(placed.balanceGNF, 9000);

    now += 61_000;
    const expired = await store.getFootballMatch(match.id);
    assert.equal(expired.status, 'open');
    assert.equal(expired.bettingOpen, false);
    await assert.rejects(
      store.placeFootballBet({
        userId: user.id,
        matchId: match.id,
        market: 'draw',
        selection: 'draw',
        amountGNF: 1000,
        idempotencyKey: 'apres-coup-envoi',
      }),
      (error) => error.code === 'betting_closed',
    );
    // Le pari pris avant le coup d'envoi reste réglable normalement.
    const settled = await store.settleFootballMatch(match.id, {
      homeGoals: 1,
      awayGoals: 0,
    });
    assert.equal(settled.wonBets, 1);
    assert.equal(store.wallets.get(user.id), 9000 + 1850);
  });

  test('filtres de liste, ordre et erreurs du stockage mémoire', async () => {
    let now = 1_700_000_000_000;
    const store = new MemoryStore({ clock: () => now, seed: false });
    const first = await store.createFootballMatch(
      matchInput({
        homeTeam: 'Premier FC',
        startsAt: new Date(now + 7200_000).toISOString(),
      }),
    );
    now += 1000;
    const second = await store.createFootballMatch(
      matchInput({
        homeTeam: 'Second FC',
        startsAt: new Date(now + 3600_000).toISOString(),
      }),
    );
    const upcoming = await store.listFootballMatches({ status: 'upcoming' });
    assert.deepEqual(
      upcoming.map((match) => match.id),
      [second.id, first.id],
    );

    await store.cancelFootballMatch(first.id, { reason: 'Reporté' });
    const cancelled = await store.listFootballMatches({ status: 'cancelled' });
    assert.deepEqual(cancelled.map((match) => match.id), [first.id]);
    const settledList = await store.listFootballMatches({ status: 'settled' });
    assert.equal(settledList.length, 0);
    const all = await store.listFootballMatches({ status: 'all' });
    assert.equal(all.length, 2);
    await assert.rejects(
      store.listFootballMatches({ status: 'inconnu' }),
      (error) => error.code === 'invalid_status',
    );
    await assert.rejects(
      store.closeFootballMatch('match_absent'),
      (error) => error.code === 'match_not_found',
    );
    await assert.rejects(
      store.settleFootballMatch('match_absent', { homeGoals: 1, awayGoals: 0 }),
      (error) => error.code === 'match_not_found',
    );
    await assert.rejects(
      store.cancelFootballMatch('match_absent'),
      (error) => error.code === 'match_not_found',
    );
    await assert.rejects(
      store.updateFootballMatch(first.id, { homeTeam: 'Autre FC' }),
      (error) => error.code === 'match_closed',
    );
  });
});
