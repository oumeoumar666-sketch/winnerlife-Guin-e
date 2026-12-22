'use strict';

// Paris combinés football : règles pures (sélections, cote produit, plafond)
// et parcours HTTP complet sur stockage mémoire puis PostgreSQL (pg-mem) :
// création idempotente, débit unique, règlement tout-gagnant, perte immédiate,
// jambe annulée à la cote 1,00, remboursement si toutes les jambes sont
// annulées, journal d'audit et fiche joueur.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const football = require('../src/football');
const { buildServer } = require('../server');

function createPgMemPool() {
  const { newDb } = require('pg-mem');
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  return new Pool();
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    assert.ok(error instanceof Error);
    return true;
  });
}

describe('football — règles des paris combinés', () => {
  test('sélections : 2 à 8 matchs, une seule sélection par match', () => {
    const valid = football.normalizeComboSelections([
      { matchId: 'match_1', market: 'matchResult', selection: 'home' },
      { matchId: 'match_2', market: 'totals', selection: 'over' },
    ]);
    assert.deepEqual(valid, [
      { matchId: 'match_1', market: 'matchResult', selection: 'home' },
      { matchId: 'match_2', market: 'totals', selection: 'over' },
    ]);

    expectCode(() => football.normalizeComboSelections(null), 'invalid_combo');
    expectCode(() => football.normalizeComboSelections('x'), 'invalid_combo');
    expectCode(
      () =>
        football.normalizeComboSelections([
          { matchId: 'match_1', market: 'matchResult', selection: 'home' },
        ]),
      'combo_too_few_legs',
    );
    expectCode(
      () =>
        football.normalizeComboSelections(
          Array.from({ length: 9 }, (_, index) => ({
            matchId: `match_${index}`,
            market: 'matchResult',
            selection: 'home',
          })),
        ),
      'combo_too_many_legs',
    );
    expectCode(
      () =>
        football.normalizeComboSelections([
          { matchId: 'match_1', market: 'matchResult', selection: 'home' },
          { matchId: ' match_1 ', market: 'totals', selection: 'over' },
        ]),
      'combo_duplicate_match',
    );
    expectCode(
      () =>
        football.normalizeComboSelections([
          { matchId: '', market: 'matchResult', selection: 'home' },
          { matchId: 'match_2', market: 'matchResult', selection: 'home' },
        ]),
      'invalid_combo',
    );
    expectCode(
      () =>
        football.normalizeComboSelections([
          { matchId: 'match_1', market: 'matchResult', selection: 'over' },
          { matchId: 'match_2', market: 'matchResult', selection: 'home' },
        ]),
      'invalid_selection',
    );
    expectCode(
      () =>
        football.normalizeComboSelections([
          { matchId: 'match_1', market: 'inconnu', selection: 'home' },
          { matchId: 'match_2', market: 'matchResult', selection: 'home' },
        ]),
      'invalid_market',
    );
  });

  test('cote combinée : produit exact arrondi au millième, 1,00 sans jambe active', () => {
    assert.equal(football.comboOddsMilli([]), 1000);
    assert.equal(football.comboOddsMilli([{ oddsMilli: 1850 }]), 1850);
    assert.equal(
      football.comboOddsMilli([{ oddsMilli: 1850 }, { oddsMilli: 1900 }]),
      3515,
    );
    // 1,25 × 1,90 × 1,70 = 4,0375 → 4,038 (arrondi unique, pas de flottant).
    assert.equal(
      football.comboOddsMilli([
        { oddsMilli: 1250 },
        { oddsMilli: 1900 },
        { oddsMilli: 1700 },
      ]),
      4038,
    );
    assert.equal(
      football.comboOddsMilli([{ oddsMilli: 100000 }, { oddsMilli: 100000 }]),
      10000000,
    );
    assert.equal(football.comboOddsMilli([{ oddsMilli: 0 }]), 0);
    assert.equal(
      football.comboSelectionLabel(3),
      'Combiné 3 sélections',
    );

    const config = football.publicConfig();
    assert.equal(config.comboMinLegs, 2);
    assert.equal(config.comboMaxLegs, 8);
    assert.equal(config.maxComboOdds, 1000);
    assert.equal(football.FOOTBALL_MAX_COMBO_ODDS_MILLI, 1000000);
  });
});

