'use strict';

// Tests de l'envoi des codes de connexion par SMS : fournisseurs Twilio,
// Orange et HTTP générique, et comportement de l'API quand aucun fournisseur
// réel n'est configuré.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  SmsError,
  createSmsSender,
  createSmsSenderFromEnv,
  loginSmsMessage,
} = require('../src/sms');
const { buildServer } = require('../server');

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options, calls.length);
  };
  return { fetchImpl, calls };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

describe('configuration des fournisseurs SMS', () => {
  test('aucun fournisseur en développement : null', () => {
    assert.equal(createSmsSenderFromEnv({}), null);
  });

  test('SMS_DEV_MODE=1 active le faux fournisseur de développement', () => {
    const sender = createSmsSenderFromEnv({ SMS_DEV_MODE: '1' });
    assert.equal(sender.name, 'dev');
  });

  test('la production ne bascule jamais en mode développement', () => {
    assert.equal(
      createSmsSenderFromEnv({
        NODE_ENV: 'production',
        SMS_DEV_MODE: '1',
      }),
      null,
    );
    assert.throws(
      () =>
        createSmsSenderFromEnv({
          NODE_ENV: 'production',
          SMS_PROVIDER: 'dev',
        }),
      /interdit en production/,
    );
  });

  test('un fournisseur inconnu est refusé au démarrage', () => {
    assert.throws(
      () => createSmsSenderFromEnv({ SMS_PROVIDER: 'nexmo' }),
      /Fournisseur SMS inconnu/,
    );
  });

  test('une configuration Twilio incomplète est refusée', () => {
    assert.throws(
      () =>
        createSmsSenderFromEnv({
          SMS_PROVIDER: 'twilio',
          TWILIO_ACCOUNT_SID: 'AC123',
        }),
      /TWILIO_AUTH_TOKEN/,
    );
  });

  test('la configuration Orange exige le numéro expéditeur, le nom reste optionnel', () => {
    const base = {
      SMS_PROVIDER: 'orange',
      ORANGE_SMS_CLIENT_ID: 'client',
      ORANGE_SMS_CLIENT_SECRET: 'secret',
    };

    assert.throws(
      () => createSmsSenderFromEnv(base),
      /ORANGE_SMS_SENDER/,
    );

    // Tant que le nom n'est pas validé par Orange, il peut rester vide.
    const sender = createSmsSenderFromEnv({
      ...base,
      ORANGE_SMS_SENDER: '+2240000',
    });
    assert.equal(sender.name, 'orange');
  });
});

describe('fournisseur Twilio', () => {
  test('envoie le code avec authentification Basic', async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonResponse({ sid: 'SM1' }));
    const sender = createSmsSender({
      provider: 'twilio',
      twilio: {
        accountSid: 'AC123',
        authToken: 'secret',
        from: '+224600000000',
      },
      fetchImpl,
    });

    await sender.send({ to: '+224623000001', message: 'Code 123456' });

    assert.equal(sender.name, 'twilio');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /Accounts\/AC123\/Messages\.json$/);
    const authorization = calls[0].options.headers.authorization;
    assert.equal(
      authorization,
      `Basic ${Buffer.from('AC123:secret').toString('base64')}`,
    );
    const body = new URLSearchParams(calls[0].options.body);
    assert.equal(body.get('To'), '+224623000001');
    assert.equal(body.get('From'), '+224600000000');
    assert.match(body.get('Body'), /123456/);
  });

  test('utilise le Messaging Service SID quand il remplace le numéro From', async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonResponse({ sid: 'SM2' }));
    const sender = createSmsSender({
      provider: 'twilio',
      twilio: {
        accountSid: 'AC123',
        authToken: 'secret',
        messagingServiceSid: 'MG123',
      },
      fetchImpl,
    });

    await sender.send({ to: '+224623000001', message: 'Code 654321' });

    const body = new URLSearchParams(calls[0].options.body);
    assert.equal(body.get('MessagingServiceSid'), 'MG123');
    assert.equal(body.get('From'), null);
    assert.equal(body.get('To'), '+224623000001');
  });
});

