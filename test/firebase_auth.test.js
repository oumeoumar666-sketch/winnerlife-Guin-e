'use strict';

// Vérification des jetons Firebase Authentication sans réseau : une paire de
// clés RSA locale remplace les certificats de Google.

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  CERTIFICATES_URL,
  createFirebaseFromEnv,
  createFirebaseVerifier,
} = require('../src/firebase_auth');

const PROJECT_ID = 'winnerlife-test';
const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

function base64url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signToken(privateKey, payload, header = {}) {
  const head = base64url({
    alg: 'RS256',
    typ: 'JWT',
    kid: 'test-key',
    ...header,
  });
  const body = base64url(payload);
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey)
    .toString('base64url');
  return `${head}.${body}.${signature}`;
}

function validPayload(overrides = {}) {
  return {
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    sub: 'firebase-uid-001',
    email: 'Awa.Diallo@Example.com',
    email_verified: true,
    name: 'Awa Diallo',
    iat: NOW_S - 30,
    exp: NOW_S + 3600,
    ...overrides,
  };
}

describe('vérificateur Firebase Authentication', () => {
  let privateKey;
  let otherPrivateKey;
  let publicKey;
  let verifier;

  before(() => {
    privateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey;
    otherPrivateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey;
    publicKey = crypto
      .createPublicKey(privateKey)
      .export({ type: 'spki', format: 'pem' });
    verifier = createFirebaseVerifier({
      projectId: PROJECT_ID,
      now: () => NOW_MS,
      certificates: { 'test-key': publicKey },
    });
  });

  test('un jeton valide rend l’identité et normalise l’adresse', async () => {
    const identity = await verifier.verify(
      signToken(privateKey, validPayload()),
    );
    assert.deepEqual(identity, {
      uid: 'firebase-uid-001',
      email: 'awa.diallo@example.com',
      displayName: 'Awa Diallo',
      projectId: PROJECT_ID,
    });
  });

  test('une signature d’une autre clé est refusée', async () => {
    const token = signToken(otherPrivateKey, validPayload());
    await assert.rejects(
      verifier.verify(token),
      (error) =>
        error.code === 'invalid_firebase_token' && error.httpStatus === 401,
    );
  });

  test('un jeton expiré est refusé avec un code dédié', async () => {
    const token = signToken(
      privateKey,
      validPayload({ exp: NOW_S - 1, iat: NOW_S - 3600 }),
    );
    await assert.rejects(
      verifier.verify(token),
      (error) =>
        error.code === 'firebase_token_expired' && error.httpStatus === 401,
    );
  });

  test('une adresse non vérifiée est refusée', async () => {
    const token = signToken(
      privateKey,
      validPayload({ email_verified: false }),
    );
    await assert.rejects(
      verifier.verify(token),
      (error) =>
        error.code === 'firebase_email_unverified' &&
        error.httpStatus === 403,
    );
  });

  test('un jeton destiné à un autre projet est refusé', async () => {
    const token = signToken(
      privateKey,
      validPayload({ aud: 'autre-projet' }),
    );
    await assert.rejects(
      verifier.verify(token),
      (error) => error.code === 'invalid_firebase_token',
    );
  });

  test('un jeton sans adresse e-mail est refusé', async () => {
    const token = signToken(privateKey, validPayload({ email: undefined }));
    await assert.rejects(
      verifier.verify(token),
      (error) => error.code === 'invalid_firebase_token',
    );
  });

  test('un jeton mal formé est refusé sans exception interne', async () => {
    await assert.rejects(
      verifier.verify('pas-un-jeton'),
      (error) => error.code === 'invalid_firebase_token',
    );
  });

  test('sans projet configuré, la vérification est indisponible', async () => {
    const disabled = createFirebaseVerifier({ projectId: '' });
    assert.equal(disabled.enabled, false);
    await assert.rejects(
      disabled.verify(signToken(privateKey, validPayload())),
      (error) =>
        error.code === 'firebase_unavailable' && error.httpStatus === 503,
    );
  });
});

describe('téléchargement et rotation des certificats Firebase', () => {
  test('les certificats sont téléchargés puis mis en cache', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    let downloads = 0;
    const fetchImpl = async (url) => {
      assert.equal(url, CERTIFICATES_URL);
      downloads += 1;
      return {
        ok: true,
        headers: { get: () => 'public, max-age=3600' },
        async json() {
          return { 'test-key': pem };
        },
      };
    };
    const verifier = createFirebaseVerifier({
      projectId: PROJECT_ID,
      now: () => NOW_MS,
      fetchImpl,
    });
    const token = signToken(privateKey, validPayload());
    await verifier.verify(token);
    await verifier.verify(token);
    assert.equal(downloads, 1, 'le second jeton doit utiliser le cache');
  });

  test('une nouvelle clé déclenche un seul nouveau téléchargement', async () => {
    const first = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const second = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const firstPem = first.publicKey.export({
      type: 'spki',
      format: 'pem',
    });
    const secondPem = second.publicKey.export({
      type: 'spki',
      format: 'pem',
    });
    let downloads = 0;
    const fetchImpl = async () => {
      downloads += 1;
      return {
        ok: true,
        headers: { get: () => 'max-age=60' },
        async json() {
          return downloads === 1
            ? { 'test-key': firstPem }
            : { 'rotated-key': secondPem };
        },
      };
    };
    const verifier = createFirebaseVerifier({
      projectId: PROJECT_ID,
      now: () => NOW_MS,
      fetchImpl,
    });

    await verifier.verify(signToken(first.privateKey, validPayload()));
    const rotated = signToken(second.privateKey, validPayload(), {
      kid: 'rotated-key',
    });
    const identity = await verifier.verify(rotated);
    assert.equal(identity.uid, 'firebase-uid-001');
    assert.equal(downloads, 2);
  });

  test('un certificat inaccessible produit une indisponibilité, pas un 401', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const verifier = createFirebaseVerifier({
      projectId: PROJECT_ID,
      now: () => NOW_MS,
      fetchImpl: async () => {
        throw new Error('réseau coupé');
      },
    });
    await assert.rejects(
      verifier.verify(signToken(privateKey, validPayload())),
      (error) =>
        error.code === 'firebase_unavailable' && error.httpStatus === 503,
    );
  });
});

describe('configuration Firebase depuis l’environnement', () => {
  test('sans identifiant de projet, Firebase reste désactivé', () => {
    const { verifier, publicConfig } = createFirebaseFromEnv({});
    assert.equal(verifier.enabled, false);
    assert.equal(publicConfig, null);
  });

  test('le projet active Firebase et expose la configuration publique', () => {
    const { verifier, publicConfig } = createFirebaseFromEnv({
      FIREBASE_PROJECT_ID: ' winnerlife-prod ',
      FIREBASE_API_KEY: 'cle-publique',
    });
    assert.equal(verifier.enabled, true);
    assert.equal(verifier.projectId, 'winnerlife-prod');
    assert.deepEqual(publicConfig, {
      projectId: 'winnerlife-prod',
      apiKey: 'cle-publique',
      authDomain: 'winnerlife-prod.firebaseapp.com',
    });
  });
});
