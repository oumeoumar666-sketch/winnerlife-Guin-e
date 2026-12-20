'use strict';

// Erreur métier commune à toutes les couches (stockage, API, modules de jeu).
// Elle est convertie en réponse JSON par le gestionnaire d'erreurs d'api.js.
class ApiError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

module.exports = { ApiError };