const ADMIN = 'jeton-admin-combos';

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

function futureIso(minutes = 60) {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

const DEFAULT_ODDS = {
  home: 1.85,
  draw: 3.4,
  away: 4.2,
  homeOrDraw: 1.25,
  homeOrAway: 1.45,
  drawOrAway: 1.7,
  over: 1.9,
  under: 1.9,
};

async function createMatch(base, overrides = {}) {
  const payload = {
    homeTeam: 'Horoya AC',
    awayTeam: 'Hafia FC',
    competition: 'Ligue 1 Guinée',
    startsAt: futureIso(),
    totalsLine: 2.5,
    odds: { ...DEFAULT_ODDS },
    ...overrides,
  };
  const created = await call(base, 'POST', '/api/admin/football/matches', {
    admin: ADMIN,
    headers: { 'x-admin-actor': 'operateur-test' },
    body: payload,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.match;
}

async function placeCombo(base, user, selections, amountGNF, key) {
  return call(base, 'POST', '/api/football/combos', {
    token: user.token,
    headers: key ? { 'idempotency-key': key } : {},
    body: { selections, amountGNF },
  });
}

async function settle(base, matchId, homeGoals, awayGoals) {
  return call(base, 'POST', `/api/admin/football/matches/${matchId}/settle`, {
    admin: ADMIN,
    body: { homeGoals, awayGoals },
  });
}

async function cancel(base, matchId, reason) {
  return call(base, 'POST', `/api/admin/football/matches/${matchId}/cancel`, {
    admin: ADMIN,
    body: reason ? { reason } : {},
  });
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

    test('validation, débit unique et idempotence d’un combiné', async () => {
      const config = await call(base, 'GET', '/api/football/config');
      assert.equal(config.status, 200);
      assert.equal(config.body.comboMinLegs, 2);
      assert.equal(config.body.comboMaxLegs, 8);
      assert.equal(config.body.maxComboOdds, 1000);

      const alice = await fundedUser(base, '623400001');
      const pauvre = await fundedUser(base, '623400002', 500);
      const m1 = await createMatch(base, {
        homeTeam: 'Horoya AC',
        awayTeam: 'Hafia FC',
      });
      const m2 = await createMatch(base, {
        homeTeam: 'Barcelona',
        awayTeam: 'Real Madrid',
        competition: 'LaLiga',
      });
      const highOdds = {
        home: 100,
        draw: 100,
        away: 100,
        homeOrDraw: 100,
        homeOrAway: 100,
        drawOrAway: 100,
        over: 100,
        under: 100,
      };
      const mHigh1 = await createMatch(base, {
        homeTeam: 'Grand FC',
        awayTeam: 'Petit FC',
        odds: highOdds,
      });
      const mHigh2 = await createMatch(base, {
        homeTeam: 'Océan FC',
        awayTeam: 'Mont FC',
        odds: highOdds,
      });
      const mClosed = await createMatch(base, {
        homeTeam: 'Fermé FC',
        awayTeam: 'Clos FC',
      });
      const closedRes = await call(
        base,
        'POST',
        `/api/admin/football/matches/${mClosed.id}/close`,
        { admin: ADMIN },
      );
      assert.equal(closedRes.status, 200);
      const mNoDouble = await createMatch(base, {
        homeTeam: 'Simple FC',
        awayTeam: 'Basic FC',
        markets: { matchResult: true, doubleChance: false, totals: false },
        odds: { home: 1.8, draw: 3, away: 4 },
      });

      const validSelections = [
        { matchId: m1.id, market: 'matchResult', selection: 'home' },
        { matchId: m2.id, market: 'totals', selection: 'over' },
      ];

      const anonymous = await placeCombo(base, { token: null }, validSelections, 1000, 'combo-anon');
      assert.equal(anonymous.status, 401);

      const noKey = await placeCombo(base, alice, validSelections, 1000, null);
      assert.equal(noKey.status, 400);
      assert.equal(noKey.body.code, 'idempotency_required');

      const tooFew = await placeCombo(base, alice, [validSelections[0]], 1000, 'combo-few');
      assert.equal(tooFew.status, 400);
      assert.equal(tooFew.body.code, 'combo_too_few_legs');

      const tooMany = await placeCombo(
        base,
        alice,
        Array.from({ length: 9 }, () => validSelections[0]),
        1000,
        'combo-many',
      );
      assert.equal(tooMany.status, 400);
      assert.equal(tooMany.body.code, 'combo_too_many_legs');

      const duplicate = await placeCombo(
        base,
        alice,
        [validSelections[0], { matchId: m1.id, market: 'totals', selection: 'over' }],
        1000,
        'combo-duplicate',
      );
      assert.equal(duplicate.status, 400);
      assert.equal(duplicate.body.code, 'combo_duplicate_match');

      const unknown = await placeCombo(
        base,
        alice,
        [{ matchId: 'match_absent', market: 'matchResult', selection: 'home' }, validSelections[1]],
        1000,
        'combo-unknown',
      );
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.code, 'match_not_found');

      const closed = await placeCombo(
        base,
        alice,
        [{ matchId: mClosed.id, market: 'matchResult', selection: 'home' }, validSelections[1]],
        1000,
        'combo-closed',
      );
      assert.equal(closed.status, 409);
      assert.equal(closed.body.code, 'betting_closed');

      const disabled = await placeCombo(
        base,
        alice,
        [
          { matchId: mNoDouble.id, market: 'doubleChance', selection: 'homeOrDraw' },
          validSelections[1],
        ],
        1000,
        'combo-disabled',
      );
      assert.equal(disabled.status, 400);
      assert.equal(disabled.body.code, 'market_disabled');

      const invalidAmount = await placeCombo(base, alice, validSelections, 50, 'combo-amount');
      assert.equal(invalidAmount.status, 400);
      assert.equal(invalidAmount.body.code, 'invalid_bet');

      const insufficient = await placeCombo(base, pauvre, validSelections, 1000, 'combo-poor');
      assert.equal(insufficient.status, 400);
      assert.equal(insufficient.body.code, 'insufficient_funds');

      const tooHigh = await placeCombo(
        base,
        alice,
        [
          { matchId: mHigh1.id, market: 'matchResult', selection: 'home' },
          { matchId: mHigh2.id, market: 'matchResult', selection: 'home' },
        ],
        1000,
        'combo-too-high',
      );
      assert.equal(tooHigh.status, 400);
      assert.equal(tooHigh.body.code, 'combo_odds_too_high');

      // Aucun échec de validation n'a débité le portefeuille.
      assert.equal(await wallet(base, alice), 100000);
      assert.equal(await wallet(base, pauvre), 500);

      const first = await placeCombo(base, alice, validSelections, 2000, 'combo-alice-1');
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.duplicated, false);
      assert.equal(first.body.newBalanceGNF, 98000);
      const bet = first.body.bet;
      assert.match(bet.id, /^fbcombo_/);
      assert.equal(bet.type, 'combo');
      assert.equal(bet.matchId, null);
      assert.equal(bet.market, 'combo');
      assert.equal(bet.selection, 'combo');
      assert.equal(bet.selectionLabel, 'Combiné 2 sélections');
      assert.equal(bet.odds, 3.515);
      assert.equal(bet.line, null);
      assert.equal(bet.stakeGNF, 2000);
      assert.equal(bet.potentialPayoutGNF, 7030);
      assert.equal(bet.status, 'pending');
      assert.equal(bet.payoutGNF, 0);
      assert.equal(bet.netGNF, -2000);
      assert.equal(bet.balanceAfterGNF, 98000);
      assert.equal(bet.legs.length, 2);
      assert.equal(bet.legs[0].matchId, m1.id);
      assert.equal(bet.legs[0].selectionLabel, 'Victoire Horoya AC');
      assert.equal(bet.legs[0].odds, 1.85);
      assert.equal(bet.legs[0].status, 'pending');
      assert.equal(bet.legs[0].match.homeTeam, 'Horoya AC');
      assert.equal(bet.legs[1].matchId, m2.id);
      assert.equal(bet.legs[1].selectionLabel, 'Plus de 2,5 buts');
      assert.equal(bet.legs[1].line, 2.5);
      assert.equal(bet.legs[1].odds, 1.9);
      assert.equal(bet.legs[1].match.homeTeam, 'Barcelona');
      assert.equal(await wallet(base, alice), 98000);

      const replay = await placeCombo(base, alice, validSelections, 2000, 'combo-alice-1');
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.duplicated, true);
      assert.equal(replay.body.bet.id, bet.id);
      assert.equal(replay.body.bet.odds, 3.515);
      assert.equal(replay.body.newBalanceGNF, 98000);
      assert.equal(await wallet(base, alice), 98000);

      const journal = await call(
        base,
        'GET',
        `/api/wallet/${alice.userId}/transactions`,
        { token: alice.token },
      );
      assert.equal(journal.status, 200, JSON.stringify(journal.body));
      const footballTx = journal.body.transactions.filter(
        (tx) => tx.kind === 'football_bet',
      );
      assert.equal(footballTx.length, 1);
      assert.equal(footballTx[0].amountGNF, -2000);

      const mine = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      assert.equal(mine.status, 200, JSON.stringify(mine.body));
      assert.equal(mine.body.balanceGNF, 98000);
      assert.equal(mine.body.bets.length, 1);
      assert.equal(mine.body.bets[0].id, bet.id);
      assert.equal(mine.body.bets[0].type, 'combo');
      assert.equal(mine.body.bets[0].legs.length, 2);
      assert.equal(mine.body.bets[0].legs[1].match.awayTeam, 'Real Madrid');

      const matchBets = await call(
        base,
        'GET',
        `/api/admin/football/matches/${m1.id}/bets`,
        { admin: ADMIN },
      );
      assert.equal(matchBets.status, 200, JSON.stringify(matchBets.body));
      assert.equal(matchBets.body.bets.length, 1);
      assert.equal(matchBets.body.bets[0].id, bet.id);
      assert.equal(matchBets.body.bets[0].type, 'combo');
      assert.equal(matchBets.body.bets[0].legs.length, 2);
      assert.ok(matchBets.body.bets[0].displayName);

      const m2Bets = await call(
        base,
        'GET',
        `/api/admin/football/matches/${m2.id}/bets`,
        { admin: ADMIN },
      );
      assert.equal(m2Bets.status, 200, JSON.stringify(m2Bets.body));
      assert.equal(m2Bets.body.bets.length, 1);

      const detail = await call(base, 'GET', `/api/admin/players/${alice.userId}`, {
        admin: ADMIN,
      });
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      assert.equal(detail.body.footballBets.length, 1);
      assert.equal(detail.body.footballBets[0].type, 'combo');
      assert.equal(detail.body.footballBets[0].legs.length, 2);
      assert.equal(detail.body.footballStats.totalBets, 1);
      assert.equal(detail.body.footballStats.pendingBets, 1);
      assert.equal(detail.body.footballStats.stakesGNF, 2000);
    });

    test('règlement : gain si toutes les jambes gagnent, perte dès qu’une jambe perd', async () => {
      const alice = await fundedUser(base, '623400011');
      const bob = await fundedUser(base, '623400012');
      const matchA = await createMatch(base, {
        homeTeam: 'AC Milan',
        awayTeam: 'Inter Milan',
        competition: 'Serie A',
      });
      const matchB = await createMatch(base, {
        homeTeam: 'Bayern',
        awayTeam: 'Dortmund',
        competition: 'Bundesliga',
        odds: { ...DEFAULT_ODDS, home: 2.0 },
      });

      const aliceCombo = await placeCombo(
        base,
        alice,
        [
          { matchId: matchA.id, market: 'matchResult', selection: 'home' },
          { matchId: matchB.id, market: 'totals', selection: 'over' },
        ],
        2000,
        'combo-win',
      );
      assert.equal(aliceCombo.status, 200, JSON.stringify(aliceCombo.body));
      assert.equal(aliceCombo.body.bet.odds, 3.515);
      assert.equal(aliceCombo.body.bet.potentialPayoutGNF, 7030);

      const bobCombo = await placeCombo(
        base,
        bob,
        [
          { matchId: matchA.id, market: 'matchResult', selection: 'away' },
          { matchId: matchB.id, market: 'matchResult', selection: 'home' },
        ],
        1000,
        'combo-lose',
      );
      assert.equal(bobCombo.status, 200, JSON.stringify(bobCombo.body));
      assert.equal(bobCombo.body.bet.odds, 8.4);
      assert.equal(await wallet(base, alice), 98000);
      assert.equal(await wallet(base, bob), 99000);

      // Match A (2-1) : Alice garde une jambe gagnante et reste en attente ;
      // Bob perd sa jambe et son combiné est perdu immédiatement.
      const settleA = await settle(base, matchA.id, 2, 1);
      assert.equal(settleA.status, 200, JSON.stringify(settleA.body));
      assert.equal(settleA.body.settledBets, 1);
      assert.equal(settleA.body.wonBets, 0);
      assert.equal(settleA.body.lostBets, 1);
      assert.equal(settleA.body.totalPaidGNF, 0);
      assert.equal(await wallet(base, alice), 98000);
      assert.equal(await wallet(base, bob), 99000);

      let aliceMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      assert.equal(aliceMine.body.bets[0].status, 'pending');
      assert.equal(aliceMine.body.bets[0].legs[0].status, 'won');
      assert.equal(aliceMine.body.bets[0].legs[1].status, 'pending');
      let bobMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: bob.token,
      });
      assert.equal(bobMine.body.bets[0].status, 'lost');
      assert.equal(bobMine.body.bets[0].payoutGNF, 0);
      assert.equal(bobMine.body.bets[0].netGNF, -1000);
      assert.ok(bobMine.body.bets[0].settledAt);
      assert.equal(bobMine.body.bets[0].legs[0].status, 'lost');
      assert.equal(bobMine.body.bets[0].legs[1].status, 'pending');

      // Match B (2-1) : Alice gagne ses deux jambes (3,515 × 2 000 = 7 030).
      // La jambe de Bob gagne mais son combiné déjà perdu reste perdu.
      const settleB = await settle(base, matchB.id, 2, 1);
      assert.equal(settleB.status, 200, JSON.stringify(settleB.body));
      assert.equal(settleB.body.settledBets, 1);
      assert.equal(settleB.body.wonBets, 1);
      assert.equal(settleB.body.lostBets, 0);
      assert.equal(settleB.body.totalPaidGNF, 7030);
      assert.equal(await wallet(base, alice), 98000 + 7030);
      assert.equal(await wallet(base, bob), 99000);

      aliceMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      const wonCombo = aliceMine.body.bets[0];
      assert.equal(wonCombo.status, 'won');
      assert.equal(wonCombo.payoutGNF, 7030);
      assert.equal(wonCombo.netGNF, 5030);
      assert.equal(wonCombo.balanceAfterGNF, 105030);
      assert.equal(wonCombo.odds, 3.515);
      assert.ok(wonCombo.settledAt);
      assert.deepEqual(
        wonCombo.legs.map((leg) => leg.status),
        ['won', 'won'],
      );
      assert.deepEqual(wonCombo.legs[0].match.score, {
        homeGoals: 2,
        awayGoals: 1,
      });

      bobMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: bob.token,
      });
      assert.equal(bobMine.body.bets[0].status, 'lost');
      assert.equal(bobMine.body.bets[0].payoutGNF, 0);
      assert.equal(bobMine.body.bets[0].legs[0].status, 'lost');
      assert.equal(bobMine.body.bets[0].legs[1].status, 'won');
      assert.deepEqual(
        bobMine.body.bets.map((b) => b.id),
        [bobCombo.body.bet.id],
      );

      // Rejouer le règlement avec le même score ne paie pas deux fois.
      const settleAAgain = await settle(base, matchA.id, 2, 1);
      assert.equal(settleAAgain.status, 200, JSON.stringify(settleAAgain.body));
      assert.equal(settleAAgain.body.duplicated, true);
      assert.equal(settleAAgain.body.settledBets, 1);
      assert.equal(settleAAgain.body.wonBets, 0);
      assert.equal(settleAAgain.body.lostBets, 1);
      assert.equal(settleAAgain.body.totalPaidGNF, 0);
      const settleBAgain = await settle(base, matchB.id, 2, 1);
      assert.equal(settleBAgain.status, 200, JSON.stringify(settleBAgain.body));
      assert.equal(settleBAgain.body.duplicated, true);
      assert.equal(settleBAgain.body.settledBets, 1);
      assert.equal(settleBAgain.body.wonBets, 1);
      assert.equal(settleBAgain.body.lostBets, 0);
      assert.equal(settleBAgain.body.totalPaidGNF, 7030);
      assert.equal(await wallet(base, alice), 105030);
      assert.equal(await wallet(base, bob), 99000);

      const aliceJournal = await call(
        base,
        'GET',
        `/api/wallet/${alice.userId}/transactions`,
        { token: alice.token },
      );
      const aliceAmounts = aliceJournal.body.transactions
        .filter((tx) => tx.kind === 'football_bet')
        .map((tx) => tx.amountGNF)
        .sort((a, b) => a - b);
      assert.deepEqual(aliceAmounts, [-2000, 7030]);
      const bobJournal = await call(
        base,
        'GET',
        `/api/wallet/${bob.userId}/transactions`,
        { token: bob.token },
      );
      const bobAmounts = bobJournal.body.transactions
        .filter((tx) => tx.kind === 'football_bet')
        .map((tx) => tx.amountGNF);
      assert.deepEqual(bobAmounts, [-1000]);

      // Fiche joueur admin : le combiné compte dans les statistiques football.
      const aliceDetail = await call(
        base,
        'GET',
        `/api/admin/players/${alice.userId}`,
        { admin: ADMIN },
      );
      assert.equal(aliceDetail.status, 200, JSON.stringify(aliceDetail.body));
      assert.equal(aliceDetail.body.footballStats.totalBets, 1);
      assert.equal(aliceDetail.body.footballStats.wonBets, 1);
      assert.equal(aliceDetail.body.footballStats.stakesGNF, 2000);
      assert.equal(aliceDetail.body.footballStats.payoutsGNF, 7030);
      assert.equal(aliceDetail.body.footballStats.netGNF, 5030);
      assert.equal(aliceDetail.body.footballBets[0].type, 'combo');
      assert.equal(aliceDetail.body.footballBets[0].status, 'won');

      const bobDetail = await call(
        base,
        'GET',
        `/api/admin/players/${bob.userId}`,
        { admin: ADMIN },
      );
      assert.equal(bobDetail.status, 200, JSON.stringify(bobDetail.body));
      assert.equal(bobDetail.body.footballStats.totalBets, 1);
      assert.equal(bobDetail.body.footballStats.lostBets, 1);
      assert.equal(bobDetail.body.footballStats.stakesGNF, 1000);
      assert.equal(bobDetail.body.footballStats.payoutsGNF, 0);
      assert.equal(bobDetail.body.footballStats.netGNF, -1000);
    });

    test('annulation : cote 1,00 pour la jambe annulée, remboursement si toutes les jambes sont annulées', async () => {
      const carol = await fundedUser(base, '623400021');
      const dave = await fundedUser(base, '623400022');
      const matchA = await createMatch(base, {
        homeTeam: 'Étoile FC',
        awayTeam: 'Kamsar FC',
      });
      const matchB = await createMatch(base, {
        homeTeam: 'Wakriya AC',
        awayTeam: 'Ashanti FC',
      });
      const matchC = await createMatch(base, {
        homeTeam: 'Séquence FC',
        awayTeam: 'Kaloum FC',
        odds: { ...DEFAULT_ODDS, home: 2.0 },
      });

      const carolCombo = await placeCombo(
        base,
        carol,
        [
          { matchId: matchA.id, market: 'matchResult', selection: 'home' },
          { matchId: matchB.id, market: 'totals', selection: 'over' },
          { matchId: matchC.id, market: 'matchResult', selection: 'home' },
        ],
        1000,
        'combo-void-partial',
      );
      assert.equal(carolCombo.status, 200, JSON.stringify(carolCombo.body));
      assert.equal(carolCombo.body.bet.odds, 7.03); // 1,85 × 1,90 × 2,00
      assert.equal(await wallet(base, carol), 99000);

      // Jambe A gagnée : le combiné reste en attente.
      const settleA = await settle(base, matchA.id, 1, 0);
      assert.equal(settleA.status, 200, JSON.stringify(settleA.body));
      assert.equal(await wallet(base, carol), 99000);

      // Match B annulé : la jambe B passe à « void » (cote 1,00), la cote du
      // combiné devient 1,85 × 2,00 = 3,70 et la mise reste engagée.
      const cancelB = await cancel(base, matchB.id, 'Terrain impraticable');
      assert.equal(cancelB.status, 200, JSON.stringify(cancelB.body));
      assert.equal(cancelB.body.refundedBets, 0);
      assert.equal(cancelB.body.refundedGNF, 0);
      assert.equal(cancelB.body.voidedComboLegs, 1);
      assert.equal(await wallet(base, carol), 99000);
      let carolMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: carol.token,
      });
      let carolBet = carolMine.body.bets[0];
      assert.equal(carolBet.status, 'pending');
      assert.equal(carolBet.odds, 3.7);
      assert.equal(carolBet.potentialPayoutGNF, 3700);
      assert.deepEqual(
        carolBet.legs.map((leg) => leg.status),
        ['won', 'void', 'pending'],
      );

      // Jambe C gagnée : le combiné gagne sur les seules jambes A et C.
      const settleC = await settle(base, matchC.id, 3, 1);
      assert.equal(settleC.status, 200, JSON.stringify(settleC.body));
      assert.equal(settleC.body.wonBets, 1);
      assert.equal(settleC.body.totalPaidGNF, 3700);
      assert.equal(await wallet(base, carol), 99000 + 3700);
      carolMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: carol.token,
      });
      carolBet = carolMine.body.bets[0];
      assert.equal(carolBet.status, 'won');
      assert.equal(carolBet.odds, 3.7);
      assert.equal(carolBet.payoutGNF, 3700);
      assert.equal(carolBet.netGNF, 2700);
      assert.equal(carolBet.balanceAfterGNF, 102700);
      assert.deepEqual(
        carolBet.legs.map((leg) => leg.status),
        ['won', 'void', 'won'],
      );

      // Toutes les jambes annulées : remboursement intégral de la mise.
      const matchD = await createMatch(base, {
        homeTeam: 'Dix FC',
        awayTeam: 'Onze FC',
      });
      const matchE = await createMatch(base, {
        homeTeam: 'Douze FC',
        awayTeam: 'Treize FC',
      });
      const daveCombo = await placeCombo(
        base,
        dave,
        [
          { matchId: matchD.id, market: 'matchResult', selection: 'home' },
          { matchId: matchE.id, market: 'totals', selection: 'under' },
        ],
        1500,
        'combo-void-all',
      );
      assert.equal(daveCombo.status, 200, JSON.stringify(daveCombo.body));
      assert.equal(await wallet(base, dave), 98500);

      const cancelD = await cancel(base, matchD.id);
      assert.equal(cancelD.status, 200, JSON.stringify(cancelD.body));
      assert.equal(cancelD.body.refundedBets, 0);
      assert.equal(cancelD.body.refundedGNF, 0);
      assert.equal(cancelD.body.voidedComboLegs, 1);
      assert.equal(await wallet(base, dave), 98500);
      let daveMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: dave.token,
      });
      let daveBet = daveMine.body.bets[0];
      assert.equal(daveBet.status, 'pending');
      assert.equal(daveBet.odds, 1.9);
      assert.equal(daveBet.potentialPayoutGNF, 2850);
      assert.deepEqual(
        daveBet.legs.map((leg) => leg.status),
        ['void', 'pending'],
      );

      const cancelE = await cancel(base, matchE.id, 'Reporté');
      assert.equal(cancelE.status, 200, JSON.stringify(cancelE.body));
      assert.equal(cancelE.body.refundedBets, 1);
      assert.equal(cancelE.body.refundedGNF, 1500);
      assert.equal(cancelE.body.voidedComboLegs, 1);
      assert.equal(await wallet(base, dave), 100000);
      daveMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: dave.token,
      });
      daveBet = daveMine.body.bets[0];
      assert.equal(daveBet.status, 'refunded');
      assert.equal(daveBet.odds, 1);
      assert.equal(daveBet.payoutGNF, 1500);
      assert.equal(daveBet.netGNF, 0);
      assert.equal(daveBet.balanceAfterGNF, 100000);
      assert.equal(daveBet.potentialPayoutGNF, 1500);
      assert.deepEqual(
        daveBet.legs.map((leg) => leg.status),
        ['void', 'void'],
      );

      // Rejouer l'annulation ne rembourse pas deux fois et conserve le bilan.
      const cancelDAgain = await cancel(base, matchD.id);
      assert.equal(cancelDAgain.status, 200, JSON.stringify(cancelDAgain.body));
      assert.equal(cancelDAgain.body.duplicated, true);
      assert.equal(cancelDAgain.body.refundedBets, 0);
      assert.equal(cancelDAgain.body.refundedGNF, 0);
      assert.equal(cancelDAgain.body.voidedComboLegs, 1);
      const cancelEAgain = await cancel(base, matchE.id, 'Autre motif');
      assert.equal(cancelEAgain.status, 200, JSON.stringify(cancelEAgain.body));
      assert.equal(cancelEAgain.body.duplicated, true);
      assert.equal(cancelEAgain.body.refundedBets, 1);
      assert.equal(cancelEAgain.body.refundedGNF, 1500);
      assert.equal(cancelEAgain.body.voidedComboLegs, 1);
      assert.equal(await wallet(base, dave), 100000);
      assert.equal(await wallet(base, carol), 102700);

      const daveJournal = await call(
        base,
        'GET',
        `/api/wallet/${dave.userId}/transactions`,
        { token: dave.token },
      );
      const daveAmounts = daveJournal.body.transactions
        .filter((tx) => tx.kind === 'football_bet')
        .map((tx) => tx.amountGNF)
        .sort((a, b) => a - b);
      assert.deepEqual(daveAmounts, [-1500, 1500]);

      // Audit de l'annulation : la jambe de combiné annulée est bien tracée.
      const audit = await call(
        base,
        'GET',
        `/api/admin/audit?targetId=${encodeURIComponent(matchB.id)}`,
        { admin: ADMIN },
      );
      assert.equal(audit.status, 200, JSON.stringify(audit.body));
      const cancelEntry = audit.body.entries.find(
        (entry) =>
          entry.action === 'football.match.cancel' &&
          entry.details?.duplicated === false,
      );
      assert.ok(cancelEntry);
      assert.equal(cancelEntry.details.voidedComboLegs, 1);
    });
  });
}

suite('football combinés — stockage en mémoire');
suite('football combinés — stockage PostgreSQL (pg-mem)', {
  pool: createPgMemPool(),
});
