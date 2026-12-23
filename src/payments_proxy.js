'use strict';

// Client HTTP minimal vers le service Python d'agrégation de paiements
// (dossier `payments/`).
//
// Le service Python n'est jamais exposé au navigateur : seules les routes
// /api/admin/payments/... (protégées par le jeton administrateur) et les
// routes internes /api/internal/payments/... (protégées par le jeton de
// service) communiquent avec lui. Le jeton PAYMENTS_SERVICE_TOKEN reste côté
// serveur et n'est jamais renvoyé au client.

const { ApiError } = require('./errors');

function normalizePaymentsBaseUrl(raw) {
  let value = String(raw ?? '')
    .trim()
    .replace(/\/+$/, '');
  // Le client ajoute lui-même `/status`, `/deposits`, etc. : un `/api` final
  // (copié de l'adresse du backend) produirait des 404 « Route inconnue ».
  value = value.replace(/\/api(?:\/api)*$/i, '').replace(/\/+$/, '');
  return value || null;
}

/**
 * Construit le proxy paiements. Retourne `null` si PAYMENTS_SERVICE_URL est
 * vide : les routes /admin/payments répondent alors 503 payments_disabled et
 * le flux Mobile Money manuel reste le seul chemin.
 */
function createPaymentsProxy({
  baseUrl,
  token = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
} = {}) {
  const base = normalizePaymentsBaseUrl(baseUrl);
  if (!base) return null;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch HTTP indisponible pour le proxy paiements');
  }
  const serviceToken = String(token ?? '').trim() || null;

  async function request(method, path, { query = null, body = undefined } = {}) {
    let url = `${base}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue;
        params.set(key, String(value));
      }
      const encoded = params.toString();
      if (encoded) url += `?${encoded}`;
    }

    const headers = { accept: 'application/json' };
    if (serviceToken) headers.authorization = `Bearer ${serviceToken}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted =
        error &&
        (error.name === 'AbortError' ||
          error.name === 'TimeoutError' ||
          error.code === 'ABORT_ERR');
      throw new ApiError(
        'payments_unavailable',
        aborted
          ? 'Le service de paiements ne répond pas (délai dépassé).'
          : 'Service de paiements injoignable. Vérifiez qu’il est démarré (PAYMENTS_SERVICE_URL).',
        503,
      );
    } finally {
      clearTimeout(timer);
    }

    let payload = {};
    try {
      const text = await response.text();
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') payload = parsed;
      }
    } catch {
      payload = {};
    }

    if (!response.ok) {
      // Signature du 404 du backend Node (`Route inconnue` / `not_found`) :
      // PAYMENTS_SERVICE_URL pointe vers le backend lui-même (ou un autre
      // service Node) au lieu du service de paiements Python.
      if (
        response.status === 404 &&
        payload?.code === 'not_found' &&
        payload?.error === 'Route inconnue'
      ) {
        throw new ApiError(
          'payments_misconfigured',
          'PAYMENTS_SERVICE_URL pointe vers le backend WinnerLife au lieu du service de paiements Python. Indiquez l’URL du service de paiements (sans /api).',
          503,
        );
      }
      let message = payload?.error;
      let code = payload?.code;
      // Le service Python FastAPI peut renvoyer { detail: { code, error } }.
      if (typeof payload?.detail === 'string') {
        message = message ?? payload.detail;
      } else if (payload?.detail && typeof payload.detail === 'object') {
        message = message ?? payload.detail.error ?? payload.detail.message ?? null;
        code = code ?? payload.detail.code ?? null;
      }
      if (typeof message !== 'string' || !message.trim()) {
        message = `Erreur du service de paiements (HTTP ${response.status})`;
      }
      const clientError = response.status >= 400 && response.status < 500;
      const normalizedCode =
        typeof code === 'string' && code
          ? code
          : clientError
            ? 'payments_bad_request'
            : 'payments_error';
      // 503 (service non configuré, passerelle indisponible) reste 503 pour
      // que le backend puisse décider d'un repli manuel ; les autres erreurs
      // serveur deviennent 502.
      const status = clientError
        ? response.status
        : response.status === 503
          ? 503
          : 502;
      throw new ApiError(normalizedCode, message, status);
    }
    return payload;
  }

  const idPath = (intentId) => `/intents/${encodeURIComponent(String(intentId))}`;

  return {
    tokenConfigured: Boolean(serviceToken),
    status: () => request('GET', '/status'),
    createDeposit: (body) => request('POST', '/deposits', { body }),
    createWithdrawal: (body) => request('POST', '/withdrawals', { body }),
    listIntents: (query = {}) => request('GET', '/intents', { query }),
    getIntent: (intentId) => request('GET', idPath(intentId)),
    reconcileIntent: (intentId) =>
      request('POST', `${idPath(intentId)}/reconcile`, { body: {} }),
    resendCallback: (intentId) =>
      request('POST', `${idPath(intentId)}/callback`, { body: {} }),
    simulateIntent: (intentId, outcome) =>
      request('POST', `${idPath(intentId)}/simulate`, { body: { outcome } }),
    reconcileAll: () => request('POST', '/reconcile', { body: {} }),
    reconciliationRuns: (query = {}) => request('GET', '/reconciliation', { query }),
  };
}

module.exports = { createPaymentsProxy, normalizePaymentsBaseUrl };
