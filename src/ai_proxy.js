'use strict';

// Client HTTP minimal vers le service Python d'IA autonome (dossier `ai/`).
//
// Le service Python n'est jamais exposé au navigateur : seules les routes
// /api/admin/ai/... du backend, protégées par le jeton administrateur, le
// relaient. Le jeton de service (AI_SERVICE_TOKEN) reste côté serveur.

const { ApiError } = require('./errors');

function normalizeAiBaseUrl(raw) {
  const value = String(raw ?? '')
    .trim()
    .replace(/\/+$/, '');
  return value || null;
}

/**
 * Construit le proxy IA. Retourne `null` si AI_SERVICE_URL est vide : les
 * routes d'administration répondent alors 503 ai_disabled.
 */
function createAiProxy({
  baseUrl,
  token = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
} = {}) {
  const base = normalizeAiBaseUrl(baseUrl);
  if (!base) return null;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch HTTP indisponible pour le proxy IA');
  }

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
    if (token) headers.authorization = `Bearer ${token}`;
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
        'ai_unavailable',
        aborted
          ? 'Le service IA autonome ne répond pas (délai dépassé).'
          : 'Service IA autonome injoignable. Vérifiez qu’il est démarré (AI_SERVICE_URL).',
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
      const detail = payload?.detail;
      let message = payload?.error;
      let code = payload?.code;
      if (typeof detail === 'string') {
        message = message ?? detail;
      } else if (detail && typeof detail === 'object') {
        message =
          message ?? detail.error ?? detail.message ?? detail.detail ?? null;
        code = code ?? detail.code ?? null;
      }
      if (typeof message !== 'string' || !message.trim()) {
        message = `Erreur du service IA (HTTP ${response.status})`;
      }
      const clientError = response.status >= 400 && response.status < 500;
      throw new ApiError(
        typeof code === 'string' && code ? code : clientError ? 'ai_bad_request' : 'ai_error',
        message,
        clientError ? response.status : 502,
      );
    }
    return payload;
  }

  return {
    status: () => request('GET', '/status'),
    actions: (query = {}) => request('GET', '/actions', { query }),
    events: (query = {}) => request('GET', '/events', { query }),
    getConfig: () => request('GET', '/config'),
    updateConfig: (body) => request('PATCH', '/config', { body }),
    pause: () => request('POST', '/pause', { body: {} }),
    resume: () => request('POST', '/resume', { body: {} }),
    run: () => request('POST', '/run', { body: {} }),
  };
}

module.exports = { createAiProxy, normalizeAiBaseUrl };
