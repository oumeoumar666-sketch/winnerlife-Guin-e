'use strict';

// Couche de données de WinnerLife.
//
// Deux implémentations derrière exactement la même interface :
//   - PostgresStore : la vraie base (Render Postgres, Supabase, VPS…).
//   - MemoryStore   : repli en mémoire, pour développer et tester sans base.
//
// Toute la logique d'argent est ici et nulle part ailleurs : le solde est un
// cache, le journal `transactions` est la vérité comptable, et chaque débit
// ou crédit passe par une transaction SQL (ou une opération atomique en
// mémoire) pour qu'un plantage ne laisse jamais un solde faux.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { normalizePaymentReference } = require('./payments');
// Erreur métier commune, convertie en réponse HTTP par la couche API.
const { ApiError } = require('./errors');
const football = require('./football');

const PHONE_RE = /^\+?[0-9]{6,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Normalise un numéro guinéen (+224 62X XX XX XX → 22462XXXXXX). */
function normalizePhone(raw) {
  const cleaned = String(raw ?? '').replace(/[\s.\-()]/g, '');
  const withPrefix = cleaned.startsWith('+224') ? cleaned.slice(4) : cleaned;
  const digits = withPrefix.replace(/^0+/, '');
  if (!/^[0-9]{6,15}$/.test(digits)) {
    throw new ApiError('invalid_phone', 'Numéro de téléphone invalide');
  }
  return `+224${digits}`;
}

/** Normalise une adresse e-mail utilisée comme identifiant de connexion. */
function normalizeEmail(raw) {
  const email = String(raw ?? '').trim().toLowerCase();
  if (email.length < 5 || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new ApiError('invalid_email', 'Adresse e-mail invalide');
  }
  return email;
}

/** Valide un montant en GNF (entier strict, jamais de flottant). */
function toGnf(value, { min = 1, max = 100000000 } = {}) {
  const amount = Number(value);
  if (!Number.isInteger(amount) || amount < min || amount > max) {
    throw new ApiError('invalid_amount', 'Montant invalide');
  }
  return amount;
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

/** Clé d'idempotence obligatoire pour tout pari (jamais de double débit). */
function normalizeIdempotencyKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key || key.length > 128) {
    throw new ApiError(
      'idempotency_required',
      'Clé d’idempotence requise pour enregistrer le pari',
    );
  }
  return key;
}

function hashCode(phone, code) {
  return crypto.createHash('sha256').update(`${phone}:${code}`).digest('hex');
}

const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_COOLDOWN_MS = 60 * 1000;

// Le journal d'audit en mémoire est borné : en production, PostgreSQL conserve
// l'historique complet. En développement, 5 000 entrées suffisent à contrôler.
const ADMIN_AUDIT_MAX_MEMORY = 5000;
const ADMIN_AUDIT_MAX_LIMIT = 500;

function displayNameFor(phone) {
  return `Joueur ${phone.slice(-4)}`;
}

function displayNameForEmail(email) {
  const local = String(email).split('@')[0].replace(/[^A-Za-z0-9._-]/g, '');
  return local ? `Joueur ${local.slice(0, 24)}` : 'Joueur WinnerLife';
}

// ---------------------------------------------------------------------------
// Validation des dossiers KYC
// ---------------------------------------------------------------------------

const KYC_ID_TYPES = new Set([
  'national_id',
  'passport',
  'driving_license',
  'consular_card',
]);

const KYC_DOCUMENT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

const KYC_MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Validation des tournois (administration)
// ---------------------------------------------------------------------------

const TOURNAMENT_GAMES = new Set([
  'chess',
  'roulette',
  'slots',
]);
const TOURNAMENT_FORMATS = new Set(['swiss', 'knockout', 'round_robin']);
const TOURNAMENT_EDITABLE_STATUSES = new Set(['open', 'running']);

// ---------------------------------------------------------------------------
// Configuration globale de l'application joueur (pilotée par Gestion)
// ---------------------------------------------------------------------------

const APP_GAME_KEYS = Object.freeze([
  'chess',
  'roulette',
  'slots',
  'aviator',
  'football',
  'tournaments',
]);

const DEFAULT_MAINTENANCE_MESSAGE =
  'L’application est momentanément en maintenance. Revenez dans quelques instants.';

function defaultAppGames() {
  const games = {};
  for (const key of APP_GAME_KEYS) games[key] = true;
  return games;
}

function defaultAppConfig() {
  return {
    maintenanceEnabled: false,
    maintenanceMessage: DEFAULT_MAINTENANCE_MESSAGE,
    announcement: '',
    games: defaultAppGames(),
  };
}

function normalizeAppText(raw, { max, label }) {
  if (raw == null) return '';
  if (typeof raw !== 'string') {
    throw new ApiError('invalid_config', `${label} invalide`);
  }
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new ApiError(
      'invalid_config',
      `${label} invalide (${max} caractères maximum)`,
    );
  }
  return text;
}

/**
 * Fusionne une mise à jour partielle de la configuration avec l'existante.
 * Seuls les champs fournis sont modifiés ; les clés inconnues sont refusées.
 */
function resolveAppConfig(input, previous = null) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError('invalid_config', 'Configuration invalide');
  }
  const allowed = new Set([
    'maintenanceEnabled',
    'maintenanceMessage',
    'announcement',
    'games',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new ApiError(
        'invalid_config',
        `Champ de configuration inconnu : ${key}`,
      );
    }
  }
  const base = previous ?? defaultAppConfig();
  const output = {
    maintenanceEnabled: Boolean(base.maintenanceEnabled),
    maintenanceMessage:
      base.maintenanceMessage || DEFAULT_MAINTENANCE_MESSAGE,
    announcement: base.announcement || '',
    games: { ...defaultAppGames(), ...(base.games ?? {}) },
  };
  if (input.maintenanceEnabled !== undefined) {
    if (typeof input.maintenanceEnabled !== 'boolean') {
      throw new ApiError(
        'invalid_config',
        'maintenanceEnabled doit valoir true ou false',
      );
    }
    output.maintenanceEnabled = input.maintenanceEnabled;
  }
  if (input.maintenanceMessage !== undefined) {
    const message = normalizeAppText(input.maintenanceMessage, {
      max: 300,
      label: 'Message de maintenance',
    });
    output.maintenanceMessage = message || DEFAULT_MAINTENANCE_MESSAGE;
  }
  if (input.announcement !== undefined) {
    output.announcement = normalizeAppText(input.announcement, {
      max: 280,
      label: 'Annonce',
    });
  }
  if (input.games !== undefined) {
    if (
      input.games === null ||
      typeof input.games !== 'object' ||
      Array.isArray(input.games)
    ) {
      throw new ApiError('invalid_config', 'Activation des jeux invalide');
    }
    for (const [key, value] of Object.entries(input.games)) {
      if (!APP_GAME_KEYS.includes(key)) {
        throw new ApiError('invalid_config', `Jeu inconnu : ${key}`);
      }
      if (typeof value !== 'boolean') {
        throw new ApiError(
          'invalid_config',
          `Le jeu ${key} doit valoir true ou false`,
        );
      }
      output.games[key] = value;
    }
  }
  return output;
}

/** Motif obligatoire et borné pour tout ajustement manuel de solde. */
function normalizeAdjustmentReason(raw) {
  if (typeof raw !== 'string') {
    throw new ApiError('missing_reason', 'Motif de l’ajustement obligatoire');
  }
  const text = raw.replace(/\s+/g, ' ').trim();
  if (
    text.length < 3 ||
    text.length > 200 ||
    /[\u0000-\u001f\u007f]/.test(text)
  ) {
    throw new ApiError(
      'invalid_reason',
      'Motif invalide (3 à 200 caractères)',
    );
  }
  return text;
}

function normalizeAdjustmentKey(raw) {
  if (raw == null) return null;
  const key = String(raw).trim();
  if (!key) return null;
  if (key.length > 128) {
    throw new ApiError('invalid_idempotency_key', 'Clé d’idempotence invalide');
  }
  return key;
}

function clampLimit(value, fallback = 100, max = 500) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(number), max));
}

function toIntegerInRange(value, { min, max, code, message }) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ApiError(code, message);
  }
  return number;
}

function parseStartsAt(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError('invalid_starts_at', 'Date de début invalide');
  }
  return date;
}

/**
 * Valide les champs d'un tournoi. `requireName` distingue la création d'une
 * modification partielle : en modification, seuls les champs fournis sont
 * contrôlés et renvoyés.
 */
function validateTournamentFields(input, { requireName = true } = {}) {
  const source = input ?? {};
  const output = {};
  const provided = (key) => source[key] !== undefined;

  if (requireName || provided('name')) {
    const name = String(source.name ?? '').trim();
    if (name.length < 3 || name.length > 120) {
      throw new ApiError('invalid_name', 'Nom du tournoi invalide (3 à 120 caractères)');
    }
    output.name = name;
  }

  if (requireName || provided('game')) {
    const game = String(source.game ?? 'chess').trim();
    if (!TOURNAMENT_GAMES.has(game)) {
      throw new ApiError('invalid_game', 'Jeu du tournoi inconnu');
    }
    output.game = game;
  }

  if (requireName || provided('format')) {
    const format = String(source.format ?? 'swiss').trim();
    if (!TOURNAMENT_FORMATS.has(format)) {
      throw new ApiError('invalid_format', 'Format de tournoi inconnu');
    }
    output.format = format;
  }

  if (requireName || provided('entryFeeGnf')) {
    output.entryFeeGnf = toIntegerInRange(source.entryFeeGnf ?? 0, {
      min: 0,
      max: 100000000,
      code: 'invalid_entry_fee',
      message: 'Frais d’entrée invalides',
    });
  }

  if (requireName || provided('maxPlayers')) {
    output.maxPlayers = toIntegerInRange(source.maxPlayers ?? 32, {
      min: 2,
      max: 256,
      code: 'invalid_max_players',
      message: 'Nombre de joueurs invalide (2 à 256)',
    });
  }

  if (requireName || provided('rounds')) {
    output.rounds = toIntegerInRange(source.rounds ?? 5, {
      min: 1,
      max: 20,
      code: 'invalid_rounds',
      message: 'Nombre de rondes invalide (1 à 20)',
    });
  }

  if (requireName || provided('moveTimeMs')) {
    output.moveTimeMs = toIntegerInRange(source.moveTimeMs ?? 60000, {
      min: 5000,
      max: 3600000,
      code: 'invalid_move_time',
      message: 'Temps par coup invalide',
    });
  }

  if (requireName || provided('prizePoolGnf')) {
    output.prizePoolGnf = toIntegerInRange(source.prizePoolGnf ?? 0, {
      min: 0,
      max: 100000000,
      code: 'invalid_prize_pool',
      message: 'Cagnotte invalide',
    });
  }

  if (requireName || provided('startsAt')) {
    output.startsAt = parseStartsAt(source.startsAt);
  }

  return output;
}

/** Vérifie la signature réelle du fichier, pas seulement le type annoncé. */
function sniffDocumentMime(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.length >= 5 && buffer.toString('ascii', 0, 5) === '%PDF-') {
    return 'application/pdf';
  }
  return null;
}

function validateBirthDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) {
    throw new ApiError('invalid_birth_date', 'Date de naissance invalide (AAAA-MM-JJ)');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ApiError('invalid_birth_date', 'Date de naissance invalide');
  }
  const now = new Date();
  let age = now.getUTCFullYear() - year;
  if (
    now.getUTCMonth() < month - 1 ||
    (now.getUTCMonth() === month - 1 && now.getUTCDate() < day)
  ) {
    age -= 1;
  }
  if (age < 18) {
    throw new ApiError('kyc_underage', 'Vous devez avoir au moins 18 ans');
  }
  if (age > 120) {
    throw new ApiError('invalid_birth_date', 'Date de naissance invalide');
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/**
 * Valide et normalise un dossier KYC. Le numéro de pièce n'est jamais
 * conservé en clair : seule son empreinte SHA-256 et ses 4 derniers
 * caractères sont stockés, assez pour un contrôle et un recoupement.
 */
function validateKycInput(input = {}) {
  const fullName = String(input.fullName ?? '').trim().replace(/\s+/g, ' ');
  if (
    fullName.length < 3 ||
    fullName.length > 120 ||
    !/^[\p{L}][\p{L}\s'’.-]*$/u.test(fullName)
  ) {
    throw new ApiError('invalid_full_name', 'Nom et prénom(s) invalides');
  }

  // Numéro Mobile Money utilisé pour les dépôts et les retraits. Il est
  // saisi au KYC car un compte ouvert par e-mail n'a pas de téléphone.
  const phone = normalizePhone(input.phone);

  const dateOfBirth = validateBirthDate(input.dateOfBirth);

  const idType = String(input.idType ?? '').trim();
  if (!KYC_ID_TYPES.has(idType)) {
    throw new ApiError('invalid_id_type', 'Type de pièce d\'identité invalide');
  }

  const idNumber = String(input.idNumber ?? '').trim();
  if (idNumber.length < 4 || idNumber.length > 40 || !/^[A-Za-z0-9/ -]+$/.test(idNumber)) {
    throw new ApiError('invalid_id_number', 'Numéro de pièce invalide');
  }
  const compactIdNumber = idNumber.replace(/[\s-]/g, '').toUpperCase();

  const rawDocument = String(input.documentBase64 ?? '').replace(
    /^data:[^;]+;base64,/,
    '',
  ).replace(/\s/g, '');
  if (
    rawDocument.length < 16 ||
    rawDocument.length > Math.ceil((KYC_MAX_DOCUMENT_BYTES * 4) / 3) + 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(rawDocument)
  ) {
    throw new ApiError(
      'invalid_document',
      'Pièce justificative manquante ou trop volumineuse (4 Mo maximum)',
    );
  }
  const document = Buffer.from(rawDocument, 'base64');
  if (document.length < 100 || document.length > KYC_MAX_DOCUMENT_BYTES) {
    throw new ApiError(
      'invalid_document',
      'Pièce justificative vide ou trop volumineuse (4 Mo maximum)',
    );
  }
  const documentMimeType = sniffDocumentMime(document);
  if (
    !documentMimeType ||
    !KYC_DOCUMENT_MIME_TYPES.has(documentMimeType) ||
    (input.documentMimeType && input.documentMimeType !== documentMimeType)
  ) {
    throw new ApiError(
      'invalid_document_type',
      'Format accepté : photo JPEG, PNG, WebP ou PDF',
    );
  }

  return {
    phone,
    fullName,
    dateOfBirth,
    idType,
    idNumberHash: crypto.createHash('sha256').update(compactIdNumber).digest('hex'),
    idNumberLast4: compactIdNumber.slice(-4),
    documentMimeType,
    documentBase64: document.toString('base64'),
  };
}

// ---------------------------------------------------------------------------
// Implémentation mémoire
// ---------------------------------------------------------------------------

class MemoryStore {
  constructor({ seed = true, clock = () => Date.now(), requireKyc = false } = {}) {
    this.clock = clock;
    this.requireKyc = requireKyc;
    this.users = new Map();
    this.usersByPhone = new Map();
    this.usersByEmail = new Map();
    this.wallets = new Map();
    this.transactions = new Map();
    this.casinoBets = new Map();
    this.aviatorRounds = new Map();
    this.aviatorBets = new Map();
    this.aviatorBetKeys = new Map();
    this.aviatorRoundUsers = new Map();
    this.footballMatches = new Map();
    this.footballBets = new Map();
    this.footballBetKeys = new Map();
    this.footballComboBets = new Map();
    this.footballComboKeys = new Map();
    this.tournaments = new Map();
    this.entries = new Map();
    this.games = new Map();
    this.kycSubmissions = new Map();
    this.loginCodes = new Map();
    this.emailLoginCodes = new Map();
    this.blockedPlayers = new Map();
    this.adminAudit = [];
    this.appConfig = null;
    if (seed) this._seedTournament();
  }

  _seedTournament() {
    this.tournaments.set('chess_tournoi_1', {
      id: 'chess_tournoi_1',
      name: 'Échecs — Tournoi Pro',
      game: 'chess',
      format: 'swiss',
      entryFeeGnf: 10000,
      maxPlayers: 32,
      rounds: 5,
      moveTimeMs: 60000,
      status: 'open',
      prizePoolGnf: 0,
      startsAt: null,
      createdAt: new Date(this.clock()),
    });
  }

  _requireUser(userId) {
    const user = this.users.get(userId);
    if (!user) throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
    return user;
  }

  _getOrCreateUser(phone) {
    const existingId = this.usersByPhone.get(phone);
    if (existingId) return this.users.get(existingId);
    const user = {
      id: newId('user'),
      phone,
      email: null,
      displayName: displayNameFor(phone),
      authToken: null,
      firebaseUid: null,
      createdAt: new Date(this.clock()),
    };
    this.users.set(user.id, user);
    this.usersByPhone.set(phone, user.id);
    this.wallets.set(user.id, 0);
    return user;
  }

  _getOrCreateUserByEmail(email) {
    const existingId = this.usersByEmail.get(email);
    if (existingId) return this.users.get(existingId);
    const user = {
      id: newId('user'),
      phone: null,
      email,
      displayName: displayNameForEmail(email),
      authToken: null,
      firebaseUid: null,
      createdAt: new Date(this.clock()),
    };
    this.users.set(user.id, user);
    this.usersByEmail.set(email, user.id);
    this.wallets.set(user.id, 0);
    return user;
  }

  _findTransactionByKey(userId, key) {
    if (!key) return null;
    for (const tx of this.transactions.values()) {
      if (tx.userId === userId && tx.idempotencyKey === key) return tx;
    }
    return null;
  }

  async requestLoginCode(phoneRaw) {
    const phone = normalizePhone(phoneRaw);
    const existingId = this.usersByPhone.get(phone);
    if (existingId && this.blockedPlayers.has(existingId)) {
      throw new ApiError('account_blocked', 'Ce compte est bloqué. Contactez le support.', 403);
    }
    const last = this.loginCodes.get(phone);
    if (last && this.clock() - last.createdAt.getTime() < CODE_COOLDOWN_MS) {
      throw new ApiError(
        'too_many_requests',
        'Un code a déjà été envoyé, patientez une minute',
        429,
      );
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    this.loginCodes.set(phone, {
      codeHash: hashCode(phone, code),
      expiresAt: new Date(this.clock() + CODE_TTL_MS),
      createdAt: new Date(this.clock()),
      consumed: false,
    });
    return { phone, code };
  }

  async verifyLoginCode(phoneRaw, code) {
    const phone = normalizePhone(phoneRaw);
    const record = this.loginCodes.get(phone);
    const now = this.clock();
    if (
      !record ||
      record.consumed ||
      record.expiresAt.getTime() <= now ||
      record.codeHash !== hashCode(phone, String(code ?? '').trim())
    ) {
      throw new ApiError('invalid_code', 'Code incorrect ou expiré', 401);
    }
    record.consumed = true;
    const user = this._getOrCreateUser(phone);
    if (this.blockedPlayers.has(user.id)) {
      throw new ApiError('account_blocked', 'Ce compte est bloqué. Contactez le support.', 403);
    }
    user.authToken = crypto.randomBytes(32).toString('hex');
    return {
      userId: user.id,
      token: user.authToken,
      displayName: user.displayName,
      phone: user.phone,
      email: user.email ?? null,
      balanceGNF: this.wallets.get(user.id),
    };
  }

  async requestEmailLoginCode(emailRaw) {
    const email = normalizeEmail(emailRaw);
    const existingId = this.usersByEmail.get(email);
    if (existingId && this.blockedPlayers.has(existingId)) {
      throw new ApiError('account_blocked', 'Ce compte est bloqué. Contactez le support.', 403);
    }
    const last = this.emailLoginCodes.get(email);
    if (last && this.clock() - last.createdAt.getTime() < CODE_COOLDOWN_MS) {
      throw new ApiError(
        'too_many_requests',
        'Un code a déjà été envoyé, patientez une minute',
        429,
      );
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    this.emailLoginCodes.set(email, {
      codeHash: hashCode(email, code),
      expiresAt: new Date(this.clock() + CODE_TTL_MS),
      createdAt: new Date(this.clock()),
      consumed: false,
    });
    return { email, code };
  }

  async verifyEmailLoginCode(emailRaw, code) {
    const email = normalizeEmail(emailRaw);
    const record = this.emailLoginCodes.get(email);
    const now = this.clock();
    if (
      !record ||
      record.consumed ||
      record.expiresAt.getTime() <= now ||
      record.codeHash !== hashCode(email, String(code ?? '').trim())
    ) {
      throw new ApiError('invalid_code', 'Code incorrect ou expiré', 401);
    }
    record.consumed = true;
    const user = this._getOrCreateUserByEmail(email);
    if (this.blockedPlayers.has(user.id)) {
      throw new ApiError('account_blocked', 'Ce compte est bloqué. Contactez le support.', 403);
    }
    user.authToken = crypto.randomBytes(32).toString('hex');
    return {
      userId: user.id,
      token: user.authToken,
      displayName: user.displayName,
      email,
      phone: user.phone ?? null,
      balanceGNF: this.wallets.get(user.id),
    };
  }

  async findUserByToken(token) {
    if (!token) return null;
    for (const user of this.users.values()) {
      if (user.authToken === token) {
        const latestKyc = this._latestKyc(user.id);
        return {
          id: user.id,
          phone: user.phone ?? latestKyc?.phone ?? null,
          email: user.email ?? null,
          displayName: user.displayName,
          balanceGNF: this.wallets.get(user.id) ?? 0,
          kycStatus: latestKyc?.status ?? 'not_submitted',
          blocked: this.blockedPlayers.has(user.id),
        };
      }
    }
    return null;
  }

  /**
   * Ouvre une session après vérification d'un jeton Firebase.
   *
   * - un compte déjà relié par `firebaseUid` est retrouvé directement ;
   * - sinon, on relie le compte local qui porte la même adresse e-mail ;
   * - sinon, un nouveau compte joueur est créé.
   *
   * Relier un e-mail déjà utilisé par un autre UID Firebase est refusé : sans
   * cela, deux identités Firebase pourraient accéder au même portefeuille.
   */
  async loginWithFirebase({ uid, email, displayName }) {
    const firebaseUid = String(uid ?? '').trim();
    if (!firebaseUid) {
      throw new ApiError('invalid_firebase_token', 'Jeton Firebase invalide', 401);
    }
    const address = normalizeEmail(email);

    let user = null;
    for (const candidate of this.users.values()) {
      if (candidate.firebaseUid === firebaseUid) {
        user = candidate;
        break;
      }
    }
    if (!user) {
      const existingId = this.usersByEmail.get(address);
      if (existingId) {
        user = this.users.get(existingId);
        if (user.firebaseUid && user.firebaseUid !== firebaseUid) {
          throw new ApiError(
            'firebase_account_conflict',
            'Cette adresse e-mail est déjà reliée à un autre compte Firebase.',
            403,
          );
        }
        user.firebaseUid = firebaseUid;
      }
    }

    if (user) {
      if (this.blockedPlayers.has(user.id)) {
        throw new ApiError(
          'account_blocked',
          'Ce compte est bloqué. Contactez le support.',
          403,
        );
      }
    } else {
      user = {
        id: newId('user'),
        phone: null,
        email: address,
        displayName:
          String(displayName ?? '').trim() || displayNameForEmail(address),
        authToken: null,
        firebaseUid,
        createdAt: new Date(this.clock()),
      };
      this.users.set(user.id, user);
      this.usersByEmail.set(address, user.id);
      this.wallets.set(user.id, 0);
    }

    user.authToken = crypto.randomBytes(32).toString('hex');
    return {
      userId: user.id,
      token: user.authToken,
      displayName: user.displayName,
      email: user.email ?? address,
      phone: user.phone ?? null,
      balanceGNF: this.wallets.get(user.id) ?? 0,
    };
  }

  async getWallet(userId) {
    this._requireUser(userId);
    return this.wallets.get(userId) ?? 0;
  }

  async listTransactions(userId, { limit = 50 } = {}) {
    this._requireUser(userId);
    return [...this.transactions.values()]
      .filter((tx) => tx.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  // --- Administration ----------------------------------------------------

  _playerView(user) {
    const block = this.blockedPlayers.get(user.id);
    const kyc = this._latestKyc(user.id);
    return {
      id: user.id,
      phone: user.phone ?? kyc?.phone ?? null,
      email: user.email ?? null,
      displayName: user.displayName,
      balanceGNF: this.wallets.get(user.id) ?? 0,
      kycStatus: kyc?.status ?? 'not_submitted',
      blocked: Boolean(block),
      blockedReason: block?.reason ?? null,
      blockedAt: block?.blockedAt ?? null,
      createdAt: user.createdAt,
    };
  }

  async listPlayers({ search = null, limit = 100 } = {}) {
    const needle = String(search ?? '').trim().toLowerCase();
    return [...this.users.values()]
      .filter((user) => {
        if (!needle) return true;
        return (
          (user.phone ?? '').toLowerCase().includes(needle) ||
          (user.email ?? '').toLowerCase().includes(needle) ||
          user.displayName.toLowerCase().includes(needle) ||
          user.id.toLowerCase().includes(needle)
        );
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, clampLimit(limit))
      .map((user) => this._playerView(user));
  }

  async setPlayerBlocked(userId, { blocked, reason = null } = {}) {
    const user = this._requireUser(userId);
    if (blocked) {
      const existing = this.blockedPlayers.get(userId);
      this.blockedPlayers.set(userId, {
        reason:
          String(reason ?? existing?.reason ?? '')
            .trim()
            .slice(0, 500) || null,
        blockedAt: existing?.blockedAt ?? new Date(this.clock()),
      });
    } else {
      this.blockedPlayers.delete(userId);
    }
    return this._playerView(user);
  }

  async getPlayer(userId) {
    const user = this._requireUser(userId);
    return this._playerView(user);
  }

  /**
   * Ajustement manuel de solde par l'administration (credit ou debit motivé).
   * Écrit toujours une ligne `transactions` (kind `admin_adjustment`) pour que
   * le journal comptable reste la vérité, et accepte une clé d'idempotence
   * pour qu'un rejeu réseau ne crédite/débite jamais deux fois.
   */
  async adjustPlayerBalance({
    userId,
    direction,
    amountGNF,
    reason,
    idempotencyKey = null,
  }) {
    this._requireUser(userId);
    if (direction !== 'credit' && direction !== 'debit') {
      throw new ApiError(
        'invalid_direction',
        'Sens de l’ajustement invalide (credit ou debit)',
      );
    }
    const amount = toGnf(amountGNF);
    const note = normalizeAdjustmentReason(reason);
    const key = normalizeAdjustmentKey(idempotencyKey);

    const duplicate = this._findTransactionByKey(userId, key);
    if (duplicate) {
      return {
        transaction: duplicate,
        balanceGNF: this.wallets.get(userId) ?? 0,
        duplicated: true,
      };
    }

    const balance = this.wallets.get(userId) ?? 0;
    if (direction === 'debit' && balance < amount) {
      throw new ApiError('insufficient_funds', 'Solde insuffisant pour ce débit');
    }
    const signed = direction === 'credit' ? amount : -amount;
    const balanceAfter = balance + signed;
    this.wallets.set(userId, balanceAfter);
    const now = new Date(this.clock());
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'admin_adjustment',
      amountGNF: signed,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: note,
      idempotencyKey: key,
      createdAt: now,
      settledAt: now,
    };
    this.transactions.set(transaction.id, transaction);
    return { transaction, balanceGNF: balanceAfter, duplicated: false };
  }

  async revokePlayerSessions(userId) {
    const user = this._requireUser(userId);
    const revoked = Boolean(user.authToken);
    user.authToken = null;
    return { revoked };
  }

  async getPlayerDetail(userId, { limit = 25 } = {}) {
    const user = this._requireUser(userId);
    const player = this._playerView(user);
    const kycSubmissions = [...this.kycSubmissions.values()]
      .filter((submission) => submission.userId === userId)
      .sort((a, b) => b.submittedAt - a.submittedAt)
      .slice(0, 10)
      .map((submission) => ({
        ...submission,
        phone: submission.phone ?? user.phone ?? null,
        email: user.email ?? null,
        displayName: user.displayName,
      }));
    const transactions = await this.listAllTransactions({ userId, limit });
    const footballBets = await this.listFootballBetsByUser(userId, { limit });
    const allBets = [
      ...this.footballBets.values(),
      ...this.footballComboBets.values(),
    ].filter((bet) => bet.userId === userId);
    const footballStats = {
      totalBets: allBets.length,
      pendingBets: allBets.filter((bet) => bet.status === 'pending').length,
      wonBets: allBets.filter((bet) => bet.status === 'won').length,
      lostBets: allBets.filter((bet) => bet.status === 'lost').length,
      refundedBets: allBets.filter((bet) => bet.status === 'refunded').length,
      stakesGNF: allBets.reduce((sum, bet) => sum + bet.stakeGNF, 0),
      payoutsGNF: allBets.reduce((sum, bet) => sum + (bet.payoutGNF ?? 0), 0),
      netGNF: allBets.reduce((sum, bet) => sum + (bet.netGNF ?? 0), 0),
    };
    const games = await this.listPlayerGames(userId, { limit: 15 });
    return {
      player,
      kyc: kycSubmissions[0] ?? null,
      kycSubmissions,
      transactions,
      footballBets,
      footballStats,
      games,
    };
  }

  async listAllTransactions({ status = null, kind = null, userId = null, limit = 100 } = {}) {
    return [...this.transactions.values()]
      .filter(
        (tx) =>
          (!status || tx.status === status) &&
          (!kind || tx.kind === kind) &&
          (!userId || tx.userId === userId),
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, clampLimit(limit))
      .map((tx) => {
        const user = this.users.get(tx.userId);
        return {
          ...tx,
          phone: user?.phone ?? null,
          displayName: user?.displayName ?? null,
        };
      });
  }

  async getTransaction(transactionId) {
    const transaction = this.transactions.get(transactionId);
    if (!transaction) {
      throw new ApiError('transaction_not_found', 'Opération inconnue', 404);
    }
    return transaction;
  }

  async getAdminStats() {
    let totalDepositsGNF = 0;
    let totalWithdrawalsGNF = 0;
    let entryFeesGNF = 0;
    let prizesPaidGNF = 0;
    let pendingTransactions = 0;
    let pendingWithdrawals = 0;
    let pendingDeposits = 0;
    let pendingWithdrawalsGNF = 0;
    let pendingDepositsGNF = 0;
    const operators = new Map();

    for (const tx of this.transactions.values()) {
      if (tx.status === 'pending') {
        pendingTransactions += 1;
        if (tx.kind === 'withdrawal') {
          pendingWithdrawals += 1;
          pendingWithdrawalsGNF += Math.abs(tx.amountGNF);
        }
        if (tx.kind === 'deposit') {
          pendingDeposits += 1;
          pendingDepositsGNF += tx.amountGNF;
        }
      }
      if (tx.status !== 'completed') continue;
      if (tx.kind === 'deposit') {
        totalDepositsGNF += tx.amountGNF;
        const key = tx.operator ?? 'Inconnu';
        const current = operators.get(key) ?? {
          operator: key,
          depositsGNF: 0,
          count: 0,
        };
        current.depositsGNF += tx.amountGNF;
        current.count += 1;
        operators.set(key, current);
      } else if (tx.kind === 'withdrawal') {
        totalWithdrawalsGNF += Math.abs(tx.amountGNF);
      } else if (tx.kind === 'entry_fee') {
        entryFeesGNF += Math.abs(tx.amountGNF);
      } else if (tx.kind === 'tournament_prize') {
        prizesPaidGNF += tx.amountGNF;
      }
    }

    let casinoStakesGNF = 0;
    let casinoPayoutsGNF = 0;
    for (const bet of this.casinoBets.values()) {
      casinoStakesGNF += bet.stakeGNF;
      casinoPayoutsGNF += bet.payoutGNF;
    }
    for (const bet of this.aviatorBets.values()) {
      // Les manches remboursées après un redémarrage ne sont ni une mise ni
      // un gain : elles ne doivent pas gonfler le chiffre d'affaires.
      if (bet.status === 'refunded') continue;
      casinoStakesGNF += bet.stakeGNF;
      casinoPayoutsGNF += bet.payoutGNF;
    }

    const casinoRevenueGNF = casinoStakesGNF - casinoPayoutsGNF;
    const tournaments = [...this.tournaments.values()];
    return {
      players: this.users.size,
      activeTournaments: tournaments.filter(
        (tournament) => tournament.status === 'open' || tournament.status === 'running',
      ).length,
      totalTournaments: tournaments.length,
      pendingKyc: [...this.kycSubmissions.values()].filter(
        (submission) => submission.status === 'pending',
      ).length,
      pendingTransactions,
      pendingWithdrawals,
      pendingDeposits,
      pendingWithdrawalsGNF,
      pendingDepositsGNF,
      totalDepositsGNF,
      totalWithdrawalsGNF,
      casinoStakesGNF,
      casinoPayoutsGNF,
      casinoRevenueGNF,
      entryFeesGNF,
      prizesPaidGNF,
      totalVolumeGNF: casinoStakesGNF + entryFeesGNF,
      commissionGNF: casinoRevenueGNF + entryFeesGNF - prizesPaidGNF,
      operators: [...operators.values()].sort(
        (a, b) => b.depositsGNF - a.depositsGNF,
      ),
    };
  }

  // --- Configuration globale de l'application joueur ----------------------

  async getAppConfig() {
    const stored = this.appConfig;
    if (!stored) {
      return { ...defaultAppConfig(), updatedAt: null, updatedBy: null };
    }
    return {
      ...defaultAppConfig(),
      ...stored,
      games: { ...defaultAppGames(), ...(stored.games ?? {}) },
    };
  }

  async updateAppConfig(input, { updatedBy = null } = {}) {
    const current = await this.getAppConfig();
    const next = resolveAppConfig(input, current);
    const actor = updatedBy ? String(updatedBy).slice(0, 80) : null;
    this.appConfig = {
      ...next,
      games: { ...next.games },
      updatedAt: new Date(this.clock()),
      updatedBy: actor,
    };
    return {
      ...this.appConfig,
      games: { ...this.appConfig.games },
    };
  }

  // --- Journal d'audit ----------------------------------------------------

  async recordAdminAudit({
    actor,
    action,
    targetType = null,
    targetId = null,
    method,
    path,
    statusCode,
    details = null,
    ip = null,
    userAgent = null,
  }) {
    const entry = {
      id: newId('audit'),
      actor: String(actor ?? 'admin').trim().slice(0, 80) || 'admin',
      action: String(action ?? '').trim().slice(0, 80),
      targetType: targetType ? String(targetType).slice(0, 40) : null,
      targetId: targetId ? String(targetId).slice(0, 120) : null,
      method: String(method ?? 'GET').toUpperCase().slice(0, 10),
      path: String(path ?? '').slice(0, 300),
      statusCode: Number.isInteger(Number(statusCode)) ? Number(statusCode) : 0,
      details: details ?? null,
      ip: ip ? String(ip).slice(0, 80) : null,
      userAgent: userAgent ? String(userAgent).slice(0, 300) : null,
      createdAt: new Date(this.clock()),
    };
    this.adminAudit.unshift(entry);
    if (this.adminAudit.length > ADMIN_AUDIT_MAX_MEMORY) {
      this.adminAudit.length = ADMIN_AUDIT_MAX_MEMORY;
    }
    return entry;
  }

  async listAdminAudit({
    action = null,
    targetType = null,
    targetId = null,
    limit = 100,
    before = null,
  } = {}) {
    const beforeTime = before ? new Date(before).getTime() : null;
    const hasBefore = beforeTime !== null && !Number.isNaN(beforeTime);
    return this.adminAudit
      .filter((entry) => {
        if (action && entry.action !== action) return false;
        if (targetType && entry.targetType !== targetType) return false;
        if (targetId && entry.targetId !== targetId) return false;
        if (hasBefore && entry.createdAt.getTime() >= beforeTime) return false;
        return true;
      })
      .slice(0, clampLimit(limit, 100, ADMIN_AUDIT_MAX_LIMIT));
  }

  /**
   * Enregistre un pari de casino de façon atomique : débit de la mise, crédit
   * du gain et journal comptable en une seule opération. La clé d'idempotence
   * empêche qu'un retry réseau débite deux fois.
   */
  async placeCasinoBet({
    userId,
    amountGNF,
    payoutGNF,
    game,
    details,
    idempotencyKey,
  }) {
    const stakeGNF = toGnf(amountGNF);
    const payout = Number(payoutGNF);
    if (!Number.isSafeInteger(payout) || payout < 0) {
      throw new ApiError('invalid_payout', 'Gain invalide');
    }
    const key = normalizeIdempotencyKey(idempotencyKey);
    const gameCode = String(game ?? '').trim();
    if (!gameCode) throw new ApiError('invalid_game', 'Jeu inconnu');
    this._requireUser(userId);

    const existing = this.casinoBets.get(`${userId}:${key}`);
    if (existing) {
      return {
        bet: existing,
        transaction: this.transactions.get(existing.transactionId),
        balanceGNF: existing.balanceAfterGNF,
        duplicated: true,
      };
    }

    const balance = this.wallets.get(userId) ?? 0;
    if (balance < stakeGNF) {
      throw new ApiError('insufficient_funds', 'Solde insuffisant');
    }

    const netGNF = payout - stakeGNF;
    const balanceAfterGNF = balance + netGNF;
    this.wallets.set(userId, balanceAfterGNF);

    const now = new Date(this.clock());
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'casino_bet',
      amountGNF: netGNF,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: gameCode,
      idempotencyKey: key,
      createdAt: now,
      settledAt: now,
    };
    this.transactions.set(transaction.id, transaction);

    const bet = {
      id: newId('bet'),
      userId,
      game: gameCode,
      stakeGNF,
      payoutGNF: payout,
      netGNF,
      balanceAfterGNF,
      details: JSON.parse(JSON.stringify(details ?? {})),
      transactionId: transaction.id,
      idempotencyKey: key,
      createdAt: now,
    };
    this.casinoBets.set(`${userId}:${key}`, bet);
    return { bet, transaction, balanceGNF: balanceAfterGNF, duplicated: false };
  }

  // --- Aviator ----------------------------------------------------------

  _findAviatorBetByKey(userId, key) {
    const betId = this.aviatorBetKeys.get(`${userId}:${key}`);
    return betId ? this.aviatorBets.get(betId) ?? null : null;
  }

  async createAviatorRound(round) {
    const record = {
      id: round.id,
      seed: round.seed,
      seedHash: round.seedHash,
      crashCents: Number(round.crashCents),
      status: 'waiting',
      waitingStartedAt: new Date(round.waitingStartedAt ?? this.clock()),
      flightStartedAt: null,
      crashedAt: null,
      createdAt: new Date(this.clock()),
    };
    this.aviatorRounds.set(record.id, record);
    return record;
  }

  async recordAviatorFlight(roundId, at) {
    const round = this.aviatorRounds.get(roundId);
    if (!round) return null;
    round.status = 'flying';
    round.flightStartedAt = at instanceof Date ? at : new Date(at);
    return round;
  }

  async recordAviatorCrash(roundId, { crashCents, crashedAt } = {}) {
    const round = this.aviatorRounds.get(roundId);
    if (!round) return null;
    round.status = 'crashed';
    if (Number.isInteger(crashCents)) round.crashCents = crashCents;
    round.crashedAt =
      crashedAt instanceof Date ? crashedAt : new Date(crashedAt ?? this.clock());
    return round;
  }

  async closeStaleAviatorRounds() {
    let closed = 0;
    for (const round of this.aviatorRounds.values()) {
      if (round.status === 'waiting' || round.status === 'flying') {
        round.status = 'interrupted';
        closed += 1;
      }
    }
    return closed;
  }

  async recentAviatorRounds(limit = 20) {
    return [...this.aviatorRounds.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, clampLimit(limit, 20, 100))
      .map((round) => ({ ...round }));
  }

  async findAviatorBetByKey(userId, idempotencyKey) {
    const key =
      typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!key) return null;
    return this._findAviatorBetByKey(userId, key);
  }

  async placeAviatorBet({
    userId,
    roundId,
    betId,
    amountGNF,
    autoCashoutCents = null,
    idempotencyKey,
  }) {
    this._requireUser(userId);
    const key = normalizeIdempotencyKey(idempotencyKey);
    const existing = this._findAviatorBetByKey(userId, key);
    if (existing) {
      return {
        bet: existing,
        balanceGNF: existing.balanceAfterGNF,
        duplicated: true,
      };
    }
    const roundKey = `${roundId}:${userId}`;
    if (this.aviatorRoundUsers.has(roundKey)) {
      throw new ApiError(
        'bet_exists',
        'Un seul pari par manche. Attendez la prochaine.',
        409,
      );
    }
    const stakeGNF = Number(amountGNF);
    if (
      !Number.isInteger(stakeGNF) ||
      stakeGNF < 100 ||
      stakeGNF > 500000
    ) {
      throw new ApiError('invalid_bet', 'Mise invalide : 100 à 500 000 GNF');
    }
    const auto =
      autoCashoutCents == null ? null : Math.round(Number(autoCashoutCents));
    if (
      auto != null &&
      (!Number.isInteger(auto) || auto < 101 || auto > 1000000)
    ) {
      throw new ApiError('invalid_auto_cashout', 'Encaissement automatique invalide');
    }
    const balance = this.wallets.get(userId) ?? 0;
    if (balance < stakeGNF) {
      throw new ApiError('insufficient_funds', 'Solde insuffisant');
    }
    const balanceAfterGNF = balance - stakeGNF;
    this.wallets.set(userId, balanceAfterGNF);

    const now = new Date(this.clock());
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'casino_bet',
      amountGNF: -stakeGNF,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: 'aviator',
      idempotencyKey: key,
      createdAt: now,
      settledAt: now,
    };
    this.transactions.set(transaction.id, transaction);

    const bet = {
      id: betId ?? newId('avbet'),
      roundId,
      userId,
      stakeGNF,
      autoCashoutCents: auto,
      status: 'pending',
      cashoutCents: null,
      payoutGNF: 0,
      netGNF: -stakeGNF,
      balanceAfterGNF,
      transactionId: transaction.id,
      payoutTransactionId: null,
      idempotencyKey: key,
      createdAt: now,
      settledAt: null,
    };
    this.aviatorBets.set(bet.id, bet);
    this.aviatorBetKeys.set(`${userId}:${key}`, bet.id);
    this.aviatorRoundUsers.set(roundKey, bet.id);
    return { bet, transaction, balanceGNF: balanceAfterGNF, duplicated: false };
  }

  async settleAviatorBet({ betId, cashoutCents, payoutGNF }) {
    const bet = this.aviatorBets.get(betId);
    if (!bet) throw new ApiError('bet_not_found', 'Pari introuvable', 404);
    if (bet.status === 'won') {
      return {
        bet,
        transaction: bet.payoutTransactionId
          ? this.transactions.get(bet.payoutTransactionId) ?? null
          : null,
        balanceGNF: bet.balanceAfterGNF,
        duplicated: true,
      };
    }
    if (bet.status !== 'pending' && bet.status !== 'settling') {
      throw new ApiError('bet_closed', 'Ce pari est déjà réglé', 409);
    }
    const payout = Number(payoutGNF);
    if (!Number.isSafeInteger(payout) || payout < 0) {
      throw new ApiError('invalid_payout', 'Gain invalide');
    }
    const cents = Number(cashoutCents);
    if (!Number.isInteger(cents) || cents < 100) {
      throw new ApiError('invalid_payout', 'Multiplicateur invalide');
    }
    const balance = this.wallets.get(bet.userId) ?? 0;
    const balanceAfterGNF = balance + payout;
    this.wallets.set(bet.userId, balanceAfterGNF);

    const now = new Date(this.clock());
    const transaction = {
      id: newId('tx'),
      userId: bet.userId,
      kind: 'casino_bet',
      amountGNF: payout,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: 'aviator',
      idempotencyKey: `${betId}:cashout`,
      createdAt: now,
      settledAt: now,
    };
    this.transactions.set(transaction.id, transaction);

    bet.status = 'won';
    bet.cashoutCents = cents;
    bet.payoutGNF = payout;
    bet.netGNF = payout - bet.stakeGNF;
    bet.balanceAfterGNF = balanceAfterGNF;
    bet.payoutTransactionId = transaction.id;
    bet.settledAt = now;
    return { bet, transaction, balanceGNF: balanceAfterGNF, duplicated: false };
  }

  async loseAviatorBets(roundId) {
    let lost = 0;
    const now = new Date(this.clock());
    for (const bet of this.aviatorBets.values()) {
      if (bet.roundId !== roundId || bet.status !== 'pending') continue;
      bet.status = 'lost';
      bet.settledAt = now;
      lost += 1;
    }
    return lost;
  }

  async refundPendingAviatorBets() {
    let refunded = 0;
    const now = new Date(this.clock());
    for (const bet of this.aviatorBets.values()) {
      if (bet.status !== 'pending') continue;
      const balance = this.wallets.get(bet.userId) ?? 0;
      const balanceAfterGNF = balance + bet.stakeGNF;
      this.wallets.set(bet.userId, balanceAfterGNF);
      const transaction = {
        id: newId('tx'),
        userId: bet.userId,
        kind: 'casino_bet',
        amountGNF: bet.stakeGNF,
        status: 'completed',
        operator: null,
        phoneNumber: null,
        reference: 'aviator',
        idempotencyKey: `${bet.id}:refund`,
        createdAt: now,
        settledAt: now,
      };
      this.transactions.set(transaction.id, transaction);
      bet.status = 'refunded';
      bet.payoutGNF = bet.stakeGNF;
      bet.netGNF = 0;
      bet.balanceAfterGNF = balanceAfterGNF;
      bet.payoutTransactionId = transaction.id;
      bet.settledAt = now;
      refunded += 1;
    }
    return refunded;
  }

  async createDeposit({ userId, amountGNF, operator, phoneNumber, idempotencyKey }) {
    const amount = toGnf(amountGNF);
    this._requireUser(userId);
    const duplicate = this._findTransactionByKey(userId, idempotencyKey);
    if (duplicate) {
      return { transaction: duplicate, balanceGNF: this.wallets.get(userId), duplicated: true };
    }
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'deposit',
      amountGNF: amount,
      status: 'pending',
      operator: operator ?? null,
      phoneNumber: phoneNumber ?? null,
      reference: null,
      idempotencyKey: idempotencyKey ?? null,
      createdAt: new Date(this.clock()),
      settledAt: null,
    };
    this.transactions.set(transaction.id, transaction);
    return { transaction, balanceGNF: this.wallets.get(userId), duplicated: false };
  }

  /**
   * Enregistre l'identifiant de la transaction Mobile Money d'un dépôt.
   *
   * Un même identifiant ne peut pas servir à deux dépôts : c'est la première
   * protection contre la réutilisation d'un paiement déjà crédité. Une
   * référence déjà enregistrée ne peut plus être remplacée par le joueur.
   */
  async attachDepositReference({ userId, depositId, reference }) {
    const normalized = normalizePaymentReference(reference);
    if (!normalized) {
      throw new ApiError(
        'invalid_reference',
        'Identifiant de transaction Mobile Money invalide',
      );
    }
    const transaction = this.transactions.get(depositId);
    if (!transaction || transaction.userId !== userId) {
      throw new ApiError('deposit_not_found', 'Dépôt inconnu', 404);
    }
    if (transaction.kind !== 'deposit') {
      throw new ApiError('invalid_kind', 'Cette opération n’est pas un dépôt');
    }
    if (transaction.status !== 'pending') {
      throw new ApiError('invalid_state', 'Ce dépôt a déjà été traité', 409);
    }
    if (transaction.reference) {
      if (transaction.reference === normalized) return transaction;
      throw new ApiError(
        'reference_locked',
        'Une référence est déjà enregistrée pour ce dépôt',
        409,
      );
    }
    const reused = [...this.transactions.values()].some(
      (tx) =>
        tx.id !== depositId &&
        tx.kind === 'deposit' &&
        tx.reference === normalized,
    );
    if (reused) {
      throw new ApiError(
        'duplicate_reference',
        'Cet identifiant de transaction est déjà utilisé',
        409,
      );
    }
    transaction.reference = normalized;
    return transaction;
  }

  async createWithdrawal({ userId, amountGNF, phoneNumber, idempotencyKey }) {
    const amount = toGnf(amountGNF);
    this._requireUser(userId);
    const duplicate = this._findTransactionByKey(userId, idempotencyKey);
    if (duplicate) {
      return { transaction: duplicate, balanceGNF: this.wallets.get(userId), duplicated: true };
    }
    if (this.requireKyc && this._latestKyc(userId)?.status !== 'verified') {
      throw new ApiError(
        'kyc_required',
        'Vérifiez votre identité (KYC) avant de demander un retrait',
        403,
      );
    }
    const balance = this.wallets.get(userId) ?? 0;
    if (balance < amount) {
      throw new ApiError('insufficient_funds', 'Solde insuffisant');
    }
    // Les fonds sont retenus immédiatement : ils ne peuvent pas être joués
    // pendant que le retrait est en attente de validation.
    this.wallets.set(userId, balance - amount);
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'withdrawal',
      amountGNF: -amount,
      status: 'pending',
      operator: null,
      phoneNumber: phoneNumber ?? null,
      reference: null,
      idempotencyKey: idempotencyKey ?? null,
      createdAt: new Date(this.clock()),
      settledAt: null,
    };
    this.transactions.set(transaction.id, transaction);
    return { transaction, balanceGNF: this.wallets.get(userId), duplicated: false };
  }

  async confirmTransaction(transactionId) {
    const transaction = this.transactions.get(transactionId);
    if (!transaction) throw new ApiError('transaction_not_found', 'Opération inconnue', 404);
    if (transaction.status !== 'pending') {
      throw new ApiError('invalid_state', 'Opération déjà traitée', 409);
    }
    if (transaction.amountGNF > 0) {
      this.wallets.set(transaction.userId, (this.wallets.get(transaction.userId) ?? 0) + transaction.amountGNF);
    }
    transaction.status = 'completed';
    transaction.settledAt = new Date(this.clock());
    return { transaction, balanceGNF: this.wallets.get(transaction.userId) };
  }

  async cancelTransaction(transactionId) {
    const transaction = this.transactions.get(transactionId);
    if (!transaction) throw new ApiError('transaction_not_found', 'Opération inconnue', 404);
    if (transaction.status !== 'pending') {
      throw new ApiError('invalid_state', 'Opération déjà traitée', 409);
    }
    // Un retrait annulé rend les fonds retenus.
    if (transaction.amountGNF < 0) {
      this.wallets.set(transaction.userId, (this.wallets.get(transaction.userId) ?? 0) - transaction.amountGNF);
    }
    transaction.status = 'cancelled';
    transaction.settledAt = new Date(this.clock());
    return { transaction, balanceGNF: this.wallets.get(transaction.userId) };
  }

  // --- KYC ---------------------------------------------------------------

  _latestKyc(userId) {
    let latest = null;
    for (const submission of this.kycSubmissions.values()) {
      if (submission.userId !== userId) continue;
      if (!latest || submission.submittedAt >= latest.submittedAt) {
        latest = submission;
      }
    }
    return latest;
  }

  async getKycStatus(userId) {
    this._requireUser(userId);
    return this._latestKyc(userId)?.status ?? 'not_submitted';
  }

  async getKycSubmission(userId) {
    this._requireUser(userId);
    return this._latestKyc(userId);
  }

  async submitKyc({ userId, ...input }) {
    this._requireUser(userId);
    const current = this._latestKyc(userId);
    if (current?.status === 'pending') {
      throw new ApiError(
        'kyc_pending',
        'Votre dossier est déjà en cours de vérification',
        409,
      );
    }
    if (current?.status === 'verified') {
      throw new ApiError(
        'kyc_already_verified',
        'Votre identité est déjà vérifiée',
        409,
      );
    }
    const validated = validateKycInput(input);
    const submission = {
      id: newId('kyc'),
      userId,
      ...validated,
      status: 'pending',
      rejectionReason: null,
      submittedAt: new Date(this.clock()),
      reviewedAt: null,
    };
    this.kycSubmissions.set(submission.id, submission);
    return submission;
  }

  async listKycSubmissions({ status = null, limit = 100 } = {}) {
    return [...this.kycSubmissions.values()]
      .filter((submission) => !status || submission.status === status)
      .sort((a, b) => a.submittedAt - b.submittedAt)
      .slice(0, Math.max(1, Math.min(Number(limit) || 100, 200)))
      .map((submission) => {
        const user = this.users.get(submission.userId);
        return {
          ...submission,
          phone: submission.phone ?? user?.phone ?? null,
          email: user?.email ?? null,
          displayName: user?.displayName ?? null,
        };
      });
  }

  async getKycDocument(submissionId) {
    const submission = this.kycSubmissions.get(submissionId);
    if (!submission) {
      throw new ApiError('kyc_not_found', 'Dossier KYC inconnu', 404);
    }
    return {
      mimeType: submission.documentMimeType,
      data: Buffer.from(submission.documentBase64, 'base64'),
    };
  }

  async reviewKyc(submissionId, { decision, reason = null } = {}) {
    if (decision !== 'verified' && decision !== 'rejected') {
      throw new ApiError('invalid_decision', 'Décision invalide');
    }
    const submission = this.kycSubmissions.get(submissionId);
    if (!submission) {
      throw new ApiError('kyc_not_found', 'Dossier KYC inconnu', 404);
    }
    if (submission.status !== 'pending') {
      throw new ApiError('kyc_already_reviewed', 'Dossier déjà traité', 409);
    }
    if (decision === 'rejected' && !String(reason ?? '').trim()) {
      throw new ApiError('missing_reason', 'Motif de refus obligatoire');
    }
    submission.status = decision;
    submission.rejectionReason =
      decision === 'rejected' ? String(reason).trim().slice(0, 500) : null;
    submission.reviewedAt = new Date(this.clock());
    return submission;
  }

  // --- Classement et statistiques ---------------------------------------

  _playerStatsFor(userId) {
    const user = this.users.get(userId);
    let wins = 0;
    let draws = 0;
    let losses = 0;
    let games = 0;
    for (const game of this.games.values()) {
      if (!game.finishedAt) continue;
      if (game.whiteUserId !== userId && game.blackUserId !== userId) continue;
      games += 1;
      if (game.resultStatus === 'draw') {
        draws += 1;
        continue;
      }
      const side = game.whiteUserId === userId ? 'white' : 'black';
      if (game.winner === side) wins += 1;
      else losses += 1;
    }
    return {
      userId,
      displayName: user?.displayName ?? 'Joueur',
      games,
      wins,
      draws,
      losses,
      points: wins * 3 + draws,
    };
  }

  async getPlayerStats(userId) {
    this._requireUser(userId);
    return this._playerStatsFor(userId);
  }

  async listLeaderboard({ limit = 20 } = {}) {
    const rows = [...this.users.keys()]
      .map((userId) => this._playerStatsFor(userId))
      .filter((row) => row.games > 0)
      .sort(
        (a, b) =>
          b.points - a.points ||
          b.wins - a.wins ||
          a.games - b.games ||
          a.displayName.localeCompare(b.displayName),
      )
      .slice(0, Math.max(1, Math.min(Number(limit) || 20, 200)))
      .map((row, index) => ({ ...row, rank: index + 1 }));
    return rows;
  }

  async listTournaments() {
    return [...this.tournaments.values()]
      .map((t) => ({ ...t, players: this._countEntries(t.id) }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Archive une partie terminée. L'écriture est un `upsert` : rejouer la même
   * archive ne crée pas de doublon.
   */
  async recordGame(state) {
    const game = {
      id: state.gameId,
      game: state.gameType ?? 'chess',
      whiteUserId: state.players?.white ?? null,
      blackUserId: state.players?.black ?? null,
      resultStatus: state.result?.status ?? 'playing',
      resultReason: state.result?.reason ?? 'none',
      winner: state.result?.winner ?? null,
      moveCount: state.result?.moveCount ?? state.moveCount ?? 0,
      startedAt: state.startedAt ?? null,
      finishedAt: state.finishedAt ?? null,
      state,
      createdAt: state.createdAt ?? this.clock(),
    };
    this.games.set(game.id, game);
    return game;
  }

  /** Supprime une partie jamais jouée (en attente annulée ou expirée). */
  async deleteGame(gameId) {
    return this.games.delete(String(gameId));
  }

  async listGames(userId, { limit = 20 } = {}) {
    return [...this.games.values()]
      .filter(
        (game) =>
          game.finishedAt &&
          (game.whiteUserId === userId || game.blackUserId === userId),
      )
      .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
      .slice(0, limit)
      .map((game) => ({
        ...game,
        whiteName: this.users.get(game.whiteUserId)?.displayName ?? null,
        blackName: this.users.get(game.blackUserId)?.displayName ?? null,
      }));
  }

  /**
   * Toutes les parties d'un joueur (terminées, en cours ou en attente), de la
   * plus récente à la plus ancienne, pour la fiche joueur administrateur.
   */
  async listPlayerGames(userId, { limit = 20 } = {}) {
    return [...this.games.values()]
      .filter(
        (game) => game.whiteUserId === userId || game.blackUserId === userId,
      )
      .sort(
        (a, b) =>
          (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt) ||
          b.createdAt - a.createdAt,
      )
      .slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)))
      .map((game) => ({
        ...game,
        whiteName: this.users.get(game.whiteUserId)?.displayName ?? null,
        blackName: this.users.get(game.blackUserId)?.displayName ?? null,
      }));
  }

  /**
   * Parties encore actives (non terminées). Au démarrage, elles sont
   * rechargées dans le gestionnaire de jeu pour survivre à un redémarrage.
   */
  async listActiveGames() {
    return [...this.games.values()]
      .filter((game) => !game.finishedAt)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async getGame(gameId) {
    const game = this.games.get(gameId);
    if (!game) throw new ApiError('game_not_found', 'Partie inconnue', 404);
    return game;
  }

  _countEntries(tournamentId) {
    let count = 0;
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${tournamentId}|`)) count += 1;
    }
    return count;
  }

  async getTournament(tournamentId) {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    return { ...tournament, players: this._countEntries(tournamentId) };
  }

  async joinTournament({ userId, tournamentId, idempotencyKey }) {
    this._requireUser(userId);
    const duplicate = this._findTransactionByKey(userId, idempotencyKey);
    if (duplicate) {
      return {
        tournament: await this.getTournament(tournamentId),
        transaction: duplicate,
        balanceGNF: this.wallets.get(userId),
        duplicated: true,
      };
    }
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    if (tournament.status !== 'open') {
      throw new ApiError('tournament_closed', 'Les inscriptions sont fermées', 409);
    }
    const entryKey = `${tournamentId}|${userId}`;
    if (this.entries.has(entryKey)) {
      throw new ApiError('already_joined', 'Vous êtes déjà inscrit à ce tournoi', 409);
    }
    if (this._countEntries(tournamentId) >= tournament.maxPlayers) {
      throw new ApiError('tournament_full', 'Le tournoi est complet', 409);
    }
    const balance = this.wallets.get(userId) ?? 0;
    if (balance < tournament.entryFeeGnf) {
      throw new ApiError(
        'insufficient_funds',
        `Solde insuffisant (${tournament.entryFeeGnf} GNF requis)`,
      );
    }

    this.wallets.set(userId, balance - tournament.entryFeeGnf);
    tournament.prizePoolGnf += tournament.entryFeeGnf;
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'entry_fee',
      amountGNF: -tournament.entryFeeGnf,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: tournamentId,
      idempotencyKey: idempotencyKey ?? null,
      createdAt: new Date(this.clock()),
      settledAt: new Date(this.clock()),
    };
    this.transactions.set(transaction.id, transaction);
    this.entries.set(entryKey, {
      id: newId('entry'),
      tournamentId,
      userId,
      paidTransactionId: transaction.id,
      createdAt: new Date(this.clock()),
    });

    return {
      tournament: await this.getTournament(tournamentId),
      transaction,
      balanceGNF: this.wallets.get(userId),
      duplicated: false,
    };
  }

  // --- Administration des tournois ---------------------------------------

  async createTournament(input) {
    const fields = validateTournamentFields(input, { requireName: true });
    const tournament = {
      id: newId('tournament'),
      name: fields.name,
      game: fields.game,
      format: fields.format,
      entryFeeGnf: fields.entryFeeGnf,
      maxPlayers: fields.maxPlayers,
      rounds: fields.rounds,
      moveTimeMs: fields.moveTimeMs,
      status: 'open',
      prizePoolGnf: fields.prizePoolGnf,
      startsAt: fields.startsAt,
      createdAt: new Date(this.clock()),
    };
    this.tournaments.set(tournament.id, tournament);
    return this.getTournament(tournament.id);
  }

  async updateTournament(tournamentId, input) {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    const fields = validateTournamentFields(input, { requireName: false });
    const players = this._countEntries(tournamentId);

    if (input?.status !== undefined) {
      const status = String(input.status);
      if (!TOURNAMENT_EDITABLE_STATUSES.has(status)) {
        throw new ApiError(
          'invalid_status',
          'Utilisez la clôture ou l’annulation pour terminer un tournoi',
        );
      }
      fields.status = status;
    }

    if (Object.keys(fields).length === 0) {
      throw new ApiError('no_changes', 'Aucune modification fournie');
    }
    if (
      players > 0 &&
      ((fields.entryFeeGnf !== undefined && fields.entryFeeGnf !== tournament.entryFeeGnf) ||
        (fields.maxPlayers !== undefined && fields.maxPlayers < players))
    ) {
      throw new ApiError(
        'tournament_started',
        'Les inscriptions ont commencé : frais et capacité ne sont plus modifiables',
        409,
      );
    }

    Object.assign(tournament, fields);
    return this.getTournament(tournamentId);
  }

  async listTournamentEntries(tournamentId) {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    const rows = [];
    for (const entry of this.entries.values()) {
      if (entry.tournamentId !== tournamentId) continue;
      const user = this.users.get(entry.userId);
      rows.push({
        userId: entry.userId,
        displayName: user?.displayName ?? 'Joueur',
        phone: user?.phone ?? null,
        balanceGNF: this.wallets.get(entry.userId) ?? 0,
        kycStatus: this._latestKyc(entry.userId)?.status ?? 'not_submitted',
        paidTransactionId: entry.paidTransactionId,
        joinedAt: entry.createdAt,
      });
    }
    return rows.sort((a, b) => a.joinedAt - b.joinedAt);
  }

  async settleTournament(tournamentId, { winners } = {}) {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    if (tournament.status === 'finished') {
      throw new ApiError('tournament_finished', 'Tournoi déjà clôturé', 409);
    }
    if (tournament.status === 'cancelled') {
      throw new ApiError('tournament_cancelled', 'Tournoi annulé', 409);
    }
    if (!Array.isArray(winners) || winners.length === 0) {
      throw new ApiError('invalid_winners', 'Indiquez au moins un gagnant');
    }

    const seen = new Set();
    let totalPaidGNF = 0;
    for (const winner of winners) {
      const userId = String(winner?.userId ?? '');
      const amountGNF = Number(winner?.amountGNF);
      if (!userId || seen.has(userId)) {
        throw new ApiError('invalid_winners', 'Gagnant en double ou identifiant manquant');
      }
      if (!Number.isSafeInteger(amountGNF) || amountGNF <= 0) {
        throw new ApiError('invalid_prize', 'Montant du prix invalide');
      }
      if (!this.entries.has(`${tournamentId}|${userId}`)) {
        throw new ApiError(
          'player_not_registered',
          'Un gagnant ne participe pas à ce tournoi',
        );
      }
      seen.add(userId);
      totalPaidGNF += amountGNF;
    }
    if (totalPaidGNF > tournament.prizePoolGnf) {
      throw new ApiError(
        'prize_exceeds_pool',
        `La cagnotte disponible est de ${tournament.prizePoolGnf} GNF`,
      );
    }

    const payouts = [];
    const now = new Date(this.clock());
    for (const winner of winners) {
      const userId = String(winner.userId);
      const amountGNF = Number(winner.amountGNF);
      const transaction = {
        id: newId('tx'),
        userId,
        kind: 'tournament_prize',
        amountGNF,
        status: 'completed',
        operator: null,
        phoneNumber: null,
        reference: tournamentId,
        idempotencyKey: null,
        createdAt: now,
        settledAt: now,
      };
      this.transactions.set(transaction.id, transaction);
      this.wallets.set(userId, (this.wallets.get(userId) ?? 0) + amountGNF);
      payouts.push({ userId, amountGNF, transactionId: transaction.id });
    }
    tournament.status = 'finished';

    return {
      tournament: await this.getTournament(tournamentId),
      payouts,
      totalPaidGNF,
      remainingPrizePoolGNF: tournament.prizePoolGnf - totalPaidGNF,
    };
  }

  async cancelTournament(tournamentId) {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    if (tournament.status === 'finished') {
      throw new ApiError('tournament_finished', 'Tournoi déjà clôturé', 409);
    }
    if (tournament.status === 'cancelled') {
      throw new ApiError('tournament_cancelled', 'Tournoi déjà annulé', 409);
    }

    const refunds = [];
    const now = new Date(this.clock());
    let refundedGNF = 0;
    for (const entry of this.entries.values()) {
      if (entry.tournamentId !== tournamentId) continue;
      const paid = this.transactions.get(entry.paidTransactionId);
      const amountGNF = paid ? Math.abs(paid.amountGNF) : 0;
      if (amountGNF <= 0) continue;
      const transaction = {
        id: newId('tx'),
        userId: entry.userId,
        kind: 'entry_refund',
        amountGNF,
        status: 'completed',
        operator: null,
        phoneNumber: null,
        reference: tournamentId,
        idempotencyKey: null,
        createdAt: now,
        settledAt: now,
      };
      this.transactions.set(transaction.id, transaction);
      this.wallets.set(
        entry.userId,
        (this.wallets.get(entry.userId) ?? 0) + amountGNF,
      );
      refundedGNF += amountGNF;
      refunds.push({
        userId: entry.userId,
        amountGNF,
        transactionId: transaction.id,
      });
    }
    tournament.status = 'cancelled';

    return {
      tournament: await this.getTournament(tournamentId),
      refunds,
      refundedGNF,
    };
  }

  /**
   * Rembourse un inscrit non retenu sur la grille de départ d'une course.
   * Utilisé par la compétition 3D avant le lancement de la première manche.
   */
  async refundTournamentEntry(tournamentId, userId) {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    if (tournament.status !== 'open') {
      throw new ApiError('tournament_started', 'Les inscriptions sont closes', 409);
    }
    const key = `${tournamentId}|${userId}`;
    const entry = this.entries.get(key);
    if (!entry) {
      throw new ApiError('player_not_registered', 'Ce joueur n’est pas inscrit', 404);
    }
    const paid = this.transactions.get(entry.paidTransactionId);
    const amountGNF = paid ? Math.abs(paid.amountGNF) : 0;
    let transactionId = null;
    if (amountGNF > 0) {
      const now = new Date(this.clock());
      const transaction = {
        id: newId('tx'),
        userId,
        kind: 'entry_refund',
        amountGNF,
        status: 'completed',
        operator: null,
        phoneNumber: null,
        reference: tournamentId,
        idempotencyKey: null,
        createdAt: now,
        settledAt: now,
      };
      this.transactions.set(transaction.id, transaction);
      this.wallets.set(userId, (this.wallets.get(userId) ?? 0) + amountGNF);
      tournament.prizePoolGnf = Math.max(0, tournament.prizePoolGnf - amountGNF);
      transactionId = transaction.id;
    }
    this.entries.delete(key);
    return { userId, amountGNF, transactionId };
  }

  /** Clôture sans versement (tournoi gratuit sans cagnotte). */
  async closeTournament(tournamentId) {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    if (tournament.status === 'cancelled') {
      throw new ApiError('tournament_cancelled', 'Tournoi annulé', 409);
    }
    tournament.status = 'finished';
    return this.getTournament(tournamentId);
  }

  // --- Football (paris sportifs) -----------------------------------------

  _presentFootballMatch(match) {
    if (!match) return null;
    return {
      ...match,
      bettingOpen:
        match.status === 'open' && this.clock() < match.startsAt.getTime(),
    };
  }

  _findFootballBetByKey(userId, key) {
    const id = this.footballBetKeys.get(`${userId}:${key}`);
    return id ? this.footballBets.get(id) ?? null : null;
  }

  _findFootballComboByKey(userId, key) {
    const id = this.footballComboKeys.get(`${userId}:${key}`);
    return id ? this.footballComboBets.get(id) ?? null : null;
  }

  _footballComboPresentEntry(bet) {
    const matches = new Map();
    for (const leg of bet.legs) {
      const match = this.footballMatches.get(leg.matchId);
      if (match) matches.set(match.id, this._presentFootballMatch(match));
    }
    return { bet, match: null, matches };
  }

  /**
   * Clôture éventuelle d'un combiné en attente après résolution d'une jambe :
   * - une jambe perdue => combiné perdu immédiatement ;
   * - des jambes encore en attente => cote recalculée sans les jambes annulées ;
   * - toutes les jambes gagnées/annulées => gain sur les seules jambes gagnantes,
   *   ou remboursement de la mise si toutes les jambes ont été annulées.
   */
  _finalizeFootballCombo(bet, now, settledByMatchId) {
    if (bet.status !== 'pending') {
      return { settled: false, outcome: bet.status, payoutGNF: 0 };
    }
    if (bet.legs.some((leg) => leg.status === 'lost')) {
      bet.status = 'lost';
      bet.payoutGNF = 0;
      bet.netGNF = -bet.stakeGNF;
      bet.settledAt = now;
      bet.settledByMatchId = settledByMatchId;
      return { settled: true, outcome: 'lost', payoutGNF: 0 };
    }
    const active = bet.legs.filter((leg) => leg.status !== 'void');
    bet.oddsMilli = football.comboOddsMilli(active);
    if (bet.legs.some((leg) => leg.status === 'pending')) {
      return { settled: false, outcome: 'pending', payoutGNF: 0 };
    }
    const wonLegs = bet.legs.filter((leg) => leg.status === 'won');
    const balance = this.wallets.get(bet.userId) ?? 0;
    if (wonLegs.length === 0) {
      bet.oddsMilli = 1000;
      const balanceAfterGNF = balance + bet.stakeGNF;
      this.wallets.set(bet.userId, balanceAfterGNF);
      const transaction = {
        id: newId('tx'),
        userId: bet.userId,
        kind: 'football_bet',
        amountGNF: bet.stakeGNF,
        status: 'completed',
        operator: null,
        phoneNumber: null,
        reference: 'football',
        idempotencyKey: `${bet.id}:refund`,
        createdAt: now,
        settledAt: now,
      };
      this.transactions.set(transaction.id, transaction);
      bet.status = 'refunded';
      bet.payoutGNF = bet.stakeGNF;
      bet.netGNF = 0;
      bet.balanceAfterGNF = balanceAfterGNF;
      bet.payoutTransactionId = transaction.id;
      bet.settledAt = now;
      bet.settledByMatchId = settledByMatchId;
      return {
        settled: true,
        outcome: 'refunded',
        payoutGNF: bet.stakeGNF,
      };
    }
    const effectiveOddsMilli = football.comboOddsMilli(wonLegs);
    bet.oddsMilli = effectiveOddsMilli;
    const payout = football.footballPayoutGNF(bet.stakeGNF, effectiveOddsMilli);
    const balanceAfterGNF = balance + payout;
    this.wallets.set(bet.userId, balanceAfterGNF);
    const transaction = {
      id: newId('tx'),
      userId: bet.userId,
      kind: 'football_bet',
      amountGNF: payout,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: 'football',
      idempotencyKey: `${bet.id}:payout`,
      createdAt: now,
      settledAt: now,
    };
    this.transactions.set(transaction.id, transaction);
    bet.status = 'won';
    bet.payoutGNF = payout;
    bet.netGNF = payout - bet.stakeGNF;
    bet.balanceAfterGNF = balanceAfterGNF;
    bet.payoutTransactionId = transaction.id;
    bet.settledAt = now;
    bet.settledByMatchId = settledByMatchId;
    return { settled: true, outcome: 'won', payoutGNF: payout };
  }

  _footballRefundSummary(matchId) {
    let refundedBets = 0;
    let refundedGNF = 0;
    let voidedComboLegs = 0;
    for (const bet of this.footballBets.values()) {
      if (bet.matchId !== matchId || bet.status !== 'refunded') continue;
      refundedBets += 1;
      refundedGNF += bet.stakeGNF;
    }
    for (const combo of this.footballComboBets.values()) {
      if (
        combo.legs.some(
          (leg) => leg.matchId === matchId && leg.status === 'void',
        )
      ) {
        voidedComboLegs += 1;
      }
      if (combo.settledByMatchId !== matchId || combo.status !== 'refunded') {
        continue;
      }
      refundedBets += 1;
      refundedGNF += combo.stakeGNF;
    }
    return { refundedBets, refundedGNF, voidedComboLegs };
  }

  _footballSettlementSummary(match) {
    let wonBets = 0;
    let lostBets = 0;
    let refundedBets = 0;
    let refundedGNF = 0;
    let totalPayoutGNF = 0;
    for (const bet of this.footballBets.values()) {
      if (bet.matchId !== match.id) continue;
      if (bet.status === 'won') {
        wonBets += 1;
        totalPayoutGNF += bet.payoutGNF;
      } else if (bet.status === 'lost') {
        lostBets += 1;
      } else if (bet.status === 'refunded') {
        refundedBets += 1;
        refundedGNF += bet.payoutGNF ?? bet.stakeGNF;
      }
    }
    for (const combo of this.footballComboBets.values()) {
      if (combo.settledByMatchId !== match.id) continue;
      if (combo.status === 'won') {
        wonBets += 1;
        totalPayoutGNF += combo.payoutGNF;
      } else if (combo.status === 'lost') {
        lostBets += 1;
      } else if (combo.status === 'refunded') {
        refundedBets += 1;
        refundedGNF += combo.payoutGNF ?? combo.stakeGNF;
      }
    }
    let voidedComboLegs = 0;
    for (const combo of this.footballComboBets.values()) {
      if (
        combo.legs.some(
          (leg) => leg.matchId === match.id && leg.status === 'void',
        )
      ) {
        voidedComboLegs += 1;
      }
    }
    return {
      match: this._presentFootballMatch(match),
      settledBets: wonBets + lostBets,
      wonBets,
      lostBets,
      refundedBets,
      refundedGNF,
      voidedComboLegs,
      totalPayoutGNF,
    };
  }

  async createFootballMatch(input = {}) {
    const fields = football.resolveMatchFields(input, { now: this.clock() });
    const now = new Date(this.clock());
    const match = {
      id: newId('match'),
      ...fields,
      status: 'open',
      live: null,
      source: null,
      externalId: null,
      aiManaged: false,
      score: null,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      settledAt: null,
      cancelledAt: null,
      cancelReason: null,
    };
    this.footballMatches.set(match.id, match);
    return this._presentFootballMatch(match);
  }

  /** Retrouve un match importé par sa source et son identifiant externe. */
  _findFootballMatchByExternal(source, externalId) {
    if (!source || !externalId) return null;
    for (const match of this.footballMatches.values()) {
      if (match.source === source && match.externalId === externalId) {
        return match;
      }
    }
    return null;
  }

  /**
   * Import idempotent d'un match venu du service IA (source externe) :
   * - inconnu → créé ouvert (ou en direct si `live` est fourni) ;
   * - ouvert → équipes, horaire et cotes sont actualisés ;
   * - en direct → l'état live est mis à jour ; un match réglé ou annulé
   *   n'est jamais rouvert.
   * `startsAt` peut être passé (match découvert en direct).
   */
  async importFootballMatch(input = {}) {
    if (input == null || typeof input !== 'object' || Array.isArray(input)) {
      throw new ApiError('invalid_body', 'Données du match invalides');
    }
    const source = football.normalizeSource(input.source);
    const externalId = football.normalizeExternalId(input.externalId);
    if (!source || !externalId) {
      throw new ApiError(
        'invalid_source',
        'Source et identifiant externe requis pour un match importé',
      );
    }
    const existing = this._findFootballMatchByExternal(source, externalId);
    const now = new Date(this.clock());
    if (
      existing &&
      input.sport !== undefined &&
      input.sport !== null &&
      football.normalizeSport(input.sport) !==
        football.normalizeSport(existing.sport)
    ) {
      throw new ApiError(
        'invalid_sport',
        'Le sport d’un match ne peut pas être modifié',
      );
    }
    const liveSport = football.normalizeSport(
      input.sport ?? existing?.sport ?? 'football',
    );
    const live =
      input.live === undefined || input.live === null
        ? null
        : football.normalizeLiveState(input.live, {
            now: this.clock(),
            sport: liveSport,
          });
    if (existing) {
      if (existing.status === 'open') {
        const fields = football.resolveMatchFields(input, {
          previous: existing,
          now: this.clock(),
          allowPastStartsAt: true,
          allowEmptyMarkets: true,
        });
        Object.assign(existing, fields);
      }
      if (live && existing.status !== 'settled' && existing.status !== 'cancelled') {
        existing.status = 'live';
        existing.closedAt = existing.closedAt ?? now;
        existing.live = live;
      }
      existing.updatedAt = now;
      return { match: this._presentFootballMatch(existing), created: false };
    }
    const fields = football.resolveMatchFields(input, {
      now: this.clock(),
      allowPastStartsAt: true,
      allowEmptyMarkets: true,
    });
    let status = 'open';
    let closedAt = null;
    if (live) {
      status = 'live';
      closedAt = now;
    } else if (fields.startsAt.getTime() <= now.getTime()) {
      status = 'closed';
      closedAt = now;
    }
    const match = {
      id: newId('match'),
      ...fields,
      status,
      live,
      source,
      externalId,
      aiManaged: input.aiManaged !== false,
      score: null,
      createdAt: now,
      updatedAt: now,
      closedAt,
      settledAt: null,
      cancelledAt: null,
      cancelReason: null,
    };
    this.footballMatches.set(match.id, match);
    return { match: this._presentFootballMatch(match), created: true };
  }

  /** Pousse le score en direct d'un match (ferme les paris au passage). */
  async setFootballMatchLive(matchId, input = {}) {
    const match = this.footballMatches.get(String(matchId ?? ''));
    if (!match) throw new ApiError('match_not_found', 'Match inconnu', 404);
    if (match.status === 'settled') {
      throw new ApiError(
        'match_already_settled',
        'Ce match est déjà réglé',
        409,
      );
    }
    if (match.status === 'cancelled') {
      throw new ApiError('match_cancelled', 'Ce match a été annulé', 409);
    }
    const now = new Date(this.clock());
    const live = football.normalizeLiveState(input, {
      now: this.clock(),
      sport: match.sport,
    });
    match.status = 'live';
    match.closedAt = match.closedAt ?? now;
    match.live = live;
    match.updatedAt = now;
    return { match: this._presentFootballMatch(match), duplicated: false };
  }

  async updateFootballMatch(matchId, input = {}) {
    const match = this.footballMatches.get(String(matchId ?? ''));
    if (!match) throw new ApiError('match_not_found', 'Match inconnu', 404);
    if (match.status !== 'open') {
      throw new ApiError(
        'match_closed',
        'Seul un match ouvert aux paris peut être modifié',
        409,
      );
    }
    const fields = football.resolveMatchFields(input, {
      previous: match,
      now: this.clock(),
    });
    Object.assign(match, fields);
    match.updatedAt = new Date(this.clock());
    return this._presentFootballMatch(match);
  }

  async getFootballMatch(matchId) {
    return this._presentFootballMatch(
      this.footballMatches.get(String(matchId ?? '')),
    );
  }

  async listFootballMatches({ status = null, limit = 50, sport = null } = {}) {
    const filter = status && status !== 'all' ? String(status) : null;
    if (
      filter &&
      !['upcoming', 'open', 'closed', 'live', 'settled', 'cancelled'].includes(
        filter,
      )
    ) {
      throw new ApiError('invalid_status', 'Filtre de statut inconnu');
    }
    const sportFilter =
      sport && sport !== 'all' ? football.normalizeSport(sport) : null;
    const matches = [...this.footballMatches.values()].filter((match) => {
      if (
        sportFilter &&
        football.normalizeSport(match.sport) !== sportFilter
      ) {
        return false;
      }
      if (filter === 'upcoming') {
        return match.status === 'open' || match.status === 'closed';
      }
      return !filter || match.status === filter;
    });
    if (
      filter === 'upcoming' ||
      filter === 'open' ||
      filter === 'closed' ||
      filter === 'live'
    ) {
      matches.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    } else if (filter === 'settled' || filter === 'cancelled') {
      const at = (entry) =>
        (entry.settledAt ?? entry.cancelledAt ?? entry.updatedAt).getTime();
      matches.sort((a, b) => at(b) - at(a));
    } else {
      matches.sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime());
    }
    return matches
      .slice(0, clampLimit(limit, 50, 100))
      .map((match) => this._presentFootballMatch(match));
  }

  async closeFootballMatch(matchId) {
    const match = this.footballMatches.get(String(matchId ?? ''));
    if (!match) throw new ApiError('match_not_found', 'Match inconnu', 404);
    if (match.status === 'closed') {
      return { match: this._presentFootballMatch(match), duplicated: true };
    }
    if (match.status !== 'open') {
      throw new ApiError(
        'invalid_state',
        'Ce match ne peut plus être clôturé',
        409,
      );
    }
    const now = new Date(this.clock());
    match.status = 'closed';
    match.closedAt = now;
    match.updatedAt = now;
    return { match: this._presentFootballMatch(match), duplicated: false };
  }

  async placeFootballBet({
    userId,
    matchId,
    market,
    selection,
    amountGNF,
    idempotencyKey,
  }) {
    this._requireUser(userId);
    const key = normalizeIdempotencyKey(idempotencyKey);
    const existing = this._findFootballBetByKey(userId, key);
    if (existing) {
      return {
        bet: existing,
        match: this._presentFootballMatch(
          this.footballMatches.get(existing.matchId),
        ),
        transaction: null,
        balanceGNF: existing.balanceAfterGNF,
        duplicated: true,
      };
    }
    const match = this.footballMatches.get(String(matchId ?? ''));
    if (!match) throw new ApiError('match_not_found', 'Match inconnu', 404);
    if (match.status !== 'open' || this.clock() >= match.startsAt.getTime()) {
      throw new ApiError(
        'betting_closed',
        'Les paris sont fermés pour ce match',
        409,
      );
    }
    const normalized = football.normalizeBetSelection(market, selection, {
      sport: match.sport,
    });
    const marketCode = normalized.market;
    const selectionCode = normalized.selection;
    const oddsKey = football.oddsKeyFor(marketCode, selectionCode);
    const oddsMilli = match.markets[marketCode]
      ? match.markets.oddsMilli[oddsKey]
      : null;
    if (oddsMilli == null) {
      throw new ApiError(
        'market_disabled',
        'Ce marché n’est pas proposé pour ce match',
      );
    }
    const stakeGNF = football.normalizeBetAmount(amountGNF);
    const balance = this.wallets.get(userId) ?? 0;
    if (balance < stakeGNF) {
      throw new ApiError('insufficient_funds', 'Solde insuffisant');
    }
    const balanceAfterGNF = balance - stakeGNF;
    this.wallets.set(userId, balanceAfterGNF);

    const now = new Date(this.clock());
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'football_bet',
      amountGNF: -stakeGNF,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: 'football',
      idempotencyKey: key,
      createdAt: now,
      settledAt: now,
    };
    this.transactions.set(transaction.id, transaction);

    const lineMilli = football.selectionLineMilliFor(
      match.markets,
      marketCode,
      selectionCode,
    );
    const bet = {
      id: newId('fbbet'),
      matchId: match.id,
      userId,
      market: marketCode,
      selection: selectionCode,
      selectionLabel: football.selectionLabel(
        { market: marketCode, selection: selectionCode, lineMilli },
        match,
      ),
      oddsMilli,
      lineMilli,
      stakeGNF,
      status: 'pending',
      payoutGNF: 0,
      netGNF: -stakeGNF,
      balanceAfterGNF,
      transactionId: transaction.id,
      payoutTransactionId: null,
      idempotencyKey: key,
      createdAt: now,
      settledAt: null,
    };
    this.footballBets.set(bet.id, bet);
    this.footballBetKeys.set(`${userId}:${key}`, bet.id);
    return {
      bet,
      match: this._presentFootballMatch(match),
      transaction,
      balanceGNF: balanceAfterGNF,
      duplicated: false,
    };
  }

  /**
   * Enregistre un pari combiné : 2 à 8 sélections sur des matchs différents,
   * une seule mise débitée, cotes et libellés figés depuis l'état serveur.
   */
  async placeFootballCombo({
    userId,
    selections,
    amountGNF,
    idempotencyKey,
  }) {
    this._requireUser(userId);
    const key = normalizeIdempotencyKey(idempotencyKey);
    const existing = this._findFootballComboByKey(userId, key);
    if (existing) {
      return {
        ...this._footballComboPresentEntry(existing),
        transaction: null,
        balanceGNF: existing.balanceAfterGNF,
        duplicated: true,
      };
    }
    const normalized = football.normalizeComboSelections(selections);
    const stakeGNF = football.normalizeBetAmount(amountGNF);
    const legs = [];
    for (const [position, item] of normalized.entries()) {
      const match = this.footballMatches.get(item.matchId);
      if (!match) {
        throw new ApiError('match_not_found', 'Match inconnu', 404);
      }
      if (match.status !== 'open' || this.clock() >= match.startsAt.getTime()) {
        throw new ApiError(
          'betting_closed',
          'Les paris sont fermés pour ce match',
          409,
        );
      }
      const checked = football.normalizeBetSelection(item.market, item.selection, {
        sport: match.sport,
      });
      const oddsKey = football.oddsKeyFor(checked.market, checked.selection);
      const oddsMilli = match.markets[checked.market]
        ? match.markets.oddsMilli[oddsKey]
        : null;
      if (oddsMilli == null) {
        throw new ApiError(
          'market_disabled',
          'Ce marché n’est pas proposé pour ce match',
        );
      }
      const lineMilli = football.selectionLineMilliFor(
        match.markets,
        checked.market,
        checked.selection,
      );
      legs.push({
        matchId: match.id,
        position,
        market: checked.market,
        selection: checked.selection,
        selectionLabel: football.selectionLabel(
          {
            market: checked.market,
            selection: checked.selection,
            lineMilli,
          },
          match,
        ),
        oddsMilli,
        lineMilli,
        status: 'pending',
        settledAt: null,
      });
    }
    const oddsMilli = football.comboOddsMilli(legs);
    if (oddsMilli > football.FOOTBALL_MAX_COMBO_ODDS_MILLI) {
      throw new ApiError(
        'combo_odds_too_high',
        'Cote combinée trop élevée (maximum 1000,00)',
        400,
      );
    }
    const balance = this.wallets.get(userId) ?? 0;
    if (balance < stakeGNF) {
      throw new ApiError('insufficient_funds', 'Solde insuffisant');
    }
    const balanceAfterGNF = balance - stakeGNF;
    this.wallets.set(userId, balanceAfterGNF);

    const now = new Date(this.clock());
    const transaction = {
      id: newId('tx'),
      userId,
      kind: 'football_bet',
      amountGNF: -stakeGNF,
      status: 'completed',
      operator: null,
      phoneNumber: null,
      reference: 'football',
      idempotencyKey: key,
      createdAt: now,
      settledAt: now,
    };
    this.transactions.set(transaction.id, transaction);

    const bet = {
      id: newId('fbcombo'),
      type: 'combo',
      userId,
      selectionLabel: football.comboSelectionLabel(legs.length),
      legs,
      oddsMilli,
      stakeGNF,
      status: 'pending',
      payoutGNF: 0,
      netGNF: -stakeGNF,
      balanceAfterGNF,
      transactionId: transaction.id,
      payoutTransactionId: null,
      idempotencyKey: key,
      createdAt: now,
      settledAt: null,
      settledByMatchId: null,
    };
    this.footballComboBets.set(bet.id, bet);
    this.footballComboKeys.set(`${userId}:${key}`, bet.id);
    return {
      ...this._footballComboPresentEntry(bet),
      transaction,
      balanceGNF: balanceAfterGNF,
      duplicated: false,
    };
  }

  async findFootballBetByKey(userId, idempotencyKey) {
    const key =
      typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!key) return null;
    return (
      this._findFootballBetByKey(userId, key) ??
      this._findFootballComboByKey(userId, key)
    );
  }

  async listFootballBetsByUser(userId, { limit = 50 } = {}) {
    const singles = [...this.footballBets.values()]
      .filter((bet) => bet.userId === userId)
      .map((bet) => ({
        bet,
        match: this._presentFootballMatch(
          this.footballMatches.get(bet.matchId),
        ),
      }));
    const combos = [...this.footballComboBets.values()]
      .filter((bet) => bet.userId === userId)
      .map((bet) => this._footballComboPresentEntry(bet));
    return [...singles, ...combos]
      .sort((a, b) => b.bet.createdAt.getTime() - a.bet.createdAt.getTime())
      .slice(0, clampLimit(limit, 50, 100));
  }

  async listFootballBetsByMatch(matchId, { limit = 200 } = {}) {
    const singles = [...this.footballBets.values()]
      .filter((bet) => bet.matchId === matchId)
      .map((bet) => ({
        bet,
        displayName: this.users.get(bet.userId)?.displayName ?? null,
      }));
    const combos = [...this.footballComboBets.values()]
      .filter((bet) => bet.legs.some((leg) => leg.matchId === matchId))
      .map((bet) => ({
        ...this._footballComboPresentEntry(bet),
        displayName: this.users.get(bet.userId)?.displayName ?? null,
      }));
    return [...singles, ...combos]
      .sort((a, b) => b.bet.createdAt.getTime() - a.bet.createdAt.getTime())
      .slice(0, clampLimit(limit, 200, 500));
  }

  async settleFootballMatch(matchId, { homeGoals, awayGoals } = {}) {
    const match = this.footballMatches.get(String(matchId ?? ''));
    if (!match) throw new ApiError('match_not_found', 'Match inconnu', 404);
    if (match.status === 'cancelled') {
      throw new ApiError('match_cancelled', 'Ce match a été annulé', 409);
    }
    const score = football.validateScore(homeGoals, awayGoals, {
      sport: match.sport,
    });
    if (match.status === 'settled') {
      if (
        match.score &&
        match.score.homeGoals === score.homeGoals &&
        match.score.awayGoals === score.awayGoals
      ) {
        return { ...this._footballSettlementSummary(match), duplicated: true };
      }
      throw new ApiError(
        'match_already_settled',
        'Ce match est déjà réglé avec un autre score',
        409,
      );
    }
    const now = new Date(this.clock());
    let wonBets = 0;
    let lostBets = 0;
    let refundedBets = 0;
    let refundedGNF = 0;
    let totalPayoutGNF = 0;
    for (const bet of this.footballBets.values()) {
      if (bet.matchId !== matchId || bet.status !== 'pending') continue;
      const outcome = football.selectionOutcome(bet, score);
      if (outcome === 'won') {
        const payout = football.footballPayoutGNF(bet.stakeGNF, bet.oddsMilli);
        const balance = this.wallets.get(bet.userId) ?? 0;
        const balanceAfterGNF = balance + payout;
        this.wallets.set(bet.userId, balanceAfterGNF);
        const transaction = {
          id: newId('tx'),
          userId: bet.userId,
          kind: 'football_bet',
          amountGNF: payout,
          status: 'completed',
          operator: null,
          phoneNumber: null,
          reference: 'football',
          idempotencyKey: `${bet.id}:payout`,
          createdAt: now,
          settledAt: now,
        };
        this.transactions.set(transaction.id, transaction);
        bet.status = 'won';
        bet.payoutGNF = payout;
        bet.netGNF = payout - bet.stakeGNF;
        bet.balanceAfterGNF = balanceAfterGNF;
        bet.payoutTransactionId = transaction.id;
        bet.settledAt = now;
        wonBets += 1;
        totalPayoutGNF += payout;
      } else if (outcome === 'void') {
        // Push (handicap ou total sur la ligne) ou nul sur un pari remis à
        // zéro : la mise est remboursée, le pari est clos en « refunded ».
        const balance = this.wallets.get(bet.userId) ?? 0;
        const balanceAfterGNF = balance + bet.stakeGNF;
        this.wallets.set(bet.userId, balanceAfterGNF);
        const transaction = {
          id: newId('tx'),
          userId: bet.userId,
          kind: 'football_bet',
          amountGNF: bet.stakeGNF,
          status: 'completed',
          operator: null,
          phoneNumber: null,
          reference: 'football',
          idempotencyKey: `${bet.id}:refund`,
          createdAt: now,
          settledAt: now,
        };
        this.transactions.set(transaction.id, transaction);
        bet.status = 'refunded';
        bet.payoutGNF = bet.stakeGNF;
        bet.netGNF = 0;
        bet.balanceAfterGNF = balanceAfterGNF;
        bet.payoutTransactionId = transaction.id;
        bet.settledAt = now;
        refundedBets += 1;
        refundedGNF += bet.stakeGNF;
      } else {
        bet.status = 'lost';
        bet.payoutGNF = 0;
        bet.netGNF = -bet.stakeGNF;
        bet.settledAt = now;
        lostBets += 1;
      }
    }
    for (const combo of this.footballComboBets.values()) {
      const leg = combo.legs.find((entry) => entry.matchId === matchId);
      if (!leg || leg.status !== 'pending') continue;
      leg.status = football.selectionOutcome(leg, score);
      leg.settledAt = now;
      if (combo.status !== 'pending') continue;
      const result = this._finalizeFootballCombo(combo, now, matchId);
      if (!result.settled) continue;
      if (result.outcome === 'lost') {
        lostBets += 1;
      } else if (result.outcome === 'won') {
        wonBets += 1;
        totalPayoutGNF += result.payoutGNF;
      } else if (result.outcome === 'refunded') {
        refundedBets += 1;
        refundedGNF += result.payoutGNF;
      }
    }
    let voidedComboLegs = 0;
    for (const combo of this.footballComboBets.values()) {
      if (
        combo.legs.some(
          (leg) => leg.matchId === matchId && leg.status === 'void',
        )
      ) {
        voidedComboLegs += 1;
      }
    }
    match.status = 'settled';
    match.score = score;
    match.settledAt = now;
    match.updatedAt = now;
    return {
      match: this._presentFootballMatch(match),
      settledBets: wonBets + lostBets,
      wonBets,
      lostBets,
      refundedBets,
      refundedGNF,
      voidedComboLegs,
      totalPayoutGNF,
      duplicated: false,
    };
  }

  async cancelFootballMatch(matchId, { reason = null } = {}) {
    const match = this.footballMatches.get(String(matchId ?? ''));
    if (!match) throw new ApiError('match_not_found', 'Match inconnu', 404);
    if (match.status === 'settled') {
      throw new ApiError(
        'match_already_settled',
        'Un match réglé ne peut plus être annulé',
        409,
      );
    }
    const cancelReason = football.normalizeCancelReason(reason);
    if (match.status === 'cancelled') {
      return {
        match: this._presentFootballMatch(match),
        ...this._footballRefundSummary(match.id),
        duplicated: true,
      };
    }
    const now = new Date(this.clock());
    let refundedBets = 0;
    let refundedGNF = 0;
    for (const bet of this.footballBets.values()) {
      if (bet.matchId !== match.id || bet.status !== 'pending') continue;
      const balance = this.wallets.get(bet.userId) ?? 0;
      const balanceAfterGNF = balance + bet.stakeGNF;
      this.wallets.set(bet.userId, balanceAfterGNF);
      const transaction = {
        id: newId('tx'),
        userId: bet.userId,
        kind: 'football_bet',
        amountGNF: bet.stakeGNF,
        status: 'completed',
        operator: null,
        phoneNumber: null,
        reference: 'football',
        idempotencyKey: `${bet.id}:refund`,
        createdAt: now,
        settledAt: now,
      };
      this.transactions.set(transaction.id, transaction);
      bet.status = 'refunded';
      bet.payoutGNF = bet.stakeGNF;
      bet.netGNF = 0;
      bet.balanceAfterGNF = balanceAfterGNF;
      bet.payoutTransactionId = transaction.id;
      bet.settledAt = now;
      refundedBets += 1;
      refundedGNF += bet.stakeGNF;
    }
    for (const combo of this.footballComboBets.values()) {
      const leg = combo.legs.find((entry) => entry.matchId === match.id);
      if (!leg || leg.status !== 'pending') continue;
      leg.status = 'void';
      leg.settledAt = now;
      if (combo.status !== 'pending') continue;
      const result = this._finalizeFootballCombo(combo, now, match.id);
      if (result.outcome === 'refunded') {
        refundedBets += 1;
        refundedGNF += result.payoutGNF;
      }
    }
    let voidedComboLegs = 0;
    for (const combo of this.footballComboBets.values()) {
      if (
        combo.legs.some(
          (leg) => leg.matchId === match.id && leg.status === 'void',
        )
      ) {
        voidedComboLegs += 1;
      }
    }
    match.status = 'cancelled';
    match.cancelledAt = now;
    match.cancelReason = cancelReason;
    match.updatedAt = now;
    return {
      match: this._presentFootballMatch(match),
      refundedBets,
      refundedGNF,
      voidedComboLegs,
      duplicated: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Implémentation PostgreSQL
// ---------------------------------------------------------------------------

async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Le rollback peut échouer si la connexion est morte : on remonte
      // l'erreur d'origine, plus utile.
    }
    throw error;
  } finally {
    client.release();
  }
}

class PostgresStore {
  constructor(pool, { requireKyc = false } = {}) {
    this.pool = pool;
    this.requireKyc = requireKyc;
  }

  _mapTournament(row, players) {
    return {
      id: row.id,
      name: row.name,
      game: row.game,
      format: row.format,
      entryFeeGnf: Number(row.entry_fee_gnf),
      maxPlayers: row.max_players,
      rounds: row.rounds,
      moveTimeMs: row.move_time_ms,
      status: row.status,
      prizePoolGnf: Number(row.prize_pool_gnf),
      startsAt: row.starts_at,
      createdAt: row.created_at,
      players,
    };
  }

  async requestLoginCode(phoneRaw) {
    const phone = normalizePhone(phoneRaw);
    const blocked = await this.pool.query(
      `select 1 from users u
         join player_blocks b on b.user_id = u.id
        where u.phone = $1`,
      [phone],
    );
    if (blocked.rowCount) {
      throw new ApiError('account_blocked', 'Ce compte est bloqué. Contactez le support.', 403);
    }
    const last = await this.pool.query(
      'select created_at from login_codes where phone = $1 order by created_at desc limit 1',
      [phone],
    );
    if (last.rowCount && Date.now() - new Date(last.rows[0].created_at).getTime() < CODE_COOLDOWN_MS) {
      throw new ApiError('too_many_requests', 'Un code a déjà été envoyé, patientez une minute', 429);
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    await this.pool.query(
      'insert into login_codes (id, phone, code_hash, expires_at) values ($1, $2, $3, $4)',
      [newId('code'), phone, hashCode(phone, code), new Date(Date.now() + CODE_TTL_MS)],
    );
    return { phone, code };
  }

  async verifyLoginCode(phoneRaw, code) {
    const phone = normalizePhone(phoneRaw);
    const match = await this.pool.query(
      `select id from login_codes
        where phone = $1 and code_hash = $2
          and consumed_at is null and expires_at > now()
        order by created_at desc limit 1`,
      [phone, hashCode(phone, String(code ?? '').trim())],
    );
    if (!match.rowCount) {
      throw new ApiError('invalid_code', 'Code incorrect ou expiré', 401);
    }
    await this.pool.query('update login_codes set consumed_at = now() where id = $1', [
      match.rows[0].id,
    ]);

    return withTransaction(this.pool, async (client) => {
      const existing = await client.query('select * from users where phone = $1', [phone]);
      let user = existing.rows[0];
      if (user) {
        const blocked = await client.query(
          'select 1 from player_blocks where user_id = $1',
          [user.id],
        );
        if (blocked.rowCount) {
          throw new ApiError(
            'account_blocked',
            'Ce compte est bloqué. Contactez le support.',
            403,
          );
        }
      }
      if (!user) {
        const id = newId('user');
        await client.query(
          'insert into users (id, phone, display_name) values ($1, $2, $3)',
          [id, phone, displayNameFor(phone)],
        );
        await client.query('insert into wallets (user_id, balance_gnf) values ($1, 0)', [id]);
        const created = await client.query('select * from users where id = $1', [id]);
        user = created.rows[0];
      }
      const token = crypto.randomBytes(32).toString('hex');
      await client.query('update users set auth_token = $1 where id = $2', [token, user.id]);
      const wallet = await client.query('select balance_gnf from wallets where user_id = $1', [
        user.id,
      ]);
      return {
        userId: user.id,
        token,
        displayName: user.display_name,
        phone: user.phone ?? null,
        email: user.email ?? null,
        balanceGNF: Number(wallet.rows[0]?.balance_gnf ?? 0),
      };
    });
  }

  async requestEmailLoginCode(emailRaw) {
    const email = normalizeEmail(emailRaw);
    const blocked = await this.pool.query(
      `select 1 from users u
         join player_blocks b on b.user_id = u.id
        where u.email = $1`,
      [email],
    );
    if (blocked.rowCount) {
      throw new ApiError('account_blocked', 'Ce compte est bloqué. Contactez le support.', 403);
    }
    const last = await this.pool.query(
      'select created_at from login_codes where email = $1 order by created_at desc limit 1',
      [email],
    );
    if (last.rowCount && Date.now() - new Date(last.rows[0].created_at).getTime() < CODE_COOLDOWN_MS) {
      throw new ApiError('too_many_requests', 'Un code a déjà été envoyé, patientez une minute', 429);
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    await this.pool.query(
      'insert into login_codes (id, email, code_hash, expires_at) values ($1, $2, $3, $4)',
      [newId('code'), email, hashCode(email, code), new Date(Date.now() + CODE_TTL_MS)],
    );
    return { email, code };
  }

  async verifyEmailLoginCode(emailRaw, code) {
    const email = normalizeEmail(emailRaw);
    const match = await this.pool.query(
      `select id from login_codes
        where email = $1 and code_hash = $2
          and consumed_at is null and expires_at > now()
        order by created_at desc limit 1`,
      [email, hashCode(email, String(code ?? '').trim())],
    );
    if (!match.rowCount) {
      throw new ApiError('invalid_code', 'Code incorrect ou expiré', 401);
    }
    await this.pool.query('update login_codes set consumed_at = now() where id = $1', [
      match.rows[0].id,
    ]);

    return withTransaction(this.pool, async (client) => {
      const existing = await client.query('select * from users where email = $1', [email]);
      let user = existing.rows[0];
      if (user) {
        const blocked = await client.query(
          'select 1 from player_blocks where user_id = $1',
          [user.id],
        );
        if (blocked.rowCount) {
          throw new ApiError(
            'account_blocked',
            'Ce compte est bloqué. Contactez le support.',
            403,
          );
        }
      }
      if (!user) {
        const id = newId('user');
        await client.query(
          'insert into users (id, email, display_name) values ($1, $2, $3)',
          [id, email, displayNameForEmail(email)],
        );
        await client.query('insert into wallets (user_id, balance_gnf) values ($1, 0)', [id]);
        const created = await client.query('select * from users where id = $1', [id]);
        user = created.rows[0];
      }
      const token = crypto.randomBytes(32).toString('hex');
      await client.query('update users set auth_token = $1 where id = $2', [token, user.id]);
      const wallet = await client.query('select balance_gnf from wallets where user_id = $1', [
        user.id,
      ]);
      return {
        userId: user.id,
        token,
        displayName: user.display_name,
        email,
        phone: user.phone ?? null,
        balanceGNF: Number(wallet.rows[0]?.balance_gnf ?? 0),
      };
    });
  }

  /**
   * Session après vérification d'un jeton Firebase (e-mail + mot de passe).
   * La liaison se fait par UID Firebase, puis par e-mail ; un conflit d'UID
   * est refusé pour ne jamais partager un portefeuille entre deux identités.
   */
  async loginWithFirebase({ uid, email, displayName }) {
    const firebaseUid = String(uid ?? '').trim();
    if (!firebaseUid) {
      throw new ApiError('invalid_firebase_token', 'Jeton Firebase invalide', 401);
    }
    const address = normalizeEmail(email);

    return withTransaction(this.pool, async (client) => {
      let user = (
        await client.query(
          'select * from users where firebase_uid = $1 for update',
          [firebaseUid],
        )
      ).rows[0];

      if (!user) {
        user = (
          await client.query('select * from users where email = $1 for update', [
            address,
          ])
        ).rows[0];
        if (user) {
          if (user.firebase_uid && user.firebase_uid !== firebaseUid) {
            throw new ApiError(
              'firebase_account_conflict',
              'Cette adresse e-mail est déjà reliée à un autre compte Firebase.',
              403,
            );
          }
          await client.query(
            'update users set firebase_uid = $1 where id = $2',
            [firebaseUid, user.id],
          );
          user.firebase_uid = firebaseUid;
        }
      }

      if (user) {
        const blocked = await client.query(
          'select 1 from player_blocks where user_id = $1',
          [user.id],
        );
        if (blocked.rowCount) {
          throw new ApiError(
            'account_blocked',
            'Ce compte est bloqué. Contactez le support.',
            403,
          );
        }
      } else {
        const id = newId('user');
        const created = await client.query(
          `insert into users (id, email, display_name, firebase_uid)
           values ($1, $2, $3, $4)
           returning *`,
          [
            id,
            address,
            String(displayName ?? '').trim() || displayNameForEmail(address),
            firebaseUid,
          ],
        );
        user = created.rows[0];
        await client.query(
          'insert into wallets (user_id, balance_gnf) values ($1, 0)',
          [id],
        );
      }

      const token = crypto.randomBytes(32).toString('hex');
      await client.query('update users set auth_token = $1 where id = $2', [
        token,
        user.id,
      ]);
      const wallet = await client.query(
        'select balance_gnf from wallets where user_id = $1',
        [user.id],
      );
      return {
        userId: user.id,
        token,
        displayName: user.display_name,
        email: user.email ?? address,
        phone: user.phone ?? null,
        balanceGNF: Number(wallet.rows[0]?.balance_gnf ?? 0),
      };
    });
  }

  async findUserByToken(token) {
    if (!token) return null;
    const result = await this.pool.query(
      `select u.id, u.phone, u.email, u.display_name, w.balance_gnf, b.user_id as blocked_user_id
         from users u
         join wallets w on w.user_id = u.id
         left join player_blocks b on b.user_id = u.id
        where u.auth_token = $1`,
      [token],
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    // Requête séparée plutôt qu'une sous-requête corrélée : compatible avec
    // PostgreSQL comme avec pg-mem, et l'index (user_id, submitted_at) suffit.
    const kyc = await this.pool.query(
      `select status, phone from kyc_submissions
        where user_id = $1
        order by submitted_at desc
        limit 1`,
      [row.id],
    );
    return {
      id: row.id,
      phone: row.phone ?? kyc.rows[0]?.phone ?? null,
      email: row.email ?? null,
      displayName: row.display_name,
      balanceGNF: Number(row.balance_gnf),
      kycStatus: kyc.rows[0]?.status ?? 'not_submitted',
      blocked: Boolean(row.blocked_user_id),
    };
  }

  async getWallet(userId) {
    const result = await this.pool.query('select balance_gnf from wallets where user_id = $1', [
      userId,
    ]);
    if (!result.rowCount) throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
    return Number(result.rows[0].balance_gnf);
  }

  async listTransactions(userId, { limit = 50 } = {}) {
    const result = await this.pool.query(
      `select * from transactions where user_id = $1 order by created_at desc limit $2`,
      [userId, limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      kind: row.kind,
      amountGNF: Number(row.amount_gnf),
      status: row.status,
      operator: row.operator,
      phoneNumber: row.phone_number,
      reference: row.reference,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      settledAt: row.settled_at,
    }));
  }

  // --- Administration ----------------------------------------------------

  async listPlayers({ search = null, limit = 100 } = {}) {
    const needle = String(search ?? '').trim().toLowerCase();
    const values = [];
    let where = '';
    if (needle) {
      values.push(`%${needle}%`);
      where =
        'where (lower(u.phone) like $1 or lower(u.email) like $1 or lower(u.display_name) like $1 or lower(u.id) like $1)';
    }
    values.push(clampLimit(limit));
    const result = await this.pool.query(
      `select u.id, u.phone, u.email, u.display_name, u.created_at,
              coalesce(w.balance_gnf, 0) as balance_gnf,
              b.reason as blocked_reason, b.blocked_at
         from users u
         left join wallets w on w.user_id = u.id
         left join player_blocks b on b.user_id = u.id
         ${where}
        order by u.created_at desc
        limit $${values.length}`,
      values,
    );

    // Dernier dossier KYC par joueur, calculé en JavaScript pour rester
    // compatible avec pg-mem (pas de jointure latérale).
    const kyc = await this.pool.query(
      'select user_id, status, phone, submitted_at from kyc_submissions order by submitted_at asc',
    );
    const latestKyc = new Map();
    for (const row of kyc.rows) {
      latestKyc.set(row.user_id, { status: row.status, phone: row.phone });
    }

    return result.rows.map((row) => {
      const latest = latestKyc.get(row.id);
      return {
        id: row.id,
        phone: row.phone ?? latest?.phone ?? null,
        email: row.email ?? null,
        displayName: row.display_name,
        balanceGNF: Number(row.balance_gnf),
        kycStatus: latest?.status ?? 'not_submitted',
        blocked: row.blocked_at != null,
        blockedReason: row.blocked_reason ?? null,
        blockedAt: row.blocked_at ?? null,
        createdAt: row.created_at,
      };
    });
  }

  async setPlayerBlocked(userId, { blocked, reason = null } = {}) {
    const user = await this.pool.query('select id from users where id = $1', [userId]);
    if (!user.rowCount) {
      throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
    }
    if (blocked) {
      await this.pool.query('delete from player_blocks where user_id = $1', [userId]);
      await this.pool.query(
        'insert into player_blocks (user_id, reason) values ($1, $2)',
        [userId, String(reason ?? '').trim().slice(0, 500) || null],
      );
    } else {
      await this.pool.query('delete from player_blocks where user_id = $1', [userId]);
    }
    const players = await this.listPlayers({ search: userId, limit: 1 });
    return players[0];
  }

  async getPlayer(userId) {
    const result = await this.pool.query(
      `select u.id, u.phone, u.email, u.display_name, u.created_at,
              coalesce(w.balance_gnf, 0) as balance_gnf,
              b.reason as blocked_reason, b.blocked_at
         from users u
         left join wallets w on w.user_id = u.id
         left join player_blocks b on b.user_id = u.id
        where u.id = $1`,
      [userId],
    );
    if (!result.rowCount) {
      throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
    }
    const row = result.rows[0];
    const kyc = await this.pool.query(
      `select status, phone from kyc_submissions
        where user_id = $1
        order by submitted_at desc
        limit 1`,
      [userId],
    );
    return {
      id: row.id,
      phone: row.phone ?? kyc.rows[0]?.phone ?? null,
      email: row.email ?? null,
      displayName: row.display_name,
      balanceGNF: Number(row.balance_gnf),
      kycStatus: kyc.rows[0]?.status ?? 'not_submitted',
      blocked: row.blocked_at != null,
      blockedReason: row.blocked_reason ?? null,
      blockedAt: row.blocked_at ?? null,
      createdAt: row.created_at,
    };
  }

  async adjustPlayerBalance({
    userId,
    direction,
    amountGNF,
    reason,
    idempotencyKey = null,
  }) {
    if (direction !== 'credit' && direction !== 'debit') {
      throw new ApiError(
        'invalid_direction',
        'Sens de l’ajustement invalide (credit ou debit)',
      );
    }
    const amount = toGnf(amountGNF);
    const note = normalizeAdjustmentReason(reason);
    const key = normalizeAdjustmentKey(idempotencyKey);
    return withTransaction(this.pool, async (client) => {
      const duplicate = await this._findTransactionByKey(client, userId, key);
      const balance = await this._lockWallet(client, userId);
      if (duplicate) {
        return { transaction: duplicate, balanceGNF: balance, duplicated: true };
      }
      if (direction === 'debit' && balance < amount) {
        throw new ApiError(
          'insufficient_funds',
          'Solde insuffisant pour ce débit',
        );
      }
      const signed = direction === 'credit' ? amount : -amount;
      const balanceAfter = balance + signed;
      await client.query(
        'update wallets set balance_gnf = $1::bigint, updated_at = now() where user_id = $2',
        [balanceAfter, userId],
      );
      const inserted = await client.query(
        `insert into transactions
           (id, user_id, kind, amount_gnf, status, reference,
            idempotency_key, settled_at)
         values ($1, $2, 'admin_adjustment', $3::bigint, 'completed', $4, $5, now())
         returning *`,
        [newId('tx'), userId, signed, note, key],
      );
      return {
        transaction: this._mapTransaction(inserted.rows[0]),
        balanceGNF: balanceAfter,
        duplicated: false,
      };
    });
  }

  async revokePlayerSessions(userId) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select auth_token from users where id = $1 for update',
        [userId],
      );
      if (!found.rowCount) {
        throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
      }
      const revoked = Boolean(found.rows[0].auth_token);
      await client.query('update users set auth_token = null where id = $1', [
        userId,
      ]);
      return { revoked };
    });
  }

  async getPlayerDetail(userId, { limit = 25 } = {}) {
    const player = await this.getPlayer(userId);
    const kycResult = await this.pool.query(
      `select k.*, u.phone as account_phone, u.email, u.display_name
         from kyc_submissions k
         join users u on u.id = k.user_id
        where k.user_id = $1
        order by k.submitted_at desc
        limit 10`,
      [userId],
    );
    const kycSubmissions = kycResult.rows.map((row) => this._mapKyc(row));
    const transactions = await this.listAllTransactions({ userId, limit });
    const footballBets = await this.listFootballBetsByUser(userId, { limit });
    const statsResult = await this.pool.query(
      `select count(*) as total_bets,
              coalesce(sum(case when status = 'pending' then 1 else 0 end), 0) as pending_bets,
              coalesce(sum(case when status = 'won' then 1 else 0 end), 0) as won_bets,
              coalesce(sum(case when status = 'lost' then 1 else 0 end), 0) as lost_bets,
              coalesce(sum(case when status = 'refunded' then 1 else 0 end), 0) as refunded_bets,
              coalesce(sum(stake_gnf), 0) as stakes,
              coalesce(sum(payout_gnf), 0) as payouts,
              coalesce(sum(net_gnf), 0) as net
         from (
           select status, stake_gnf, payout_gnf, net_gnf
             from football_bets where user_id = $1
           union all
           select status, stake_gnf, payout_gnf, net_gnf
             from football_combo_bets where user_id = $1
         ) football_all_bets`,
      [userId],
    );
    const row = statsResult.rows[0] ?? {};
    const footballStats = {
      totalBets: Number(row.total_bets ?? 0),
      pendingBets: Number(row.pending_bets ?? 0),
      wonBets: Number(row.won_bets ?? 0),
      lostBets: Number(row.lost_bets ?? 0),
      refundedBets: Number(row.refunded_bets ?? 0),
      stakesGNF: Number(row.stakes ?? 0),
      payoutsGNF: Number(row.payouts ?? 0),
      netGNF: Number(row.net ?? 0),
    };
    const games = await this.listPlayerGames(userId, { limit: 15 });
    return {
      player,
      kyc: kycSubmissions[0] ?? null,
      kycSubmissions,
      transactions,
      footballBets,
      footballStats,
      games,
    };
  }

  async listAllTransactions({ status = null, kind = null, userId = null, limit = 100 } = {}) {
    const values = [];
    const where = [];
    if (status) {
      values.push(status);
      where.push(`t.status = $${values.length}`);
    }
    if (kind) {
      values.push(kind);
      where.push(`t.kind = $${values.length}`);
    }
    if (userId) {
      values.push(userId);
      where.push(`t.user_id = $${values.length}`);
    }
    values.push(clampLimit(limit));
    const result = await this.pool.query(
      `select t.*, u.phone, u.display_name
         from transactions t
         join users u on u.id = t.user_id
         ${where.length ? `where ${where.join(' and ')}` : ''}
        order by t.created_at desc
        limit $${values.length}`,
      values,
    );
    return result.rows.map((row) => ({
      ...this._mapTransaction(row),
      phone: row.phone,
      displayName: row.display_name,
    }));
  }

  async getAdminStats() {
    const result = await this.pool.query(
      `select
         (select count(*) from users) as players,
         (select count(*) from tournaments where status in ('open', 'running')) as active_tournaments,
         (select count(*) from tournaments) as total_tournaments,
         (select count(*) from kyc_submissions where status = 'pending') as pending_kyc,
         (select count(*) from transactions where status = 'pending') as pending_transactions,
         (select count(*) from transactions where kind = 'withdrawal' and status = 'pending') as pending_withdrawals,
         (select count(*) from transactions where kind = 'deposit' and status = 'pending') as pending_deposits,
         (select coalesce(sum(amount_gnf), 0) from transactions where kind = 'deposit' and status = 'completed') as total_deposits,
         (select coalesce(sum(-amount_gnf), 0) from transactions where kind = 'withdrawal' and status = 'completed') as total_withdrawals,
         (select coalesce(sum(stake_gnf), 0) from casino_bets) as casino_stakes,
         (select coalesce(sum(payout_gnf), 0) from casino_bets) as casino_payouts,
         (select coalesce(sum(stake_gnf), 0) from aviator_bets where status <> 'refunded') as aviator_stakes,
         (select coalesce(sum(payout_gnf), 0) from aviator_bets where status <> 'refunded') as aviator_payouts,
         (select coalesce(sum(-amount_gnf), 0) from transactions where kind = 'entry_fee' and status = 'completed') as entry_fees,
         (select coalesce(sum(amount_gnf), 0) from transactions where kind = 'tournament_prize' and status = 'completed') as prizes_paid,
         (select coalesce(sum(-amount_gnf), 0) from transactions where kind = 'withdrawal' and status = 'pending') as pending_withdrawals_gnf,
         (select coalesce(sum(amount_gnf), 0) from transactions where kind = 'deposit' and status = 'pending') as pending_deposits_gnf`,
    );
    const row = result.rows[0] ?? {};
    const operatorsResult = await this.pool.query(
      `select operator, count(*) as count, coalesce(sum(amount_gnf), 0) as total
         from transactions
        where kind = 'deposit' and status = 'completed'
        group by operator`,
    );
    const operators = operatorsResult.rows
      .map((operator) => ({
        operator: operator.operator ?? 'Inconnu',
        depositsGNF: Number(operator.total),
        count: Number(operator.count),
      }))
      .sort((a, b) => b.depositsGNF - a.depositsGNF);

    const casinoStakesGNF =
      Number(row.casino_stakes) + Number(row.aviator_stakes ?? 0);
    const casinoPayoutsGNF =
      Number(row.casino_payouts) + Number(row.aviator_payouts ?? 0);
    const entryFeesGNF = Number(row.entry_fees);
    const prizesPaidGNF = Number(row.prizes_paid);
    const casinoRevenueGNF = casinoStakesGNF - casinoPayoutsGNF;
    return {
      players: Number(row.players),
      activeTournaments: Number(row.active_tournaments),
      totalTournaments: Number(row.total_tournaments),
      pendingKyc: Number(row.pending_kyc),
      pendingTransactions: Number(row.pending_transactions),
      pendingWithdrawals: Number(row.pending_withdrawals),
      pendingDeposits: Number(row.pending_deposits),
      pendingWithdrawalsGNF: Number(row.pending_withdrawals_gnf),
      pendingDepositsGNF: Number(row.pending_deposits_gnf),
      totalDepositsGNF: Number(row.total_deposits),
      totalWithdrawalsGNF: Number(row.total_withdrawals),
      casinoStakesGNF,
      casinoPayoutsGNF,
      casinoRevenueGNF,
      entryFeesGNF,
      prizesPaidGNF,
      totalVolumeGNF: casinoStakesGNF + entryFeesGNF,
      commissionGNF: casinoRevenueGNF + entryFeesGNF - prizesPaidGNF,
      operators,
    };
  }

  // --- Configuration globale de l'application joueur ----------------------

  _mapAppConfig(row) {
    let games = {};
    if (row?.games) {
      if (typeof row.games === 'string') {
        try {
          games = JSON.parse(row.games);
        } catch {
          games = {};
        }
      } else if (typeof row.games === 'object') {
        games = row.games;
      }
    }
    return {
      maintenanceEnabled: Boolean(row?.maintenance_enabled),
      maintenanceMessage:
        row?.maintenance_message || DEFAULT_MAINTENANCE_MESSAGE,
      announcement: row?.announcement || '',
      games: { ...defaultAppGames(), ...games },
      updatedAt: row?.updated_at ?? null,
      updatedBy: row?.updated_by ?? null,
    };
  }

  async getAppConfig() {
    const result = await this.pool.query(
      "select * from app_settings where id = 'default'",
    );
    if (!result.rowCount) {
      return { ...defaultAppConfig(), updatedAt: null, updatedBy: null };
    }
    return this._mapAppConfig(result.rows[0]);
  }

  async updateAppConfig(input, { updatedBy = null } = {}) {
    const current = await this.getAppConfig();
    const next = resolveAppConfig(input, current);
    const actor = updatedBy ? String(updatedBy).slice(0, 80) : null;
    const result = await this.pool.query(
      `insert into app_settings
         (id, maintenance_enabled, maintenance_message, announcement, games,
          updated_at, updated_by)
       values ('default', $1, $2, $3, $4::jsonb, now(), $5)
       on conflict (id) do update set
         maintenance_enabled = excluded.maintenance_enabled,
         maintenance_message = excluded.maintenance_message,
         announcement = excluded.announcement,
         games = excluded.games,
         updated_at = now(),
         updated_by = excluded.updated_by
       returning *`,
      [
        next.maintenanceEnabled,
        next.maintenanceMessage,
        next.announcement,
        JSON.stringify(next.games),
        actor,
      ],
    );
    return this._mapAppConfig(result.rows[0]);
  }

  // --- Journal d'audit ----------------------------------------------------

  async recordAdminAudit({
    actor,
    action,
    targetType = null,
    targetId = null,
    method,
    path,
    statusCode,
    details = null,
    ip = null,
    userAgent = null,
  }) {
    const id = newId('audit');
    const result = await this.pool.query(
      `insert into admin_audit_log
         (id, actor, action, target_type, target_id, method, path,
          status_code, details, ip, user_agent)
       values ($1, $2, $3, $4, $5, $6, $7, $8::int, $9::jsonb, $10, $11)
       returning created_at`,
      [
        id,
        String(actor ?? 'admin').trim().slice(0, 80) || 'admin',
        String(action ?? '').trim().slice(0, 80),
        targetType ? String(targetType).slice(0, 40) : null,
        targetId ? String(targetId).slice(0, 120) : null,
        String(method ?? 'GET').toUpperCase().slice(0, 10),
        String(path ?? '').slice(0, 300),
        Number.isInteger(Number(statusCode)) ? Number(statusCode) : 0,
        details == null ? null : JSON.stringify(details),
        ip ? String(ip).slice(0, 80) : null,
        userAgent ? String(userAgent).slice(0, 300) : null,
      ],
    );
    return {
      id,
      actor: String(actor ?? 'admin').trim().slice(0, 80) || 'admin',
      action: String(action ?? '').trim().slice(0, 80),
      targetType: targetType ? String(targetType).slice(0, 40) : null,
      targetId: targetId ? String(targetId).slice(0, 120) : null,
      method: String(method ?? 'GET').toUpperCase().slice(0, 10),
      path: String(path ?? '').slice(0, 300),
      statusCode: Number(statusCode) || 0,
      details: details ?? null,
      ip: ip ? String(ip).slice(0, 80) : null,
      userAgent: userAgent ? String(userAgent).slice(0, 300) : null,
      createdAt: result.rows[0]?.created_at ?? new Date(),
    };
  }

  async listAdminAudit({
    action = null,
    targetType = null,
    targetId = null,
    limit = 100,
    before = null,
  } = {}) {
    const values = [];
    const conditions = [];
    if (action) {
      values.push(action);
      conditions.push(`action = $${values.length}`);
    }
    if (targetType) {
      values.push(targetType);
      conditions.push(`target_type = $${values.length}`);
    }
    if (targetId) {
      values.push(targetId);
      conditions.push(`target_id = $${values.length}`);
    }
    const beforeDate = before ? new Date(before) : null;
    if (beforeDate && !Number.isNaN(beforeDate.getTime())) {
      values.push(beforeDate.toISOString());
      conditions.push(`created_at < $${values.length}::timestamptz`);
    }
    values.push(clampLimit(limit, 100, ADMIN_AUDIT_MAX_LIMIT));
    const result = await this.pool.query(
      `select *
         from admin_audit_log
        ${conditions.length ? `where ${conditions.join(' and ')}` : ''}
        order by created_at desc, id desc
        limit $${values.length}`,
      values,
    );
    return result.rows.map((row) => this._mapAdminAudit(row));
  }

  _mapAdminAudit(row) {
    let details = row.details ?? null;
    if (typeof details === 'string') {
      try {
        details = JSON.parse(details);
      } catch {
        details = null;
      }
    }
    return {
      id: row.id,
      actor: row.actor,
      action: row.action,
      targetType: row.target_type ?? null,
      targetId: row.target_id ?? null,
      method: row.method,
      path: row.path,
      statusCode: Number(row.status_code),
      details,
      ip: row.ip ?? null,
      userAgent: row.user_agent ?? null,
      createdAt: row.created_at,
    };
  }

  async placeCasinoBet({
    userId,
    amountGNF,
    payoutGNF,
    game,
    details,
    idempotencyKey,
  }) {
    const stakeGNF = toGnf(amountGNF);
    const payout = Number(payoutGNF);
    if (!Number.isSafeInteger(payout) || payout < 0) {
      throw new ApiError('invalid_payout', 'Gain invalide');
    }
    const key = normalizeIdempotencyKey(idempotencyKey);
    const gameCode = String(game ?? '').trim();
    if (!gameCode) throw new ApiError('invalid_game', 'Jeu inconnu');

    return withTransaction(this.pool, async (client) => {
      const existing = await client.query(
        'select * from casino_bets where user_id = $1 and idempotency_key = $2',
        [userId, key],
      );
      if (existing.rowCount) {
        const bet = this._mapCasinoBet(existing.rows[0]);
        const transaction = await client.query(
          'select * from transactions where id = $1',
          [bet.transactionId],
        );
        return {
          bet,
          transaction: transaction.rowCount
            ? this._mapTransaction(transaction.rows[0])
            : null,
          balanceGNF: bet.balanceAfterGNF,
          duplicated: true,
        };
      }

      const balance = await this._lockWallet(client, userId);
      if (balance < stakeGNF) {
        throw new ApiError('insufficient_funds', 'Solde insuffisant');
      }

      const netGNF = payout - stakeGNF;
      const balanceAfterGNF = balance + netGNF;
      await client.query(
        `update wallets set balance_gnf = balance_gnf + $1::bigint, updated_at = now()
          where user_id = $2`,
        [netGNF, userId],
      );

      const transactionId = newId('tx');
      const insertedTransaction = await client.query(
        `insert into transactions
           (id, user_id, kind, amount_gnf, status, reference, idempotency_key, settled_at)
         values ($1, $2, 'casino_bet', $3::bigint, 'completed', $4, $5, now())
         returning *`,
        [transactionId, userId, netGNF, gameCode, key],
      );

      const betId = newId('bet');
      const insertedBet = await client.query(
        `insert into casino_bets
           (id, user_id, game, stake_gnf, payout_gnf, net_gnf, balance_after_gnf,
            details, transaction_id, idempotency_key)
         values ($1, $2, $3, $4::bigint, $5::bigint, $6::bigint, $7::bigint,
                 $8::jsonb, $9, $10)
         returning *`,
        [
          betId,
          userId,
          gameCode,
          stakeGNF,
          payout,
          netGNF,
          balanceAfterGNF,
          JSON.stringify(details ?? {}),
          transactionId,
          key,
        ],
      );

      return {
        bet: this._mapCasinoBet(insertedBet.rows[0]),
        transaction: this._mapTransaction(insertedTransaction.rows[0]),
        balanceGNF: balanceAfterGNF,
        duplicated: false,
      };
    });
  }

  // --- Aviator ----------------------------------------------------------

  _mapAviatorBet(row) {
    return {
      id: row.id,
      roundId: row.round_id,
      userId: row.user_id,
      stakeGNF: Number(row.stake_gnf),
      autoCashoutCents:
        row.auto_cashout_cents == null
          ? null
          : Number(row.auto_cashout_cents),
      status: row.status,
      cashoutCents:
        row.cashout_cents == null ? null : Number(row.cashout_cents),
      payoutGNF: Number(row.payout_gnf),
      netGNF: Number(row.net_gnf),
      balanceAfterGNF: Number(row.balance_after_gnf),
      transactionId: row.transaction_id ?? null,
      payoutTransactionId: row.payout_transaction_id ?? null,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      settledAt: row.settled_at,
    };
  }

  async createAviatorRound(round) {
    const result = await this.pool.query(
      `insert into aviator_rounds
         (id, seed, seed_hash, crash_cents, status, waiting_started_at)
       values ($1, $2, $3, $4, 'waiting', $5)
       on conflict (id) do nothing
       returning *`,
      [
        round.id,
        round.seed,
        round.seedHash,
        Number(round.crashCents),
        round.waitingStartedAt instanceof Date
          ? round.waitingStartedAt
          : new Date(round.waitingStartedAt ?? Date.now()),
      ],
    );
    return result.rowCount ? result.rows[0] : null;
  }

  async recordAviatorFlight(roundId, at) {
    await this.pool.query(
      `update aviator_rounds
          set status = 'flying', flight_started_at = $2
        where id = $1`,
      [roundId, at instanceof Date ? at : new Date(at)],
    );
  }

  async recordAviatorCrash(roundId, { crashCents, crashedAt } = {}) {
    await this.pool.query(
      `update aviator_rounds
          set status = 'crashed',
              crash_cents = coalesce($2, crash_cents),
              crashed_at = $3
        where id = $1`,
      [
        roundId,
        Number.isInteger(crashCents) ? crashCents : null,
        crashedAt instanceof Date ? crashedAt : new Date(crashedAt ?? Date.now()),
      ],
    );
  }

  async closeStaleAviatorRounds() {
    const result = await this.pool.query(
      `update aviator_rounds
          set status = 'interrupted'
        where status in ('waiting', 'flying')`,
    );
    return result.rowCount ?? 0;
  }

  async recentAviatorRounds(limit = 20) {
    const result = await this.pool.query(
      `select * from aviator_rounds
        order by created_at desc
        limit $1`,
      [clampLimit(limit, 20, 100)],
    );
    return result.rows.map((row) => ({
      id: row.id,
      seed: row.seed,
      seedHash: row.seed_hash,
      crashCents: Number(row.crash_cents),
      status: row.status,
      waitingStartedAt: row.waiting_started_at,
      flightStartedAt: row.flight_started_at,
      crashedAt: row.crashed_at,
      createdAt: row.created_at,
    }));
  }

  async findAviatorBetByKey(userId, idempotencyKey) {
    const key =
      typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!key) return null;
    const result = await this.pool.query(
      'select * from aviator_bets where user_id = $1 and idempotency_key = $2',
      [userId, key],
    );
    return result.rowCount ? this._mapAviatorBet(result.rows[0]) : null;
  }

  async placeAviatorBet({
    userId,
    roundId,
    betId,
    amountGNF,
    autoCashoutCents = null,
    idempotencyKey,
  }) {
    const key = normalizeIdempotencyKey(idempotencyKey);
    const stakeGNF = Number(amountGNF);
    if (!Number.isInteger(stakeGNF) || stakeGNF < 100 || stakeGNF > 500000) {
      throw new ApiError('invalid_bet', 'Mise invalide : 100 à 500 000 GNF');
    }
    const auto =
      autoCashoutCents == null ? null : Math.round(Number(autoCashoutCents));
    if (
      auto != null &&
      (!Number.isInteger(auto) || auto < 101 || auto > 1000000)
    ) {
      throw new ApiError(
        'invalid_auto_cashout',
        'Encaissement automatique invalide',
      );
    }

    return withTransaction(this.pool, async (client) => {
      const existing = await client.query(
        'select * from aviator_bets where user_id = $1 and idempotency_key = $2',
        [userId, key],
      );
      if (existing.rowCount) {
        const bet = this._mapAviatorBet(existing.rows[0]);
        return {
          bet,
          transaction: null,
          balanceGNF: bet.balanceAfterGNF,
          duplicated: true,
        };
      }

      const sameRound = await client.query(
        'select 1 from aviator_bets where round_id = $1 and user_id = $2',
        [roundId, userId],
      );
      if (sameRound.rowCount) {
        throw new ApiError(
          'bet_exists',
          'Un seul pari par manche. Attendez la prochaine.',
          409,
        );
      }

      const balance = await this._lockWallet(client, userId);
      if (balance < stakeGNF) {
        throw new ApiError('insufficient_funds', 'Solde insuffisant');
      }
      const balanceAfterGNF = balance - stakeGNF;
      await client.query(
        `update wallets
            set balance_gnf = balance_gnf - $1::bigint, updated_at = now()
          where user_id = $2`,
        [stakeGNF, userId],
      );

      const transactionId = newId('tx');
      const insertedTransaction = await client.query(
        `insert into transactions
           (id, user_id, kind, amount_gnf, status, reference, idempotency_key, settled_at)
         values ($1, $2, 'casino_bet', $3::bigint, 'completed', 'aviator', $4, now())
         returning *`,
        [transactionId, userId, -stakeGNF, key],
      );

      const id = betId ?? newId('avbet');
      const inserted = await client.query(
        `insert into aviator_bets
           (id, round_id, user_id, stake_gnf, auto_cashout_cents, status,
            payout_gnf, net_gnf, balance_after_gnf, transaction_id,
            idempotency_key)
         values ($1, $2, $3, $4::bigint, $5, 'pending',
                 0, $6::bigint, $7::bigint, $8, $9)
         returning *`,
        [
          id,
          roundId,
          userId,
          stakeGNF,
          auto,
          -stakeGNF,
          balanceAfterGNF,
          transactionId,
          key,
        ],
      );

      return {
        bet: this._mapAviatorBet(inserted.rows[0]),
        transaction: this._mapTransaction(insertedTransaction.rows[0]),
        balanceGNF: balanceAfterGNF,
        duplicated: false,
      };
    });
  }

  async settleAviatorBet({ betId, cashoutCents, payoutGNF }) {
    const payout = Number(payoutGNF);
    if (!Number.isSafeInteger(payout) || payout < 0) {
      throw new ApiError('invalid_payout', 'Gain invalide');
    }
    const cents = Number(cashoutCents);
    if (!Number.isInteger(cents) || cents < 100) {
      throw new ApiError('invalid_payout', 'Multiplicateur invalide');
    }

    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from aviator_bets where id = $1 for update',
        [betId],
      );
      if (!found.rowCount) {
        throw new ApiError('bet_not_found', 'Pari introuvable', 404);
      }
      const bet = this._mapAviatorBet(found.rows[0]);
      if (bet.status === 'won') {
        let transaction = null;
        if (bet.payoutTransactionId) {
          const existing = await client.query(
            'select * from transactions where id = $1',
            [bet.payoutTransactionId],
          );
          transaction = existing.rowCount
            ? this._mapTransaction(existing.rows[0])
            : null;
        }
        return {
          bet,
          transaction,
          balanceGNF: bet.balanceAfterGNF,
          duplicated: true,
        };
      }
      if (bet.status !== 'pending' && bet.status !== 'settling') {
        throw new ApiError('bet_closed', 'Ce pari est déjà réglé', 409);
      }

      const balance = await this._lockWallet(client, bet.userId);
      const balanceAfterGNF = balance + payout;
      await client.query(
        `update wallets
            set balance_gnf = balance_gnf + $1::bigint, updated_at = now()
          where user_id = $2`,
        [payout, bet.userId],
      );

      const transactionId = newId('tx');
      const insertedTransaction = await client.query(
        `insert into transactions
           (id, user_id, kind, amount_gnf, status, reference, idempotency_key, settled_at)
         values ($1, $2, 'casino_bet', $3::bigint, 'completed', 'aviator', $4, now())
         returning *`,
        [transactionId, bet.userId, payout, `${betId}:cashout`],
      );

      const updated = await client.query(
        `update aviator_bets
            set status = 'won',
                cashout_cents = $2,
                payout_gnf = $3::bigint,
                net_gnf = $3::bigint - stake_gnf,
                balance_after_gnf = $4::bigint,
                payout_transaction_id = $5,
                settled_at = now()
          where id = $1
          returning *`,
        [betId, cents, payout, balanceAfterGNF, transactionId],
      );

      return {
        bet: this._mapAviatorBet(updated.rows[0]),
        transaction: this._mapTransaction(insertedTransaction.rows[0]),
        balanceGNF: balanceAfterGNF,
        duplicated: false,
      };
    });
  }

  async loseAviatorBets(roundId) {
    const result = await this.pool.query(
      `update aviator_bets
          set status = 'lost', settled_at = now()
        where round_id = $1 and status = 'pending'`,
      [roundId],
    );
    return result.rowCount ?? 0;
  }

  async refundPendingAviatorBets() {
    return withTransaction(this.pool, async (client) => {
      const pending = await client.query(
        `select * from aviator_bets where status = 'pending' for update`,
      );
      let refunded = 0;
      for (const row of pending.rows) {
        const bet = this._mapAviatorBet(row);
        const balance = await this._lockWallet(client, bet.userId);
        const balanceAfterGNF = balance + bet.stakeGNF;
        await client.query(
          `update wallets
              set balance_gnf = balance_gnf + $1::bigint, updated_at = now()
            where user_id = $2`,
          [bet.stakeGNF, bet.userId],
        );
        const transactionId = newId('tx');
        await client.query(
          `insert into transactions
             (id, user_id, kind, amount_gnf, status, reference, idempotency_key, settled_at)
           values ($1, $2, 'casino_bet', $3::bigint, 'completed', 'aviator', $4, now())`,
          [transactionId, bet.userId, bet.stakeGNF, `${bet.id}:refund`],
        );
        await client.query(
          `update aviator_bets
              set status = 'refunded',
                  payout_gnf = stake_gnf,
                  net_gnf = 0,
                  balance_after_gnf = $2::bigint,
                  payout_transaction_id = $3,
                  settled_at = now()
            where id = $1`,
          [bet.id, balanceAfterGNF, transactionId],
        );
        refunded += 1;
      }
      return refunded;
    });
  }

  _mapCasinoBet(row) {
    let details = row.details;
    if (typeof details === 'string') {
      try {
        details = JSON.parse(details);
      } catch (_) {
        details = {};
      }
    }
    return {
      id: row.id,
      userId: row.user_id,
      game: row.game,
      stakeGNF: Number(row.stake_gnf),
      payoutGNF: Number(row.payout_gnf),
      netGNF: Number(row.net_gnf),
      balanceAfterGNF: Number(row.balance_after_gnf),
      details: details ?? {},
      transactionId: row.transaction_id,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
    };
  }

  async _findTransactionByKey(client, userId, key) {
    if (!key) return null;
    const result = await client.query(
      'select * from transactions where user_id = $1 and idempotency_key = $2',
      [userId, key],
    );
    if (!result.rowCount) return null;
    return this._mapTransaction(result.rows[0]);
  }

  _mapTransaction(row) {
    return {
      id: row.id,
      userId: row.user_id,
      kind: row.kind,
      amountGNF: Number(row.amount_gnf),
      status: row.status,
      operator: row.operator,
      phoneNumber: row.phone_number,
      reference: row.reference,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      settledAt: row.settled_at,
    };
  }

  async createDeposit({ userId, amountGNF, operator, phoneNumber, idempotencyKey }) {
    const amount = toGnf(amountGNF);
    return withTransaction(this.pool, async (client) => {
      const duplicate = await this._findTransactionByKey(client, userId, idempotencyKey);
      const balance = await this._lockWallet(client, userId);
      if (duplicate) return { transaction: duplicate, balanceGNF: balance, duplicated: true };

      const id = newId('tx');
      const inserted = await client.query(
        `insert into transactions (id, user_id, kind, amount_gnf, status, operator, phone_number, idempotency_key)
         values ($1, $2, 'deposit', $3::bigint, 'pending', $4, $5, $6) returning *`,
        [id, userId, amount, operator ?? null, phoneNumber ?? null, idempotencyKey ?? null],
      );
      return {
        transaction: this._mapTransaction(inserted.rows[0]),
        balanceGNF: balance,
        duplicated: false,
      };
    });
  }

  async attachDepositReference({ userId, depositId, reference }) {
    const normalized = normalizePaymentReference(reference);
    if (!normalized) {
      throw new ApiError(
        'invalid_reference',
        'Identifiant de transaction Mobile Money invalide',
      );
    }
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        `select * from transactions
          where id = $1 and user_id = $2
          for update`,
        [depositId, userId],
      );
      const row = found.rows[0];
      if (!row) throw new ApiError('deposit_not_found', 'Dépôt inconnu', 404);
      if (row.kind !== 'deposit') {
        throw new ApiError('invalid_kind', 'Cette opération n’est pas un dépôt');
      }
      if (row.status !== 'pending') {
        throw new ApiError('invalid_state', 'Ce dépôt a déjà été traité', 409);
      }
      if (row.reference) {
        if (row.reference === normalized) return this._mapTransaction(row);
        throw new ApiError(
          'reference_locked',
          'Une référence est déjà enregistrée pour ce dépôt',
          409,
        );
      }

      const reused = await client.query(
        `select id from transactions
          where kind = 'deposit' and reference = $1 and id <> $2
          limit 1`,
        [normalized, depositId],
      );
      if (reused.rowCount) {
        throw new ApiError(
          'duplicate_reference',
          'Cet identifiant de transaction est déjà utilisé',
          409,
        );
      }

      try {
        const updated = await client.query(
          `update transactions set reference = $1 where id = $2 returning *`,
          [normalized, depositId],
        );
        return this._mapTransaction(updated.rows[0]);
      } catch (error) {
        // Filet de sécurité si deux requêtes concurrentes passent le contrôle
        // ci-dessus : l'index unique partiel refuse la seconde écriture.
        if (error?.code === '23505') {
          throw new ApiError(
            'duplicate_reference',
            'Cet identifiant de transaction est déjà utilisé',
            409,
          );
        }
        throw error;
      }
    });
  }

  async createWithdrawal({ userId, amountGNF, phoneNumber, idempotencyKey }) {
    const amount = toGnf(amountGNF);
    return withTransaction(this.pool, async (client) => {
      const duplicate = await this._findTransactionByKey(client, userId, idempotencyKey);
      const balance = await this._lockWallet(client, userId);
      if (duplicate) return { transaction: duplicate, balanceGNF: balance, duplicated: true };
      if (this.requireKyc) {
        const kyc = await client.query(
          `select status from kyc_submissions
            where user_id = $1
            order by submitted_at desc
            limit 1`,
          [userId],
        );
        if (kyc.rows[0]?.status !== 'verified') {
          throw new ApiError(
            'kyc_required',
            'Vérifiez votre identité (KYC) avant de demander un retrait',
            403,
          );
        }
      }
      if (balance < amount) {
        throw new ApiError('insufficient_funds', 'Solde insuffisant');
      }

      await client.query(
        'update wallets set balance_gnf = balance_gnf - $1::bigint, updated_at = now() where user_id = $2',
        [amount, userId],
      );
      const inserted = await client.query(
        `insert into transactions (id, user_id, kind, amount_gnf, status, phone_number, idempotency_key)
         values ($1, $2, 'withdrawal', $3::bigint, 'pending', $4, $5) returning *`,
        [newId('tx'), userId, -amount, phoneNumber ?? null, idempotencyKey ?? null],
      );
      return {
        transaction: this._mapTransaction(inserted.rows[0]),
        balanceGNF: balance - amount,
        duplicated: false,
      };
    });
  }

  async _lockWallet(client, userId) {
    const result = await client.query(
      'select balance_gnf from wallets where user_id = $1 for update',
      [userId],
    );
    if (!result.rowCount) throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
    return Number(result.rows[0].balance_gnf);
  }

  async _settle(transactionId, action) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from transactions where id = $1 for update',
        [transactionId],
      );
      if (!found.rowCount) {
        throw new ApiError('transaction_not_found', 'Opération inconnue', 404);
      }
      const row = found.rows[0];
      if (row.status !== 'pending') {
        throw new ApiError('invalid_state', 'Opération déjà traitée', 409);
      }
      const amount = Number(row.amount_gnf);
      if (action === 'confirm' && amount > 0) {
        await client.query(
          'update wallets set balance_gnf = balance_gnf + $1::bigint, updated_at = now() where user_id = $2',
          [amount, row.user_id],
        );
      }
      if (action === 'cancel' && amount < 0) {
        await client.query(
          'update wallets set balance_gnf = balance_gnf + $1::bigint, updated_at = now() where user_id = $2',
          [-amount, row.user_id],
        );
      }
      const updated = await client.query(
        `update transactions set status = $1, settled_at = now() where id = $2 returning *`,
        [action === 'confirm' ? 'completed' : 'cancelled', transactionId],
      );
      const wallet = await client.query('select balance_gnf from wallets where user_id = $1', [
        row.user_id,
      ]);
      return {
        transaction: this._mapTransaction(updated.rows[0]),
        balanceGNF: Number(wallet.rows[0].balance_gnf),
      };
    });
  }

  confirmTransaction(transactionId) {
    return this._settle(transactionId, 'confirm');
  }

  cancelTransaction(transactionId) {
    return this._settle(transactionId, 'cancel');
  }

  async getTransaction(transactionId) {
    const result = await this.pool.query(
      'select * from transactions where id = $1',
      [transactionId],
    );
    if (!result.rowCount) {
      throw new ApiError('transaction_not_found', 'Opération inconnue', 404);
    }
    return this._mapTransaction(result.rows[0]);
  }

  /** Archive une partie terminée (upsert : rejouer l'archive est sans effet). */
  async recordGame(state) {
    const toTimestamp = (ms) => (Number.isFinite(ms) ? new Date(ms) : null);
    const values = [
      state.gameId,
      state.gameType ?? 'chess',
      state.players?.white ?? null,
      state.players?.black ?? null,
      state.result?.status ?? 'playing',
      state.result?.reason ?? 'none',
      state.result?.winner ?? null,
      state.result?.moveCount ?? state.moveCount ?? 0,
      toTimestamp(state.startedAt),
      toTimestamp(state.finishedAt),
      JSON.stringify(state),
    ];
    const result = await this.pool.query(
      `insert into games
         (id, game, white_user_id, black_user_id, result_status, result_reason,
          winner, move_count, started_at, finished_at, state)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
       on conflict (id) do update set
         result_status = excluded.result_status,
         result_reason = excluded.result_reason,
         winner        = excluded.winner,
         move_count    = excluded.move_count,
         finished_at   = excluded.finished_at,
         state         = excluded.state
       returning *`,
      values,
    );
    return this._mapGame(result.rows[0]);
  }

  /** Supprime une partie jamais jouée (en attente annulée ou expirée). */
  async deleteGame(gameId) {
    const result = await this.pool.query('delete from games where id = $1', [
      String(gameId),
    ]);
    return result.rowCount > 0;
  }

  async listGames(userId, { limit = 20 } = {}) {
    const result = await this.pool.query(
      `select g.*, wu.display_name as white_name, bu.display_name as black_name
         from games g
         left join users wu on wu.id = g.white_user_id
         left join users bu on bu.id = g.black_user_id
        where g.finished_at is not null
          and (g.white_user_id = $1 or g.black_user_id = $1)
        order by g.finished_at desc nulls last, g.created_at desc
        limit $2`,
      [userId, Math.max(1, Math.min(Number(limit) || 20, 100))],
    );
    return result.rows.map((row) => this._mapGame(row));
  }

  /**
   * Toutes les parties d'un joueur (terminées, en cours ou en attente), de la
   * plus récente à la plus ancienne, pour la fiche joueur administrateur.
   */
  async listPlayerGames(userId, { limit = 20 } = {}) {
    const result = await this.pool.query(
      `select g.*, wu.display_name as white_name, bu.display_name as black_name
         from games g
         left join users wu on wu.id = g.white_user_id
         left join users bu on bu.id = g.black_user_id
        where g.white_user_id = $1 or g.black_user_id = $1
        order by coalesce(g.finished_at, g.created_at) desc, g.created_at desc
        limit $2`,
      [userId, Math.max(1, Math.min(Number(limit) || 20, 100))],
    );
    return result.rows.map((row) => this._mapGame(row));
  }

  /**
   * Parties non terminées, pour la reprise après redémarrage. On ne renvoie
   * que celles qui ont un état sérialisé exploitable.
   */
  async listActiveGames() {
    const result = await this.pool.query(
      `select * from games
        where finished_at is null
        order by created_at asc`,
    );
    return result.rows.map((row) => this._mapGame(row));
  }

  async getGame(gameId) {
    const result = await this.pool.query('select * from games where id = $1', [gameId]);
    if (!result.rowCount) throw new ApiError('game_not_found', 'Partie inconnue', 404);
    return this._mapGame(result.rows[0]);
  }

  _mapGame(row) {
    return {
      id: row.id,
      game: row.game,
      whiteUserId: row.white_user_id,
      blackUserId: row.black_user_id,
      whiteName: row.white_name ?? null,
      blackName: row.black_name ?? null,
      resultStatus: row.result_status,
      resultReason: row.result_reason,
      winner: row.winner,
      moveCount: Number(row.move_count),
      startedAt: row.started_at instanceof Date ? row.started_at.getTime() : row.started_at,
      finishedAt: row.finished_at instanceof Date ? row.finished_at.getTime() : row.finished_at,
      state: row.state,
      createdAt: row.created_at instanceof Date ? row.created_at.getTime() : row.created_at,
    };
  }

  // --- KYC ---------------------------------------------------------------

  _mapKyc(row) {
    const birthDate =
      row.date_of_birth instanceof Date
        ? row.date_of_birth.toISOString().slice(0, 10)
        : String(row.date_of_birth ?? '').slice(0, 10);
    return {
      id: row.id,
      userId: row.user_id,
      fullName: row.full_name,
      dateOfBirth: birthDate,
      idType: row.id_type,
      idNumberHash: row.id_number_hash,
      idNumberLast4: row.id_number_last4,
      documentMimeType: row.document_mime,
      documentBase64: row.document_data,
      status: row.status,
      rejectionReason: row.rejection_reason,
      submittedAt: row.submitted_at,
      reviewedAt: row.reviewed_at,
      phone: row.phone ?? row.account_phone ?? null,
      email: row.email ?? null,
      displayName: row.display_name ?? null,
    };
  }

  async getKycStatus(userId) {
    const result = await this.pool.query(
      `select status from kyc_submissions
        where user_id = $1
        order by submitted_at desc
        limit 1`,
      [userId],
    );
    return result.rows[0]?.status ?? 'not_submitted';
  }

  async getKycSubmission(userId) {
    const result = await this.pool.query(
      `select * from kyc_submissions
        where user_id = $1
        order by submitted_at desc
        limit 1`,
      [userId],
    );
    return result.rowCount ? this._mapKyc(result.rows[0]) : null;
  }

  async submitKyc({ userId, ...input }) {
    const validated = validateKycInput(input);
    return withTransaction(this.pool, async (client) => {
      const user = await client.query('select id from users where id = $1 for update', [
        userId,
      ]);
      if (!user.rowCount) {
        throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
      }
      const latest = await client.query(
        `select status from kyc_submissions
          where user_id = $1
          order by submitted_at desc
          limit 1
          for update`,
        [userId],
      );
      const status = latest.rows[0]?.status;
      if (status === 'pending') {
        throw new ApiError(
          'kyc_pending',
          'Votre dossier est déjà en cours de vérification',
          409,
        );
      }
      if (status === 'verified') {
        throw new ApiError(
          'kyc_already_verified',
          'Votre identité est déjà vérifiée',
          409,
        );
      }
      const inserted = await client.query(
        `insert into kyc_submissions
           (id, user_id, phone, full_name, date_of_birth, id_type, id_number_hash,
            id_number_last4, document_mime, document_data)
         values ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10)
         returning *`,
        [
          newId('kyc'),
          userId,
          validated.phone,
          validated.fullName,
          validated.dateOfBirth,
          validated.idType,
          validated.idNumberHash,
          validated.idNumberLast4,
          validated.documentMimeType,
          validated.documentBase64,
        ],
      );
      return this._mapKyc(inserted.rows[0]);
    });
  }

  async listKycSubmissions({ status = null, limit = 100 } = {}) {
    const values = [];
    let where = '';
    if (status) {
      values.push(status);
      where = 'where k.status = $1';
    }
    values.push(Math.max(1, Math.min(Number(limit) || 100, 200)));
    const result = await this.pool.query(
      `select k.*, u.phone as account_phone, u.email, u.display_name
         from kyc_submissions k
         join users u on u.id = k.user_id
         ${where}
        order by k.submitted_at asc
        limit $${values.length}`,
      values,
    );
    return result.rows.map((row) => this._mapKyc(row));
  }

  async getKycDocument(submissionId) {
    const result = await this.pool.query(
      'select document_mime, document_data from kyc_submissions where id = $1',
      [submissionId],
    );
    if (!result.rowCount) {
      throw new ApiError('kyc_not_found', 'Dossier KYC inconnu', 404);
    }
    return {
      mimeType: result.rows[0].document_mime,
      data: Buffer.from(result.rows[0].document_data, 'base64'),
    };
  }

  async reviewKyc(submissionId, { decision, reason = null } = {}) {
    if (decision !== 'verified' && decision !== 'rejected') {
      throw new ApiError('invalid_decision', 'Décision invalide');
    }
    if (decision === 'rejected' && !String(reason ?? '').trim()) {
      throw new ApiError('missing_reason', 'Motif de refus obligatoire');
    }
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from kyc_submissions where id = $1 for update',
        [submissionId],
      );
      if (!found.rowCount) {
        throw new ApiError('kyc_not_found', 'Dossier KYC inconnu', 404);
      }
      if (found.rows[0].status !== 'pending') {
        throw new ApiError('kyc_already_reviewed', 'Dossier déjà traité', 409);
      }
      const updated = await client.query(
        `update kyc_submissions
            set status = $1,
                rejection_reason = $2,
                reviewed_at = now()
          where id = $3
          returning *`,
        [
          decision,
          decision === 'rejected' ? String(reason).trim().slice(0, 500) : null,
          submissionId,
        ],
      );
      return this._mapKyc(updated.rows[0]);
    });
  }

  // --- Classement et statistiques ---------------------------------------

  async getPlayerStats(userId) {
    const user = await this.pool.query('select display_name from users where id = $1', [
      userId,
    ]);
    if (!user.rowCount) {
      throw new ApiError('user_not_found', 'Utilisateur inconnu', 404);
    }
    const result = await this.pool.query(
      `select
         count(g.id) as games,
         coalesce(sum(case
           when (g.winner = 'white' and g.white_user_id = $1)
             or (g.winner = 'black' and g.black_user_id = $1)
           then 1 else 0 end), 0) as wins,
         coalesce(sum(case
           when g.result_status = 'draw' then 1 else 0 end), 0) as draws,
         coalesce(sum(case
           when g.result_status <> 'draw' and g.winner is not null
             and not ((g.winner = 'white' and g.white_user_id = $1)
               or (g.winner = 'black' and g.black_user_id = $1))
           then 1 else 0 end), 0) as losses
       from games g
      where g.finished_at is not null
        and (g.white_user_id = $1 or g.black_user_id = $1)`,
      [userId],
    );
    const row = result.rows[0];
    const wins = Number(row.wins);
    const draws = Number(row.draws);
    return {
      userId,
      displayName: user.rows[0].display_name,
      games: Number(row.games),
      wins,
      draws,
      losses: Number(row.losses),
      points: wins * 3 + draws,
    };
  }

  async listLeaderboard({ limit = 20 } = {}) {
    const result = await this.pool.query(
      `select
         u.id as user_id,
         u.display_name,
         count(g.id) as games,
         coalesce(sum(case
           when (g.winner = 'white' and g.white_user_id = u.id)
             or (g.winner = 'black' and g.black_user_id = u.id)
           then 1 else 0 end), 0) as wins,
         coalesce(sum(case
           when g.result_status = 'draw' then 1 else 0 end), 0) as draws,
         coalesce(sum(case
           when g.result_status <> 'draw' and g.winner is not null
             and not ((g.winner = 'white' and g.white_user_id = u.id)
               or (g.winner = 'black' and g.black_user_id = u.id))
           then 1 else 0 end), 0) as losses
       from users u
       join games g
         on (g.white_user_id = u.id or g.black_user_id = u.id)
        and g.finished_at is not null
      group by u.id, u.display_name
      order by wins desc, draws desc, games asc, u.display_name asc
      limit $1`,
      [Math.max(1, Math.min(Number(limit) || 20, 200))],
    );
    return result.rows.map((row, index) => {
      const wins = Number(row.wins);
      const draws = Number(row.draws);
      return {
        userId: row.user_id,
        displayName: row.display_name,
        games: Number(row.games),
        wins,
        draws,
        losses: Number(row.losses),
        points: wins * 3 + draws,
        rank: index + 1,
      };
    });
  }

  async listTournaments() {
    // Deux requêtes plutôt qu'une sous-requête corrélée : plus lisible et
    // portable d'un moteur PostgreSQL à l'autre.
    const tournaments = await this.pool.query(
      'select * from tournaments order by created_at desc',
    );
    const counts = await this.pool.query(
      'select tournament_id, count(*) as players from tournament_entries group by tournament_id',
    );
    const playersById = new Map(
      counts.rows.map((row) => [row.tournament_id, Number(row.players)]),
    );
    return tournaments.rows.map((row) =>
      this._mapTournament(row, playersById.get(row.id) ?? 0),
    );
  }

  async getTournament(tournamentId) {
    const result = await this.pool.query('select * from tournaments where id = $1', [
      tournamentId,
    ]);
    if (!result.rowCount) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    const count = await this.pool.query(
      'select count(*) as players from tournament_entries where tournament_id = $1',
      [tournamentId],
    );
    return this._mapTournament(result.rows[0], Number(count.rows[0].players));
  }

  async joinTournament({ userId, tournamentId, idempotencyKey }) {
    return withTransaction(this.pool, async (client) => {
      const duplicate = await this._findTransactionByKey(client, userId, idempotencyKey);
      if (duplicate) {
        return {
          tournament: await this.getTournament(tournamentId),
          transaction: duplicate,
          balanceGNF: await this.getWallet(userId),
          duplicated: true,
        };
      }

      // Le verrou sur la ligne du tournoi sérialise les inscriptions : deux
      // joueurs qui cliquent en même temps ne peuvent pas dépasser 32 places.
      const found = await client.query('select * from tournaments where id = $1 for update', [
        tournamentId,
      ]);
      if (!found.rowCount) throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
      const tournament = this._mapTournament(found.rows[0], 0);

      if (tournament.status !== 'open') {
        throw new ApiError('tournament_closed', 'Les inscriptions sont fermées', 409);
      }
      const already = await client.query(
        'select id from tournament_entries where tournament_id = $1 and user_id = $2',
        [tournamentId, userId],
      );
      if (already.rowCount) {
        throw new ApiError('already_joined', 'Vous êtes déjà inscrit à ce tournoi', 409);
      }
      const count = await client.query(
        'select count(*) as total from tournament_entries where tournament_id = $1',
        [tournamentId],
      );
      if (Number(count.rows[0].total) >= tournament.maxPlayers) {
        throw new ApiError('tournament_full', 'Le tournoi est complet', 409);
      }

      const balance = await this._lockWallet(client, userId);
      if (balance < tournament.entryFeeGnf) {
        throw new ApiError(
          'insufficient_funds',
          `Solde insuffisant (${tournament.entryFeeGnf} GNF requis)`,
        );
      }

      const transactionId = newId('tx');
      await client.query(
        `insert into transactions
           (id, user_id, kind, amount_gnf, status, reference, idempotency_key, settled_at)
         values ($1, $2, 'entry_fee', $3::bigint, 'completed', $4, $5, now())`,
        [transactionId, userId, -tournament.entryFeeGnf, tournamentId, idempotencyKey ?? null],
      );
      await client.query(
        'update wallets set balance_gnf = balance_gnf - $1::bigint, updated_at = now() where user_id = $2',
        [tournament.entryFeeGnf, userId],
      );
      await client.query(
        'update tournaments set prize_pool_gnf = prize_pool_gnf + $1 where id = $2',
        [tournament.entryFeeGnf, tournamentId],
      );
      await client.query(
        'insert into tournament_entries (id, tournament_id, user_id, paid_transaction_id) values ($1, $2, $3, $4)',
        [newId('entry'), tournamentId, userId, transactionId],
      );

      const updated = await this.getTournament(tournamentId);
      const wallet = await this.getWallet(userId);
      return {
        tournament: updated,
        transaction: {
          id: transactionId,
          userId,
          kind: 'entry_fee',
          amountGNF: -tournament.entryFeeGnf,
          status: 'completed',
          reference: tournamentId,
          idempotencyKey: idempotencyKey ?? null,
        },
        balanceGNF: wallet,
        duplicated: false,
      };
    });
  }

  // --- Administration des tournois ---------------------------------------

  async createTournament(input) {
    const fields = validateTournamentFields(input, { requireName: true });
    const id = newId('tournament');
    const result = await this.pool.query(
      `insert into tournaments
         (id, name, game, format, entry_fee_gnf, max_players, rounds,
          move_time_ms, status, prize_pool_gnf, starts_at)
       values ($1, $2, $3, $4, $5::bigint, $6, $7, $8, 'open', $9::bigint, $10)
       returning *`,
      [
        id,
        fields.name,
        fields.game,
        fields.format,
        fields.entryFeeGnf,
        fields.maxPlayers,
        fields.rounds,
        fields.moveTimeMs,
        fields.prizePoolGnf,
        fields.startsAt,
      ],
    );
    return this._mapTournament(result.rows[0], 0);
  }

  async updateTournament(tournamentId, input) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from tournaments where id = $1 for update',
        [tournamentId],
      );
      if (!found.rowCount) {
        throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
      }
      const current = this._mapTournament(found.rows[0], 0);
      const fields = validateTournamentFields(input, { requireName: false });

      if (input?.status !== undefined) {
        const status = String(input.status);
        if (!TOURNAMENT_EDITABLE_STATUSES.has(status)) {
          throw new ApiError(
            'invalid_status',
            'Utilisez la clôture ou l’annulation pour terminer un tournoi',
          );
        }
        fields.status = status;
      }
      if (Object.keys(fields).length === 0) {
        throw new ApiError('no_changes', 'Aucune modification fournie');
      }

      const count = await client.query(
        'select count(*) as total from tournament_entries where tournament_id = $1',
        [tournamentId],
      );
      const players = Number(count.rows[0].total);
      if (
        players > 0 &&
        ((fields.entryFeeGnf !== undefined &&
          fields.entryFeeGnf !== current.entryFeeGnf) ||
          (fields.maxPlayers !== undefined && fields.maxPlayers < players))
      ) {
        throw new ApiError(
          'tournament_started',
          'Les inscriptions ont commencé : frais et capacité ne sont plus modifiables',
          409,
        );
      }

      const columns = {
        name: 'name',
        game: 'game',
        format: 'format',
        entryFeeGnf: 'entry_fee_gnf',
        maxPlayers: 'max_players',
        rounds: 'rounds',
        moveTimeMs: 'move_time_ms',
        prizePoolGnf: 'prize_pool_gnf',
        startsAt: 'starts_at',
        status: 'status',
      };
      const values = [];
      const sets = [];
      for (const [key, column] of Object.entries(columns)) {
        if (fields[key] === undefined) continue;
        values.push(fields[key]);
        sets.push(`${column} = $${values.length}`);
      }
      values.push(tournamentId);
      const updated = await client.query(
        `update tournaments set ${sets.join(', ')}
          where id = $${values.length}
          returning *`,
        values,
      );
      return this._mapTournament(updated.rows[0], players);
    });
  }

  async listTournamentEntries(tournamentId) {
    const tournament = await this.pool.query(
      'select id from tournaments where id = $1',
      [tournamentId],
    );
    if (!tournament.rowCount) {
      throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
    }
    const result = await this.pool.query(
      `select te.user_id, te.paid_transaction_id, te.created_at,
              u.display_name, u.phone,
              coalesce(w.balance_gnf, 0) as balance_gnf
         from tournament_entries te
         join users u on u.id = te.user_id
         left join wallets w on w.user_id = te.user_id
        where te.tournament_id = $1
        order by te.created_at asc`,
      [tournamentId],
    );
    const kyc = await this.pool.query(
      'select user_id, status, submitted_at from kyc_submissions order by submitted_at asc',
    );
    const latestKyc = new Map();
    for (const row of kyc.rows) latestKyc.set(row.user_id, row.status);

    return result.rows.map((row) => ({
      userId: row.user_id,
      displayName: row.display_name,
      phone: row.phone,
      balanceGNF: Number(row.balance_gnf),
      kycStatus: latestKyc.get(row.user_id) ?? 'not_submitted',
      paidTransactionId: row.paid_transaction_id,
      joinedAt: row.created_at,
    }));
  }

  async settleTournament(tournamentId, { winners } = {}) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from tournaments where id = $1 for update',
        [tournamentId],
      );
      if (!found.rowCount) {
        throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
      }
      const row = found.rows[0];
      const tournament = this._mapTournament(row, 0);
      if (tournament.status === 'finished') {
        throw new ApiError('tournament_finished', 'Tournoi déjà clôturé', 409);
      }
      if (tournament.status === 'cancelled') {
        throw new ApiError('tournament_cancelled', 'Tournoi annulé', 409);
      }
      if (!Array.isArray(winners) || winners.length === 0) {
        throw new ApiError('invalid_winners', 'Indiquez au moins un gagnant');
      }

      const entries = await client.query(
        'select user_id from tournament_entries where tournament_id = $1',
        [tournamentId],
      );
      const registered = new Set(entries.rows.map((entry) => entry.user_id));
      const seen = new Set();
      let totalPaidGNF = 0;
      for (const winner of winners) {
        const userId = String(winner?.userId ?? '');
        const amountGNF = Number(winner?.amountGNF);
        if (!userId || seen.has(userId)) {
          throw new ApiError('invalid_winners', 'Gagnant en double ou identifiant manquant');
        }
        if (!Number.isSafeInteger(amountGNF) || amountGNF <= 0) {
          throw new ApiError('invalid_prize', 'Montant du prix invalide');
        }
        if (!registered.has(userId)) {
          throw new ApiError(
            'player_not_registered',
            'Un gagnant ne participe pas à ce tournoi',
          );
        }
        seen.add(userId);
        totalPaidGNF += amountGNF;
      }
      if (totalPaidGNF > tournament.prizePoolGnf) {
        throw new ApiError(
          'prize_exceeds_pool',
          `La cagnotte disponible est de ${tournament.prizePoolGnf} GNF`,
        );
      }

      const payouts = [];
      for (const winner of winners) {
        const userId = String(winner.userId);
        const amountGNF = Number(winner.amountGNF);
        const transactionId = newId('tx');
        await client.query(
          `insert into transactions
             (id, user_id, kind, amount_gnf, status, reference, settled_at)
           values ($1, $2, 'tournament_prize', $3::bigint, 'completed', $4, now())`,
          [transactionId, userId, amountGNF, tournamentId],
        );
        await client.query(
          'update wallets set balance_gnf = balance_gnf + $1::bigint, updated_at = now() where user_id = $2',
          [amountGNF, userId],
        );
        payouts.push({ userId, amountGNF, transactionId });
      }
      await client.query(
        `update tournaments set status = 'finished' where id = $1`,
        [tournamentId],
      );
      const count = await client.query(
        'select count(*) as total from tournament_entries where tournament_id = $1',
        [tournamentId],
      );

      return {
        tournament: this._mapTournament(
          { ...row, status: 'finished' },
          Number(count.rows[0].total),
        ),
        payouts,
        totalPaidGNF,
        remainingPrizePoolGNF: tournament.prizePoolGnf - totalPaidGNF,
      };
    });
  }

  async cancelTournament(tournamentId) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from tournaments where id = $1 for update',
        [tournamentId],
      );
      if (!found.rowCount) {
        throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
      }
      const row = found.rows[0];
      if (row.status === 'finished') {
        throw new ApiError('tournament_finished', 'Tournoi déjà clôturé', 409);
      }
      if (row.status === 'cancelled') {
        throw new ApiError('tournament_cancelled', 'Tournoi déjà annulé', 409);
      }

      const entries = await client.query(
        `select te.user_id, t.amount_gnf
           from tournament_entries te
           join transactions t on t.id = te.paid_transaction_id
          where te.tournament_id = $1`,
        [tournamentId],
      );
      const refunds = [];
      let refundedGNF = 0;
      for (const entry of entries.rows) {
        const amountGNF = Math.abs(Number(entry.amount_gnf));
        if (amountGNF <= 0) continue;
        const transactionId = newId('tx');
        await client.query(
          `insert into transactions
             (id, user_id, kind, amount_gnf, status, reference, settled_at)
           values ($1, $2, 'entry_refund', $3::bigint, 'completed', $4, now())`,
          [transactionId, entry.user_id, amountGNF, tournamentId],
        );
        await client.query(
          'update wallets set balance_gnf = balance_gnf + $1::bigint, updated_at = now() where user_id = $2',
          [amountGNF, entry.user_id],
        );
        refundedGNF += amountGNF;
        refunds.push({ userId: entry.user_id, amountGNF, transactionId });
      }
      await client.query(
        `update tournaments set status = 'cancelled' where id = $1`,
        [tournamentId],
      );
      const count = await client.query(
        'select count(*) as total from tournament_entries where tournament_id = $1',
        [tournamentId],
      );
      return {
        tournament: this._mapTournament(
          { ...row, status: 'cancelled' },
          Number(count.rows[0].total),
        ),
        refunds,
        refundedGNF,
      };
    });
  }

  /** Rembourse un inscrit non retenu sur la grille de départ. */
  async refundTournamentEntry(tournamentId, userId) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from tournaments where id = $1 for update',
        [tournamentId],
      );
      if (!found.rowCount) {
        throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
      }
      if (found.rows[0].status !== 'open') {
        throw new ApiError('tournament_started', 'Les inscriptions sont closes', 409);
      }
      const entry = await client.query(
        `select te.paid_transaction_id, t.amount_gnf
           from tournament_entries te
           left join transactions t on t.id = te.paid_transaction_id
          where te.tournament_id = $1 and te.user_id = $2`,
        [tournamentId, userId],
      );
      if (!entry.rowCount) {
        throw new ApiError('player_not_registered', 'Ce joueur n’est pas inscrit', 404);
      }
      const amountGNF = Math.abs(Number(entry.rows[0].amount_gnf ?? 0));
      let transactionId = null;
      if (amountGNF > 0) {
        transactionId = newId('tx');
        await client.query(
          `insert into transactions
             (id, user_id, kind, amount_gnf, status, reference, settled_at)
           values ($1, $2, 'entry_refund', $3::bigint, 'completed', $4, now())`,
          [transactionId, userId, amountGNF, tournamentId],
        );
        await client.query(
          'update wallets set balance_gnf = balance_gnf + $1::bigint, updated_at = now() where user_id = $2',
          [amountGNF, userId],
        );
        await client.query(
          `update tournaments
              set prize_pool_gnf = greatest(0, prize_pool_gnf - $1::bigint)
            where id = $2`,
          [amountGNF, tournamentId],
        );
      }
      await client.query(
        'delete from tournament_entries where tournament_id = $1 and user_id = $2',
        [tournamentId, userId],
      );
      return { userId, amountGNF, transactionId };
    });
  }

  /** Clôture sans versement (tournoi gratuit sans cagnotte). */
  async closeTournament(tournamentId) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from tournaments where id = $1 for update',
        [tournamentId],
      );
      if (!found.rowCount) {
        throw new ApiError('tournament_not_found', 'Tournoi inconnu', 404);
      }
      if (found.rows[0].status === 'cancelled') {
        throw new ApiError('tournament_cancelled', 'Tournoi annulé', 409);
      }
      await client.query(
        `update tournaments set status = 'finished' where id = $1`,
        [tournamentId],
      );
      const count = await client.query(
        'select count(*) as total from tournament_entries where tournament_id = $1',
        [tournamentId],
      );
      return this._mapTournament(
        { ...found.rows[0], status: 'finished' },
        Number(count.rows[0].total),
      );
    });
  }

  // --- Football (paris sportifs) -----------------------------------------

  _mapFootballMatch(row) {
    return {
      id: row.id,
      sport: row.sport ?? 'football',
      homeTeam: row.home_team,
      awayTeam: row.away_team,
      competition: row.competition ?? null,
      startsAt: row.starts_at,
      status: row.status,
      bettingOpen:
        row.status === 'open' &&
        new Date(row.starts_at).getTime() > Date.now(),
      markets: {
        matchResult: Boolean(row.match_result_enabled),
        doubleChance: Boolean(row.double_chance_enabled),
        totals: Boolean(row.totals_enabled),
        handicap: Boolean(row.handicap_enabled),
        drawNoBet: Boolean(row.draw_no_bet_enabled),
        totalsLineMilli: Number(row.totals_line_milli),
        handicapLineMilli:
          row.handicap_line_milli == null
            ? null
            : Number(row.handicap_line_milli),
        oddsMilli: {
          home: row.home_odds_milli == null ? null : Number(row.home_odds_milli),
          draw: row.draw_odds_milli == null ? null : Number(row.draw_odds_milli),
          away: row.away_odds_milli == null ? null : Number(row.away_odds_milli),
          homeOrDraw:
            row.home_or_draw_odds_milli == null
              ? null
              : Number(row.home_or_draw_odds_milli),
          homeOrAway:
            row.home_or_away_odds_milli == null
              ? null
              : Number(row.home_or_away_odds_milli),
          drawOrAway:
            row.draw_or_away_odds_milli == null
              ? null
              : Number(row.draw_or_away_odds_milli),
          over: row.over_odds_milli == null ? null : Number(row.over_odds_milli),
          under:
            row.under_odds_milli == null ? null : Number(row.under_odds_milli),
          handicapHome:
            row.handicap_home_odds_milli == null
              ? null
              : Number(row.handicap_home_odds_milli),
          handicapAway:
            row.handicap_away_odds_milli == null
              ? null
              : Number(row.handicap_away_odds_milli),
          drawNoBetHome:
            row.draw_no_bet_home_odds_milli == null
              ? null
              : Number(row.draw_no_bet_home_odds_milli),
          drawNoBetAway:
            row.draw_no_bet_away_odds_milli == null
              ? null
              : Number(row.draw_no_bet_away_odds_milli),
        },
      },
      score:
        row.home_goals == null || row.away_goals == null
          ? null
          : {
              homeGoals: Number(row.home_goals),
              awayGoals: Number(row.away_goals),
            },
      live:
        row.live_home_goals == null || row.live_away_goals == null
          ? null
          : {
              homeGoals: Number(row.live_home_goals),
              awayGoals: Number(row.live_away_goals),
              minute: row.live_minute == null ? null : Number(row.live_minute),
              period: row.live_period ?? null,
              updatedAt: row.live_updated_at ?? null,
            },
      source: row.source ?? null,
      externalId: row.external_id ?? null,
      aiManaged: Boolean(row.ai_managed),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at ?? null,
      settledAt: row.settled_at ?? null,
      cancelledAt: row.cancelled_at ?? null,
      cancelReason: row.cancel_reason ?? null,
    };
  }

  _mapFootballBet(row) {
    return {
      id: row.id,
      type: 'single',
      matchId: row.match_id,
      userId: row.user_id,
      market: row.market,
      selection: row.selection,
      selectionLabel: row.selection_label,
      oddsMilli: Number(row.odds_milli),
      lineMilli: row.line_milli == null ? null : Number(row.line_milli),
      stakeGNF: Number(row.stake_gnf),
      status: row.status,
      payoutGNF: Number(row.payout_gnf),
      netGNF: Number(row.net_gnf),
      balanceAfterGNF: Number(row.balance_after_gnf),
      transactionId: row.transaction_id ?? null,
      payoutTransactionId: row.payout_transaction_id ?? null,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      settledAt: row.settled_at ?? null,
    };
  }

  _mapFootballComboLeg(row) {
    return {
      id: row.id,
      comboBetId: row.combo_bet_id,
      matchId: row.match_id,
      position: Number(row.position),
      market: row.market,
      selection: row.selection,
      selectionLabel: row.selection_label,
      oddsMilli: Number(row.odds_milli),
      lineMilli: row.line_milli == null ? null : Number(row.line_milli),
      status: row.status,
      settledAt: row.settled_at ?? null,
    };
  }

  _mapFootballComboBet(row, legs = []) {
    return {
      id: row.id,
      type: 'combo',
      userId: row.user_id,
      selectionLabel: row.selection_label,
      oddsMilli: Number(row.odds_milli),
      stakeGNF: Number(row.stake_gnf),
      status: row.status,
      payoutGNF: Number(row.payout_gnf),
      netGNF: Number(row.net_gnf),
      balanceAfterGNF: Number(row.balance_after_gnf),
      transactionId: row.transaction_id ?? null,
      payoutTransactionId: row.payout_transaction_id ?? null,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      settledAt: row.settled_at ?? null,
      settledByMatchId: row.settled_by_match_id ?? null,
      legs,
    };
  }

  async _footballComboLegsFor(client, comboIds) {
    const map = new Map();
    if (!comboIds.length) return map;
    const placeholders = comboIds.map((_, index) => `$${index + 1}`).join(', ');
    const result = await client.query(
      `select * from football_combo_legs
        where combo_bet_id in (${placeholders})
        order by combo_bet_id asc, position asc`,
      comboIds,
    );
    for (const row of result.rows) {
      const leg = this._mapFootballComboLeg(row);
      if (!map.has(leg.comboBetId)) map.set(leg.comboBetId, []);
      map.get(leg.comboBetId).push(leg);
    }
    return map;
  }

  async _footballMatchesMap(client, matchIds) {
    const unique = [...new Set(matchIds.filter(Boolean))];
    if (!unique.length) return new Map();
    const placeholders = unique.map((_, index) => `$${index + 1}`).join(', ');
    const result = await client.query(
      `select * from football_matches where id in (${placeholders})`,
      unique,
    );
    return new Map(
      result.rows.map((row) => {
        const match = this._mapFootballMatch(row);
        return [match.id, match];
      }),
    );
  }

  async _footballComboLegRows(client, comboId) {
    const result = await client.query(
      `select * from football_combo_legs
        where combo_bet_id = $1
        order by position asc`,
      [comboId],
    );
    return result.rows.map((row) => this._mapFootballComboLeg(row));
  }

  async _footballComboEntry(client, comboRow, legs = null) {
    const loadedLegs =
      legs ?? (await this._footballComboLegRows(client, comboRow.id));
    const bet = this._mapFootballComboBet(comboRow, loadedLegs);
    const matches = await this._footballMatchesMap(
      client,
      loadedLegs.map((leg) => leg.matchId),
    );
    return { bet, match: null, matches };
  }

  async createFootballMatch(input = {}) {
    const fields = football.resolveMatchFields(input, { now: Date.now() });
    const odds = fields.markets.oddsMilli;
    const result = await this.pool.query(
      `insert into football_matches
         (id, sport, home_team, away_team, competition, starts_at, status,
          match_result_enabled, double_chance_enabled, totals_enabled,
          handicap_enabled, draw_no_bet_enabled, totals_line_milli,
          handicap_line_milli, home_odds_milli, draw_odds_milli,
          away_odds_milli, home_or_draw_odds_milli, home_or_away_odds_milli,
          draw_or_away_odds_milli, over_odds_milli, under_odds_milli,
          handicap_home_odds_milli, handicap_away_odds_milli,
          draw_no_bet_home_odds_milli, draw_no_bet_away_odds_milli)
       values ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9, $10, $11, $12, $13,
               $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
       returning *`,
      [
        newId('match'),
        fields.sport,
        fields.homeTeam,
        fields.awayTeam,
        fields.competition,
        fields.startsAt,
        fields.markets.matchResult,
        fields.markets.doubleChance,
        fields.markets.totals,
        fields.markets.handicap,
        fields.markets.drawNoBet,
        fields.markets.totalsLineMilli,
        fields.markets.handicapLineMilli ?? null,
        odds.home,
        odds.draw,
        odds.away,
        odds.homeOrDraw,
        odds.homeOrAway,
        odds.drawOrAway,
        odds.over,
        odds.under,
        odds.handicapHome,
        odds.handicapAway,
        odds.drawNoBetHome,
        odds.drawNoBetAway,
      ],
    );
    return this._mapFootballMatch(result.rows[0]);
  }

  async findFootballMatchByExternalId(source, externalId) {
    if (!source || !externalId) return null;
    const result = await this.pool.query(
      'select * from football_matches where source = $1 and external_id = $2',
      [source, externalId],
    );
    return result.rowCount ? this._mapFootballMatch(result.rows[0]) : null;
  }

  async importFootballMatch(input = {}) {
    if (input == null || typeof input !== 'object' || Array.isArray(input)) {
      throw new ApiError('invalid_body', 'Données du match invalides');
    }
    const source = football.normalizeSource(input.source);
    const externalId = football.normalizeExternalId(input.externalId);
    if (!source || !externalId) {
      throw new ApiError(
        'invalid_source',
        'Source et identifiant externe requis pour un match importé',
      );
    }
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        `select * from football_matches
          where source = $1 and external_id = $2
          for update`,
        [source, externalId],
      );
      const now = new Date(Date.now());
      const existingSport = found.rowCount
        ? found.rows[0].sport ?? 'football'
        : null;
      if (
        found.rowCount &&
        input.sport !== undefined &&
        input.sport !== null &&
        football.normalizeSport(input.sport) !==
          football.normalizeSport(existingSport)
      ) {
        throw new ApiError(
          'invalid_sport',
          'Le sport d’un match ne peut pas être modifié',
        );
      }
      const liveSport = football.normalizeSport(
        input.sport ?? existingSport ?? 'football',
      );
      const live =
        input.live === undefined || input.live === null
          ? null
          : football.normalizeLiveState(input.live, {
              now: Date.now(),
              sport: liveSport,
            });
      if (found.rowCount) {
        let row = found.rows[0];
        if (row.status === 'open') {
          const current = this._mapFootballMatch(row);
          const fields = football.resolveMatchFields(input, {
            previous: current,
            now: Date.now(),
            allowPastStartsAt: true,
            allowEmptyMarkets: true,
          });
          const odds = fields.markets.oddsMilli;
          const updated = await client.query(
            `update football_matches
                set home_team = $2,
                    away_team = $3,
                    competition = $4,
                    starts_at = $5,
                    match_result_enabled = $6,
                    double_chance_enabled = $7,
                    totals_enabled = $8,
                    handicap_enabled = $9,
                    draw_no_bet_enabled = $10,
                    totals_line_milli = $11,
                    handicap_line_milli = $12,
                    home_odds_milli = $13,
                    draw_odds_milli = $14,
                    away_odds_milli = $15,
                    home_or_draw_odds_milli = $16,
                    home_or_away_odds_milli = $17,
                    draw_or_away_odds_milli = $18,
                    over_odds_milli = $19,
                    under_odds_milli = $20,
                    handicap_home_odds_milli = $21,
                    handicap_away_odds_milli = $22,
                    draw_no_bet_home_odds_milli = $23,
                    draw_no_bet_away_odds_milli = $24,
                    updated_at = now()
              where id = $1
              returning *`,
            [
              row.id,
              fields.homeTeam,
              fields.awayTeam,
              fields.competition,
              fields.startsAt,
              fields.markets.matchResult,
              fields.markets.doubleChance,
              fields.markets.totals,
              fields.markets.handicap,
              fields.markets.drawNoBet,
              fields.markets.totalsLineMilli,
              fields.markets.handicapLineMilli ?? null,
              odds.home,
              odds.draw,
              odds.away,
              odds.homeOrDraw,
              odds.homeOrAway,
              odds.drawOrAway,
              odds.over,
              odds.under,
              odds.handicapHome,
              odds.handicapAway,
              odds.drawNoBetHome,
              odds.drawNoBetAway,
            ],
          );
          row = updated.rows[0];
        }
        if (
          live &&
          row.status !== 'settled' &&
          row.status !== 'cancelled'
        ) {
          const updatedLive = await client.query(
            `update football_matches
                set status = 'live',
                    live_home_goals = $2,
                    live_away_goals = $3,
                    live_minute = $4,
                    live_period = $5,
                    live_updated_at = $6,
                    closed_at = coalesce(closed_at, now()),
                    updated_at = now()
              where id = $1
              returning *`,
            [
              row.id,
              live.homeGoals,
              live.awayGoals,
              live.minute,
              live.period,
              live.updatedAt,
            ],
          );
          row = updatedLive.rows[0];
        }
        return { match: this._mapFootballMatch(row), created: false };
      }

      const fields = football.resolveMatchFields(input, {
        now: Date.now(),
        allowPastStartsAt: true,
        allowEmptyMarkets: true,
      });
      const odds = fields.markets.oddsMilli;
      let status = 'open';
      let closedAt = null;
      if (live) {
        status = 'live';
        closedAt = now;
      } else if (new Date(fields.startsAt).getTime() <= now.getTime()) {
        status = 'closed';
        closedAt = now;
      }
      const id = newId('match');
      const inserted = await client.query(
        `insert into football_matches
           (id, sport, home_team, away_team, competition, starts_at, status,
            match_result_enabled, double_chance_enabled, totals_enabled,
            handicap_enabled, draw_no_bet_enabled, totals_line_milli,
            handicap_line_milli, home_odds_milli, draw_odds_milli,
            away_odds_milli, home_or_draw_odds_milli, home_or_away_odds_milli,
            draw_or_away_odds_milli, over_odds_milli, under_odds_milli,
            handicap_home_odds_milli, handicap_away_odds_milli,
            draw_no_bet_home_odds_milli, draw_no_bet_away_odds_milli,
            source, external_id, ai_managed,
            live_home_goals, live_away_goals, live_minute, live_period,
            live_updated_at, closed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                 $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26,
                 $27, $28, $29, $30, $31, $32, $33, $34, $35)
         returning *`,
        [
          id,
          fields.sport,
          fields.homeTeam,
          fields.awayTeam,
          fields.competition,
          fields.startsAt,
          status,
          fields.markets.matchResult,
          fields.markets.doubleChance,
          fields.markets.totals,
          fields.markets.handicap,
          fields.markets.drawNoBet,
          fields.markets.totalsLineMilli,
          fields.markets.handicapLineMilli ?? null,
          odds.home,
          odds.draw,
          odds.away,
          odds.homeOrDraw,
          odds.homeOrAway,
          odds.drawOrAway,
          odds.over,
          odds.under,
          odds.handicapHome,
          odds.handicapAway,
          odds.drawNoBetHome,
          odds.drawNoBetAway,
          source,
          externalId,
          input.aiManaged !== false,
          live ? live.homeGoals : null,
          live ? live.awayGoals : null,
          live ? live.minute : null,
          live ? live.period : null,
          live ? live.updatedAt : null,
          closedAt,
        ],
      );
      return { match: this._mapFootballMatch(inserted.rows[0]), created: true };
    });
  }

  async setFootballMatchLive(matchId, input = {}) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from football_matches where id = $1 for update',
        [matchId],
      );
      if (!found.rowCount) {
        throw new ApiError('match_not_found', 'Match inconnu', 404);
      }
      const match = this._mapFootballMatch(found.rows[0]);
      if (match.status === 'settled') {
        throw new ApiError(
          'match_already_settled',
          'Ce match est déjà réglé',
          409,
        );
      }
      if (match.status === 'cancelled') {
        throw new ApiError('match_cancelled', 'Ce match a été annulé', 409);
      }
      const live = football.normalizeLiveState(input, {
        now: Date.now(),
        sport: match.sport,
      });
      const updated = await client.query(
        `update football_matches
            set status = 'live',
                live_home_goals = $2,
                live_away_goals = $3,
                live_minute = $4,
                live_period = $5,
                live_updated_at = $6,
                closed_at = coalesce(closed_at, now()),
                updated_at = now()
          where id = $1
          returning *`,
        [
          matchId,
          live.homeGoals,
          live.awayGoals,
          live.minute,
          live.period,
          live.updatedAt,
        ],
      );
      return {
        match: this._mapFootballMatch(updated.rows[0]),
        duplicated: false,
      };
    });
  }

  async updateFootballMatch(matchId, input = {}) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from football_matches where id = $1 for update',
        [matchId],
      );
      if (!found.rowCount) {
        throw new ApiError('match_not_found', 'Match inconnu', 404);
      }
      const current = this._mapFootballMatch(found.rows[0]);
      if (current.status !== 'open') {
        throw new ApiError(
          'match_closed',
          'Seul un match ouvert aux paris peut être modifié',
          409,
        );
      }
      const fields = football.resolveMatchFields(input, {
        previous: current,
        now: Date.now(),
      });
      const odds = fields.markets.oddsMilli;
      const updated = await client.query(
        `update football_matches
            set home_team = $2,
                away_team = $3,
                competition = $4,
                starts_at = $5,
                match_result_enabled = $6,
                double_chance_enabled = $7,
                totals_enabled = $8,
                handicap_enabled = $9,
                draw_no_bet_enabled = $10,
                totals_line_milli = $11,
                handicap_line_milli = $12,
                home_odds_milli = $13,
                draw_odds_milli = $14,
                away_odds_milli = $15,
                home_or_draw_odds_milli = $16,
                home_or_away_odds_milli = $17,
                draw_or_away_odds_milli = $18,
                over_odds_milli = $19,
                under_odds_milli = $20,
                handicap_home_odds_milli = $21,
                handicap_away_odds_milli = $22,
                draw_no_bet_home_odds_milli = $23,
                draw_no_bet_away_odds_milli = $24,
                updated_at = now()
          where id = $1
          returning *`,
        [
          matchId,
          fields.homeTeam,
          fields.awayTeam,
          fields.competition,
          fields.startsAt,
          fields.markets.matchResult,
          fields.markets.doubleChance,
          fields.markets.totals,
          fields.markets.handicap,
          fields.markets.drawNoBet,
          fields.markets.totalsLineMilli,
          fields.markets.handicapLineMilli ?? null,
          odds.home,
          odds.draw,
          odds.away,
          odds.homeOrDraw,
          odds.homeOrAway,
          odds.drawOrAway,
          odds.over,
          odds.under,
          odds.handicapHome,
          odds.handicapAway,
          odds.drawNoBetHome,
          odds.drawNoBetAway,
        ],
      );
      return this._mapFootballMatch(updated.rows[0]);
    });
  }

  async getFootballMatch(matchId) {
    const result = await this.pool.query(
      'select * from football_matches where id = $1',
      [matchId],
    );
    return result.rowCount ? this._mapFootballMatch(result.rows[0]) : null;
  }

  async listFootballMatches({ status = null, limit = 50, sport = null } = {}) {
    const filter = status && status !== 'all' ? String(status) : null;
    const sportFilter =
      sport && sport !== 'all' ? football.normalizeSport(sport) : null;
    const clauses = [];
    const params = [];
    let order = 'starts_at desc';
    if (sportFilter) {
      params.push(sportFilter);
      clauses.push(`sport = $${params.length}`);
    }
    if (filter === 'upcoming') {
      clauses.push(`status in ('open', 'closed')`);
      order = 'starts_at asc';
    } else if (
      filter === 'open' ||
      filter === 'closed' ||
      filter === 'live'
    ) {
      params.push(filter);
      clauses.push(`status = $${params.length}`);
      order = 'starts_at asc';
    } else if (filter === 'settled') {
      params.push(filter);
      clauses.push(`status = $${params.length}`);
      order = 'settled_at desc, updated_at desc';
    } else if (filter === 'cancelled') {
      params.push(filter);
      clauses.push(`status = $${params.length}`);
      order = 'cancelled_at desc, updated_at desc';
    } else if (filter) {
      throw new ApiError('invalid_status', 'Filtre de statut inconnu');
    }
    const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
    params.push(clampLimit(limit, 50, 100));
    const result = await this.pool.query(
      `select * from football_matches ${where}
        order by ${order}
        limit $${params.length}`,
      params,
    );
    return result.rows.map((row) => this._mapFootballMatch(row));
  }

  async closeFootballMatch(matchId) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from football_matches where id = $1 for update',
        [matchId],
      );
      if (!found.rowCount) {
        throw new ApiError('match_not_found', 'Match inconnu', 404);
      }
      const match = this._mapFootballMatch(found.rows[0]);
      if (match.status === 'closed') {
        return { match, duplicated: true };
      }
      if (match.status !== 'open') {
        throw new ApiError(
          'invalid_state',
          'Ce match ne peut plus être clôturé',
          409,
        );
      }
      const updated = await client.query(
        `update football_matches
            set status = 'closed', closed_at = now(), updated_at = now()
          where id = $1
          returning *`,
        [matchId],
      );
      return { match: this._mapFootballMatch(updated.rows[0]), duplicated: false };
    });
  }

  async findFootballBetByKey(userId, idempotencyKey) {
    const key =
      typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!key) return null;
    const result = await this.pool.query(
      'select * from football_bets where user_id = $1 and idempotency_key = $2',
      [userId, key],
    );
    return result.rowCount ? this._mapFootballBet(result.rows[0]) : null;
  }

  async placeFootballBet({
    userId,
    matchId,
    market,
    selection,
    amountGNF,
    idempotencyKey,
  }) {
    const key = normalizeIdempotencyKey(idempotencyKey);

    const existingLookup = async () => {
      const existingRes = await this.pool.query(
        'select * from football_bets where user_id = $1 and idempotency_key = $2',
        [userId, key],
      );
      if (!existingRes.rowCount) return null;
      const bet = this._mapFootballBet(existingRes.rows[0]);
      const matchRes = await this.pool.query(
        'select * from football_matches where id = $1',
        [bet.matchId],
      );
      return {
        bet,
        match: matchRes.rowCount ? this._mapFootballMatch(matchRes.rows[0]) : null,
        transaction: null,
        balanceGNF: bet.balanceAfterGNF,
        duplicated: true,
      };
    };

    const existing = await existingLookup();
    if (existing) return existing;

    try {
      return await withTransaction(this.pool, async (client) => {
        const insideExisting = await client.query(
          'select * from football_bets where user_id = $1 and idempotency_key = $2',
          [userId, key],
        );
        if (insideExisting.rowCount) {
          const bet = this._mapFootballBet(insideExisting.rows[0]);
          const matchRes = await client.query(
            'select * from football_matches where id = $1',
            [bet.matchId],
          );
          return {
            bet,
            match: matchRes.rowCount
              ? this._mapFootballMatch(matchRes.rows[0])
              : null,
            transaction: null,
            balanceGNF: bet.balanceAfterGNF,
            duplicated: true,
          };
        }

        const matchRes = await client.query(
          'select * from football_matches where id = $1 for update',
          [String(matchId ?? '')],
        );
        if (!matchRes.rowCount) {
          throw new ApiError('match_not_found', 'Match inconnu', 404);
        }
        const match = this._mapFootballMatch(matchRes.rows[0]);
        if (match.status !== 'open' || !match.bettingOpen) {
          throw new ApiError(
            'betting_closed',
            'Les paris sont fermés pour ce match',
            409,
          );
        }
        const normalized = football.normalizeBetSelection(market, selection, {
          sport: match.sport,
        });
        const marketCode = normalized.market;
        const selectionCode = normalized.selection;
        const oddsKey = football.oddsKeyFor(marketCode, selectionCode);
        const oddsMilli = match.markets[marketCode]
          ? match.markets.oddsMilli[oddsKey]
          : null;
        if (oddsMilli == null) {
          throw new ApiError(
            'market_disabled',
            'Ce marché n’est pas proposé pour ce match',
          );
        }
        const stakeGNF = football.normalizeBetAmount(amountGNF);
        const balance = await this._lockWallet(client, userId);
        if (balance < stakeGNF) {
          throw new ApiError('insufficient_funds', 'Solde insuffisant');
        }
        const balanceAfterGNF = balance - stakeGNF;
        await client.query(
          `update wallets
              set balance_gnf = balance_gnf - $1::bigint, updated_at = now()
            where user_id = $2`,
          [stakeGNF, userId],
        );
        const transactionId = newId('tx');
        const insertedTransaction = await client.query(
          `insert into transactions
             (id, user_id, kind, amount_gnf, status, reference,
              idempotency_key, settled_at)
           values ($1, $2, 'football_bet', $3::bigint, 'completed',
                   'football', $4, now())
           returning *`,
          [transactionId, userId, -stakeGNF, key],
        );
        const lineMilli = football.selectionLineMilliFor(
          match.markets,
          marketCode,
          selectionCode,
        );
        const inserted = await client.query(
          `insert into football_bets
             (id, match_id, user_id, market, selection, selection_label,
              odds_milli, line_milli, stake_gnf, status, payout_gnf, net_gnf,
              balance_after_gnf, transaction_id, idempotency_key)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint, 'pending',
                   0, $10::bigint, $11::bigint, $12, $13)
           returning *`,
          [
            newId('fbbet'),
            match.id,
            userId,
            marketCode,
            selectionCode,
            football.selectionLabel(
              { market: marketCode, selection: selectionCode, lineMilli },
              match,
            ),
            oddsMilli,
            lineMilli,
            stakeGNF,
            -stakeGNF,
            balanceAfterGNF,
            transactionId,
            key,
          ],
        );
        return {
          bet: this._mapFootballBet(inserted.rows[0]),
          match,
          transaction: this._mapTransaction(insertedTransaction.rows[0]),
          balanceGNF: balanceAfterGNF,
          duplicated: false,
        };
      });
    } catch (error) {
      if (error && error.code === '23505') {
        const raced = await existingLookup();
        if (raced) return raced;
      }
      throw error;
    }
  }

  async placeFootballCombo({
    userId,
    selections,
    amountGNF,
    idempotencyKey,
  }) {
    const key = normalizeIdempotencyKey(idempotencyKey);

    const existingLookup = async (client = this.pool) => {
      const existingRes = await client.query(
        'select * from football_combo_bets where user_id = $1 and idempotency_key = $2',
        [userId, key],
      );
      if (!existingRes.rowCount) return null;
      const entry = await this._footballComboEntry(client, existingRes.rows[0]);
      return {
        ...entry,
        transaction: null,
        balanceGNF: entry.bet.balanceAfterGNF,
        duplicated: true,
      };
    };

    const existing = await existingLookup();
    if (existing) return existing;

    try {
      return await withTransaction(this.pool, async (client) => {
        const insideExisting = await existingLookup(client);
        if (insideExisting) return insideExisting;

        const normalized = football.normalizeComboSelections(selections);
        const stakeGNF = football.normalizeBetAmount(amountGNF);
        const matchIds = normalized.map((item) => item.matchId);
        const placeholders = matchIds
          .map((_, index) => `$${index + 1}`)
          .join(', ');
        // Verrouille les matchs dans un ordre stable pour éviter les
        // interblocages entre combinés concurrents.
        const matchesRes = await client.query(
          `select * from football_matches
            where id in (${placeholders})
            order by id asc
            for update`,
          matchIds,
        );
        const matchesById = new Map(
          matchesRes.rows.map((row) => {
            const match = this._mapFootballMatch(row);
            return [match.id, match];
          }),
        );
        const legs = [];
        for (const [position, item] of normalized.entries()) {
          const match = matchesById.get(item.matchId);
          if (!match) {
            throw new ApiError('match_not_found', 'Match inconnu', 404);
          }
          if (match.status !== 'open' || !match.bettingOpen) {
            throw new ApiError(
              'betting_closed',
              'Les paris sont fermés pour ce match',
              409,
            );
          }
          const checked = football.normalizeBetSelection(item.market, item.selection, {
            sport: match.sport,
          });
          const oddsKey = football.oddsKeyFor(checked.market, checked.selection);
          const oddsMilli = match.markets[checked.market]
            ? match.markets.oddsMilli[oddsKey]
            : null;
          if (oddsMilli == null) {
            throw new ApiError(
              'market_disabled',
              'Ce marché n’est pas proposé pour ce match',
            );
          }
          const lineMilli = football.selectionLineMilliFor(
            match.markets,
            checked.market,
            checked.selection,
          );
          legs.push({
            id: newId('fbleg'),
            matchId: match.id,
            position,
            market: checked.market,
            selection: checked.selection,
            selectionLabel: football.selectionLabel(
              {
                market: checked.market,
                selection: checked.selection,
                lineMilli,
              },
              match,
            ),
            oddsMilli,
            lineMilli,
            status: 'pending',
            settledAt: null,
          });
        }
        const oddsMilli = football.comboOddsMilli(legs);
        if (oddsMilli > football.FOOTBALL_MAX_COMBO_ODDS_MILLI) {
          throw new ApiError(
            'combo_odds_too_high',
            'Cote combinée trop élevée (maximum 1000,00)',
            400,
          );
        }
        const balance = await this._lockWallet(client, userId);
        if (balance < stakeGNF) {
          throw new ApiError('insufficient_funds', 'Solde insuffisant');
        }
        const balanceAfterGNF = balance - stakeGNF;
        await client.query(
          `update wallets
              set balance_gnf = balance_gnf - $1::bigint, updated_at = now()
            where user_id = $2`,
          [stakeGNF, userId],
        );
        const transactionId = newId('tx');
        const insertedTransaction = await client.query(
          `insert into transactions
             (id, user_id, kind, amount_gnf, status, reference,
              idempotency_key, settled_at)
           values ($1, $2, 'football_bet', $3::bigint, 'completed',
                   'football', $4, now())
           returning *`,
          [transactionId, userId, -stakeGNF, key],
        );
        const comboId = newId('fbcombo');
        const insertedCombo = await client.query(
          `insert into football_combo_bets
             (id, user_id, selection_label, odds_milli, stake_gnf, status,
              payout_gnf, net_gnf, balance_after_gnf, transaction_id,
              idempotency_key)
           values ($1, $2, $3, $4, $5::bigint, 'pending', 0, $6::bigint,
                   $7::bigint, $8, $9)
           returning *`,
          [
            comboId,
            userId,
            football.comboSelectionLabel(legs.length),
            oddsMilli,
            stakeGNF,
            -stakeGNF,
            balanceAfterGNF,
            transactionId,
            key,
          ],
        );
        for (const leg of legs) {
          await client.query(
            `insert into football_combo_legs
               (id, combo_bet_id, match_id, position, market, selection,
                selection_label, odds_milli, line_milli)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              leg.id,
              comboId,
              leg.matchId,
              leg.position,
              leg.market,
              leg.selection,
              leg.selectionLabel,
              leg.oddsMilli,
              leg.lineMilli,
            ],
          );
        }
        return {
          bet: this._mapFootballComboBet(insertedCombo.rows[0], legs),
          match: null,
          matches: matchesById,
          transaction: this._mapTransaction(insertedTransaction.rows[0]),
          balanceGNF: balanceAfterGNF,
          duplicated: false,
        };
      });
    } catch (error) {
      if (error && error.code === '23505') {
        const raced = await existingLookup();
        if (raced) return raced;
      }
      throw error;
    }
  }

  async listFootballBetsByUser(userId, { limit = 50 } = {}) {
    const cap = clampLimit(limit, 50, 100);
    const [betsRes, combosRes] = await Promise.all([
      this.pool.query(
        `select * from football_bets
          where user_id = $1
          order by created_at desc
          limit $2`,
        [userId, cap],
      ),
      this.pool.query(
        `select * from football_combo_bets
          where user_id = $1
          order by created_at desc
          limit $2`,
        [userId, cap],
      ),
    ]);
    const singles = betsRes.rows.map((row) => this._mapFootballBet(row));
    const legsByCombo = await this._footballComboLegsFor(
      this.pool,
      combosRes.rows.map((row) => row.id),
    );
    const combos = combosRes.rows.map((row) =>
      this._mapFootballComboBet(row, legsByCombo.get(row.id) ?? []),
    );
    const matches = await this._footballMatchesMap(this.pool, [
      ...singles.map((bet) => bet.matchId),
      ...combos.flatMap((bet) => bet.legs.map((leg) => leg.matchId)),
    ]);
    return [
      ...singles.map((bet) => ({
        bet,
        match: matches.get(bet.matchId) ?? null,
      })),
      ...combos.map((bet) => ({ bet, match: null, matches })),
    ]
      .sort(
        (a, b) =>
          new Date(b.bet.createdAt).getTime() -
          new Date(a.bet.createdAt).getTime(),
      )
      .slice(0, cap);
  }

  async listFootballBetsByMatch(matchId, { limit = 200 } = {}) {
    const cap = clampLimit(limit, 200, 500);
    const [singlesRes, combosRes] = await Promise.all([
      this.pool.query(
        `select b.*, u.display_name
           from football_bets b
           join users u on u.id = b.user_id
          where b.match_id = $1
          order by b.created_at desc
          limit $2`,
        [matchId, cap],
      ),
      this.pool.query(
        `select c.*, u.display_name
           from football_combo_bets c
           join users u on u.id = c.user_id
           join football_combo_legs l on l.combo_bet_id = c.id
          where l.match_id = $1
          order by c.created_at desc
          limit $2`,
        [matchId, cap],
      ),
    ]);
    const legsByCombo = await this._footballComboLegsFor(
      this.pool,
      combosRes.rows.map((row) => row.id),
    );
    const combos = combosRes.rows.map((row) =>
      this._mapFootballComboBet(row, legsByCombo.get(row.id) ?? []),
    );
    const matches = await this._footballMatchesMap(this.pool, [
      ...singlesRes.rows.map((row) => row.match_id),
      ...combos.flatMap((bet) => bet.legs.map((leg) => leg.matchId)),
    ]);
    return [
      ...singlesRes.rows.map((row) => ({
        bet: this._mapFootballBet(row),
        match: matches.get(row.match_id) ?? null,
        displayName: row.display_name ?? null,
      })),
      ...combosRes.rows.map((row, index) => ({
        bet: combos[index],
        match: null,
        matches,
        displayName: row.display_name ?? null,
      })),
    ]
      .sort(
        (a, b) =>
          new Date(b.bet.createdAt).getTime() -
          new Date(a.bet.createdAt).getTime(),
      )
      .slice(0, cap);
  }

  /**
   * Résout la jambe d'un combiné sur un match (gagnée, perdue ou annulée),
   * puis applique la règle du combiné : perte immédiate, cote recalculée sans
   * les jambes annulées, gain ou remboursement à la dernière jambe résolue.
   */
  async _resolveFootballComboLeg(
    client,
    { comboId, matchId, legStatus, settledByMatchId },
  ) {
    const comboRes = await client.query(
      'select * from football_combo_bets where id = $1 for update',
      [comboId],
    );
    if (!comboRes.rowCount) {
      return { settled: false, outcome: null, payoutGNF: 0 };
    }
    const legUpdate = await client.query(
      `update football_combo_legs
          set status = $3, settled_at = now()
        where combo_bet_id = $1 and match_id = $2 and status = 'pending'
        returning id`,
      [comboId, matchId, legStatus],
    );
    if (!legUpdate.rowCount) {
      return { settled: false, outcome: null, payoutGNF: 0 };
    }
    const combo = this._mapFootballComboBet(
      comboRes.rows[0],
      await this._footballComboLegRows(client, comboId),
    );
    if (combo.status !== 'pending') {
      return { settled: false, outcome: combo.status, payoutGNF: 0 };
    }
    if (combo.legs.some((leg) => leg.status === 'lost')) {
      await client.query(
        `update football_combo_bets
            set status = 'lost',
                payout_gnf = 0,
                net_gnf = -stake_gnf,
                settled_at = now(),
                settled_by_match_id = $2
          where id = $1`,
        [combo.id, settledByMatchId],
      );
      return { settled: true, outcome: 'lost', payoutGNF: 0 };
    }
    const active = combo.legs.filter((leg) => leg.status !== 'void');
    const adjustedOddsMilli = football.comboOddsMilli(active);
    if (combo.legs.some((leg) => leg.status === 'pending')) {
      await client.query(
        'update football_combo_bets set odds_milli = $2 where id = $1',
        [combo.id, adjustedOddsMilli],
      );
      return { settled: false, outcome: 'pending', payoutGNF: 0 };
    }
    const wonLegs = combo.legs.filter((leg) => leg.status === 'won');
    const refund = wonLegs.length === 0;
    const oddsMilli = refund ? 1000 : football.comboOddsMilli(wonLegs);
    const payoutGNF = refund
      ? combo.stakeGNF
      : football.footballPayoutGNF(combo.stakeGNF, oddsMilli);
    const balance = await this._lockWallet(client, combo.userId);
    const balanceAfterGNF = balance + payoutGNF;
    await client.query(
      `update wallets
          set balance_gnf = balance_gnf + $1::bigint, updated_at = now()
        where user_id = $2`,
      [payoutGNF, combo.userId],
    );
    const payoutTransactionId = newId('tx');
    await client.query(
      `insert into transactions
         (id, user_id, kind, amount_gnf, status, reference,
          idempotency_key, settled_at)
       values ($1, $2, 'football_bet', $3::bigint, 'completed',
               'football', $4, now())`,
      [
        payoutTransactionId,
        combo.userId,
        payoutGNF,
        `${combo.id}:${refund ? 'refund' : 'payout'}`,
      ],
    );
    const newStatus = refund ? 'refunded' : 'won';
    await client.query(
      `update football_combo_bets
          set status = $2,
              odds_milli = $3,
              payout_gnf = $4::bigint,
              net_gnf = $5::bigint,
              balance_after_gnf = $6::bigint,
              payout_transaction_id = $7,
              settled_at = now(),
              settled_by_match_id = $8
        where id = $1`,
      [
        combo.id,
        newStatus,
        oddsMilli,
        payoutGNF,
        refund ? 0 : payoutGNF - combo.stakeGNF,
        balanceAfterGNF,
        payoutTransactionId,
        settledByMatchId,
      ],
    );
    return { settled: true, outcome: newStatus, payoutGNF };
  }

  async settleFootballMatch(matchId, { homeGoals, awayGoals } = {}) {
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from football_matches where id = $1 for update',
        [matchId],
      );
      if (!found.rowCount) {
        throw new ApiError('match_not_found', 'Match inconnu', 404);
      }
      const match = this._mapFootballMatch(found.rows[0]);
      if (match.status === 'cancelled') {
        throw new ApiError('match_cancelled', 'Ce match a été annulé', 409);
      }
      const score = football.validateScore(homeGoals, awayGoals, {
        sport: match.sport,
      });
      if (match.status === 'settled') {
        if (
          match.score &&
          match.score.homeGoals === score.homeGoals &&
          match.score.awayGoals === score.awayGoals
        ) {
          const allRes = await client.query(
            'select * from football_bets where match_id = $1',
            [matchId],
          );
          const all = allRes.rows.map((row) => this._mapFootballBet(row));
          const comboRes = await client.query(
            `select * from football_combo_bets
              where settled_by_match_id = $1
                and status in ('won', 'lost', 'refunded')`,
            [matchId],
          );
          const combos = comboRes.rows.map((row) => this._mapFootballComboBet(row));
          const comboWon = combos.filter((bet) => bet.status === 'won');
          const comboLost = combos.filter((bet) => bet.status === 'lost');
          const comboRefunded = combos.filter(
            (bet) => bet.status === 'refunded',
          );
          const wonSingles = all.filter((bet) => bet.status === 'won');
          const lostSingles = all.filter((bet) => bet.status === 'lost');
          const refundedSingles = all.filter(
            (bet) => bet.status === 'refunded',
          );
          const wonCount = wonSingles.length + comboWon.length;
          const lostCount = lostSingles.length + comboLost.length;
          const refundedCount =
            refundedSingles.length + comboRefunded.length;
          const voidedRes = await client.query(
            `select count(distinct combo_bet_id) as total
               from football_combo_legs
              where match_id = $1 and status = 'void'`,
            [matchId],
          );
          return {
            match,
            settledBets: wonCount + lostCount,
            wonBets: wonCount,
            lostBets: lostCount,
            refundedBets: refundedCount,
            refundedGNF:
              refundedSingles.reduce((sum, bet) => sum + bet.payoutGNF, 0) +
              comboRefunded.reduce((sum, bet) => sum + bet.payoutGNF, 0),
            voidedComboLegs: Number(voidedRes.rows[0]?.total ?? 0),
            totalPayoutGNF:
              wonSingles.reduce((sum, bet) => sum + bet.payoutGNF, 0) +
              comboWon.reduce((sum, bet) => sum + bet.payoutGNF, 0),
            duplicated: true,
          };
        }
        throw new ApiError(
          'match_already_settled',
          'Ce match est déjà réglé avec un autre score',
          409,
        );
      }

      const pendingRes = await client.query(
        `select * from football_bets
          where match_id = $1 and status = 'pending'
          for update`,
        [matchId],
      );
      let wonBets = 0;
      let lostBets = 0;
      let refundedBets = 0;
      let refundedGNF = 0;
      let totalPayoutGNF = 0;
      for (const row of pendingRes.rows) {
        const bet = this._mapFootballBet(row);
        const outcome = football.selectionOutcome(bet, score);
        if (outcome === 'won') {
          const payout = football.footballPayoutGNF(bet.stakeGNF, bet.oddsMilli);
          const balance = await this._lockWallet(client, bet.userId);
          const balanceAfterGNF = balance + payout;
          await client.query(
            `update wallets
                set balance_gnf = balance_gnf + $1::bigint, updated_at = now()
              where user_id = $2`,
            [payout, bet.userId],
          );
          const payoutTransactionId = newId('tx');
          await client.query(
            `insert into transactions
               (id, user_id, kind, amount_gnf, status, reference,
                idempotency_key, settled_at)
             values ($1, $2, 'football_bet', $3::bigint, 'completed',
                     'football', $4, now())`,
            [payoutTransactionId, bet.userId, payout, `${bet.id}:payout`],
          );
          await client.query(
            `update football_bets
                set status = 'won',
                    payout_gnf = $2::bigint,
                    net_gnf = $2::bigint - stake_gnf,
                    balance_after_gnf = $3::bigint,
                    payout_transaction_id = $4,
                    settled_at = now()
              where id = $1`,
            [bet.id, payout, balanceAfterGNF, payoutTransactionId],
          );
          wonBets += 1;
          totalPayoutGNF += payout;
        } else if (outcome === 'void') {
          // Push (handicap ou total sur la ligne) ou nul sur un pari remis à
          // zéro : la mise est remboursée, le pari est clos en « refunded ».
          const balance = await this._lockWallet(client, bet.userId);
          const balanceAfterGNF = balance + bet.stakeGNF;
          await client.query(
            `update wallets
                set balance_gnf = balance_gnf + $1::bigint, updated_at = now()
              where user_id = $2`,
            [bet.stakeGNF, bet.userId],
          );
          const refundTransactionId = newId('tx');
          await client.query(
            `insert into transactions
               (id, user_id, kind, amount_gnf, status, reference,
                idempotency_key, settled_at)
             values ($1, $2, 'football_bet', $3::bigint, 'completed',
                     'football', $4, now())`,
            [refundTransactionId, bet.userId, bet.stakeGNF, `${bet.id}:refund`],
          );
          await client.query(
            `update football_bets
                set status = 'refunded',
                    payout_gnf = stake_gnf,
                    net_gnf = 0,
                    balance_after_gnf = $2::bigint,
                    payout_transaction_id = $3,
                    settled_at = now()
              where id = $1`,
            [bet.id, balanceAfterGNF, refundTransactionId],
          );
          refundedBets += 1;
          refundedGNF += bet.stakeGNF;
        } else {
          await client.query(
            `update football_bets
                set status = 'lost',
                    payout_gnf = 0,
                    net_gnf = -stake_gnf,
                    settled_at = now()
              where id = $1`,
            [bet.id],
          );
          lostBets += 1;
        }
      }

      // Combinés : chaque jambe en attente sur ce match est résolue puis le
      // combiné est clôturé si toutes ses jambes le sont (ou dès une perte).
      const comboLegRes = await client.query(
        `select * from football_combo_legs
          where match_id = $1 and status = 'pending'
          order by combo_bet_id asc, position asc
          for update`,
        [matchId],
      );
      for (const legRow of comboLegRes.rows) {
        const leg = this._mapFootballComboLeg(legRow);
        const legStatus = football.selectionOutcome(leg, score);
        const comboOutcome = await this._resolveFootballComboLeg(client, {
          comboId: leg.comboBetId,
          matchId,
          legStatus,
          settledByMatchId: matchId,
        });
        if (!comboOutcome.settled) continue;
        if (comboOutcome.outcome === 'lost') {
          lostBets += 1;
        } else if (comboOutcome.outcome === 'won') {
          wonBets += 1;
          totalPayoutGNF += comboOutcome.payoutGNF;
        } else if (comboOutcome.outcome === 'refunded') {
          refundedBets += 1;
          refundedGNF += comboOutcome.payoutGNF;
        }
      }
      const voidedRes = await client.query(
        `select count(distinct combo_bet_id) as total
           from football_combo_legs
          where match_id = $1 and status = 'void'`,
        [matchId],
      );

      const updated = await client.query(
        `update football_matches
            set status = 'settled',
                home_goals = $2,
                away_goals = $3,
                settled_at = now(),
                updated_at = now()
          where id = $1
          returning *`,
        [matchId, score.homeGoals, score.awayGoals],
      );
      return {
        match: this._mapFootballMatch(updated.rows[0]),
        settledBets: wonBets + lostBets,
        wonBets,
        lostBets,
        refundedBets,
        refundedGNF,
        voidedComboLegs: Number(voidedRes.rows[0]?.total ?? 0),
        totalPayoutGNF,
        duplicated: false,
      };
    });
  }

  async cancelFootballMatch(matchId, { reason = null } = {}) {
    const cancelReason = football.normalizeCancelReason(reason);
    return withTransaction(this.pool, async (client) => {
      const found = await client.query(
        'select * from football_matches where id = $1 for update',
        [matchId],
      );
      if (!found.rowCount) {
        throw new ApiError('match_not_found', 'Match inconnu', 404);
      }
      const match = this._mapFootballMatch(found.rows[0]);
      if (match.status === 'settled') {
        throw new ApiError(
          'match_already_settled',
          'Un match réglé ne peut plus être annulé',
          409,
        );
      }
      if (match.status === 'cancelled') {
        const refundedRes = await client.query(
          `select stake_gnf from football_bets
            where match_id = $1 and status = 'refunded'`,
          [matchId],
        );
        const comboRefundedRes = await client.query(
          `select stake_gnf from football_combo_bets
            where settled_by_match_id = $1 and status = 'refunded'`,
          [matchId],
        );
        const voidedRes = await client.query(
          `select count(*) as total from football_combo_legs
            where match_id = $1 and status = 'void'`,
          [matchId],
        );
        const refundRows = [...refundedRes.rows, ...comboRefundedRes.rows];
        return {
          match,
          refundedBets: refundRows.length,
          refundedGNF: refundRows.reduce(
            (sum, row) => sum + Number(row.stake_gnf),
            0,
          ),
          voidedComboLegs: Number(voidedRes.rows[0]?.total ?? 0),
          duplicated: true,
        };
      }

      const pendingRes = await client.query(
        `select * from football_bets
          where match_id = $1 and status = 'pending'
          for update`,
        [matchId],
      );
      let refundedBets = 0;
      let refundedGNF = 0;
      for (const row of pendingRes.rows) {
        const bet = this._mapFootballBet(row);
        const balance = await this._lockWallet(client, bet.userId);
        const balanceAfterGNF = balance + bet.stakeGNF;
        await client.query(
          `update wallets
              set balance_gnf = balance_gnf + $1::bigint, updated_at = now()
            where user_id = $2`,
          [bet.stakeGNF, bet.userId],
        );
        const refundTransactionId = newId('tx');
        await client.query(
          `insert into transactions
             (id, user_id, kind, amount_gnf, status, reference,
              idempotency_key, settled_at)
           values ($1, $2, 'football_bet', $3::bigint, 'completed',
                   'football', $4, now())`,
          [refundTransactionId, bet.userId, bet.stakeGNF, `${bet.id}:refund`],
        );
        await client.query(
          `update football_bets
              set status = 'refunded',
                  payout_gnf = stake_gnf,
                  net_gnf = 0,
                  balance_after_gnf = $2::bigint,
                  payout_transaction_id = $3,
                  settled_at = now()
            where id = $1`,
          [bet.id, balanceAfterGNF, refundTransactionId],
        );
        refundedBets += 1;
        refundedGNF += bet.stakeGNF;
      }

      // Combinés : la jambe annulée devient « void » (cote 1,00). Le combiné
      // reste en attente s'il a d'autres jambes à jouer, gagne sur les seules
      // jambes gagnantes s'il était sur le point de se terminer, ou rembourse
      // sa mise si toutes ses jambes sont annulées.
      const comboLegRes = await client.query(
        `select * from football_combo_legs
          where match_id = $1 and status = 'pending'
          order by combo_bet_id asc, position asc
          for update`,
        [matchId],
      );
      for (const legRow of comboLegRes.rows) {
        const leg = this._mapFootballComboLeg(legRow);
        const comboOutcome = await this._resolveFootballComboLeg(client, {
          comboId: leg.comboBetId,
          matchId,
          legStatus: 'void',
          settledByMatchId: matchId,
        });
        if (comboOutcome.settled && comboOutcome.outcome === 'refunded') {
          refundedBets += 1;
          refundedGNF += comboOutcome.payoutGNF;
        }
      }
      const voidedRes = await client.query(
        `select count(*) as total from football_combo_legs
          where match_id = $1 and status = 'void'`,
        [matchId],
      );

      const updated = await client.query(
        `update football_matches
            set status = 'cancelled',
                cancelled_at = now(),
                cancel_reason = $2,
                updated_at = now()
          where id = $1
          returning *`,
        [matchId, cancelReason],
      );
      return {
        match: this._mapFootballMatch(updated.rows[0]),
        refundedBets,
        refundedGNF,
        voidedComboLegs: Number(voidedRes.rows[0]?.total ?? 0),
        duplicated: false,
      };
    });
  }
}

