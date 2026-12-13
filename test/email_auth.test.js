'use strict';

// Tests de la connexion par e-mail, du blocage SMS et du téléphone KYC.
// La même suite tourne sur le stockage mémoire et sur PostgreSQL (pg-mem).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');

// PNG 1×1 valide, complété pour dépasser la taille minimale d'une pièce.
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

function kycBody(overrides = {}) {
  const document = Buffer.concat([TINY_PNG, Buffer.alloc(200, 1)]);
  return {
    fullName: 'Fatoumata Bah',
    dateOfBirth: '1996-06-21',
    idType: 'national_id',
    idNumber: 'CNI-7788990',
    phone: '622700123',
    documentMimeType: 'image/png',
    documentBase64: document.toString('base64'),
    ...overrides,
  };
}

function suite(name, options) {
  describe(name, () => {
    let built;
    let base;
    let sentEmails;
    let sentSms;

    before(async () => {
      sentEmails = [];
      sentSms = [];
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
        sms: {
          name: 'fake-sms',
          async send(message) {
            sentSms.push(message);
            return { provider: 'fake-sms', delivered: true };
          },
        },
        smsLoginEnabled: false,
      });
      base = await listen(built.server);
    });

    after(async () => stop(built));

    test('la configuration publique active l’e-mail et suspend le SMS', async () => {
      const response = await call(base, 'GET', '/auth/config');
      assert.equal(response.status, 200);
      assert.equal(response.body.success, true);
      assert.equal(response.body.emailLoginEnabled, true);
      assert.equal(response.body.smsLoginEnabled, false);
      assert.equal(
        response.body.smsBlockedMessage,
        'Connexion indisponible. Réessayez par e-mail.',
      );
    });

    test('un code part par e-mail et ne revient jamais dans la réponse', async () => {
      const requested = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: 'Awa.Diallo@Gmail.com' },
      });
      assert.equal(requested.status, 200, JSON.stringify(requested.body));
      assert.equal(requested.body.devCode, undefined);
      assert.equal(requested.body.email, 'awa.diallo@gmail.com');
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0].to, 'awa.diallo@gmail.com');
      assert.ok(extractCode(sentEmails[0]), 'l’e-mail doit contenir un code à 6 chiffres');
      assert.match(sentEmails[0].html ?? '', /awa|WINNERLIFE/i);
    });

    test('le code e-mail ouvre la session et le profil expose l’adresse', async () => {
      const address = 'mariam.camara@gmail.com';
      const requested = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: address },
      });
      assert.equal(requested.status, 200, JSON.stringify(requested.body));
      const code = extractCode(sentEmails.at(-1));
      const verified = await call(base, 'POST', '/auth/verify-email-code', {
        body: { email: address, code },
      });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
      assert.ok(verified.body.token);
      assert.equal(verified.body.email, address);
      assert.equal(verified.body.phone, null);

      const me = await call(base, 'GET', '/me', { token: verified.body.token });
      assert.equal(me.status, 200);
      assert.equal(me.body.email, address);
      assert.equal(me.body.phone, null);
      assert.equal(me.body.kycStatus, 'not_submitted');
    });

    test('un code e-mail erroné est refusé', async () => {
      const address = 'erreur.code@example.com';
      const requested = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: address },
      });
      assert.equal(requested.status, 200, JSON.stringify(requested.body));
      const rejected = await call(base, 'POST', '/auth/verify-email-code', {
        body: { email: address, code: '000000' },
      });
      assert.equal(rejected.status, 401);
      assert.equal(rejected.body.code, 'invalid_code');
    });

    test('une adresse e-mail invalide est refusée', async () => {
      const response = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: 'pas-une-adresse' },
      });
      assert.equal(response.status, 400);
      assert.equal(response.body.code, 'invalid_email');
    });

    test('trop de demandes rapprochées sont limitées', async () => {
      const address = 'limite.code@example.com';
      const first = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: address },
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const second = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: address },
      });
      assert.equal(second.status, 429);
      assert.equal(second.body.code, 'too_many_requests');
    });

    test('la demande SMS répond sms_disabled sans envoyer de message', async () => {
      const before = sentSms.length;
      const response = await call(base, 'POST', '/auth/request-code', {
        body: { phone: '622888777' },
      });
      assert.equal(response.status, 403);
      assert.equal(response.body.code, 'sms_disabled');
      assert.equal(response.body.error, 'Connexion indisponible. Réessayez par e-mail.');
      assert.equal(sentSms.length, before);
    });

    test('le KYC d’un compte e-mail collecte le numéro Mobile Money', async () => {
      const address = 'kyc.phone@example.com';
      const requested = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: address },
      });
      assert.equal(requested.status, 200, JSON.stringify(requested.body));
      const verified = await call(base, 'POST', '/auth/verify-email-code', {
        body: { email: address, code: extractCode(sentEmails.at(-1)) },
      });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));

      const submitted = await call(base, 'POST', '/kyc', {
        token: verified.body.token,
        body: kycBody(),
      });
      assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
      assert.equal(submitted.body.submission.phone, '+224622700123');

      const me = await call(base, 'GET', '/me', { token: verified.body.token });
      assert.equal(me.status, 200);
      assert.equal(me.body.email, address);
      assert.equal(me.body.phone, '+224622700123');
      assert.equal(me.body.kycStatus, 'pending');
    });

    test('le KYC sans numéro Mobile Money est refusé', async () => {
      const address = 'kyc.sans.phone@example.com';
      const requested = await call(base, 'POST', '/auth/request-email-code', {
        body: { email: address },
      });
      assert.equal(requested.status, 200, JSON.stringify(requested.body));
      const verified = await call(base, 'POST', '/auth/verify-email-code', {
        body: { email: address, code: extractCode(sentEmails.at(-1)) },
      });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));

      const submitted = await call(base, 'POST', '/kyc', {
        token: verified.body.token,
        body: kycBody({ phone: undefined }),
      });
      assert.equal(submitted.status, 400);
      assert.equal(submitted.body.code, 'invalid_phone');
    });
  });
}

suite('connexion par e-mail — stockage en mémoire');
suite('connexion par e-mail — stockage PostgreSQL (pg-mem)', {
  pool: createPgMemPool(),
});