describe('fournisseur Orange', () => {
  test('récupère un jeton puis l’envoie via l’API SMS', async () => {
    const { fetchImpl, calls } = mockFetch((url) => {
      if (url.includes('/oauth/')) {
        return jsonResponse({ access_token: 'jeton-orange', expires_in: 3600 });
      }
      return jsonResponse({ outboundSMSMessageRequest: {} }, 201);
    });
    const sender = createSmsSender({
      provider: 'orange',
      orange: {
        clientId: 'client',
        clientSecret: 'secret',
        sender: '+224600000000',
        senderName: 'WINNERLIFE',
      },
      fetchImpl,
    });

    await sender.send({ to: '+224623000002', message: 'Code 654321' });
    await sender.send({ to: '+224623000003', message: 'Code 111222' });

    assert.equal(sender.name, 'orange');
    // Le jeton est mis en cache : un seul appel OAuth pour deux SMS.
    const tokenCalls = calls.filter((call) => call.url.includes('/oauth/'));
    assert.equal(tokenCalls.length, 1);
    const smsCalls = calls.filter((call) => call.url.includes('/smsmessaging/'));
    assert.equal(smsCalls.length, 2);
    assert.equal(smsCalls[0].options.headers.authorization, 'Bearer jeton-orange');
    assert.match(
      smsCalls[0].url,
      /\/outbound\/tel%3A%2B224600000000\/requests$/,
    );
    const payload = JSON.parse(smsCalls[0].options.body);
    assert.equal(
      payload.outboundSMSMessageRequest.address,
      'tel:+224623000002',
    );
    assert.equal(
      payload.outboundSMSMessageRequest.senderAddress,
      'tel:+224600000000',
    );
    assert.equal(payload.outboundSMSMessageRequest.senderName, 'WINNERLIFE');
    assert.match(
      payload.outboundSMSMessageRequest.outboundSMSTextMessage.message,
      /654321/,
    );
  });

  test('sans nom expéditeur validé, seul le numéro est envoyé', async () => {
    const { fetchImpl, calls } = mockFetch((url) => {
      if (url.includes('/oauth/')) {
        return jsonResponse({ access_token: 'jeton-orange', expires_in: 3600 });
      }
      return jsonResponse({ outboundSMSMessageRequest: {} }, 201);
    });
    const sender = createSmsSender({
      provider: 'orange',
      orange: {
        clientId: 'client',
        clientSecret: 'secret',
        sender: '+2240000',
      },
      fetchImpl,
    });

    await sender.send({ to: '+224623000004', message: 'Code 123456' });

    const smsCall = calls.find((call) => call.url.includes('/smsmessaging/'));
    const payload = JSON.parse(smsCall.options.body);
    assert.equal(
      payload.outboundSMSMessageRequest.senderName,
      undefined,
    );
    assert.equal(
      payload.outboundSMSMessageRequest.senderAddress,
      'tel:+2240000',
    );
  });

  test('renouvelle le jeton et réessaie une seule fois après un 401', async () => {
    let tokenNumber = 0;
    let smsNumber = 0;
    const { fetchImpl, calls } = mockFetch((url) => {
      if (url.includes('/oauth/')) {
        tokenNumber += 1;
        return jsonResponse({
          access_token: `jeton-${tokenNumber}`,
          expires_in: 3600,
        });
      }
      smsNumber += 1;
      if (smsNumber === 1) {
        return jsonResponse({ error_description: 'Expired credentials' }, 401);
      }
      return jsonResponse({ outboundSMSMessageRequest: {} }, 201);
    });
    const sender = createSmsSender({
      provider: 'orange',
      orange: {
        clientId: 'client',
        clientSecret: 'secret',
        sender: '+2240000',
        senderName: 'WINNERLIFE',
      },
      fetchImpl,
    });

    await sender.send({ to: '+224623000004', message: 'Code 123456' });

    assert.equal(tokenNumber, 2);
    assert.equal(smsNumber, 2);
    assert.equal(calls[1].options.headers.authorization, 'Bearer jeton-1');
    assert.equal(calls[3].options.headers.authorization, 'Bearer jeton-2');
  });

  test('un refus du fournisseur devient une SmsError sans fuite de secret', async () => {
    const { fetchImpl } = mockFetch(() =>
      jsonResponse({ message: 'jeton invalide' }, 401),
    );
    const sender = createSmsSender({
      provider: 'orange',
      orange: {
        clientId: 'c',
        clientSecret: 's',
        sender: '+224600000000',
        senderName: 'WINNERLIFE',
      },
      fetchImpl,
    });

    await assert.rejects(
      () => sender.send({ to: '+224623000004', message: 'Code' }),
      (error) => {
        assert.ok(error instanceof SmsError);
        assert.equal(error.provider, 'orange');
        assert.equal(error.status, 401);
        return true;
      },
    );
  });
});

