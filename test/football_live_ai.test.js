'use strict';

// Tests HTTP du suivi en direct et du service IA autonome :
// - import idempotent d'un match venu d'une source externe (ESPN) ;
// - score en direct (statut `live`, minute, paris fermés, règlement) ;
// - proxy /api/admin/ai/* relayé vers le service Python avec audit ;
// - garde-fous : 503 sans service configuré, erreurs du service relayées.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { buildServer } = require('../server');
const { createAiProxy } = require('../src/ai_proxy');
const { ApiError } = require('../src/errors');

const ADMIN = 'jeton-admin-live-ia';
const SERVICE_TOKEN = 'jeton-service-ia-test';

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

function futureIso(minutes = 60) {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function pastIso(minutes = 10) {
  return new Date(Date.now() - minutes * 60_000).toISOString();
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

function manualPayload(overrides = {}) {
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

function importPayload(overrides = {}) {
  return {
    source: 'espn',
    externalId: '760415',
    aiManaged: true,
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    competition: 'Premier League',
    startsAt: futureIso(),
    markets: { matchResult: true, doubleChance: true, totals: true },
    totalsLine: 2.5,
    odds: { ...DEFAULT_ODDS },
    ...overrides,
  };
}

function liveImportPayload(overrides = {}) {
  return {
    source: 'espn',
    externalId: '760999',
    aiManaged: true,
    homeTeam: 'Real Madrid',
    awayTeam: 'Barcelona',
    competition: 'LaLiga',
    startsAt: pastIso(8),
    markets: { matchResult: false, doubleChance: false, totals: false },
    live: { homeGoals: 0, awayGoals: 1, minute: 7, period: "7'" },
    ...overrides,
  };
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
    let savedAiUrl;
    let savedAiToken;

    before(async () => {
      savedAiUrl = process.env.AI_SERVICE_URL;
      savedAiToken = process.env.AI_SERVICE_TOKEN;
      delete process.env.AI_SERVICE_URL;
      delete process.env.AI_SERVICE_TOKEN;
      built = await buildServer({
        pool: options?.pool ?? null,
        seed: true,
        exposeCodes: true,
        adminToken: ADMIN,
        rateLimit: false,
      });
      base = await listen(built.server);
    });

    after(async () => {
      await stop(built);
      if (savedAiUrl === undefined) delete process.env.AI_SERVICE_URL;
      else process.env.AI_SERVICE_URL = savedAiUrl;
      if (savedAiToken === undefined) delete process.env.AI_SERVICE_TOKEN;
      else process.env.AI_SERVICE_TOKEN = savedAiToken;
    });

    test('import idempotent : création, mise à jour et source exigée', async () => {
      const invalid = await call(base, 'POST', '/api/admin/football/matches/import', {
        admin: ADMIN,
        body: importPayload({ source: '' }),
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'invalid_source');

      const anonymous = await call(base, 'POST', '/api/admin/football/matches/import', {
        body: importPayload(),
      });
      assert.equal(anonymous.status, 403);

      const created = await call(base, 'POST', '/api/admin/football/matches/import', {
        admin: ADMIN,
        headers: { 'x-admin-actor': encodeURIComponent('IA WinnerLife') },
        body: importPayload({ source: ' ESPN ', externalId: ' 760415 ' }),
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.created, true);
      const match = created.body.match;
      assert.match(match.id, /^match_/);
      assert.equal(match.source, 'espn');
      assert.equal(match.externalId, '760415');
      assert.equal(match.aiManaged, true);
      assert.equal(match.status, 'open');
      assert.equal(match.bettingOpen, true);
      assert.equal(match.markets.matchResult.enabled, true);
      assert.equal(match.markets.matchResult.odds.home, 1.85);
      assert.equal(match.live, null);

      // Même (source, identifiant externe) : mise à jour, jamais de doublon.
      const updated = await call(base, 'POST', '/api/admin/football/matches/import', {
        admin: ADMIN,
        body: importPayload({
          homeTeam: 'Arsenal FC',
          odds: { home: 2.05, draw: 3.4, away: 4.2 },
          markets: { matchResult: true, doubleChance: false, totals: false },
        }),
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      assert.equal(updated.body.created, false);
      assert.equal(updated.body.match.id, match.id);
      assert.equal(updated.body.match.homeTeam, 'Arsenal FC');
      assert.equal(updated.body.match.competition, 'Premier League');
      assert.equal(updated.body.match.markets.matchResult.odds.home, 2.05);
      assert.equal(updated.body.match.markets.doubleChance.enabled, false);
      assert.equal(updated.body.match.markets.totals.enabled, false);

      const list = await call(base, 'GET', '/api/admin/football/matches?status=upcoming', {
        admin: ADMIN,
      });
      assert.equal(list.status, 200);
      const imported = list.body.matches.filter((item) => item.source === 'espn');
      assert.equal(imported.length, 1);
      assert.equal(imported[0].id, match.id);

      // Un match saisi manuellement reste sans source ni identifiant externe.
      const manual = await call(base, 'POST', '/api/admin/football/matches', {
        admin: ADMIN,
        body: manualPayload(),
      });
      assert.equal(manual.status, 201, JSON.stringify(manual.body));
      assert.equal(manual.body.match.source, null);
      assert.equal(manual.body.match.externalId, null);
      assert.equal(manual.body.match.aiManaged, false);

      // Import tracé dans le journal d'audit avec l'acteur déclaré.
      const audit = await call(
        base,
        'GET',
        `/api/admin/audit?action=football.match.import&targetId=${encodeURIComponent(match.id)}`,
        { admin: ADMIN },
      );
      assert.equal(audit.status, 200, JSON.stringify(audit.body));
      assert.ok(
        audit.body.entries.some(
          (entry) =>
            entry.action === 'football.match.import' &&
            entry.actor === 'IA WinnerLife',
        ),
        JSON.stringify(audit.body.entries),
      );
    });

    test('direct : paris fermés, score poussé, règlement et jamais rouvert', async () => {
      const alice = await fundedUser(base, '623400001');
      const manual = await call(base, 'POST', '/api/admin/football/matches', {
        admin: ADMIN,
        body: manualPayload(),
      });
      assert.equal(manual.status, 201, JSON.stringify(manual.body));
      const match = manual.body.match;

      const early = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'live-alice-home',
      );
      assert.equal(early.status, 200, JSON.stringify(early.body));
      assert.equal(early.body.bet.odds, 1.85);

      // Coup d'envoi : le score en direct ferme les paris sans toucher aux soldes.
      const kickoff = await call(base, 'POST', `/api/admin/football/matches/${match.id}/live`, {
        admin: ADMIN,
        headers: { 'x-admin-actor': encodeURIComponent('IA WinnerLife') },
        body: { homeGoals: 1, awayGoals: 0, minute: 30, period: "30'" },
      });
      assert.equal(kickoff.status, 200, JSON.stringify(kickoff.body));
      const live = kickoff.body.match;
      assert.equal(live.status, 'live');
      assert.equal(live.bettingOpen, false);
      assert.ok(live.closedAt);
      assert.equal(live.score, null);
      assert.equal(live.live.homeGoals, 1);
      assert.equal(live.live.awayGoals, 0);
      assert.equal(live.live.minute, 30);
      assert.equal(live.live.period, "30'");
      assert.ok(live.live.updatedAt);

      // Filtres : `live` expose le match, `upcoming` l'exclut.
      const liveList = await call(base, 'GET', '/api/football/matches?status=live', {
        token: alice.token,
      });
      assert.equal(liveList.status, 200, JSON.stringify(liveList.body));
      assert.deepEqual(
        liveList.body.matches.map((item) => item.id),
        [match.id],
      );
      assert.equal(liveList.body.matches[0].live.minute, 30);
      const upcoming = await call(base, 'GET', '/api/football/matches?status=upcoming', {
        token: alice.token,
      });
      assert.equal(upcoming.status, 200);
      assert.ok(!upcoming.body.matches.some((item) => item.id === match.id));
      const invalidFilter = await call(base, 'GET', '/api/football/matches?status=inconnu', {
        token: alice.token,
      });
      assert.equal(invalidFilter.status, 400);
      assert.equal(invalidFilter.body.code, 'invalid_status');

      // Plus de pari, plus de modification, plus de clôture manuelle.
      const lateBet = await placeBet(
        base,
        alice,
        { matchId: match.id, market: 'matchResult', selection: 'home', amountGNF: 1000 },
        'live-alice-late',
      );
      assert.equal(lateBet.status, 409);
      assert.equal(lateBet.body.code, 'betting_closed');
      const patch = await call(base, 'PATCH', `/api/admin/football/matches/${match.id}`, {
        admin: ADMIN,
        body: { homeTeam: 'Autre FC' },
      });
      assert.equal(patch.status, 409);
      assert.equal(patch.body.code, 'match_closed');
      const close = await call(base, 'POST', `/api/admin/football/matches/${match.id}/close`, {
        admin: ADMIN,
        body: {},
      });
      assert.equal(close.status, 409);
      assert.equal(close.body.code, 'invalid_state');

      // Le solde n'a été débité qu'une fois (pari initial).
      const wallet = await call(base, 'GET', `/api/wallet/${alice.userId}`, {
        token: alice.token,
      });
      assert.equal(wallet.body.balanceGNF, 99000);

      // Mise à jour du score et validation des données.
      const second = await call(base, 'POST', `/api/admin/football/matches/${match.id}/live`, {
        admin: ADMIN,
        body: { homeGoals: 2, awayGoals: 1, minute: 67, period: "67'" },
      });
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.equal(second.body.match.live.homeGoals, 2);
      assert.equal(second.body.match.live.awayGoals, 1);
      assert.equal(second.body.match.live.minute, 67);
      assert.equal(second.body.match.bettingOpen, false);
      assert.equal(second.body.match.closedAt, live.closedAt);

      for (const [body, code] of [
        [{ homeGoals: -1, awayGoals: 0 }, 'invalid_live_score'],
        [{ homeGoals: 0, awayGoals: 1.5 }, 'invalid_live_score'],
        [{ awayGoals: 0 }, 'invalid_live_score'],
        [{ homeGoals: 0, awayGoals: 0, minute: 131 }, 'invalid_live_minute'],
        [{ homeGoals: 0, awayGoals: 0, minute: -1 }, 'invalid_live_minute'],
        [{ homeGoals: 0, awayGoals: 0, period: 'x'.repeat(21) }, 'invalid_live_period'],
      ]) {
        const bad = await call(base, 'POST', `/api/admin/football/matches/${match.id}/live`, {
          admin: ADMIN,
          body,
        });
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.equal(bad.body.code, code, JSON.stringify(body));
      }
      const unknown = await call(base, 'POST', '/api/admin/football/matches/match_absent/live', {
        admin: ADMIN,
        body: { homeGoals: 0, awayGoals: 0 },
      });
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.code, 'match_not_found');

      const forbidden = await call(base, 'POST', `/api/admin/football/matches/${match.id}/live`, {
        body: { homeGoals: 0, awayGoals: 0 },
      });
      assert.equal(forbidden.status, 403);

      // Le pari du joueur reste en attente pendant le direct.
      const mineDuring = await call(base, 'GET', '/api/football/bets/mine', {
        token: alice.token,
      });
      assert.equal(mineDuring.body.bets[0].status, 'pending');
      assert.equal(mineDuring.body.bets[0].match.status, 'live');
      assert.equal(mineDuring.body.bets[0].match.live.awayGoals, 1);

      // Fin du match : règlement possible depuis le direct.
      const settled = await call(base, 'POST', `/api/admin/football/matches/${match.id}/settle`, {
        admin: ADMIN,
        body: { homeGoals: 2, awayGoals: 1 },
      });
      assert.equal(settled.status, 200, JSON.stringify(settled.body));
      assert.equal(settled.body.match.status, 'settled');
      assert.equal(settled.body.match.score.homeGoals, 2);
      assert.equal(settled.body.match.score.awayGoals, 1);
      assert.equal(settled.body.wonBets, 1);
      assert.equal(settled.body.totalPaidGNF, 1850);
      const after = await call(base, 'GET', `/api/wallet/${alice.userId}`, {
        token: alice.token,
      });
      assert.equal(after.body.balanceGNF, 99000 + 1850);

      // Un match réglé n'est jamais rouvert par le direct ni par un import.
      const reopen = await call(base, 'POST', `/api/admin/football/matches/${match.id}/live`, {
        admin: ADMIN,
        body: { homeGoals: 0, awayGoals: 0, minute: 1 },
      });
      assert.equal(reopen.status, 409);
      assert.equal(reopen.body.code, 'match_already_settled');

      const audit = await call(
        base,
        'GET',
        `/api/admin/audit?action=football.match.live&targetId=${encodeURIComponent(match.id)}`,
        { admin: ADMIN },
      );
      assert.equal(audit.status, 200, JSON.stringify(audit.body));
      assert.ok(audit.body.entries.length >= 2);
      assert.ok(audit.body.entries.some((entry) => entry.actor === 'IA WinnerLife'));
    });

    test('import d’un match déjà en direct : marchés vides et annulation', async () => {
      const created = await call(base, 'POST', '/api/admin/football/matches/import', {
        admin: ADMIN,
        body: liveImportPayload(),
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const match = created.body.match;
      assert.equal(match.status, 'live');
      assert.equal(match.bettingOpen, false);
      assert.ok(match.closedAt);
      assert.equal(match.score, null);
      assert.equal(match.live.homeGoals, 0);
      assert.equal(match.live.awayGoals, 1);
      assert.equal(match.live.minute, 7);
      assert.equal(match.live.period, "7'");
      for (const market of ['matchResult', 'doubleChance', 'totals']) {
        assert.equal(match.markets[market].enabled, false, market);
        assert.equal(match.markets[market].odds, null, market);
      }

      // Ré-import du même match : score actualisé, toujours un seul match.
      const again = await call(base, 'POST', '/api/admin/football/matches/import', {
        admin: ADMIN,
        body: liveImportPayload({
          live: { homeGoals: 1, awayGoals: 1, minute: 52, period: "52'" },
        }),
      });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.created, false);
      assert.equal(again.body.match.id, match.id);
      assert.equal(again.body.match.status, 'live');
      assert.equal(again.body.match.live.homeGoals, 1);
      assert.equal(again.body.match.live.minute, 52);
      assert.equal(again.body.match.markets.matchResult.enabled, false);

      const liveList = await call(base, 'GET', '/api/admin/football/matches?status=live', {
        admin: ADMIN,
      });
      assert.equal(liveList.status, 200);
      assert.ok(liveList.body.matches.some((item) => item.id === match.id));

      // Annulation en direct : le match ne peut plus recevoir de score.
      const cancelled = await call(base, 'POST', `/api/admin/football/matches/${match.id}/cancel`, {
        admin: ADMIN,
        body: { reason: 'Match suspendu (source ESPN)' },
      });
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
      assert.equal(cancelled.body.match.status, 'cancelled');
      assert.equal(cancelled.body.match.cancelReason, 'Match suspendu (source ESPN)');

      const liveAfterCancel = await call(base, 'POST', `/api/admin/football/matches/${match.id}/live`, {
        admin: ADMIN,
        body: { homeGoals: 2, awayGoals: 1, minute: 70 },
      });
      assert.equal(liveAfterCancel.status, 409);
      assert.equal(liveAfterCancel.body.code, 'match_cancelled');

      const settledAfterCancel = await call(
        base,
        'POST',
        `/api/admin/football/matches/${match.id}/settle`,
        { admin: ADMIN, body: { homeGoals: 2, awayGoals: 1 } },
      );
      assert.equal(settledAfterCancel.status, 409);

      const importAfterCancel = await call(base, 'POST', '/api/admin/football/matches/import', {
        admin: ADMIN,
        body: liveImportPayload({
          live: { homeGoals: 2, awayGoals: 1, minute: 80, period: "80'" },
        }),
      });
      assert.equal(importAfterCancel.status, 200, JSON.stringify(importAfterCancel.body));
      assert.equal(importAfterCancel.body.match.status, 'cancelled');
      assert.equal(importAfterCancel.body.match.live.homeGoals, 1);
    });

    test('IA : 503 sans service configuré, relais et audit avec le service', async () => {
      for (const [method, path] of [
        ['GET', '/api/admin/ai/status'],
        ['POST', '/api/admin/ai/pause'],
      ]) {
        const disabled = await call(base, method, path, {
          admin: ADMIN,
          ...(method === 'POST' ? { body: {} } : {}),
        });
        assert.equal(disabled.status, 503, path);
        assert.equal(disabled.body.code, 'ai_disabled');
      }
    });
  });
}

suite('direct et IA — stockage en mémoire');
suite('direct et IA — stockage PostgreSQL (pg-mem)', {
  pool: createPgMemPool(),
});

// --- Proxy IA : relais vers un faux service Python -------------------------

describe('IA autonome — proxy vers le service Python', () => {
  let upstream;
  let upstreamBase;
  let built;
  let base;
  const received = [];
  let previousUrl;
  let previousToken;

  before(async () => {
    previousUrl = process.env.AI_SERVICE_URL;
    previousToken = process.env.AI_SERVICE_TOKEN;
    upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        let body = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          body = raw;
        }
        received.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization ?? null,
          adminToken: req.headers['x-admin-token'] ?? null,
          body,
        });
        const send = (status, payload) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const [path, query = ''] = req.url.split('?');
        if (req.headers.authorization !== `Bearer ${SERVICE_TOKEN}`) {
          return send(401, { detail: { code: 'unauthorized', error: 'Jeton service invalide' } });
        }
        if (path === '/status') {
          return send(200, {
            success: true,
            version: '1.0.0',
            active: true,
            paused: false,
            dryRun: false,
            lastCycle: { created: 2 },
          });
        }
        if (path === '/config' && req.method === 'GET') {
          return send(200, {
            success: true,
            config: { dry_run: false, scan_interval_seconds: 180, leagues: ['eng.1'] },
            updatedAt: '2026-12-22T10:00:00+00:00',
            updatedBy: 'admin',
          });
        }
        if (path === '/config' && req.method === 'PATCH') {
          if (body && body.scan_interval_seconds === 1) {
            return send(400, {
              detail: {
                code: 'invalid_config',
                error: 'Intervalle de scan (s) doit être compris entre 30 et 3600',
              },
            });
          }
          return send(200, {
            success: true,
            config: { ...body, dry_run: true },
            updatedAt: '2026-12-22T10:05:00+00:00',
            updatedBy: 'admin',
          });
        }
        if (path === '/pause' || path === '/resume') {
          return send(200, {
            success: true,
            paused: path === '/pause',
            updatedAt: '2026-12-22T10:06:00+00:00',
          });
        }
        if (path === '/run') {
          return send(200, { success: true, started: true, running: true });
        }
        if (path === '/actions') {
          return send(200, {
            success: true,
            actions: [{ id: 1, action: 'create', status: 'ok', message: 'Créé' }],
            total: 1,
            query,
          });
        }
        if (path === '/events') {
          return send(200, {
            success: true,
            events: [{ id: 1, event: 'kickoff', message: "Coup d'envoi" }],
            total: 1,
          });
        }
        return send(500, { detail: 'boom' });
      });
    });
    upstreamBase = await listen(upstream);
    process.env.AI_SERVICE_URL = upstreamBase;
    process.env.AI_SERVICE_TOKEN = SERVICE_TOKEN;
    built = await buildServer({
      pool: null,
      seed: true,
      exposeCodes: true,
      adminToken: ADMIN,
      rateLimit: false,
    });
    base = await listen(built.server);
  });

  after(async () => {
    await stop(built);
    await new Promise((resolve) => upstream.close(resolve));
    if (previousUrl === undefined) delete process.env.AI_SERVICE_URL;
    else process.env.AI_SERVICE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.AI_SERVICE_TOKEN;
    else process.env.AI_SERVICE_TOKEN = previousToken;
  });

  test('exige le jeton administrateur avant tout appel au service', async () => {
    const before = received.length;
    const denied = await call(base, 'GET', '/api/admin/ai/status');
    assert.equal(denied.status, 403);
    const deniedPause = await call(base, 'POST', '/api/admin/ai/pause', { body: {} });
    assert.equal(deniedPause.status, 403);
    assert.equal(received.length, before);
  });

  test('relaie état, historique et jeton de service sans exposer le jeton admin', async () => {
    const status = await call(base, 'GET', '/api/admin/ai/status', { admin: ADMIN });
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.version, '1.0.0');
    assert.equal(status.body.lastCycle.created, 2);
    const last = received[received.length - 1];
    assert.equal(last.method, 'GET');
    assert.equal(last.url, '/status');
    assert.equal(last.authorization, `Bearer ${SERVICE_TOKEN}`);
    assert.equal(last.adminToken, null);

    const config = await call(base, 'GET', '/api/admin/ai/config', { admin: ADMIN });
    assert.equal(config.status, 200, JSON.stringify(config.body));
    assert.equal(config.body.config.scan_interval_seconds, 180);
    assert.equal(config.body.updatedBy, 'admin');

    const actions = await call(
      base,
      'GET',
      '/api/admin/ai/actions?limit=10&action=create&success=true',
      { admin: ADMIN },
    );
    assert.equal(actions.status, 200, JSON.stringify(actions.body));
    assert.equal(actions.body.actions[0].action, 'create');
    const actionsReq = received[received.length - 1];
    assert.ok(actionsReq.url.startsWith('/actions?'));
    assert.equal(actionsReq.url, '/actions?limit=10&action=create&success=true');

    const events = await call(base, 'GET', '/api/admin/ai/events?limit=5', {
      admin: ADMIN,
    });
    assert.equal(events.status, 200, JSON.stringify(events.body));
    assert.equal(events.body.events[0].event, 'kickoff');
    assert.ok(received[received.length - 1].url.startsWith('/events?'));
  });

  test('audite les actions de contrôle et relaie les erreurs du service', async () => {
    const actor = encodeURIComponent('Opérateur — test');

    const pause = await call(base, 'POST', '/api/admin/ai/pause', {
      admin: ADMIN,
      body: {},
      headers: { 'x-admin-actor': actor },
    });
    assert.equal(pause.status, 200, JSON.stringify(pause.body));
    assert.equal(pause.body.paused, true);
    let last = received[received.length - 1];
    assert.equal(last.method, 'POST');
    assert.equal(last.url, '/pause');

    const resume = await call(base, 'POST', '/api/admin/ai/resume', {
      admin: ADMIN,
      body: {},
    });
    assert.equal(resume.status, 200, JSON.stringify(resume.body));
    assert.equal(resume.body.paused, false);

    const run = await call(base, 'POST', '/api/admin/ai/run', {
      admin: ADMIN,
      body: {},
    });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.equal(run.body.started, true);

    const updated = await call(base, 'PATCH', '/api/admin/ai/config', {
      admin: ADMIN,
      body: { dry_run: true, scan_interval_seconds: 60 },
      headers: { 'x-admin-actor': actor },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.config.dry_run, true);
    assert.equal(updated.body.config.scan_interval_seconds, 60);
    last = received[received.length - 1];
    assert.equal(last.method, 'PATCH');
    assert.equal(last.url, '/config');
    assert.deepEqual(last.body, { dry_run: true, scan_interval_seconds: 60 });

    // Réglage refusé par le service : 400 relayé avec le message lisible.
    const rejected = await call(base, 'PATCH', '/api/admin/ai/config', {
      admin: ADMIN,
      body: { scan_interval_seconds: 1 },
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.success, false);
    assert.equal(rejected.body.code, 'invalid_config');
    assert.match(rejected.body.error, /entre 30 et 3600/);

    // Chaque action de contrôle est inscrite au journal d'audit du backend.
    for (const [action, expectedCode] of [
      ['ai.pause', 200],
      ['ai.resume', 200],
      ['ai.run', 200],
      ['ai.config.update', 200],
    ]) {
      const audit = await call(
        base,
        'GET',
        `/api/admin/audit?action=${action}&limit=10`,
        { admin: ADMIN },
      );
      assert.equal(audit.status, 200, action);
      const entries = audit.body.entries.filter((entry) => entry.action === action);
      assert.ok(entries.length >= 1, action);
      assert.ok(
        entries.some(
          (entry) =>
            entry.targetType === 'ai_service' &&
            entry.targetId === 'autonomous' &&
            entry.statusCode === expectedCode,
        ),
        JSON.stringify(entries),
      );
    }
    const pauseAudit = await call(
      base,
      'GET',
      '/api/admin/audit?action=ai.pause&limit=10',
      { admin: ADMIN },
    );
    assert.ok(
      pauseAudit.body.entries.some((entry) => entry.actor === 'Opérateur — test'),
      JSON.stringify(pauseAudit.body.entries),
    );
    const failedAudit = await call(
      base,
      'GET',
      '/api/admin/audit?action=ai.config.update&limit=10',
      { admin: ADMIN },
    );
    assert.ok(failedAudit.body.entries.some((entry) => entry.statusCode === 400));
  });
});