// ---------------------------------------------------------------------------
// Fabrique
// ---------------------------------------------------------------------------

async function migrate(pool) {
  const sql = fs
    .readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')
    .replace(/^\s*--.*$/gm, '');
  const statements = sql
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  for (const statement of statements) {
    await pool.query(statement);
  }
}

/**
 * Crée la couche de données.
 * - `{ pool }` : utilise PostgreSQL (pool `pg` ou équivalent) et applique le schéma.
 * - sans pool ni DATABASE_URL : repli mémoire, avec un avertissement.
 * `migrateSchema: false` évite de rejouer le schéma (base déjà migrée).
 */
async function createStore({
  pool = null,
  databaseUrl = null,
  seed = true,
  migrateSchema = true,
  requireKyc = false,
} = {}) {
  let actualPool = pool;
  if (!actualPool && databaseUrl) {
    const { Pool } = require('pg');
    const needsSsl = /render\.com|supabase\.co|amazonaws\.com|neon\.tech/.test(databaseUrl);
    actualPool = new Pool({
      connectionString: databaseUrl,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    });
  }
  if (actualPool) {
    if (migrateSchema) await migrate(actualPool);
    return { store: new PostgresStore(actualPool, { requireKyc }), kind: 'postgres' };
  }
  return { store: new MemoryStore({ seed, requireKyc }), kind: 'memory' };
}

module.exports = {
  ApiError,
  MemoryStore,
  PostgresStore,
  createStore,
  migrate,
  normalizePhone,
  normalizeEmail,
  toGnf,
  newId,
};
