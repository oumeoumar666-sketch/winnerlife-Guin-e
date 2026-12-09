'use strict';

// Envoi des codes de connexion par SMS.
//
// Fournisseurs :
//   - twilio : API Twilio (international) ;
//   - orange : Orange SMS API (OAuth2 + API SMS) ;
//   - http   : agrégateur local, POST JSON { to, message, sender }.
//
// En absence de fournisseur réel, la route d'authentification refuse la
// demande. Aucun code ne doit être exposé au client, même en développement.

const DEFAULT_TIMEOUT_MS = 10_000;

class SmsError extends Error {
  constructor(message, { provider = null, status = null, cause = null } = {}) {
    super(message);
    this.name = 'SmsError';
    this.provider = provider;
    this.status = status;
    this.cause = cause;
  }
}

function requireConfig(value, name) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`Configuration SMS manquante : ${name}`);
  return text;
}

function normalizeTimeout(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_TIMEOUT_MS;
}

async function fetchJson(fetchImpl, url, options, provider, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    throw new SmsError(`Connexion au fournisseur SMS impossible (${provider})`, {
      provider,
      cause: error,
    });
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text().catch(() => '');
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    // Ne jamais renvoyer la réponse brute au client : elle peut contenir des
    // informations internes au fournisseur.
    const reason =
      payload?.message ??
      payload?.error_description ??
      payload?.error?.message ??
      `HTTP ${response.status}`;
    throw new SmsError(`Envoi SMS refusé par ${provider} : ${reason}`, {
      provider,
      status: response.status,
    });
  }
  return payload;
}

function createTwilioSender(config, { fetchImpl, timeoutMs }) {
  const accountSid = requireConfig(config.accountSid, 'TWILIO_ACCOUNT_SID');
  const authToken = requireConfig(config.authToken, 'TWILIO_AUTH_TOKEN');
  const messagingServiceSid = String(config.messagingServiceSid ?? '').trim();
  const from = String(config.from ?? '').trim();
  if (!messagingServiceSid && !from) {
    throw new Error(
      'TWILIO_FROM ou TWILIO_MESSAGING_SERVICE_SID est requis pour Twilio',
    );
  }
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
  const authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;

  return {
    name: 'twilio',
    async send({ to, message }) {
      const body = new URLSearchParams({ To: to, Body: message });
      if (messagingServiceSid) {
        body.set('MessagingServiceSid', messagingServiceSid);
      } else {
        body.set('From', from);
      }
      await fetchJson(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: body.toString(),
        },
        'twilio',
        timeoutMs,
      );
      return { provider: 'twilio', delivered: true };
    },
  };
}

function createOrangeSender(config, { fetchImpl, timeoutMs }) {
  const clientId = requireConfig(config.clientId, 'ORANGE_SMS_CLIENT_ID');
  const clientSecret = requireConfig(
    config.clientSecret,
    'ORANGE_SMS_CLIENT_SECRET',
  );
  const sender = requireConfig(config.sender, 'ORANGE_SMS_SENDER');
  const senderName = String(config.senderName ?? '').trim();
  const tokenUrl = config.tokenUrl || 'https://api.orange.com/oauth/v3/token';
  const apiUrl =
    config.apiUrl || 'https://api.orange.com/smsmessaging/v1/outbound';
  const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;

  let cachedToken = null;
  let cachedUntil = 0;
  let pendingToken = null;

  async function accessToken() {
    if (cachedToken && Date.now() < cachedUntil - 30_000) return cachedToken;
    if (pendingToken) return pendingToken;

    pendingToken = (async () => {
      const payload = await fetchJson(
        fetchImpl,
        tokenUrl,
        {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: 'grant_type=client_credentials',
        },
        'orange',
        timeoutMs,
      );
      const token = requireConfig(payload?.access_token, 'access_token Orange');
      const expiresIn = Number(payload?.expires_in) || 3600;
      cachedToken = token;
      cachedUntil = Date.now() + expiresIn * 1000;
      return token;
    })().finally(() => {
      pendingToken = null;
    });

    return pendingToken;
  }

  return {
    name: 'orange',
    async send({ to, message }) {
      const senderAddress = `tel:${sender}`;
      const url = `${apiUrl}/${encodeURIComponent(senderAddress)}/requests`;
      const outbound = {
        address: `tel:${to}`,
        senderAddress,
        outboundSMSTextMessage: { message },
      };
      // Le nom expéditeur doit être validé par Orange avant usage (5 jours
      // ouvrés). Tant qu'il est vide, on n'envoie que le numéro.
      if (senderName) outbound.senderName = senderName;
      const sendWithToken = (token) =>
        fetchJson(
          fetchImpl,
          url,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              accept: 'application/json',
            },
            body: JSON.stringify({ outboundSMSMessageRequest: outbound }),
          },
          'orange',
          timeoutMs,
        );

      let token = await accessToken();
      try {
        await sendWithToken(token);
      } catch (error) {
        // Orange returns 401 when an OAuth token has expired. Invalidate the
        // cached token, renew once, then retry the request exactly once.
        if (error.status !== 401) throw error;
        cachedToken = null;
        cachedUntil = 0;
        token = await accessToken();
        await sendWithToken(token);
      }
      return { provider: 'orange', delivered: true };
    },
  };
}

