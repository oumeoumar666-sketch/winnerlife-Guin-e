'use strict';

// Tests de la plateforme web : CORS pour les navigateurs (PC et iPhone),
// poignée de main Socket.IO et service du build Flutter par le backend.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { io: ioClient } = require('socket.io-client');

const { buildServer } = require('../server');
const { createCors, parseCorsOrigins } = require('../src/cors');

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop(built) {
  built.io.close();
  await new Promise((resolve) => built.server.close(resolve));
}

function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        resolve({ status: response.statusCode, headers: response.headers, body });
      });
    });
    request.on('error', reject);
  });
}

function tryConnect(base, origin) {
  return new Promise((resolve) => {
    const socket = ioClient(base, {
      transports: ['polling'],
      reconnection: false,
      timeout: 3000,
      extraHeaders: { Origin: origin },
    });
    const finish = (result) => {
      socket.close();
      resolve(result);
    };
    socket.on('connect', () => finish({ ok: true }));
    socket.on('connect_error', (error) =>
      finish({ ok: false, message: error.message }),
    );
  });
}

describe('parseCorsOrigins', () => {
  test('vide ou étoile : toutes les origines', () => {
    assert.equal(parseCorsOrigins(undefined), '*');
    assert.equal(parseCorsOrigins(''), '*');
    assert.equal(parseCorsOrigins(' * '), '*');
  });

  test('liste : espaces et slash final retirés', () => {
    assert.deepEqual(
      parseCorsOrigins('https://jeu.winnerlife.gn, https://www.winnerlife.gn/'),
      ['https://jeu.winnerlife.gn', 'https://www.winnerlife.gn'],
    );
  });

  test('une étoile dans la liste équivaut à tout autoriser', () => {
    assert.equal(parseCorsOrigins('https://jeu.winnerlife.gn, *'), '*');
  });
});

describe('createCors', () => {
  test('sans en-tête Origin (application native) : autorisé', () => {
    const cors = createCors('https://jeu.winnerlife.gn');
    assert.equal(cors.isAllowed(undefined), true);
    assert.equal(cors.isAllowed(''), true);
    assert.equal(cors.isAllowed('https://jeu.winnerlife.gn'), true);
    assert.equal(cors.isAllowed('https://jeu.winnerlife.gn/'), true);
    assert.equal(cors.isAllowed('https://autre.example'), false);
  });

  test('socketOrigin refuse une origine inconnue', () => {
    const cors = createCors('https://jeu.winnerlife.gn');
    return new Promise((resolve, reject) => {
      cors.socketOrigin('https://autre.example', (error) => {
        try {
          assert.ok(error instanceof Error);
          resolve();
        } catch (assertionError) {
          reject(assertionError);
        }
      });
    });
  });
});

describe('CORS ouvert (développement)', () => {
  let built;
  let base;

  before(async () => {
    built = await buildServer({
      seed: false,
      corsOrigins: '*',
      webAppDir: null,
    });
    base = await listen(built.server);
  });

  after(() => stop(built));

  test('GET /api/health porte Access-Control-Allow-Origin: *', async () => {
    const response = await fetch(`${base}/api/health`, {
      headers: { Origin: 'http://localhost:8080' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    const body = await response.json();
    assert.equal(body.success, true);
  });

  test('préflight OPTIONS : 204 avec méthodes et en-têtes autorisés', async () => {
    const response = await fetch(`${base}/api/wallet/deposit`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:8080',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers':
          'authorization, content-type, idempotency-key',
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    const methods = response.headers.get('access-control-allow-methods');
    assert.match(methods, /POST/);
    assert.match(methods, /OPTIONS/);
    const headers = response.headers.get('access-control-allow-headers');
    assert.match(headers, /Authorization/);
    assert.match(headers, /Idempotency-Key/);
    assert.equal(await response.text(), '');
  });

  test('préflight d’un navigateur vers un serveur local (Private Network)', async () => {
    const response = await fetch(`${base}/api/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:8080',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.equal(response.status, 204);
    assert.equal(
      response.headers.get('access-control-allow-private-network'),
      'true',
    );
  });

  test('sans build web, la racine reste un 404 JSON', async () => {
    const response = await fetch(`${base}/`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.code, 'not_found');
  });
});

describe('CORS restreint à des origines précises', () => {
  const ALLOWED = 'https://jeu.winnerlife.gn';
  let built;
  let base;

  before(async () => {
    built = await buildServer({
      seed: false,
      corsOrigins: `${ALLOWED}, https://www.winnerlife.gn/`,
      webAppDir: null,
    });
    base = await listen(built.server);
  });

  after(() => stop(built));

  test('origine autorisée : renvoyée telle quelle avec Vary: Origin', async () => {
    const response = await fetch(`${base}/api/health`, {
      headers: { Origin: ALLOWED },
    });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      ALLOWED,
    );
    assert.match(response.headers.get('vary') || '', /Origin/);
  });

  test('origine inconnue : aucun en-tête CORS n’est accordé', async () => {
    const response = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://pirate.example' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });

  test('préflight d’une origine inconnue : 403 cors_forbidden', async () => {
    const response = await fetch(`${base}/api/wallet/deposit`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://pirate.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    const body = await response.json();
    assert.equal(body.code, 'cors_forbidden');
  });

  test('application native sans Origin : toujours servie', async () => {
    const response = await fetch(`${base}/api/health`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });

  test('Socket.IO accepte une origine autorisée', async () => {
    const result = await tryConnect(base, ALLOWED);
    assert.equal(result.ok, true, result.message);
  });

  test('Socket.IO refuse une origine inconnue', async () => {
    const handshake = await rawGet(`${base}/socket.io/?EIO=4&transport=polling`, {
      Origin: 'https://pirate.example',
    });
    assert.notEqual(handshake.status, 200);
    assert.equal(handshake.headers['access-control-allow-origin'], undefined);

    const result = await tryConnect(base, 'https://pirate.example');
    assert.equal(result.ok, false);
  });
});

describe('service du build Flutter web', () => {
  let built;
  let base;
  let webDir;

  before(async () => {
    webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'winnerlife-web-'));
    fs.mkdirSync(path.join(webDir, 'assets'));
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!DOCTYPE html><html><body>WinnerLife web</body></html>',
    );
    fs.writeFileSync(path.join(webDir, 'assets', 'main.dart.js'), 'console.log(1);');
    fs.writeFileSync(path.join(webDir, 'flutter_bootstrap.js'), '// bootstrap');

    built = await buildServer({
      seed: false,
      corsOrigins: '*',
      webAppDir: webDir,
    });
    base = await listen(built.server);
  });

  after(async () => {
    await stop(built);
    fs.rmSync(webDir, { recursive: true, force: true });
  });

  test('la racine sert index.html sans cache', async () => {
    const response = await fetch(`${base}/`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    assert.match(await response.text(), /WinnerLife web/);
  });

  test('les assets du build sont servis', async () => {
    const response = await fetch(`${base}/assets/main.dart.js`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'console.log(1);');
  });

  test('adresse propre : une navigation HTML reçoit index.html', async () => {
    const response = await fetch(`${base}/jeu/inconnu`, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /WinnerLife web/);
  });

  test('route d’API inconnue : 404 JSON, jamais index.html', async () => {
    const response = await fetch(`${base}/api/inconnu`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
    const body = await response.json();
    assert.equal(body.code, 'not_found');
  });

  test('appel non-HTML sur une adresse inconnue : 404 JSON', async () => {
    const response = await fetch(`${base}/inconnu`, {
      headers: { Accept: 'application/json' },
    });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.code, 'not_found');
  });
});
