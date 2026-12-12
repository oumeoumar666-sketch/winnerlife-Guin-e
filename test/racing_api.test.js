'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');

async function startServer() {
  const built = await buildServer({
    seed: false,
    sms: null,
    adminToken: 'admin-test',
    exposeCodes: false,
  });
  await new Promise((resolve) => built.server.listen(0, '127.0.0.1', resolve));
  const { port } = built.server.address();
  return { built, base: `http://127.0.0.1:${port}` };
}

function createPlayer(store, phone, balance = 100_000) {
  const user = store._getOrCreateUser(phone);
  user.authToken = `token_${phone}`;
  store.wallets.set(user.id, balance);
  return { id: user.id, token: user.authToken };
}

async function call(base, path, { method = 'GET', token = null, admin = null, body = null } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-token'] = admin;
  if (body) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Le client 3D répond en HTML.
  }
  return { status: response.status, json, text };
}

test('parcours API complet : création, inscriptions, grille, modèle, lancement', async (t) => {
  const { built, base } = await startServer();
  t.after(async () => {
    await new Promise((resolve) => built.server.close(resolve));
  });

  const config = await call(base, '/api/racing/config');
  assert.equal(config.status, 200);
  assert.equal(config.json.fieldSize, 16);
  assert.equal(config.json.tracks.length, 4);
  assert.equal(config.json.vehicles.f1.length, 8);
  assert.equal(config.json.vehicles.moto.length, 8);

  const refused = await call(base, '/api/admin/racing/tournaments', {
    method: 'POST',
    body: { name: 'Sans jeton' },
  });
  assert.equal(refused.status, 403);

  const created = await call(base, '/api/admin/racing/tournaments', {
    method: 'POST',
    admin: 'admin-test',
    body: {
      name: 'Grand Prix de Conakry',
      discipline: 'f1',
      trackId: 'baie_conakry',
      laps: 5,
      entryFeeGnf: 5000,
      prizeSplit: [60, 25, 15],
      fillWithBots: true,
    },
  });
  assert.equal(created.status, 201);
  const racing = created.json.racing;
  assert.equal(racing.status, 'open');
  assert.equal(racing.maxPlayers, 16);
  assert.equal(racing.entryFeeGNF, 5000);
  assert.equal(racing.players, 0);

  const first = createPlayer(built.store, '622000001');
  const second = createPlayer(built.store, '622000002');

  for (const [index, player] of [first, second].entries()) {
    const joined = await call(base, `/api/tournaments/${racing.tournamentId}/join`, {
      method: 'POST',
      token: player.token,
      body: { idempotencyKey: `join-${index}` },
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
  }

  const listed = await call(base, '/api/racing/tournaments');
  assert.equal(listed.status, 200);
  const row = listed.json.tournaments.find((item) => item.id === racing.id);
  assert.equal(row.players, 2);
  assert.equal(row.prizePoolGNF, 10000);
  assert.equal(row.entryFeeGNF, 5000);

  const generic = await call(base, '/api/tournaments');
  assert.equal(generic.status, 200);
  assert.ok(
    !generic.json.tournaments.some(
      (item) => item.id === racing.tournamentId,
    ),
    'la compétition 3D ne doit pas polluer la liste générique',
  );

  const grid = await call(base, `/api/admin/racing/tournaments/${racing.id}/grid`, {
    method: 'POST',
    admin: 'admin-test',
    body: { userIds: [first.id, second.id] },
  });
  assert.equal(grid.status, 200);
  assert.deepEqual(grid.json.racing.selectedUserIds, [first.id, second.id]);

  const vehicle = await call(base, `/api/racing/tournaments/${racing.id}/vehicle`, {
    method: 'POST',
    token: first.token,
    body: { vehicleId: 'f1_papaya' },
  });
  assert.equal(vehicle.status, 200);
  assert.equal(vehicle.json.vehicleId, 'f1_papaya');

  const wrongVehicle = await call(base, `/api/racing/tournaments/${racing.id}/vehicle`, {
    method: 'POST',
    token: second.token,
    body: { vehicleId: 'moto_borgo' },
  });
  assert.equal(wrongVehicle.status, 400);
  assert.equal(wrongVehicle.json.code, 'invalid_vehicle');

  const launched = await call(base, `/api/admin/racing/tournaments/${racing.id}/launch`, {
    method: 'POST',
    admin: 'admin-test',
  });
  assert.equal(launched.status, 200, JSON.stringify(launched.json));
  const race = launched.json.race;
  assert.ok(race);
  assert.equal(race.status, 'countdown');
  assert.equal(race.laps, 5);
  assert.equal(race.roster.length, 16);
  const humans = race.roster.filter((entry) => !entry.bot);
  assert.equal(humans.length, 2);
  assert.ok(humans.some((entry) => entry.userId === first.id));
  assert.ok(race.roster.every((entry) => entry.stats));

  const detail = await call(base, `/api/racing/tournaments/${racing.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.racing.me, null);
  assert.equal(detail.json.me, undefined);

  const detailAsPlayer = await call(base, `/api/racing/tournaments/${racing.id}`, {
    token: first.token,
  });
  assert.equal(detailAsPlayer.json.racing.me.racing, true);
  assert.equal(detailAsPlayer.json.racing.me.vehicleId, 'f1_papaya');

  const client = await call(base, '/game/racing/');
  assert.equal(client.status, 200);
  assert.match(client.text, /WinnerLife Racing/i);

  const vendor = await call(base, '/game/racing/vendor/three.min.js');
  assert.equal(vendor.status, 200);
  assert.ok(vendor.text.length > 100_000);

  const http404 = await call(base, '/api/route-inconnue');
  assert.equal(http404.status, 404);
});

test('les inscriptions non retenues sont remboursées au lancement', async (t) => {
  const { built, base } = await startServer();
  t.after(async () => {
    await new Promise((resolve) => built.server.close(resolve));
  });

  const created = await call(base, '/api/admin/racing/tournaments', {
    method: 'POST',
    admin: 'admin-test',
    body: {
      name: 'Coupe remboursement',
      discipline: 'moto',
      trackId: 'fouta_djallon',
      laps: 5,
      entryFeeGnf: 2000,
      fillWithBots: true,
    },
  });
  const racing = created.json.racing;
  const selected = createPlayer(built.store, '622000010');
  const benched = createPlayer(built.store, '622000011');

  for (const [index, player] of [selected, benched].entries()) {
    const joined = await call(base, `/api/tournaments/${racing.tournamentId}/join`, {
      method: 'POST',
      token: player.token,
      body: { idempotencyKey: `join-${index}` },
    });
    assert.equal(joined.status, 200);
  }

  await call(base, `/api/admin/racing/tournaments/${racing.id}/grid`, {
    method: 'POST',
    admin: 'admin-test',
    body: { userIds: [selected.id] },
  });
  const balanceBefore = built.store.wallets.get(benched.id);
  const launched = await call(base, `/api/admin/racing/tournaments/${racing.id}/launch`, {
    method: 'POST',
    admin: 'admin-test',
  });
  assert.equal(launched.status, 200, JSON.stringify(launched.json));
  assert.equal(built.store.wallets.get(benched.id), balanceBefore + 2000);

  const tournament = await built.store.getTournament(racing.tournamentId);
  assert.equal(tournament.prizePoolGnf, 2000);
  assert.equal(tournament.players, 1);

  const entries = await built.store.listTournamentEntries(racing.tournamentId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].userId, selected.id);
});
