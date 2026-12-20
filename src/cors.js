'use strict';

// CORS pour les navigateurs (application web PC et iPhone) et Socket.IO.
//
// L'application native Android/iOS n'est pas soumise au CORS. Le navigateur,
// lui, refuse qu'une page servie par une origine (ex. https://winnerlife.gn)
// appelle l'API d'une autre origine (ex. https://winnerlife-guin-e-2.onrender.com)
// sans en-têtes Access-Control-Allow-* explicites, et envoie un préflight
// OPTIONS avant toute requête JSON portant Authorization ou Idempotency-Key.
//
// CORS_ORIGINS :
//   - vide ou « * » : toutes les origines (développement, ou web servi par le
//     backend lui-même) ;
//   - liste séparée par des virgules : seules ces origines reçoivent les
//     en-têtes CORS, ex. « https://winnerlife.gn,https://www.winnerlife.gn ».
//
// Quand le web est servi par le backend (dossier backend/public), les deux
// partagent la même origine : le navigateur n'a même pas besoin de CORS.

const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const ALLOWED_HEADERS = [
  'Authorization',
  'Content-Type',
  'Idempotency-Key',
  'Accept',
  'Origin',
  'Cache-Control',
  'X-Requested-With',
  'x-admin-token',
  'x-admin-actor',
].join(', ');

/** Normalise CORS_ORIGINS en « * » ou en liste d'origines sans « / » final. */
function parseCorsOrigins(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw === '*') return '*';
  const origins = raw
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (origins.length === 0 || origins.includes('*')) return '*';
  return origins;
}

function createCors(value) {
  const allowed = parseCorsOrigins(value);
  const allowAll = allowed === '*';

  // Une requête sans en-tête Origin vient d'une application native, de curl
  // ou d'une sonde de santé : elle n'est jamais concernée par le CORS.
  const isAllowed = (origin) => {
    if (!origin) return true;
    if (allowAll) return true;
    return allowed.includes(String(origin).replace(/\/+$/, ''));
  };

  function middleware(req, res, next) {
    const origin = req.headers.origin;
    if (allowAll) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else {
      res.setHeader('Vary', 'Origin');
      if (origin && isAllowed(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      }
    }

    if (req.method === 'OPTIONS') {
      if (!isAllowed(origin)) {
        res.status(403).json({
          success: false,
          error: 'Origine non autorisée',
          code: 'cors_forbidden',
        });
        return;
      }
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.setHeader('Access-Control-Max-Age', '86400');
      // Chrome demande cet accord pour un site public qui appelle une adresse
      // locale (test sur le Wi-Fi depuis un navigateur PC).
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      res.status(204).end();
      return;
    }
    next();
  }

  // Socket.IO (Engine.IO) : origine absente = client natif accepté.
  function socketOrigin(origin, callback) {
    if (isAllowed(origin)) callback(null, true);
    else callback(new Error('Origine non autorisée par CORS_ORIGINS'));
  }

  // Certains navigateurs n'appliquent pas CORS aux WebSockets : on vérifie
  // aussi l'en-tête Origin à l'ouverture de la poignée de main.
  function allowRequest(req, callback) {
    if (isAllowed(req.headers?.origin)) callback(null, true);
    else callback('Origine non autorisée par CORS_ORIGINS', false);
  }

  return { allowed, allowAll, isAllowed, middleware, socketOrigin, allowRequest };
}

module.exports = {
  ALLOWED_HEADERS,
  ALLOWED_METHODS,
  createCors,
  parseCorsOrigins,
};
