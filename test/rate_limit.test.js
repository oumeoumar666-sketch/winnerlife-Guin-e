'use strict';

// Limitation de débit : compteur unitaire (fenêtre, clé, en-têtes) puis
// intégration HTTP réelle sur /api/health.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { buildServer } = require('../server');
const { createRateLimiter } = require('../src/rate_limit');

function fakeReq(ip = '10.0.0.1') {
  return { ip };
}

function fakeRes() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

describe('limitation de débit — middleware', () => {
  test('autorise max requêtes puis répond 429 avec les en-têtes', () => {
    let now = 1_000;
    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 2,
      now: () => now,
    });

    for (let index = 0; index < 2; index += 1) {
      const res = fakeRes();
      let nextCalled = false;
      limiter(fakeReq(), res, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, true);
      assert.equal(res.headers['RateLimit-Limit'], '2');
      assert.equal(res.headers['RateLimit-Remaining'], String(1 - index));
    }

    const blocked = fakeRes();
    limiter(fakeReq(), blocked, () => {
      assert.fail('la requête au-delà du quota ne doit pas continuer');
    });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.body.code, 'rate_limited');
    assert.equal(blocked.headers['RateLimit-Remaining'], '0');
    assert.equal(blocked.headers['Retry-After'], '60');

    // La fenêtre expirée redonne le quota.
    now += 60_001;
    const nextWindow = fakeRes();
    let allowed = false;
    limiter(fakeReq(), nextWindow, () => {
      allowed = true;
    });
    assert.equal(allowed, true);
    assert.equal(nextWindow.headers['RateLimit-Remaining'], '1');
  });

  test('compte séparément les adresses IP', () => {
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000 });
    const first = fakeRes();
    limiter(fakeReq('10.0.0.1'), first, () => {});
    const other = fakeRes();
    let allowed = false;
    limiter(fakeReq('10.0.0.2'), other, () => {
      allowed = true;
    });
    assert.equal(allowed, true);
    assert.equal(other.statusCode, 200);

    const blocked = fakeRes();
    limiter(fakeReq('10.0.0.1'), blocked, () => {});
    assert.equal(blocked.statusCode, 429);
  });

  test('max = 0 désactive la limitation et skip ignore la requête', () => {
    const disabled = createRateLimiter({ max: 0 });
    const res = fakeRes();
    let next = false;
    disabled(fakeReq(), res, () => {
      next = true;
    });
    assert.equal(next, true);
    assert.equal(res.headers['RateLimit-Limit'], undefined);

    const skipped = createRateLimiter({
      max: 1,
      skip: (req) => req.ip === 'interne',
    });
    const internal = fakeRes();
    let passed = false;
    skipped(fakeReq('interne'), internal, () => {
      passed = true;
    });
    assert.equal(passed, true);
    assert.equal(internal.headers['RateLimit-Limit'], undefined);
  });

  test('refuse une configuration invalide', () => {
    assert.throws(() => createRateLimiter({ windowMs: 0 }), TypeError);
    assert.throws(() => createRateLimiter({ max: -1 }), TypeError);
  });
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop(built) {
  built.io.close();
  await new Promise((resolve) => built.server.close(resolve));
}

describe('limitation de débit — HTTP', () => {
  test('bloque les appels /api au-delà du quota', async () => {
    const built = await buildServer({
      seed: true,
      rateLimit: { windowMs: 60_000, max: 2 },
    });
    const base = await listen(built.server);
    try {
      const first = await fetch(`${base}/api/health`);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('ratelimit-limit'), '2');
      assert.equal(first.headers.get('ratelimit-remaining'), '1');

      const second = await fetch(`${base}/api/health`);
      assert.equal(second.status, 200);
      assert.equal(second.headers.get('ratelimit-remaining'), '0');

      const third = await fetch(`${base}/api/health`);
      assert.equal(third.status, 429);
      assert.equal(third.headers.get('retry-after'), '60');
      const body = await third.json();
      assert.equal(body.code, 'rate_limited');
      assert.equal(body.success, false);

      // Les fichiers du build web et les routes hors /api ne sont pas comptés.
      const staticResponse = await fetch(`${base}/index.html`);
      assert.notEqual(staticResponse.headers.get('ratelimit-limit'), '2');
    } finally {
      await stop(built);
    }
  });

  test('rateLimit: false désactive la limitation', async () => {
    const built = await buildServer({ seed: true, rateLimit: false });
    const base = await listen(built.server);
    try {
      for (let index = 0; index < 4; index += 1) {
        const response = await fetch(`${base}/api/health`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('ratelimit-limit'), null);
      }
    } finally {
      await stop(built);
    }
  });
});
