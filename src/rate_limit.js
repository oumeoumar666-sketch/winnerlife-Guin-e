'use strict';

// Limitation de débit en mémoire, appliquée aux routes /api.
//
// Le compteur est volontairement simple : une fenêtre fixe par adresse IP,
// remise à zéro à l'expiration. Il protège le serveur contre les boucles
// involontaires et les tentatives de bourrage, sans dépendre d'un stockage
// externe. Derrière un proxy de confiance, `TRUST_PROXY=1` doit être activé
// pour que `req.ip` soit l'adresse réelle du client.
//
// Ce module ne remplace pas les protections métier (codes de connexion
// espacés, idempotence des débits) : il les complète.

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX = 600;

function positiveNumber(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new TypeError(`${label} invalide`);
  }
  return numeric;
}

/**
 * @param {object} [options]
 * @param {number} [options.windowMs] durée de la fenêtre (60 s par défaut)
 * @param {number} [options.max] requêtes autorisées par fenêtre (600 par défaut,
 *   0 désactive la limitation)
 * @param {() => number} [options.now] horloge injectable pour les tests
 * @param {(req: object) => string} [options.keyFor] clé du compteur (IP)
 * @param {(req: object) => boolean} [options.skip] requêtes non comptées
 */
function createRateLimiter({
  windowMs,
  max,
  now = () => Date.now(),
  keyFor = (req) =>
    req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown',
  skip = null,
} = {}) {
  const window = positiveNumber(
    windowMs ?? process.env.RATE_LIMIT_WINDOW_MS,
    DEFAULT_WINDOW_MS,
    'RATE_LIMIT_WINDOW_MS',
  );
  const limit = Number(
    max ?? process.env.RATE_LIMIT_MAX ?? DEFAULT_MAX,
  );
  if (!Number.isFinite(limit) || limit < 0) {
    throw new TypeError('RATE_LIMIT_MAX invalide');
  }

  const buckets = new Map();
  let lastCleanup = 0;

  function cleanup(at) {
    if (at - lastCleanup < window) return;
    lastCleanup = at;
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= at) buckets.delete(key);
    }
  }

  function middleware(req, res, next) {
    if (limit === 0 || (typeof skip === 'function' && skip(req))) {
      return next();
    }

    const at = now();
    cleanup(at);
    const key = String(keyFor(req) || 'unknown');
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= at) {
      bucket = { count: 0, resetAt: at + window };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    const remaining = Math.max(0, limit - bucket.count);
    const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - at) / 1000));
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSeconds));

    if (bucket.count > limit) {
      res.setHeader('Retry-After', String(resetSeconds));
      return res.status(429).json({
        success: false,
        error: 'Trop de requêtes. Réessayez dans quelques instants.',
        code: 'rate_limited',
      });
    }
    return next();
  }

  middleware.dispose = () => buckets.clear();
  return middleware;
}

module.exports = {
  DEFAULT_MAX,
  DEFAULT_WINDOW_MS,
  createRateLimiter,
};
