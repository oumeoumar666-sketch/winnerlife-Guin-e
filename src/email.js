'use strict';

// Envoi des codes de connexion par e-mail.
//
// Fournisseurs (API HTTPS, compatibles avec Render qui bloque les ports SMTP) :
//   - brevo  : API Brevo (ex-Sendinblue), offre gratuite généreuse ;
//   - resend : API Resend, offre gratuite ;
//   - http   : relais maison, POST JSON { to, subject, text, html }.
//
// Sans fournisseur réel, l'API refuse la demande en production : aucun code
// n'est jamais renvoyé à l'application. En développement, EMAIL_DEV_MODE=1
// autorise le mode test des tests automatisés.

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_FROM_NAME = 'WinnerLife';

class EmailError extends Error {
  constructor(message, { provider = null, status = null, cause = null } = {}) {
    super(message);
    this.name = 'EmailError';
    this.provider = provider;
    this.status = status;
    this.cause = cause;
  }
}

function requireConfig(value, name) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`Configuration e-mail manquante : ${name}`);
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
    throw new EmailError(`Connexion au fournisseur e-mail impossible (${provider})`, {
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
    // Le détail brut reste dans les logs serveur, jamais dans la réponse joueur.
    const reason =
      payload?.message ??
      payload?.error?.message ??
      payload?.error ??
      `HTTP ${response.status}`;
    throw new EmailError(`Envoi e-mail refusé par ${provider} : ${reason}`, {
      provider,
      status: response.status,
    });
  }
  return payload;
}

function createBrevoSender(config, { fetchImpl, timeoutMs }) {
  const apiKey = requireConfig(config.apiKey, 'BREVO_API_KEY');
  const fromEmail = requireConfig(config.fromEmail, 'EMAIL_FROM');
  const fromName = String(config.fromName ?? '').trim() || DEFAULT_FROM_NAME;
  const url = config.apiUrl || 'https://api.brevo.com/v3/smtp/email';

  return {
    name: 'brevo',
    async send({ to, subject, text, html }) {
      await fetchJson(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers: {
            'api-key': apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            sender: { name: fromName, email: fromEmail },
            to: [{ email: to }],
            subject,
            textContent: text,
            htmlContent: html,
          }),
        },
        'brevo',
        timeoutMs,
      );
      return { provider: 'brevo', delivered: true };
    },
  };
}

function createResendSender(config, { fetchImpl, timeoutMs }) {
  const apiKey = requireConfig(config.apiKey, 'RESEND_API_KEY');
  const fromEmail = requireConfig(config.fromEmail, 'EMAIL_FROM');
  const fromName = String(config.fromName ?? '').trim() || DEFAULT_FROM_NAME;
  const url = config.apiUrl || 'https://api.resend.com/emails';

  return {
    name: 'resend',
    async send({ to, subject, text, html }) {
      await fetchJson(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            from: `${fromName} <${fromEmail}>`,
            to: [to],
            subject,
            text,
            html,
          }),
        },
        'resend',
        timeoutMs,
      );
      return { provider: 'resend', delivered: true };
    },
  };
}