// --- Client proxy : erreurs réseau et délais ---------------------------------

describe('createAiProxy — erreurs', () => {
  test('retourne null sans adresse de service', () => {
    assert.equal(createAiProxy({ baseUrl: '  ' }), null);
    assert.equal(createAiProxy({}), null);
  });

  test('traduit une coupure réseau en 503 ai_unavailable', async () => {
    const proxy = createAiProxy({
      baseUrl: 'http://service.local/',
      fetchImpl: async () => {
        const error = new Error('connect ECONNREFUSED');
        throw error;
      },
    });
    await assert.rejects(
      () => proxy.status(),
      (error) =>
        error instanceof ApiError &&
        error.code === 'ai_unavailable' &&
        error.httpStatus === 503 &&
        /injoignable/.test(error.message),
    );
  });

  test('traduit un délai dépassé en 503 ai_unavailable', async () => {
    const proxy = createAiProxy({
      baseUrl: 'http://service.local',
      token: 'jeton',
      timeoutMs: 20,
      fetchImpl: (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    });
    await assert.rejects(
      () => proxy.status(),
      (error) =>
        error instanceof ApiError &&
        error.code === 'ai_unavailable' &&
        /délai dépassé/.test(error.message),
    );
  });

  test('relaie les erreurs 4xx et 5xx du service', async () => {
    const calls = [];
    const responses = [
      new Response(JSON.stringify({ detail: { code: 'invalid_config', error: 'Refusé' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
      new Response('Erreur interne', { status: 500 }),
    ];
    const proxy = createAiProxy({
      baseUrl: 'http://service.local',
      token: 'jeton',
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return responses.shift();
      },
    });

    await assert.rejects(
      () => proxy.updateConfig({ scan_interval_seconds: 1 }),
      (error) =>
        error instanceof ApiError &&
        error.code === 'invalid_config' &&
        error.httpStatus === 400 &&
        error.message === 'Refusé',
    );
    assert.equal(calls[0].url, 'http://service.local/config');
    assert.equal(calls[0].options.method, 'PATCH');
    assert.equal(calls[0].options.headers.authorization, 'Bearer jeton');
    assert.equal(calls[0].options.headers['content-type'], 'application/json');
    assert.equal(calls[0].options.body, JSON.stringify({ scan_interval_seconds: 1 }));

    await assert.rejects(
      () => proxy.status(),
      (error) =>
        error instanceof ApiError &&
        error.code === 'ai_error' &&
        error.httpStatus === 502 &&
        /HTTP 500/.test(error.message),
    );
  });

  test('omet les paramètres de requête vides', async () => {
    let seenUrl = '';
    const proxy = createAiProxy({
      baseUrl: 'http://service.local',
      fetchImpl: async (url) => {
        seenUrl = url;
        return new Response(JSON.stringify({ success: true, actions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await proxy.actions({ limit: 50, action: undefined, success: '' });
    assert.equal(seenUrl, 'http://service.local/actions?limit=50');
  });
});
