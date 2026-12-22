'use strict';

// Tests HTTP des paris sportifs football : alimentation manuelle admin
// (matchs, marchés, cotes, clôture, règlement, annulation), portefeuille GNF
// réel (débit à la mise, crédit au règlement, remboursement), idempotence et
// journal d'audit, sur stockage mémoire puis PostgreSQL (pg-mem).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');

const ADMIN = 'jeton-admin-football';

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

function matchPayload(overrides = {}) {
  return {
    homeTeam: 'Horoya AC',
    awayTeam: 'Hafia FC',
    competition: 'Ligue 1 Guinée',
    startsAt: futureIso(),
    totalsLine: 2.5,
    odds: { ...DEFAULT_ODDS },
    ...overrides,
  };
}

async function createMatch(base, overrides = {}) {
  const created = await call(base, 'POST', '/api/admin/football/matches', {
    admin: ADMIN,
    headers: { 'x-admin-actor': 'operateur-test' },
    body: matchPayload(overrides),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.match;
}

async function placeBet(base, user, body, key) {
  return call(base, 'POST', '/api/football/bets', {
    token: user.token,
    headers: key ? { 'idempotency-key': key } : {},
    body,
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

    test('configuration, matchs et authentification', async () => {
      const config = await call(base, 'GET', '/api/football/config');
      assert.equal(config.status, 200);
      assert.equal(config.body.minStakeGNF, 100);
      assert.equal(config.body.maxStakeGNF, 500000);
      assert.equal(config.body.minOdds, 1.01);
      assert.equal(config.body.maxOdds, 100);
      assert.deepEqual(config.body.markets, [
        'matchResult',
        'doubleChance',
        'totals',
      ]);

      const empty = await call(base, 'GET', '/api/football/matches');
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body.matches, []);

      const anonymousBet = await call(base, 'POST', '/api/football/bets', {
        headers: { 'idempotency-key': 'anonyme' },
        body: { matchId: 'x', market: 'matchResult', selection: 'home', amountGNF: 1000 },
      });
      assert.equal(anonymousBet.status, 401);
      const anonymousMine = await call(base, 'GET', '/api/football/bets/mine');
      assert.equal(anonymousMine.status, 401);

      const noAdmin = await call(base, 'POST', '/api/admin/football/matches', {
        body: matchPayload(),
      });
      assert.equal(noAdmin.status, 403);
      const user = await registerUser(base, '623300001');
      const userNotAdmin = await call(
        base,
        'POST',
        '/api/admin/football/matches',
        { token: user.token, body: matchPayload() },
      );
      assert.equal(userNotAdmin.status, 403);

      const created = await call(base, 'POST', '/api/admin/football/matches', {
        admin: ADMIN,
        body: matchPayload(),
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const match = created.body.match;
      assert.match(match.id, /^match_/);
      assert.equal(match.status, 'open');
      assert.equal(match.bettingOpen, true);
      assert.equal(match.markets.matchResult.enabled, true);
      assert.equal(match.markets.matchResult.odds.home, 1.85);
      assert.equal(match.markets.totals.line, 2.5);
      assert.equal(match.markets.totals.odds.over, 1.9);
      assert.equal(match.score, null);

      const list = await call(base, 'GET', '/api/football/matches');
      assert.equal(list.status, 200);
      assert.equal(list.body.matches.length, 1);
      assert.equal(list.body.matches[0].id, match.id);

      const detail = await call(base, 'GET', `/api/football/matches/${match.id}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.match.id, match.id);

      const missing = await call(base, 'GET', '/api/football/matches/match_absent');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'match_not_found');

      const invalidBody = await call(base, 'POST', '/api/admin/football/matches', {
        admin: ADMIN,
        body: matchPayload({ homeTeam: 'A' }),
      });
      assert.equal(invalidBody.status, 400);
      assert.equal(invalidBody.body.code, 'invalid_team');
    });

    test('pari : débit unique, idempotence, marché désactivé et plafonds', async () => {
      const alice = await fundedUser(base, '623300002');
      const bob = await fundedUser(base, '623300003');
      const pauvre = await fundedUser(base, '623300004', 500);
      const match = await createMatch(base, {
        markets: { matchResult: true, doubleChance: false, totals: true },
        odds: {
          home: 1.85,
          draw: 3.4,
          away: 4.2,
          over: 1.9,
          under: 1.9,
        },
        totalsLine: 2.5,
      });
      assert.equal(match.markets.doubleChance.enabled, false);
      assert.equal(match.markets.doubleChance.odds, null);
      assert.equal(match.markets.matchResult.odds.homeOrDraw, undefined);

      const noKey = await placeBet(base, alice, {
        matchId: match.id,
        market: 'matchResult',
        selection: 'home',
        amountGNF: 1000,
      });
      assert.equal(noKey.status, 400);
      assert.equal(noKey.body.code, 'idempotency_required');
      assert.equal(await wallet(base, alice), 100000);

      const invalidAmount = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 50 },
        'foot-invalid-amount',
      );
      assert.equal(invalidAmount.status, 400);
      assert.equal(invalidAmount.body.code, 'invalid_bet');

      const disabled = await placeBet(
        base,
        alice,
        {
          matchId: match.id,
          market: 'doubleChance',
          selection: 'homeOrDraw',
          amountGNF: 1000,
        },
        'foot-disabled',
      );
      assert.equal(disabled.status, 400);
      assert.equal(disabled.body.code, 'market_disabled');

      const badSelection = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'over', amountGNF: 1000 },
        'foot-bad-selection',
      );
      assert.equal(badSelection.status, 400);
      assert.equal(badSelection.body.code, 'invalid_selection');

      const insufficient = await placeBet(
        base,
        pauvre,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-insufficient',
      );
      assert.equal(insufficient.status, 400);
      assert.equal(insufficient.body.code, 'insufficient_funds');
      assert.equal(await wallet(base, pauvre), 500);

      const first = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-alice-1',
      );
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.duplicated, false);
      assert.equal(first.body.newBalanceGNF, 99000);
      assert.equal(first.body.bet.status, 'pending');
      assert.equal(first.body.bet.market, 'matchResult');
      assert.equal(first.body.bet.selection, 'home');
      assert.equal(first.body.bet.selectionLabel, 'Victoire Horoya AC');
      assert.equal(first.body.bet.odds, 1.85);
      assert.equal(first.body.bet.line, null);
      assert.equal(first.body.bet.stakeGNF, 1000);
      assert.equal(first.body.bet.potentialPayoutGNF, 1850);
      assert.equal(first.body.bet.payoutGNF, 0);
      assert.equal(first.body.bet.netGNF, -1000);
      assert.equal(first.body.bet.balanceAfterGNF, 99000);
      assert.equal(first.body.bet.matchId, match.id);
      assert.equal(first.body.bet.userId, alice.userId);
      assert.equal(await wallet(base, alice), 99000);

      const replay = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-alice-1',
      );
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.duplicated, true);
      assert.equal(replay.body.bet.id, first.body.bet.id);
      assert.equal(replay.body.newBalanceGNF, 99000);
      assert.equal(await wallet(base, alice), 99000);

      const bobTotals = await placeBet(
        base,
        bob,
        { matchId: match.id, market: 'totals', selection: 'over', amountGNF: 2000 },
        'foot-bob-1',
      );
      assert.equal(bobTotals.status, 200, JSON.stringify(bobTotals.body));
      assert.equal(bobTotals.body.bet.selectionLabel, 'Plus de 2,5 buts');
      assert.equal(bobTotals.body.bet.line, 2.5);
      assert.equal(bobTotals.body.bet.potentialPayoutGNF, 3800);
      assert.equal(bobTotals.body.newBalanceGNF, 98000);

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
      assert.equal(footballTx[0].amountGNF, -1000);
      assert.equal(footballTx[0].status, 'completed');
      assert.equal(footballTx[0].reference, 'football');

      const mine = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      assert.equal(mine.status, 200, JSON.stringify(mine.body));
      assert.equal(mine.body.balanceGNF, 99000);
      assert.equal(mine.body.bets.length, 1);
      assert.equal(mine.body.bets[0].id, first.body.bet.id);
      assert.equal(mine.body.bets[0].match.homeTeam, 'Horoya AC');
      assert.equal(mine.body.bets[0].match.markets, undefined);

      const unknownMatch = await placeBet(
        base,
        bob,
        { matchId: 'match_absent', market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-unknown-match',
      );
      assert.equal(unknownMatch.status, 404);
      assert.equal(unknownMatch.body.code, 'match_not_found');
    });

    test('clôture, règlement, gains et pertes', async () => {
      const alice = await fundedUser(base, '623300005');
      const bob = await fundedUser(base, '623300006');
      const carol = await fundedUser(base, '623300007');
      const match = await createMatch(base, {
        homeTeam: 'AC Milan',
        awayTeam: 'Inter Milan',
        competition: 'Serie A',
        startsAt: futureIso(90),
      });

      const betHome = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-settle-alice',
      );
      const betDraw = await placeBet(
        base,
        bob,
        { matchId: match.id, market: 'matchResult', selection: 'draw', amountGNF: 2000 },
        'foot-settle-bob',
      );
      const betOver = await placeBet(
        base,
        carol,
        { matchId: match.id, market: 'totals', selection: 'over', amountGNF: 1500 },
        'foot-settle-carol',
      );
      for (const placed of [betHome, betDraw, betOver]) {
        assert.equal(placed.status, 200, JSON.stringify(placed.body));
      }

      const earlySettle = await call(
        base,
        'POST',
        `/api/admin/football/matches/${match.id}/settle`,
        {
          admin: ADMIN,
          body: { homeGoals: 1, awayGoals: 0 },
        },
      );
      // Le règlement est possible sans clôture préalable : seuls les paris
      // encore en attente sont réglés. On utilise ici un second match.
      assert.equal(earlySettle.status, 200, JSON.stringify(earlySettle.body));

      const second = await createMatch(base, {
        homeTeam: 'Barcelona',
        awayTeam: 'Real Madrid',
        competition: 'Liga',
      });
      const placed1 = await placeBet(
        base,
        alice,
        { matchId: second.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-settle2-alice',
      );
      const placed2 = await placeBet(
        base,
        bob,
        { matchId: second.id, market: 'matchResult', selection: 'draw', amountGNF: 2000 },
        'foot-settle2-bob',
      );
      const placed3 = await placeBet(
        base,
        carol,
        { matchId: second.id, market: 'totals', selection: 'over', amountGNF: 1500 },
        'foot-settle2-carol',
      );
      for (const placed of [placed1, placed2, placed3]) {
        assert.equal(placed.status, 200, JSON.stringify(placed.body));
      }

      const closed = await call(
        base,
        'POST',
        `/api/admin/football/matches/${second.id}/close`,
        { admin: ADMIN },
      );
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.equal(closed.body.match.status, 'closed');
      assert.equal(closed.body.match.bettingOpen, false);
      assert.equal(closed.body.duplicated, false);

      const closedAgain = await call(
        base,
        'POST',
        `/api/admin/football/matches/${second.id}/close`,
        { admin: ADMIN },
      );
      assert.equal(closedAgain.status, 200);
      assert.equal(closedAgain.body.duplicated, true);

      const lateBet = await placeBet(
        base,
        alice,
        { matchId: second.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-late',
      );
      assert.equal(lateBet.status, 409);
      assert.equal(lateBet.body.code, 'betting_closed');

      const patchClosed = await call(
        base,
        'PATCH',
        `/api/admin/football/matches/${second.id}`,
        { admin: ADMIN, body: { homeTeam: 'FC Barcelone' } },
      );
      assert.equal(patchClosed.status, 409);
      assert.equal(patchClosed.body.code, 'match_closed');

      const adminList = await call(
        base,
        'GET',
        `/api/admin/football/matches/${second.id}/bets`,
        { admin: ADMIN },
      );
      assert.equal(adminList.status, 200, JSON.stringify(adminList.body));
      assert.equal(adminList.body.bets.length, 3);
      for (const bet of adminList.body.bets) {
        assert.ok(bet.displayName);
        assert.equal(bet.status, 'pending');
      }

      const invalidScore = await call(
        base,
        'POST',
        `/api/admin/football/matches/${second.id}/settle`,
        { admin: ADMIN, body: { homeGoals: -1, awayGoals: 0 } },
      );
      assert.equal(invalidScore.status, 400);
      assert.equal(invalidScore.body.code, 'invalid_score');
      assert.equal(await wallet(base, alice), 99850);

      const balancesBefore = {
        alice: await wallet(base, alice),
        bob: await wallet(base, bob),
        carol: await wallet(base, carol),
      };
      // Match 1 (1-0) : seul le 1X2 domicile d'Alice a gagné (+1850).
      assert.equal(balancesBefore.alice, 100000 - 1000 + 1850 - 1000);
      assert.equal(balancesBefore.bob, 100000 - 2000 - 2000);
      assert.equal(balancesBefore.carol, 100000 - 1500 - 1500);

      const settled = await call(
        base,
        'POST',
        `/api/admin/football/matches/${second.id}/settle`,
        { admin: ADMIN, body: { homeGoals: 2, awayGoals: 1 } },
      );
      assert.equal(settled.status, 200, JSON.stringify(settled.body));
      assert.equal(settled.body.match.status, 'settled');
      assert.equal(settled.body.match.score.homeGoals, 2);
      assert.equal(settled.body.match.score.awayGoals, 1);
      assert.deepEqual(settled.body.match.result, { outcome: 'home' });
      assert.equal(settled.body.settledBets, 3);
      assert.equal(settled.body.wonBets, 2);
      assert.equal(settled.body.lostBets, 1);
      assert.equal(settled.body.totalPaidGNF, 1850 + 2850);
      assert.equal(settled.body.duplicated, false);

      // Victoire à domicile : 1000 × 1,85 = 1850 ; plus de 2,5 buts (3 buts) :
      // 1500 × 1,90 = 2850 ; le nul perd sa mise.
      assert.equal(await wallet(base, alice), 99850 + 1850);
      assert.equal(await wallet(base, bob), 96000);
      assert.equal(await wallet(base, carol), 97000 + 2850);

      const settledAgain = await call(
        base,
        'POST',
        `/api/admin/football/matches/${second.id}/settle`,
        { admin: ADMIN, body: { homeGoals: '2', awayGoals: '1' } },
      );
      assert.equal(settledAgain.status, 200, JSON.stringify(settledAgain.body));
      assert.equal(settledAgain.body.duplicated, true);
      assert.equal(settledAgain.body.settledBets, 3);
      assert.equal(settledAgain.body.wonBets, 2);
      assert.equal(settledAgain.body.lostBets, 1);
      assert.equal(settledAgain.body.totalPaidGNF, 4700);
      assert.equal(await wallet(base, alice), 99850 + 1850);
      assert.equal(await wallet(base, carol), 97000 + 2850);

      const conflictingScore = await call(
        base,
        'POST',
        `/api/admin/football/matches/${second.id}/settle`,
        { admin: ADMIN, body: { homeGoals: 0, awayGoals: 0 } },
      );
      assert.equal(conflictingScore.status, 409);
      assert.equal(conflictingScore.body.code, 'match_already_settled');

      const cancelSettled = await call(
        base,
        'POST',
        `/api/admin/football/matches/${second.id}/cancel`,
        { admin: ADMIN, body: { reason: 'Trop tard' } },
      );
      assert.equal(cancelSettled.status, 409);
      assert.equal(cancelSettled.body.code, 'match_already_settled');

      const mine = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      assert.equal(mine.status, 200, JSON.stringify(mine.body));
      assert.equal(mine.body.balanceGNF, 101700);
      const won = mine.body.bets.find((bet) => bet.id === placed1.body.bet.id);
      assert.equal(won.status, 'won');
      assert.equal(won.payoutGNF, 1850);
      assert.equal(won.netGNF, 850);
      assert.equal(won.balanceAfterGNF, 101700);
      assert.ok(won.settledAt);
      assert.equal(won.match.status, 'settled');
      assert.deepEqual(won.match.score, { homeGoals: 2, awayGoals: 1 });

      const bobMine = await call(base, 'GET', '/api/football/bets/mine', {
        token: bob.token,
      });
      const lost = bobMine.body.bets.find((bet) => bet.id === placed2.body.bet.id);
      assert.equal(lost.status, 'lost');
      assert.equal(lost.payoutGNF, 0);
      assert.equal(lost.netGNF, -2000);
      assert.equal(bobMine.body.balanceGNF, 96000);

      const journal = await call(
        base,
        'GET',
        `/api/wallet/${alice.userId}/transactions`,
        { token: alice.token },
      );
      const footballTx = journal.body.transactions.filter(
        (tx) => tx.kind === 'football_bet',
      );
      const amounts = footballTx.map((tx) => tx.amountGNF).sort((a, b) => a - b);
      assert.deepEqual(amounts, [-1000, -1000, 1850, 1850]);

      // Bilan d'Alice : deux mises de 1000 GNF, deux gains de 1850 GNF.
      assert.equal(await wallet(base, alice), 100000 - 2000 + 3700);
    });

    test('annulation, remboursement et audit', async () => {
      const alice = await fundedUser(base, '623300008');
      const bob = await fundedUser(base, '623300009');
      const match = await createMatch(base, {
        homeTeam: 'Étoile de Guinée',
        awayTeam: 'CI Kamsar',
      });

      const betAlice = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-cancel-alice',
      );
      const betBob = await placeBet(
        base,
        bob,
        { matchId: match.id, market: 'doubleChance', selection: 'drawOrAway', amountGNF: 2500 },
        'foot-cancel-bob',
      );
      assert.equal(betAlice.status, 200, JSON.stringify(betAlice.body));
      assert.equal(betBob.status, 200, JSON.stringify(betBob.body));
      assert.equal(await wallet(base, alice), 99000);
      assert.equal(await wallet(base, bob), 97500);

      const cancelled = await call(
        base,
        'POST',
        `/api/admin/football/matches/${match.id}/cancel`,
        {
          admin: ADMIN,
          headers: { 'x-admin-actor': 'operateur-test' },
          body: { reason: '  Stade   impraticable ' },
        },
      );
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
      assert.equal(cancelled.body.match.status, 'cancelled');
      assert.equal(cancelled.body.match.cancelReason, 'Stade impraticable');
      assert.equal(cancelled.body.refundedBets, 2);
      assert.equal(cancelled.body.refundedGNF, 3500);
      assert.equal(cancelled.body.duplicated, false);
      assert.equal(await wallet(base, alice), 100000);
      assert.equal(await wallet(base, bob), 100000);

      const cancelledAgain = await call(
        base,
        'POST',
        `/api/admin/football/matches/${match.id}/cancel`,
        { admin: ADMIN, body: { reason: 'Autre motif' } },
      );
      assert.equal(cancelledAgain.status, 200, JSON.stringify(cancelledAgain.body));
      assert.equal(cancelledAgain.body.duplicated, true);
      assert.equal(cancelledAgain.body.refundedBets, 2);
      assert.equal(cancelledAgain.body.refundedGNF, 3500);
      assert.equal(cancelledAgain.body.match.cancelReason, 'Stade impraticable');
      assert.equal(await wallet(base, alice), 100000);
      assert.equal(await wallet(base, bob), 100000);

      const mine = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      const refunded = mine.body.bets.find((bet) => bet.id === betAlice.body.bet.id);
      assert.equal(refunded.status, 'refunded');
      assert.equal(refunded.payoutGNF, 1000);
      assert.equal(refunded.netGNF, 0);
      assert.equal(refunded.balanceAfterGNF, 100000);
      assert.equal(mine.body.balanceGNF, 100000);

      const betAfterCancel = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-after-cancel',
      );
      assert.equal(betAfterCancel.status, 409);
      assert.equal(betAfterCancel.body.code, 'betting_closed');

      const settleCancelled = await call(
        base,
        'POST',
        `/api/admin/football/matches/${match.id}/settle`,
        { admin: ADMIN, body: { homeGoals: 1, awayGoals: 0 } },
      );
      assert.equal(settleCancelled.status, 409);
      assert.equal(settleCancelled.body.code, 'match_cancelled');

      const journal = await call(
        base,
        'GET',
        `/api/wallet/${alice.userId}/transactions`,
        { token: alice.token },
      );
      const footballTx = journal.body.transactions.filter(
        (tx) => tx.kind === 'football_bet',
      );
      const amounts = footballTx.map((tx) => tx.amountGNF).sort((a, b) => a - b);
      assert.deepEqual(amounts, [-1000, 1000]);

      const audit = await call(
        base,
        'GET',
        `/api/admin/audit?targetId=${encodeURIComponent(match.id)}`,
        { admin: ADMIN },
      );
      assert.equal(audit.status, 200, JSON.stringify(audit.body));
      const actions = audit.body.entries.map((entry) => entry.action);
      assert.ok(actions.includes('football.match.create'));
      assert.ok(actions.includes('football.match.cancel'));
      const cancelEntry = audit.body.entries.find(
        (entry) =>
          entry.action === 'football.match.cancel' &&
          entry.details?.duplicated === false,
      );
      assert.ok(cancelEntry);
      assert.equal(cancelEntry.targetType, 'football_match');
      assert.equal(cancelEntry.targetId, match.id);
      assert.equal(cancelEntry.actor, 'operateur-test');
      assert.equal(cancelEntry.statusCode, 200);
      assert.equal(cancelEntry.details.refundedBets, 2);
      assert.equal(cancelEntry.details.refundedGNF, 3500);
      assert.equal(cancelEntry.details.duplicated, false);

      // Un match ouvert sans pari s'annule sans remboursement.
      const emptyMatch = await createMatch(base, {
        homeTeam: 'Wakriya AC',
        awayTeam: 'AS Ashanti',
      });
      const emptyCancel = await call(
        base,
        'POST',
        `/api/admin/football/matches/${emptyMatch.id}/cancel`,
        { admin: ADMIN },
      );
      assert.equal(emptyCancel.status, 200);
      assert.equal(emptyCancel.body.refundedBets, 0);
      assert.equal(emptyCancel.body.refundedGNF, 0);

      // Clôturer un match annulé ou régler un match inconnu est refusé.
      const closeCancelled = await call(
        base,
        'POST',
        `/api/admin/football/matches/${emptyMatch.id}/close`,
        { admin: ADMIN },
      );
      assert.equal(closeCancelled.status, 409);
      assert.equal(closeCancelled.body.code, 'invalid_state');
      const settleUnknown = await call(
        base,
        'POST',
        '/api/admin/football/matches/match_absent/settle',
        { admin: ADMIN, body: { homeGoals: 1, awayGoals: 0 } },
      );
      assert.equal(settleUnknown.status, 404);
      assert.equal(settleUnknown.body.code, 'match_not_found');
    });

    test('mise à jour admin : marchés et cotes figés sur les paris existants', async () => {
      const alice = await fundedUser(base, '623300010');
      const bob = await fundedUser(base, '623300011');
      const match = await createMatch(base);

      const early = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'foot-update-alice',
      );
      assert.equal(early.status, 200, JSON.stringify(early.body));
      assert.equal(early.body.bet.odds, 1.85);
      assert.equal(early.body.bet.potentialPayoutGNF, 1850);

      const updated = await call(
        base,
        'PATCH',
        `/api/admin/football/matches/${match.id}`,
        {
          admin: ADMIN,
          body: {
            homeTeam: 'Horoya Athlétic Club',
            odds: { home: 2.1 },
            totalsLine: 3.5,
            markets: { doubleChance: false },
          },
        },
      );
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      assert.equal(updated.body.match.homeTeam, 'Horoya Athlétic Club');
      assert.equal(updated.body.match.awayTeam, 'Hafia FC');
      assert.equal(updated.body.match.markets.matchResult.odds.home, 2.1);
      assert.equal(updated.body.match.markets.matchResult.odds.draw, 3.4);
      assert.equal(updated.body.match.markets.doubleChance.enabled, false);
      assert.equal(updated.body.match.markets.doubleChance.odds, null);
      assert.equal(updated.body.match.markets.totals.enabled, true);
      assert.equal(updated.body.match.markets.totals.line, 3.5);
      assert.equal(updated.body.match.markets.totals.odds.over, 1.9);

      const disabled = await placeBet(
        base,
        bob,
        { matchId: match.id, market: 'doubleChance', selection: 'homeOrDraw', amountGNF: 1000 },
        'foot-update-disabled',
      );
      assert.equal(disabled.status, 400);
      assert.equal(disabled.body.code, 'market_disabled');

      const newOver = await placeBet(
        base,
        bob,
        { matchId: match.id, market: 'totals', selection: 'over', amountGNF: 1000 },
        'foot-update-bob',
      );
      assert.equal(newOver.status, 200, JSON.stringify(newOver.body));
      assert.equal(newOver.body.bet.selectionLabel, 'Plus de 3,5 buts');
      assert.equal(newOver.body.bet.line, 3.5);

      const invalidPatch = await call(
        base,
        'PATCH',
        `/api/admin/football/matches/${match.id}`,
        { admin: ADMIN, body: { odds: { home: 0.5 } } },
      );
      assert.equal(invalidPatch.status, 400);
      assert.equal(invalidPatch.body.code, 'invalid_odds');

      const patchUnknown = await call(
        base,
        'PATCH',
        '/api/admin/football/matches/match_absent',
        { admin: ADMIN, body: { homeTeam: 'Autre FC' } },
      );
      assert.equal(patchUnknown.status, 404);
      assert.equal(patchUnknown.body.code, 'match_not_found');

      // 2-1 : 3 buts. Le pari « plus de 2,5 » initial gagne, le pari
      // « plus de 3,5 » pris après la mise à jour perd ; le 1X2 domicile de
      // l'ancien pari est réglé à la cote figée de 1,85 (et non 2,10).
      const settled = await call(
        base,
        'POST',
        `/api/admin/football/matches/${match.id}/settle`,
        { admin: ADMIN, body: { homeGoals: 2, awayGoals: 1 } },
      );
      assert.equal(settled.status, 200, JSON.stringify(settled.body));
      assert.equal(settled.body.wonBets, 1);
      assert.equal(settled.body.lostBets, 1);
      assert.equal(settled.body.totalPaidGNF, 1850);
      assert.equal(await wallet(base, alice), 99000 + 1850);
      assert.equal(await wallet(base, bob), 99000);

      const mine = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      assert.equal(mine.body.bets[0].odds, 1.85);
      assert.equal(mine.body.bets[0].selectionLabel, 'Victoire Horoya AC');
      assert.equal(mine.body.bets[0].status, 'won');

      // Le match mis à jour par l'admin est bien tracé dans le journal.
      const audit = await call(
        base,
        'GET',
        `/api/admin/audit?action=football.match.update&targetId=${encodeURIComponent(match.id)}`,
        { admin: ADMIN },
      );
      assert.equal(audit.status, 200, JSON.stringify(audit.body));
      assert.ok(audit.body.entries.length >= 1);
      assert.ok(
        audit.body.entries.some(
          (entry) =>
            entry.action === 'football.match.update' &&
            entry.targetId === match.id &&
            entry.statusCode === 200,
        ),
      );
    });
  });
}

suite('football — stockage en mémoire');
suite('football — stockage PostgreSQL (pg-mem)', { pool: createPgMemPool() });
