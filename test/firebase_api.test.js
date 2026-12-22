'use strict';

// Échange d'un jeton Firebase contre une session WinnerLife.
// La même suite tourne en mémoire et sur PostgreSQL (pg-mem).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');
const { ApiError } = require('../src/store');

const PROJECT_ID = 'winnerlife-test';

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

async function call(base, method, path, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload };
}

function extractCode(message) {
  return /(\d{6})/.exec(`${message.text ?? ''} ${message.subject ?? ''}`)?.[1];
}

function suite(name, options) {
  describe(name, () => {
    let built;
    let base;
    let sentEmails;
    let identities;

    before(async () => {
      sentEmails = [];
      identities = new Map();
      built = await buildServer({
        seed: false,
        exposeCodes: false,
        adminToken: null,
        pool: options?.pool ?? null,
        email: {
          name: 'fake-email',
          async send(message) {
            sentEmails.push(message);
            return { provider: 'fake-email', delivered: true };
          },
        },
        smsLoginEnabled: false,
        firebase: {
          enabled: true,
          projectId: PROJECT_ID,
          async verify(idToken) {
            if (idToken === 'jeton-expire') {
              throw new ApiError(
                'firebase_token_expired',
                'Session Firebase expirée, reconnectez-vous',
                401,
              );
            }
            const identity = identities.get(idToken);
            if (!identity) {
              throw new ApiError(
                'invalid_firebase_token',
                'Jeton Firebase invalide',
                401,
              );
            }
            return { ...identity, projectId: PROJECT_ID };
          },
        },
        firebasePublicConfig: {
          projectId: PROJECT_ID,
          apiKey: 'cle-publique-test',
          authDomain: `${PROJECT_ID}.firebaseapp.com`,
        },
      });
      base = await listen(built.server);
    });

    after(async () => stop(built));

    test('la configuration publique annonce Firebase sans secret', async () => {
      const response = await call(base, 'GET', '/auth/config');
      assert.equal(response.status, 200);
      assert.equal(response.body.firebaseLoginEnabled, true);
      assert.deepEqual(response.body.firebase, {
        projectId: PROJECT_ID,
        apiKey: 'cle-publique-test',
        authDomain: `${PROJECT_ID}.firebaseapp.com`,
      });
      assert.equal(response.body.firebase.serviceAccount, undefined);

      const health = await call(base, 'GET', '/health');
      assert.equal(health.status, 200);
      assert.equal(health.body.firebase, PROJECT_ID);
    });

    test('un jeton Firebase valide crée le joueur et sa session', async () => {
      identities.set('jeton-awa', {
        uid: 'firebase-awa-001',
        email: 'awa.firebase@example.com',
        displayName: 'Awa Firebase',
      });
      const response = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-awa' },
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.success, true);
      assert.equal(response.body.provider, 'firebase');
      assert.equal(response.body.email, 'awa.firebase@example.com');
      assert.equal(response.body.displayName, 'Awa Firebase');
      assert.ok(response.body.token);
      assert.equal(response.body.balanceGNF, 0);

      const me = await call(base, 'GET', '/me', { token: response.body.token });
      assert.equal(me.status, 200, JSON.stringify(me.body));
      assert.equal(me.body.email, 'awa.firebase@example.com');
      assert.equal(me.body.phone, null);
    });

    test('le même UID Firebase retrouve le même portefeuille', async () => {
      identities.set('jeton-awa-2', {
        uid: 'firebase-awa-001',
        email: 'awa.firebase@example.com',
        displayName: 'Awa Firebase',
      });
      const first = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-awa' },
      });
      const second = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-awa-2' },
      });
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.equal(second.body.userId, first.body.userId);
      assert.notEqual(second.body.token, first.body.token);
    });

    test('un compte OTP existant est relié par la même adresse', async () => {
      const address = 'lien.firebase@example.com';
      const requested = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: address },
      });
      assert.equal(requested.status, 200, JSON.stringify(requested.body));
      const code = extractCode(sentEmails.at(-1));
      const otp = await call(base, 'POST', '/auth/verify-email-code', {
        body: { email: address, code },
      });
      assert.equal(otp.status, 200, JSON.stringify(otp.body));

      identities.set('jeton-lien', {
        uid: 'firebase-lien-001',
        email: address,
        displayName: 'Compte Lié',
      });
      const linked = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-lien' },
      });
      assert.equal(linked.status, 200, JSON.stringify(linked.body));
      assert.equal(linked.body.userId, otp.body.userId);
      assert.equal(linked.body.email, address);
    });

    test('deux UID Firebase ne peuvent pas partager une adresse', async () => {
      const address = 'conflit.firebase@example.com';
      identities.set('jeton-conflit-a', {
        uid: 'firebase-conflit-a',
        email: address,
        displayName: 'Premier',
      });
      const first = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-conflit-a' },
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));

      identities.set('jeton-conflit-b', {
        uid: 'firebase-conflit-b',
        email: address,
        displayName: 'Second',
      });
      const conflict = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-conflit-b' },
      });
      assert.equal(conflict.status, 403, JSON.stringify(conflict.body));
      assert.equal(conflict.body.code, 'firebase_account_conflict');
    });

    test('un jeton refusé par Firebase ne crée aucune session', async () => {
      const invalid = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-inconnu' },
      });
      assert.equal(invalid.status, 401);
      assert.equal(invalid.body.code, 'invalid_firebase_token');

      const expired = await call(base, 'POST', '/auth/firebase', {
        body: { idToken: 'jeton-expire' },
      });
      assert.equal(expired.status, 401);
      assert.equal(expired.body.code, 'firebase_token_expired');
    });

    test('sans jeton, la route répond une erreur d’authentification', async () => {
      const response = await call(base, 'POST', '/auth/firebase', {
        body: {},
      });
      assert.equal(response.status, 401);
      assert.equal(response.body.code, 'invalid_firebase_token');
    });
  });
}

suite('Firebase Authentication — mémoire');
suite('Firebase Authentication — PostgreSQL', {
  pool: createPgMemPool(),
});

describe('Firebase Authentication désactivé', () => {
  let built;
  let base;

  before(async () => {
    built = await buildServer({
      seed: false,
      firebase: null,
      firebasePublicConfig: null,
    });
    base = await listen(built.server);
  });

  after(async () => stop(built));

  test('la configuration reste en mode OTP et la route répond 503', async () => {
    const config = await call(base, 'GET', '/auth/config');
    assert.equal(config.status, 200);
    assert.equal(config.body.firebaseLoginEnabled, false);
    assert.equal(config.body.firebase, null);

    const response = await call(base, 'POST', '/auth/firebase', {
      body: { idToken: 'jeton-quelconque' },
    });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'firebase_unavailable');
  });
});