function createHttpSender(config, { fetchImpl, timeoutMs }) {
  const url = requireConfig(config.url, 'EMAIL_HTTP_URL');
  const token = String(config.token ?? '').trim();
  const authHeader = String(config.authHeader || 'Authorization').trim();
  const authScheme = String(config.authScheme ?? 'Bearer').trim();
  const fromEmail = String(config.fromEmail ?? '').trim();

  return {
    name: 'http',
    async send({ to, subject, text, html }) {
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
          body: JSON.stringify({ to, subject, text, html, from: fromEmail || undefined }),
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
 * Construit l'expéditeur e-mail. Retourne null si aucun fournisseur n'est
 * configuré : en production, la route refusera alors la demande.
 */
function createEmailSender({
  provider,
  fromEmail,
  fromName,
  timeoutMs,
  fetchImpl = globalThis.fetch,
  brevo = {},
  resend = {},
  http = {},
} = {}) {
  const normalized = String(provider ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch est indisponible : Node.js 20 ou supérieur est requis');
  }
  const options = { fetchImpl, timeoutMs: normalizeTimeout(timeoutMs) };

  if (normalized === 'dev') return createDevSender();
  if (normalized === 'brevo') {
    return createBrevoSender(
      { ...brevo, apiKey: brevo.apiKey, fromEmail, fromName },
      options,
    );
  }
  if (normalized === 'resend') {
    return createResendSender(
      { ...resend, apiKey: resend.apiKey, fromEmail, fromName },
      options,
    );
  }
  if (normalized === 'http') {
    return createHttpSender({ ...http, fromEmail }, options);
  }
  throw new Error(
    `Fournisseur e-mail inconnu : ${normalized} (attendu : brevo, resend, http ou dev)`,
  );
}

function createEmailSenderFromEnv(env = process.env) {
  const provider = String(env.EMAIL_PROVIDER ?? '').trim().toLowerCase();
  const production = env.NODE_ENV === 'production';

  if (!provider) {
    // Mode local/test : le code est exposé uniquement par la couche API quand
    // les tests le demandent (jamais en production).
    if (env.EMAIL_DEV_MODE === '1' && !production) return createDevSender();
    return null;
  }

  if (provider === 'dev' && production) {
    throw new Error(
      'EMAIL_PROVIDER=dev est interdit en production : configurez un vrai fournisseur e-mail',
    );
  }

  return createEmailSender({
    provider,
    fromEmail: env.EMAIL_FROM,
    fromName: env.EMAIL_FROM_NAME,
    timeoutMs: env.EMAIL_TIMEOUT_MS,
    brevo: {
      apiKey: env.BREVO_API_KEY,
      apiUrl: env.BREVO_API_URL,
    },
    resend: {
      apiKey: env.RESEND_API_KEY,
      apiUrl: env.RESEND_API_URL,
    },
    http: {
      url: env.EMAIL_HTTP_URL,
      token: env.EMAIL_HTTP_TOKEN,
      authHeader: env.EMAIL_HTTP_AUTH_HEADER,
      authScheme: env.EMAIL_HTTP_AUTH_SCHEME,
    },
  });
}

function loginEmailSubject() {
  return 'WinnerLife — votre code de connexion';
}

function loginEmailText(code) {
  return [
    'Bonjour,',
    '',
    `Votre code de connexion WinnerLife est : ${code}`,
    '',
    'Il est valable 10 minutes. Ne le partagez jamais, même avec le support WinnerLife.',
    '',
    'Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail.',
  ].join('\n');
}

function loginEmailHtml(code) {
  const safeCode = String(code ?? '').replace(/[^0-9]/g, '');
  return `<!doctype html>
<html lang="fr">
  <body style="margin:0;padding:0;background:#0b0912;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b0912;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#151021;border:1px solid #3a2c14;border-radius:20px;overflow:hidden;">
            <tr>
              <td style="padding:28px 32px 8px 32px;text-align:center;">
                <div style="display:inline-block;width:56px;height:56px;line-height:56px;border-radius:16px;background:#e8b44a;color:#21180a;font-size:30px;font-weight:900;">W</div>
                <div style="margin-top:14px;color:#f5ede0;font-size:20px;font-weight:900;letter-spacing:4px;">WINNERLIFE</div>
                <div style="margin-top:4px;color:#e8b44a;font-size:10px;font-weight:700;letter-spacing:2px;">CASINO · STRATÉGIE · COURSES</div>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 32px 8px 32px;color:#f5ede0;font-size:15px;line-height:1.6;">
                Bonjour,<br />
                Voici votre code de connexion sécurisé :
              </td>
            </tr>
            <tr>
              <td style="padding:16px 32px;">
                <div style="background:#0f0b18;border:1px dashed #e8b44a;border-radius:14px;padding:18px;text-align:center;color:#f5ede0;font-size:34px;font-weight:900;letter-spacing:12px;">${safeCode}</div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 32px 28px 32px;color:#b9af9f;font-size:13px;line-height:1.6;">
                Ce code est valable <strong style="color:#f5ede0;">10 minutes</strong>.
                Ne le partagez jamais, même avec le support WinnerLife.<br /><br />
                Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail.
              </td>
            </tr>
          </table>
          <div style="max-width:520px;margin-top:16px;color:#6f685d;font-size:11px;line-height:1.5;">
            E-mail automatique — merci de ne pas y répondre.
          </div>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

module.exports = {
  EmailError,
  createEmailSender,
  createEmailSenderFromEnv,
  loginEmailSubject,
  loginEmailText,
  loginEmailHtml,
};