function createHttpSender(config, { fetchImpl, timeoutMs }) {
  const url = requireConfig(config.url, 'SMS_HTTP_URL');
  const token = String(config.token ?? '').trim();
  const authHeader = String(config.authHeader || 'Authorization').trim();
  const authScheme = String(config.authScheme ?? 'Bearer').trim();

  return {
    name: 'http',
    async send({ to, message }) {
      const headers = { 'content-type': 'application/json' };
      if (token) {
        headers[authHeader.toLowerCase()] = authScheme
          ? `${authScheme} ${token}`
          : token;
      }
      await fetchJson(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ to, message, sender: config.sender || undefined }),
        },
        'http',
        timeoutMs,
      );
      return { provider: 'http', delivered: true };
    },
  };
}

function createDevSender() {
  return {
    name: 'dev',
    async send() {
      return { provider: 'dev', delivered: false };
    },
  };
}

/**
 * Construit l'expéditeur SMS. Retourne null si aucun fournisseur n'est
 * configuré (le code ne doit alors jamais être exposé en production).
 */
function createSmsSender({
  provider,
  senderId,
  timeoutMs,
  fetchImpl = globalThis.fetch,
  twilio = {},
  orange = {},
  http = {},
} = {}) {
  const normalized = String(provider ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch est indisponible : Node.js 20 ou supérieur est requis');
  }
  const options = { fetchImpl, timeoutMs: normalizeTimeout(timeoutMs) };

  if (normalized === 'dev') return createDevSender();
  if (normalized === 'twilio') {
    return createTwilioSender({ ...twilio, from: twilio.from || senderId }, options);
  }
  if (normalized === 'orange') {
    return createOrangeSender(
      { ...orange, sender: orange.sender || senderId },
      options,
    );
  }
  if (normalized === 'http') {
    return createHttpSender({ ...http, sender: http.sender || senderId }, options);
  }
  throw new Error(
    `Fournisseur SMS inconnu : ${normalized} (attendu : twilio, orange, http ou dev)`,
  );
}

/**
 * Lit la configuration depuis l'environnement.
 *
 * En production, `SMS_PROVIDER` est obligatoire. `SMS_PROVIDER=dev` y est
 * refusé et n'envoie jamais de code réel.
 */
function createSmsSenderFromEnv(env = process.env) {
  const provider = String(env.SMS_PROVIDER ?? '').trim().toLowerCase();
  const production = env.NODE_ENV === 'production';

  if (!provider) {
    // Ce faux fournisseur reste utile aux tests, mais ne livre aucun code.
    // En production, il est totalement ignoré : sans fournisseur réel, l'API
    // répond 503 au lieu d'inventer un code.
    if (env.SMS_DEV_MODE === '1' && !production) return createDevSender();
    return null;
  }

  if (provider === 'dev' && production) {
    throw new Error(
      'SMS_PROVIDER=dev est interdit en production : configurez un vrai fournisseur SMS',
    );
  }

  return createSmsSender({
    provider,
    senderId: env.SMS_SENDER_ID,
    timeoutMs: env.SMS_TIMEOUT_MS,
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID,
      authToken: env.TWILIO_AUTH_TOKEN,
      from: env.TWILIO_FROM,
      messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID,
    },
    orange: {
      clientId: env.ORANGE_SMS_CLIENT_ID,
      clientSecret: env.ORANGE_SMS_CLIENT_SECRET,
      sender: env.ORANGE_SMS_SENDER,
      senderName: env.ORANGE_SMS_SENDER_NAME,
      tokenUrl: env.ORANGE_SMS_TOKEN_URL,
      apiUrl: env.ORANGE_SMS_API_URL,
    },
    http: {
      url: env.SMS_HTTP_URL,
      token: env.SMS_HTTP_TOKEN,
      authHeader: env.SMS_HTTP_AUTH_HEADER,
      authScheme: env.SMS_HTTP_AUTH_SCHEME,
    },
  });
}

function loginSmsMessage(code) {
  return `WinnerLife : votre code de connexion est ${code}. Valable 10 minutes. Ne le partagez jamais.`;
}

module.exports = {
  SmsError,
  createSmsSender,
  createSmsSenderFromEnv,
  loginSmsMessage,
};