describe('fournisseur HTTP générique', () => {
  test('poste le message avec le jeton configuré', async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonResponse({ ok: true }));
    const sender = createSmsSender({
      provider: 'http',
      http: {
        url: 'https://sms.local/send',
        token: 'agregateur-secret',
        authScheme: 'Token',
        sender: 'WINNERLIFE',
      },
      fetchImpl,
    });

    await sender.send({ to: '+224623000005', message: 'Code 999999' });

    assert.equal(sender.name, 'http');
    assert.equal(calls[0].options.headers.authorization, 'Token agregateur-secret');
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      to: '+224623000005',
      message: 'Code 999999',
      sender: 'WINNERLIFE',
    });
  });
});

describe('route /auth/request-code avec un fournisseur', () => {
  let built;
  let base;
  let sent;

  before(async () => {
    sent = [];
    built = await buildServer({
      seed: false,
      exposeCodes: false,
      adminToken: null,
      sms: {
        name: 'fake',
        async send(message) {
          sent.push(message);
          return { provider: 'fake', delivered: true };
        },
      },
    });
    await new Promise((resolve) => built.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${built.server.address().port}`;
  });

  after(async () => {
    built.io.close();
    await new Promise((resolve) => built.server.close(resolve));
  });

  test('le code part par SMS et ne revient jamais dans la réponse', async () => {
    const response = await fetch(`${base}/api/auth/request-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '623555001' }),
    });
    const payload = await response.json();

    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(payload.devCode, undefined);
    assert.equal(payload.message, 'Code envoyé par SMS');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, '+224623555001');
    const code = /(\d{6})/.exec(sent[0].message)?.[1];
    assert.ok(code, 'le message doit contenir un code à 6 chiffres');

    const verified = await fetch(`${base}/api/auth/verify-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '623555001', code }),
    });
    const session = await verified.json();
    assert.equal(verified.status, 200, JSON.stringify(session));
    assert.ok(session.token);
  });
});

describe('route /auth/request-code sans fournisseur', () => {
  let built;
  let base;

  before(async () => {
    built = await buildServer({
      seed: false,
      exposeCodes: false,
      adminToken: null,
      sms: null,
    });
    await new Promise((resolve) => built.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${built.server.address().port}`;
  });

  after(async () => {
    built.io.close();
    await new Promise((resolve) => built.server.close(resolve));
  });

  test('répond 503 au lieu d’inventer un code injoignable', async () => {
    const response = await fetch(`${base}/api/auth/request-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '623555002' }),
    });
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.equal(payload.code, 'sms_unavailable');
    assert.equal(payload.devCode, undefined);
  });
});

describe('route /auth/request-code en production sans fournisseur', () => {
  let built;
  let base;
  const previous = { NODE_ENV: process.env.NODE_ENV, SMS_DEV_MODE: process.env.SMS_DEV_MODE };

  before(async () => {
    // Même avec SMS_DEV_MODE=1 resté dans l'environnement, la production ne
    // doit jamais renvoyer de code OTP au client.
    process.env.NODE_ENV = 'production';
    process.env.SMS_DEV_MODE = '1';
    built = await buildServer({
      seed: false,
      exposeCodes: false,
      adminToken: null,
      sms: null,
    });
    await new Promise((resolve) => built.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${built.server.address().port}`;
  });

  after(async () => {
    built.io.close();
    await new Promise((resolve) => built.server.close(resolve));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('répond 503 sans devCode malgré SMS_DEV_MODE=1', async () => {
    const response = await fetch(`${base}/api/auth/request-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '623555006' }),
    });
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.equal(payload.code, 'sms_unavailable');
    assert.equal(payload.devCode, undefined);
  });
});

describe('route /auth/request-code quand l’opérateur échoue', () => {
  let built;
  let base;

  before(async () => {
    built = await buildServer({
      seed: false,
      exposeCodes: false,
      adminToken: null,
      sms: {
        name: 'fake',
        async send() {
          throw new SmsError('panne opérateur');
        },
      },
    });
    await new Promise((resolve) => built.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${built.server.address().port}`;
  });

  after(async () => {
    built.io.close();
    await new Promise((resolve) => built.server.close(resolve));
  });

  test('répond 502 sans exposer le code ni le détail interne', async () => {
    const response = await fetch(`${base}/api/auth/request-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '623555003' }),
    });
    const payload = await response.json();
    assert.equal(response.status, 502);
    assert.equal(payload.code, 'sms_send_failed');
    assert.equal(payload.devCode, undefined);
    assert.doesNotMatch(payload.error, /panne opérateur/);
  });
});

test('le message de connexion ne révèle que le code et sa durée', () => {
  const message = loginSmsMessage('123456');
  assert.match(message, /123456/);
  assert.match(message, /10 minutes/);
  assert.match(message, /Ne le partagez jamais/);
});
