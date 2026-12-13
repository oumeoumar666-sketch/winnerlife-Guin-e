'use strict';

// Tests HTTP du journal d'audit administrateur. La même suite tourne sur le
// stockage mémoire et sur PostgreSQL (pg-mem) : chaque action sensible doit
// laisser une trace horodatée, avec son auteur déclaré et son résultat.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');

const ADMIN = 'jeton-audit-admin-test';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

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

async function deposit(base, token, phone, amount = 25000) {
  const created = await call(base, 'POST', '/api/wallet/deposit', {
    token,
    body: { amountGNF: amount, operator: 'Orange Money', phoneNumber: phone },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body.transactionId;
}

async function audit(base, query = '') {
  const response = await call(base, 'GET', `/api/admin/audit${query}`, {
    admin: ADMIN,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.entries;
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

    test('une confirmation de dépôt est tracée avec l’opérateur déclaré', async () => {
      const user = await registerUser(base, '624400001');
      const transactionId = await deposit(base, user.token, '624400001');

      const confirmed = await call(
        base,
        'POST',
        `/api/admin/transactions/${transactionId}/confirm`,
        { admin: ADMIN, headers: { 'x-admin-actor': encodeURIComponent('Aïssatou — caisse') } },
      );
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));

      const entries = await audit(
        base,
        `?targetType=transaction&targetId=${transactionId}`,
      );
      const entry = entries.find(
        (row) => row.action === 'transaction.confirm' && row.targetId === transactionId,
      );
      assert.ok(entry, 'la confirmation doit apparaître dans le journal');
      assert.equal(entry.actor, 'Aïssatou — caisse');
      assert.equal(entry.statusCode, 200);
      assert.equal(entry.method, 'POST');
      assert.match(entry.path, /transactions\/.*\/confirm/);
      assert.equal(entry.details.kind, 'deposit');
      assert.equal(entry.details.amountGNF, 25000);
      assert.equal(entry.details.newBalanceGNF, 25000);
      assert.ok(entry.createdAt);
    });

    test('un échec de confirmation est tracé avec son code d’erreur', async () => {
      const denied = await call(
        base,
        'POST',
        '/api/admin/transactions/tx_inexistant/confirm',
        { admin: ADMIN },
      );
      assert.equal(denied.status, 404);

      const entries = await audit(
        base,
        '?action=transaction.confirm&targetId=tx_inexistant',
      );
      const entry = entries.find((row) => row.targetId === 'tx_inexistant');
      assert.ok(entry, 'l’échec doit aussi être journalisé');
      assert.equal(entry.statusCode, 404);
      assert.equal(entry.details.error.code, 'transaction_not_found');
      assert.equal(entry.actor, 'admin');
    });

    test('le blocage et le déblocage d’un joueur sont tracés', async () => {
      const player = await registerUser(base, '624400002');

      const blocked = await call(
        base,
        'POST',
        `/api/admin/players/${player.userId}/block`,
        { admin: ADMIN, body: { reason: 'Fraude suspectée' } },
      );
      assert.equal(blocked.status, 200, JSON.stringify(blocked.body));

      const unblocked = await call(
        base,
        'POST',
        `/api/admin/players/${player.userId}/unblock`,
        { admin: ADMIN },
      );
      assert.equal(unblocked.status, 200, JSON.stringify(unblocked.body));

      const entries = await audit(
        base,
        `?targetType=player&targetId=${player.userId}`,
      );
      assert.equal(entries.length, 2);
      assert.equal(entries[0].action, 'player.unblock');
      assert.equal(entries[1].action, 'player.block');
      assert.equal(entries[1].details.reason, 'Fraude suspectée');
      assert.equal(entries[0].statusCode, 200);
    });

    test('les décisions KYC et la consultation de la pièce sont tracées', async () => {
      const player = await registerUser(base, '624400003');
      const document = Buffer.concat([TINY_PNG, Buffer.alloc(200, 1)]);
      const submitted = await call(base, 'POST', '/api/kyc', {
        token: player.token,
        body: {
          fullName: 'Mariam Camara',
          dateOfBirth: '1992-02-03',
          idType: 'national_id',
          idNumber: 'CNI-9988776',
          phone: '624400003',
          documentMimeType: 'image/png',
          documentBase64: document.toString('base64'),
        },
      });
      assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
      const submissionId = submitted.body.submission.id;

      const verified = await call(
        base,
        'POST',
        `/api/admin/kyc/${submissionId}/verify`,
        { admin: ADMIN, headers: { 'x-admin-actor': encodeURIComponent('Mamadou — conformité') } },
      );
      assert.equal(verified.status, 200, JSON.stringify(verified.body));

      const documentResponse = await fetch(
        `${base}/api/admin/kyc/${submissionId}/document`,
        { headers: { 'x-admin-token': ADMIN } },
      );
      assert.equal(documentResponse.status, 200);
      assert.equal(documentResponse.headers.get('content-type'), 'image/png');
      await documentResponse.arrayBuffer();

      const entries = await audit(
        base,
        `?targetType=kyc&targetId=${submissionId}`,
      );
      const verifyEntry = entries.find((row) => row.action === 'kyc.verify');
      assert.ok(verifyEntry);
      assert.equal(verifyEntry.actor, 'Mamadou — conformité');
      assert.equal(verifyEntry.details.userId, player.userId);

      const viewEntry = entries.find((row) => row.action === 'kyc.document.view');
      assert.ok(viewEntry, 'la consultation de la pièce doit être tracée');
      assert.equal(viewEntry.statusCode, 200);
      assert.equal(viewEntry.details.mimeType, 'image/png');
    });

    test('la consultation du journal est elle-même auditée', async () => {
      await audit(base, '?limit=1');
      const entries = await audit(base, '?action=audit.view');
      assert.ok(entries.length >= 1);
      assert.ok(entries.every((row) => row.action === 'audit.view'));
      assert.ok(entries.every((row) => row.statusCode === 200));
    });

    test('le journal refuse un jeton absent ou invalide', async () => {
      const missing = await call(base, 'GET', '/api/admin/audit');
      assert.equal(missing.status, 403);

      const wrong = await call(base, 'GET', '/api/admin/audit', {
        admin: 'mauvais',
      });
      assert.equal(wrong.status, 403);

      const entries = await audit(base, '?action=audit.view');
      assert.ok(
        entries.every((row) => row.statusCode !== 403),
        'un refus d’accès ne doit pas créer d’entrée',
      );
    });

    test('les filtres et la limite s’appliquent', async () => {
      const entries = await audit(base, '?targetType=transaction&limit=1');
      assert.equal(entries.length, 1);
      assert.equal(entries[0].targetType, 'transaction');

      const actions = await audit(
        base,
        '?action=tournament.settle&targetType=tournament',
      );
      assert.ok(
        actions.every(
          (row) =>
            row.action === 'tournament.settle' && row.targetType === 'tournament',
        ),
      );
    });
  });
}

suite('journal d’audit — stockage en mémoire');
suite('journal d’audit — stockage PostgreSQL (pg-mem)', {
  pool: createPgMemPool(),
});
