'use strict';

// Tests unitaires des fournisseurs d'e-mail : Brevo, Resend, relais HTTP,
// mode développement et refus du mode dev en production.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  EmailError,
  createEmailSender,
  createEmailSenderFromEnv,
  loginEmailSubject,
  loginEmailText,
  loginEmailHtml,
} = require('../src/email');

function fakeFetch(responseBody = { ok: true }, status = 200) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return JSON.stringify(responseBody);
      },
    };
  };
  return { calls, fetchImpl };
}

const MESSAGE = {
  to: 'awa@example.com',
  subject: loginEmailSubject(),
  text: loginEmailText('123456'),
  html: loginEmailHtml('123456'),
};

test('Brevo reçoit la clé API et le message attendu', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const sender = createEmailSender({
    provider: 'brevo',
    fromEmail: 'no-reply@winnerlife.gn',
    fromName: 'WinnerLife',
    fetchImpl,
    brevo: { apiKey: 'secret-brevo' },
  });

  assert.equal(sender.name, 'brevo');
  const result = await sender.send(MESSAGE);
  assert.equal(result.delivered, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(calls[0].options.headers['api-key'], 'secret-brevo');
  assert.equal(calls[0].body.sender.email, 'no-reply@winnerlife.gn');
  assert.equal(calls[0].body.sender.name, 'WinnerLife');
  assert.deepEqual(calls[0].body.to, [{ email: 'awa@example.com' }]);
  assert.equal(calls[0].body.subject, MESSAGE.subject);
  assert.equal(calls[0].body.textContent, MESSAGE.text);
  assert.equal(calls[0].body.htmlContent, MESSAGE.html);
});

test('Resend reçoit le jeton Bearer et l’expéditeur formaté', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const sender = createEmailSender({
    provider: 'resend',
    fromEmail: 'no-reply@winnerlife.gn',
    fromName: 'WinnerLife',
    fetchImpl,
    resend: { apiKey: 'secret-resend' },
  });

  assert.equal(sender.name, 'resend');
  await sender.send(MESSAGE);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].options.headers.authorization, 'Bearer secret-resend');
  assert.equal(calls[0].body.from, 'WinnerLife <no-reply@winnerlife.gn>');
  assert.deepEqual(calls[0].body.to, ['awa@example.com']);
  assert.equal(calls[0].body.text, MESSAGE.text);
});

test('le relais HTTP maison reçoit le JSON complet', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const sender = createEmailSender({
    provider: 'http',
    fetchImpl,
    http: {
      url: 'https://mail.example.com/send',
      token: 'relay-token',
      authHeader: 'X-Relay-Key',
      authScheme: '',
      fromEmail: 'no-reply@winnerlife.gn',
    },
  });

  assert.equal(sender.name, 'http');
  await sender.send(MESSAGE);
  assert.equal(calls[0].url, 'https://mail.example.com/send');
  assert.equal(calls[0].options.headers['x-relay-key'], 'relay-token');
  assert.equal(calls[0].body.to, 'awa@example.com');
  assert.equal(calls[0].body.text, MESSAGE.text);
});

test('une erreur du fournisseur devient une EmailError sans fuite du secret', async () => {
  const { fetchImpl } = fakeFetch({ message: 'clé invalide' }, 401);
  const sender = createEmailSender({
    provider: 'brevo',
    fromEmail: 'no-reply@winnerlife.gn',
    fetchImpl,
    brevo: { apiKey: 'secret-brevo' },
  });

  await assert.rejects(
    () => sender.send(MESSAGE),
    (error) => {
      assert.ok(error instanceof EmailError);
      assert.equal(error.status, 401);
      assert.match(error.message, /brevo/i);
      assert.doesNotMatch(error.message, /secret-brevo/);
      return true;
    },
  );
});

test('le mode dev est interdit en production', () => {
  assert.throws(
    () => createEmailSenderFromEnv({ EMAIL_PROVIDER: 'dev', NODE_ENV: 'production' }),
    /interdit en production/,
  );
  const dev = createEmailSenderFromEnv({ EMAIL_PROVIDER: 'dev' });
  assert.equal(dev.name, 'dev');
});

test('sans fournisseur, aucun expéditeur n’est construit', () => {
  assert.equal(createEmailSenderFromEnv({}), null);
  assert.equal(createEmailSenderFromEnv({ EMAIL_PROVIDER: '' }), null);
});

test('une configuration Brevo incomplète échoue explicitement', () => {
  assert.throws(
    () =>
      createEmailSenderFromEnv({
        EMAIL_PROVIDER: 'brevo',
        EMAIL_FROM: 'no-reply@winnerlife.gn',
      }),
    /BREVO_API_KEY/,
  );
});

test('le message de connexion contient le code et les consignes de sécurité', () => {
  const text = loginEmailText('987654');
  assert.match(text, /987654/);
  assert.match(text, /10 minutes/);
  assert.match(text, /Ne le partagez jamais/);
  const html = loginEmailHtml('987654');
  assert.match(html, /987654/);
  assert.match(html, /WINNERLIFE/);
});
