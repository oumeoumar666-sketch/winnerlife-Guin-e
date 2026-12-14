'use strict';

// Vérification des jetons Firebase Authentication.
//
// Le backend ne fait pas confiance au client : il valide la signature RS256 du
// jeton avec les certificats publics de Google, puis contrôle l'audience, le
// projet, l'expiration et l'adresse e-mail vérifiée. Seul un jeton valide peut
// ouvrir une session WinnerLife.
//
// Aucun SDK Firebase n'est nécessaire : les certificats sont mis en cache et
// `fetch` (Node 18+) suffit. Les tests injectent une paire de clés locale.

const crypto = require('node:crypto');

const { ApiError, normalizeEmail } = require('./store');

const CERTIFICATES_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const DEFAULT_CACHE_MS = 60 * 60 * 1000;
const MAX_CACHE_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

function invalidToken(message = 'Jeton Firebase invalide') {
  return new ApiError('invalid_firebase_token', message, 401);
}

function decodeJsonSegment(segment) {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw invalidToken();
  }
}

/**
 * @param {object} options
 * @param {string|null} options.projectId  identifiant du projet Firebase
 * @param {Function} [options.fetchImpl]   injecté par les tests
 * @param {Function} [options.now]         horloge injectée (ms epoch)
 * @param {Map<string,string>|object|null} [options.certificates]
 *        certificats PEM injectés (tests) ; en production, ils sont téléchargés
 */
function createFirebaseVerifier({
  projectId = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  certificates = null,
} = {}) {
  const project = typeof projectId === 'string' ? projectId.trim() : '';
  const enabled = project.length > 0;
  const injected = certificates
    ? new Map(
        certificates instanceof Map
          ? certificates
          : Object.entries(certificates),
      )
    : null;

  let cached = new Map();
  let cacheExpiresAt = 0;

  async function downloadCertificates(force = false) {
    if (injected) return injected;
    const at = now();
    if (!force && cached.size > 0 && at < cacheExpiresAt) return cached;
    if (typeof fetchImpl !== 'function') {
      throw new ApiError(
        'firebase_unavailable',
        'Vérification Firebase indisponible',
        503,
      );
    }
    let response;
    try {
      response = await fetchImpl(CERTIFICATES_URL, {
        signal: AbortSignal.timeout?.(8_000),
      });
    } catch (error) {
      throw new ApiError(
        'firebase_unavailable',
        'Certificats Firebase inaccessibles',
        503,
      );
    }
    if (!response.ok) {
      throw new ApiError(
        'firebase_unavailable',
        'Certificats Firebase inaccessibles',
        503,
      );
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new ApiError(
        'firebase_unavailable',
        'Certificats Firebase illisibles',
        503,
      );
    }
    if (!body || typeof body !== 'object') {
      throw new ApiError(
        'firebase_unavailable',
        'Certificats Firebase illisibles',
        503,
      );
    }
    const maxAge = /max-age=(\d+)/.exec(
      response.headers?.get?.('cache-control') ?? '',
    );
    const ttl = maxAge
      ? Math.min(Math.max(Number(maxAge[1]) * 1000, 60_000), MAX_CACHE_MS)
      : DEFAULT_CACHE_MS;
    cached = new Map(Object.entries(body));
    cacheExpiresAt = at + ttl;
    return cached;
  }

  async function verify(idToken) {
    if (!enabled) {
      throw new ApiError(
        'firebase_unavailable',
        'La connexion Firebase n’est pas configurée',
        503,
      );
    }
    if (
      typeof idToken !== 'string' ||
      idToken.length < 100 ||
      idToken.length > 8192
    ) {
      throw invalidToken();
    }

    const parts = idToken.split('.');
    if (parts.length !== 3) throw invalidToken();
    const header = decodeJsonSegment(parts[0]);
    const payload = decodeJsonSegment(parts[1]);
    if (
      !header ||
      header.alg !== 'RS256' ||
      typeof header.kid !== 'string' ||
      !payload ||
      typeof payload !== 'object'
    ) {
      throw invalidToken();
    }

    let certs = await downloadCertificates();
    let certificate = certs.get(header.kid);
    if (!certificate && !injected) {
      // Rotation de clé : une seule nouvelle tentative, sans boucle réseau.
      certs = await downloadCertificates(true);
      certificate = certs.get(header.kid);
    }
    if (!certificate) throw invalidToken();

    let valid = false;
    try {
      const publicKey = crypto.createPublicKey(certificate);
      valid = crypto.verify(
        'RSA-SHA256',
        Buffer.from(`${parts[0]}.${parts[1]}`),
        publicKey,
        Buffer.from(parts[2], 'base64url'),
      );
    } catch {
      valid = false;
    }
    if (!valid) throw invalidToken('Signature Firebase invalide');

    const at = Math.floor(now() / 1000);
    if (payload.aud !== project) {
      throw invalidToken('Jeton destiné à un autre projet Firebase');
    }
    if (payload.iss !== `https://securetoken.google.com/${project}`) {
      throw invalidToken();
    }
    if (!Number.isFinite(payload.exp) || payload.exp <= at) {
      throw new ApiError(
        'firebase_token_expired',
        'Session Firebase expirée, reconnectez-vous',
        401,
      );
    }
    if (Number.isFinite(payload.iat) && payload.iat > at + CLOCK_SKEW_SECONDS) {
      throw invalidToken('Jeton Firebase émis dans le futur');
    }
    if (typeof payload.sub !== 'string' || payload.sub.length < 1) {
      throw invalidToken();
    }
    if (payload.email_verified !== true) {
      throw new ApiError(
        'firebase_email_unverified',
        'Vérifiez votre adresse e-mail avant de vous connecter',
        403,
      );
    }

    let email;
    try {
      email = normalizeEmail(payload.email);
    } catch {
      throw invalidToken('Adresse e-mail Firebase absente ou invalide');
    }

    const displayName =
      typeof payload.name === 'string' && payload.name.trim()
        ? payload.name.trim().slice(0, 80)
        : '';

    return {
      uid: payload.sub,
      email,
      displayName,
      projectId: project,
    };
  }

  return {
    enabled,
    projectId: project || null,
    verify,
    /** Réservé aux tests : force le prochain téléchargement. */
    clearCache() {
      cached = new Map();
      cacheExpiresAt = 0;
    },
  };
}

/**
 * Construit le vérificateur et la configuration publique à partir de
 * l'environnement. Sans FIREBASE_PROJECT_ID, Firebase reste désactivé et la
 * connexion OTP continue de fonctionner normalement.
 */
function createFirebaseFromEnv(env = process.env) {
  const projectId = String(env.FIREBASE_PROJECT_ID ?? '').trim();
  const verifier = createFirebaseVerifier({ projectId });
  const apiKey = String(env.FIREBASE_API_KEY ?? '').trim();
  const authDomain =
    String(env.FIREBASE_AUTH_DOMAIN ?? '').trim() ||
    (projectId ? `${projectId}.firebaseapp.com` : '');
  return {
    verifier,
    publicConfig: projectId
      ? {
          projectId,
          apiKey: apiKey || null,
          authDomain: authDomain || null,
        }
      : null,
  };
}

module.exports = {
  CERTIFICATES_URL,
  createFirebaseFromEnv,
  createFirebaseVerifier,
};
