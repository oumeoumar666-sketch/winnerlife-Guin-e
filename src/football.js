'use strict';

// Règles du module paris sportifs : validation des saisies administrateur
// (sport, équipes, heure, marchés, cotes, ligne, score), calcul des gains et
// évaluation des sélections. Aucune écriture ici : le stockage, les débits et
// les crédits vivent dans src/store.js, l'autorité reste côté serveur.
//
// Sports pris en charge :
// - football (soccer) : 1X2, double chance, remis à zéro (drawNoBet), handicap
//   et total de buts ;
// - basketball et football américain : résultat à deux issues (pas de nul),
//   handicap (spread) et total de points.
//
// Les lignes de handicap sont stockées en millièmes signés du point de vue de
// l'équipe à domicile (ex. -2,5 → -2500) ; la ligne figée sur un pari est
// celle de l'équipe choisie (+2,5 pour l'extérieur). Une ligne entière peut
// produire un « push » : la sélection est alors annulée (void, cote 1,00).

const { ApiError } = require('./errors');

// Marchés historiques du football (compatibilité de l'API publique).
const FOOTBALL_MARKETS = Object.freeze([
  'matchResult',
  'doubleChance',
  'totals',
]);

// Tous les marchés gérés par le module, tous sports confondus.
const FOOTBALL_ALL_MARKETS = Object.freeze([
  ...FOOTBALL_MARKETS,
  'handicap',
  'drawNoBet',
]);

const FOOTBALL_SPORTS = Object.freeze([
  'football',
  'basketball',
  'american_football',
]);

const FOOTBALL_SPORT_MARKETS = Object.freeze({
  football: FOOTBALL_ALL_MARKETS,
  basketball: Object.freeze(['matchResult', 'handicap', 'totals']),
  american_football: Object.freeze(['matchResult', 'handicap', 'totals']),
});

const FOOTBALL_SELECTIONS = Object.freeze({
  matchResult: Object.freeze(['home', 'draw', 'away']),
  doubleChance: Object.freeze(['homeOrDraw', 'homeOrAway', 'drawOrAway']),
  totals: Object.freeze(['over', 'under']),
  handicap: Object.freeze(['home', 'away']),
  drawNoBet: Object.freeze(['home', 'away']),
});

// Clés de l'objet `odds` (entrée admin et `markets.oddsMilli` stocké).
const FOOTBALL_ODDS_KEYS = Object.freeze([
  'home',
  'draw',
  'away',
  'homeOrDraw',
  'homeOrAway',
  'drawOrAway',
  'over',
  'under',
  'handicapHome',
  'handicapAway',
  'drawNoBetHome',
  'drawNoBetAway',
]);

// Correspondance marché + sélection → clé de cote stockée.
const FOOTBALL_ODDS_KEY = Object.freeze({
  matchResult: Object.freeze({ home: 'home', draw: 'draw', away: 'away' }),
  doubleChance: Object.freeze({
    homeOrDraw: 'homeOrDraw',
    homeOrAway: 'homeOrAway',
    drawOrAway: 'drawOrAway',
  }),
  totals: Object.freeze({ over: 'over', under: 'under' }),
  handicap: Object.freeze({ home: 'handicapHome', away: 'handicapAway' }),
  drawNoBet: Object.freeze({
    home: 'drawNoBetHome',
    away: 'drawNoBetAway',
  }),
});

// Conservé pour les appelants existants : liste plate des clés de cotes.
const FOOTBALL_ALL_SELECTIONS = FOOTBALL_ODDS_KEYS;

const FOOTBALL_MIN_STAKE_GNF = 100;
const FOOTBALL_MAX_STAKE_GNF = 500000;
const FOOTBALL_MIN_ODDS_MILLI = 1010; // 1,01
const FOOTBALL_MAX_ODDS_MILLI = 100000; // 100,00
const FOOTBALL_MAX_GOALS = 30; // score maximal en football
const FOOTBALL_MAX_POINTS = 300; // score maximal en basket / football US
const FOOTBALL_DEFAULT_TOTALS_LINE_MILLI = 2500; // 2,5 buts
const FOOTBALL_DEFAULT_TOTALS_LINE_BY_SPORT = Object.freeze({
  football: 2500,
  basketball: 220000, // 220 points
  american_football: 45000, // 45 points
});

// Paris combinés : une sélection par match, de 2 à 8 matchs, cote totale
// plafonnée à 1000,00 pour garder des gains maîtrisés.
const FOOTBALL_COMBO_MIN_LEGS = 2;
const FOOTBALL_COMBO_MAX_LEGS = 8;
const FOOTBALL_MAX_COMBO_ODDS_MILLI = 1000000; // 1000,00

function normalizeText(raw, { min, max, code, label }) {
  const text = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    text.length < min ||
    text.length > max ||
    /[\u0000-\u001f\u007f]/.test(text)
  ) {
    throw new ApiError(
      code,
      `${label} invalide (${min} à ${max} caractères)`,
    );
  }
  return text;
}

/** Sport normalisé (`football` par défaut). */
function normalizeSport(raw) {
  if (raw === undefined || raw === null) return 'football';
  const text = String(raw).trim().toLowerCase();
  if (!text) return 'football';
  if (!FOOTBALL_SPORTS.includes(text)) {
    throw new ApiError('invalid_sport', 'Sport inconnu');
  }
  return text;
}

function sportMaxScore(sport) {
  return normalizeSport(sport) === 'football'
    ? FOOTBALL_MAX_GOALS
    : FOOTBALL_MAX_POINTS;
}

function sportUnit(sport) {
  return normalizeSport(sport) === 'football' ? 'buts' : 'points';
}

/** Sélections réellement proposées pour un marché et un sport. */
function selectionsFor(sport, market) {
  const selections = FOOTBALL_SELECTIONS[market] ?? [];
  if (normalizeSport(sport) !== 'football' && market === 'matchResult') {
    return selections.filter((selection) => selection !== 'draw');
  }
  return [...selections];
}

function normalizeTeamName(raw, side) {
  const label = side === 'away' ? 'Équipe à l’extérieur' : 'Équipe à domicile';
  return normalizeText(raw, {
    min: 2,
    max: 60,
    code: 'invalid_team',
    label,
  });
}

function normalizeCompetition(raw) {
  if (raw == null) return null;
  const text = String(raw).replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  return normalizeText(text, {
    min: 2,
    max: 80,
    code: 'invalid_competition',
    label: 'Compétition',
  });
}

/**
 * Source externe d'un match importé (ex. `espn`). Les matchs saisis
 * manuellement n'ont pas de source.
 */
function normalizeSource(raw) {
  if (raw == null) return null;
  const text = String(raw).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!text) return null;
  if (text.length < 2 || text.length > 40 || !/^[a-z0-9._-]+$/.test(text)) {
    throw new ApiError(
      'invalid_source',
      'Source invalide (2 à 40 caractères alphanumériques)',
    );
  }
  return text;
}

/** Identifiant du match chez la source externe (ex. identifiant ESPN). */
function normalizeExternalId(raw) {
  if (raw == null) return null;
  const text = String(raw).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (
    text.length < 1 ||
    text.length > 120 ||
    /[\u0000-\u001f\u007f]/.test(text)
  ) {
    throw new ApiError(
      'invalid_external_id',
      'Identifiant externe invalide (120 caractères maximum)',
    );
  }
  return text;
}

function parseLiveGoals(raw, label, max) {
  if (raw === null || raw === undefined || raw === '') {
    throw new ApiError(
      'invalid_live_score',
      `Score en direct invalide (${label})`,
    );
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new ApiError(
      'invalid_live_score',
      `Score en direct invalide (${label}, 0 à ${max})`,
    );
  }
  return value;
}

/**
 * État « en direct » poussé par le service IA : score courant, minute et
 * période. La minute est indicative ; le score et le statut restent la seule
 * autorité de règlement.
 */
function normalizeLiveState(input = {}, { now = Date.now(), sport = 'football' } = {}) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError('invalid_live_state', 'État en direct invalide');
  }
  const max = sportMaxScore(sport);
  const homeGoals = parseLiveGoals(input.homeGoals, 'domicile', max);
  const awayGoals = parseLiveGoals(input.awayGoals, 'extérieur', max);
  let minute = null;
  if (
    input.minute !== undefined &&
    input.minute !== null &&
    input.minute !== ''
  ) {
    const value = Number(input.minute);
    if (!Number.isInteger(value) || value < 0 || value > 130) {
      throw new ApiError(
        'invalid_live_minute',
        'Minute en direct invalide (0 à 130)',
      );
    }
    minute = value;
  }
  let period = null;
  if (input.period !== undefined && input.period !== null) {
    const text = String(input.period).replace(/\s+/g, ' ').trim();
    if (text.length > 20 || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new ApiError('invalid_live_period', 'Période en direct invalide');
    }
    period = text || null;
  }
  return {
    homeGoals,
    awayGoals,
    minute,
    period,
    updatedAt: new Date(now),
  };
}

/**
 * Convertit une date ISO en Date. Par défaut elle doit être postérieure à
 * `now` ; l'import automatisé d'un match déjà en direct autorise le passé.
 */
function normalizeStartsAt(raw, { now = Date.now(), allowPast = false } = {}) {
  let date;
  if (raw instanceof Date) {
    date = new Date(raw.getTime());
  } else if (typeof raw === 'string' && raw.trim()) {
    date = new Date(raw.trim());
  } else {
    throw new ApiError('invalid_starts_at', 'Date de début invalide');
  }
  if (Number.isNaN(date.getTime())) {
    throw new ApiError('invalid_starts_at', 'Date de début invalide');
  }
  if (!allowPast && date.getTime() <= now) {
    throw new ApiError(
      'invalid_starts_at',
      'La date de début doit être dans le futur',
    );
  }
  return date;
}

/** Cote décimale (1,85…) → millièmes entiers (1850). */
function parseOddsMilli(value) {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value.replace(',', '.'))
        : Number.NaN;
  if (!Number.isFinite(numeric)) {
    throw new ApiError('invalid_odds', 'Cote invalide (entre 1,01 et 100,00)');
  }
  const milli = Math.round(numeric * 1000);
  if (milli < FOOTBALL_MIN_ODDS_MILLI || milli > FOOTBALL_MAX_ODDS_MILLI) {
    throw new ApiError('invalid_odds', 'Cote invalide (entre 1,01 et 100,00)');
  }
  return milli;
}

function parseLineNumber(value) {
  return typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value.replace(',', '.'))
      : Number.NaN;
}

/**
 * Ligne de total (buts ou points) → millièmes entiers.
 * Football : 0,5 à 9,5 par pas d'un demi-but (historique).
 * Basket / football américain : 20 à 300 points par pas d'un demi-point
 * (une ligne entière est possible et produit un remboursement si le total
 * tombe exactement dessus).
 */
function parseTotalsLineMilli(value, { sport = 'football' } = {}) {
  const kind = normalizeSport(sport);
  const numeric = parseLineNumber(value);
  if (kind === 'football') {
    const milli = Math.round(numeric * 1000);
    if (
      !Number.isFinite(numeric) ||
      milli < 500 ||
      milli > 9500 ||
      milli % 1000 !== 500
    ) {
      throw new ApiError(
        'invalid_totals_line',
        'Ligne de buts invalide (0,5 à 9,5 par pas de 0,5)',
      );
    }
    return milli;
  }
  const milli = Math.round(numeric * 1000);
  if (
    !Number.isFinite(numeric) ||
    milli < 20000 ||
    milli > 300000 ||
    milli % 500 !== 0
  ) {
    throw new ApiError(
      'invalid_totals_line',
      'Ligne de points invalide (20 à 300 par pas de 0,5)',
    );
  }
  return milli;
}

/**
 * Ligne de handicap (spread) du point de vue de l'équipe à domicile, en
 * millièmes signés : ex. -2,5 → -2500, +7 → +7000. Par pas de 0,5, jamais
 * nulle. Football : 0,5 à 9,5 ; autres sports : 0,5 à 30 points.
 */
function parseHandicapLineMilli(value, { sport = 'football' } = {}) {
  const kind = normalizeSport(sport);
  const numeric = parseLineNumber(value);
  const max = kind === 'football' ? 9500 : 30000;
  const milli = Math.round(numeric * 1000);
  if (
    !Number.isFinite(numeric) ||
    milli === 0 ||
    Math.abs(milli) < 500 ||
    Math.abs(milli) > max ||
    Math.abs(milli) % 500 !== 0
  ) {
    throw new ApiError(
      'invalid_handicap_line',
      kind === 'football'
        ? 'Ligne de handicap invalide (0,5 à 9,5, par pas de 0,5, signée)'
        : 'Ligne de handicap invalide (0,5 à 30 points, par pas de 0,5, signée)',
    );
  }
  return milli;
}

function emptyOddsMilli() {
  return {
    home: null,
    draw: null,
    away: null,
    homeOrDraw: null,
    homeOrAway: null,
    drawOrAway: null,
    over: null,
    under: null,
    handicapHome: null,
    handicapAway: null,
    drawNoBetHome: null,
    drawNoBetAway: null,
  };
}

/** Clé de cote stockée pour un marché et une sélection (ou null). */
function oddsKeyFor(market, selection) {
  return FOOTBALL_ODDS_KEY[market]?.[selection] ?? null;
}

/**
 * Ligne figée sur un pari pour le marché et la sélection choisis :
 * - totals : ligne commune du match ;
 * - handicap : ligne du point de vue de l'équipe sélectionnée (domicile :
 *   ligne du match ; extérieur : opposé) ;
 * - autres marchés : aucune ligne.
 */
function selectionLineMilliFor(markets, market, selection) {
  if (!markets) return null;
  if (market === 'totals') return markets.totalsLineMilli ?? null;
  if (market === 'handicap') {
    if (markets.handicapLineMilli == null) return null;
    return selection === 'home'
      ? markets.handicapLineMilli
      : -markets.handicapLineMilli;
  }
  return null;
}

/**
 * Fusionne les marchés/cotes reçus avec l'état précédent (création ou mise à
 * jour). Retourne la forme canonique stockée :
 * `{ matchResult, doubleChance, totals, handicap, drawNoBet,
 *    totalsLineMilli, handicapLineMilli, oddsMilli }`.
 * `allowEmpty` autorise un match sans marché : réservé à l'import d'un match
 * déjà en direct (les paris sont alors fermés, aucun marché n'est proposé).
 *
 * Compatibilité : à la création d'un match de football sans `markets`, seuls
 * les trois marchés historiques (1X2, double chance, totaux) sont activés.
 * `handicap` et `drawNoBet` doivent être demandés explicitement. Pour les
 * autres sports, les marchés du sport (résultat à deux issues, handicap,
 * total) sont activés par défaut.
 */
function resolveMarkets(
  body = {},
  previous = null,
  { allowEmpty = false, sport = 'football' } = {},
) {
  const kind = normalizeSport(sport);
  const allowedMarkets = FOOTBALL_SPORT_MARKETS[kind];
  const isCreate = previous == null;
  const base = previous ?? {
    matchResult: false,
    doubleChance: false,
    totals: false,
    handicap: false,
    drawNoBet: false,
    totalsLineMilli: FOOTBALL_DEFAULT_TOTALS_LINE_BY_SPORT[kind],
    handicapLineMilli: null,
    oddsMilli: emptyOddsMilli(),
  };
  const flags = {};
  for (const market of FOOTBALL_ALL_MARKETS) {
    flags[market] =
      allowedMarkets.includes(market) && Boolean(base[market]);
  }

  if (body.markets !== undefined) {
    if (
      body.markets === null ||
      typeof body.markets !== 'object' ||
      Array.isArray(body.markets)
    ) {
      throw new ApiError('invalid_markets', 'Marchés invalides');
    }
    for (const [key, value] of Object.entries(body.markets)) {
      if (!FOOTBALL_ALL_MARKETS.includes(key)) {
        throw new ApiError('invalid_markets', `Marché inconnu : ${key}`);
      }
      if (typeof value !== 'boolean') {
        throw new ApiError(
          'invalid_markets',
          `Le marché ${key} doit valoir true ou false`,
        );
      }
      if (!allowedMarkets.includes(key)) {
        if (value) {
          throw new ApiError(
            'invalid_markets',
            `Le marché ${key} n’est pas disponible pour ce sport`,
          );
        }
        flags[key] = false;
        continue;
      }
      flags[key] = value;
    }
  } else if (isCreate) {
    const defaults =
      kind === 'football' ? FOOTBALL_MARKETS : FOOTBALL_SPORT_MARKETS[kind];
    for (const market of defaults) flags[market] = true;
  }

  let totalsLineMilli = base.totalsLineMilli;
  if (totalsLineMilli == null) {
    totalsLineMilli = FOOTBALL_DEFAULT_TOTALS_LINE_BY_SPORT[kind];
  }
  if (body.totalsLine !== undefined && body.totalsLine !== null) {
    totalsLineMilli = parseTotalsLineMilli(body.totalsLine, { sport: kind });
  }

  let handicapLineMilli = base.handicapLineMilli ?? null;
  if (
    body.handicapLine !== undefined &&
    body.handicapLine !== null &&
    body.handicapLine !== ''
  ) {
    handicapLineMilli = parseHandicapLineMilli(body.handicapLine, {
      sport: kind,
    });
  }
  if (flags.handicap && handicapLineMilli == null) {
    throw new ApiError(
      'missing_handicap_line',
      'Renseignez la ligne de handicap (ex. -1,5 pour le domicile)',
    );
  }

  const oddsInput = {};
  if (body.odds !== undefined) {
    if (
      body.odds === null ||
      typeof body.odds !== 'object' ||
      Array.isArray(body.odds)
    ) {
      throw new ApiError('invalid_odds', 'Cotes invalides');
    }
    for (const [key, value] of Object.entries(body.odds)) {
      if (!FOOTBALL_ODDS_KEYS.includes(key)) {
        throw new ApiError('invalid_odds', `Sélection inconnue : ${key}`);
      }
      oddsInput[key] = value === null ? null : parseOddsMilli(value);
    }
  }

  if (kind !== 'football' && oddsInput.draw != null) {
    throw new ApiError(
      'invalid_odds',
      'Le match nul n’existe pas pour ce sport : retirez la cote « draw »',
    );
  }

  for (const market of FOOTBALL_ALL_MARKETS) {
    if (flags[market] && allowedMarkets.includes(market)) continue;
    for (const selection of FOOTBALL_SELECTIONS[market]) {
      const key = FOOTBALL_ODDS_KEY[market][selection];
      if (oddsInput[key] != null) {
        if (!allowedMarkets.includes(market)) {
          throw new ApiError(
            'market_disabled',
            `Le marché ${market} n’est pas disponible pour ce sport : retirez ses cotes`,
          );
        }
        throw new ApiError(
          'market_disabled',
          `Le marché ${market} est désactivé : retirez ses cotes`,
        );
      }
    }
  }

  const oddsMilli = emptyOddsMilli();
  let enabledCount = 0;
  for (const market of FOOTBALL_ALL_MARKETS) {
    if (!flags[market] || !allowedMarkets.includes(market)) continue;
    enabledCount += 1;
    for (const selection of selectionsFor(kind, market)) {
      const key = FOOTBALL_ODDS_KEY[market][selection];
      let value;
      if (Object.prototype.hasOwnProperty.call(oddsInput, key)) {
        value = oddsInput[key];
      } else if (!isCreate && base[market]) {
        value = base.oddsMilli?.[key] ?? null;
      } else {
        value = null;
      }
      if (value == null) {
        throw new ApiError(
          'missing_odds',
          `Cote manquante pour ${market}.${selection}`,
        );
      }
      oddsMilli[key] = value;
    }
  }
  if (enabledCount === 0 && !allowEmpty) {
    throw new ApiError(
      'no_markets',
      'Activez au moins un marché et renseignez ses cotes',
    );
  }

  return {
    matchResult: flags.matchResult,
    doubleChance: flags.doubleChance,
    totals: flags.totals,
    handicap: flags.handicap,
    drawNoBet: flags.drawNoBet,
    totalsLineMilli,
    handicapLineMilli,
    oddsMilli,
  };
}

function normalizeBetSelection(marketRaw, selectionRaw, { sport = null } = {}) {
  const market = String(marketRaw ?? '').trim();
  if (!FOOTBALL_ALL_MARKETS.includes(market)) {
    throw new ApiError('invalid_market', 'Marché inconnu');
  }
  const kind = sport == null ? null : normalizeSport(sport);
  if (kind && !FOOTBALL_SPORT_MARKETS[kind].includes(market)) {
    throw new ApiError('invalid_market', 'Marché indisponible pour ce sport');
  }
  const selection = String(selectionRaw ?? '').trim();
  if (
    !FOOTBALL_SELECTIONS[market].includes(selection) ||
    (kind && kind !== 'football' && selection === 'draw')
  ) {
    throw new ApiError(
      'invalid_selection',
      'Sélection inconnue pour ce marché',
    );
  }
  return { market, selection };
}

/**
 * Valide les sélections d'un pari combiné : 2 à 8 matchs, une seule
 * sélection par match, marché et issue connus. La cote et le libellé sont
 * figés plus tard par le stockage à partir de l'état serveur du match (qui
 * revalide le marché par rapport au sport du match).
 */
function normalizeComboSelections(rawSelections) {
  if (!Array.isArray(rawSelections)) {
    throw new ApiError(
      'invalid_combo',
      'Sélections du combiné invalides : liste attendue',
    );
  }
  if (rawSelections.length < FOOTBALL_COMBO_MIN_LEGS) {
    throw new ApiError(
      'combo_too_few_legs',
      `Un combiné demande au moins ${FOOTBALL_COMBO_MIN_LEGS} sélections`,
    );
  }
  if (rawSelections.length > FOOTBALL_COMBO_MAX_LEGS) {
    throw new ApiError(
      'combo_too_many_legs',
      `Un combiné accepte ${FOOTBALL_COMBO_MAX_LEGS} sélections maximum`,
    );
  }
  const seenMatches = new Set();
  return rawSelections.map((entry) => {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ApiError('invalid_combo', 'Sélection de combiné invalide');
    }
    const matchId =
      typeof entry.matchId === 'string' ? entry.matchId.trim() : '';
    if (!matchId || matchId.length > 128) {
      throw new ApiError('invalid_combo', 'Identifiant de match invalide');
    }
    if (seenMatches.has(matchId)) {
      throw new ApiError(
        'combo_duplicate_match',
        'Une seule sélection par match est autorisée dans un combiné',
      );
    }
    seenMatches.add(matchId);
    return { matchId, ...normalizeBetSelection(entry.market, entry.selection) };
  });
}

/**
 * Cote combinée en millièmes : produit exact des cotes (arrondi unique au
 * millième le plus proche). Sans sélection active (toutes annulées), la cote
 * vaut 1,00 (1000). Le calcul BigInt évite toute dérive flottante.
 */
function comboOddsMilli(legs) {
  if (!Array.isArray(legs) || legs.length === 0) return 1000;
  let numerator = 1n;
  for (const leg of legs) {
    const milli =
      typeof leg === 'number'
        ? leg
        : leg && typeof leg === 'object'
          ? leg.oddsMilli
          : Number.NaN;
    if (!Number.isInteger(milli) || milli <= 0) return 0;
    numerator *= BigInt(milli);
  }
  const denominator = 1000n ** BigInt(legs.length - 1);
  const rounded = (numerator + denominator / 2n) / denominator;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(rounded);
}

/** Libellé figé d'un combiné. */
function comboSelectionLabel(legsCount) {
  return `Combiné ${legsCount} sélections`;
}

function normalizeBetAmount(value) {
  const amount =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (
    !Number.isInteger(amount) ||
    amount < FOOTBALL_MIN_STAKE_GNF ||
    amount > FOOTBALL_MAX_STAKE_GNF
  ) {
    throw new ApiError(
      'invalid_bet',
      'Mise invalide : 100 à 500 000 GNF',
    );
  }
  return amount;
}

function parseGoals(value, label, max) {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || value.trim() === '')
  ) {
    throw new ApiError('invalid_score', 'Score invalide');
  }
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > max) {
    throw new ApiError(
      'invalid_score',
      `Score invalide : ${label} entre 0 et ${max}`,
    );
  }
  return numeric;
}

function validateScore(homeGoals, awayGoals, { sport = 'football' } = {}) {
  const max = sportMaxScore(sport);
  return {
    homeGoals: parseGoals(homeGoals, 'buts à domicile', max),
    awayGoals: parseGoals(awayGoals, 'buts à l’extérieur', max),
  };
}

function footballOutcome(score) {
  if (score.homeGoals > score.awayGoals) return 'home';
  if (score.homeGoals < score.awayGoals) return 'away';
  return 'draw';
}

/**
 * Issue d'une sélection pour le score final : `won`, `lost` ou `void`
 * (handicap ou total tombant exactement sur la ligne, ou match nul sur un
 * pari remis à zéro). Le nul sur un match à deux issues (basket, football
 * américain) est refusé par le stockage à la création du match.
 */
function selectionOutcome(bet, score) {
  const outcome = footballOutcome(score);
  switch (bet.market) {
    case 'matchResult':
      return outcome === bet.selection ? 'won' : 'lost';
    case 'doubleChance':
      if (bet.selection === 'homeOrDraw') {
        return outcome !== 'away' ? 'won' : 'lost';
      }
      if (bet.selection === 'homeOrAway') {
        return outcome !== 'draw' ? 'won' : 'lost';
      }
      if (bet.selection === 'drawOrAway') {
        return outcome !== 'home' ? 'won' : 'lost';
      }
      return 'lost';
    case 'totals': {
      if (bet.lineMilli == null) return 'lost';
      const totalMilli = (score.homeGoals + score.awayGoals) * 1000;
      if (totalMilli === bet.lineMilli) return 'void';
      if (bet.selection === 'over') {
        return totalMilli > bet.lineMilli ? 'won' : 'lost';
      }
      if (bet.selection === 'under') {
        return totalMilli < bet.lineMilli ? 'won' : 'lost';
      }
      return 'lost';
    }
    case 'handicap': {
      if (bet.lineMilli == null) return 'lost';
      // `lineMilli` est la ligne de l'équipe sélectionnée (celle de domicile
      // pour `home`, son opposé pour `away`).
      let adjusted;
      let opponent;
      if (bet.selection === 'home') {
        adjusted = score.homeGoals * 1000 + bet.lineMilli;
        opponent = score.awayGoals * 1000;
      } else if (bet.selection === 'away') {
        adjusted = score.awayGoals * 1000 + bet.lineMilli;
        opponent = score.homeGoals * 1000;
      } else {
        return 'lost';
      }
      if (adjusted === opponent) return 'void';
      return adjusted > opponent ? 'won' : 'lost';
    }
    case 'drawNoBet':
      if (outcome === 'draw') return 'void';
      if (bet.selection === 'home') {
        return outcome === 'home' ? 'won' : 'lost';
      }
      if (bet.selection === 'away') {
        return outcome === 'away' ? 'won' : 'lost';
      }
      return 'lost';
    default:
      return 'lost';
  }
}

/** La sélection gagne-t-elle pour le score final donné ? (hors void) */
function selectionWins(bet, score) {
  return selectionOutcome(bet, score) === 'won';
}

/** Gain total (mise comprise) en GNF, arrondi à l'entier le plus proche. */
function footballPayoutGNF(stakeGNF, oddsMilli) {
  if (!Number.isInteger(stakeGNF) || stakeGNF <= 0) return 0;
  if (!Number.isInteger(oddsMilli) || oddsMilli <= 0) return 0;
  return Math.round((stakeGNF * oddsMilli) / 1000);
}

function formatLineMilli(lineMilli) {
  const sign = lineMilli < 0 ? '-' : '';
  const abs = Math.abs(lineMilli);
  const whole = Math.floor(abs / 1000);
  const frac = String(abs % 1000).padStart(3, '0').replace(/0+$/, '');
  return frac ? `${sign}${whole},${frac}` : `${sign}${whole}`;
}

function formatSignedLineMilli(lineMilli) {
  if (lineMilli > 0) return `+${formatLineMilli(lineMilli)}`;
  return formatLineMilli(lineMilli);
}

/** Libellé français d'une sélection, figé sur le pari au moment de la mise. */
function selectionLabel({ market, selection, lineMilli = null }, match) {
  const home = match.homeTeam;
  const away = match.awayTeam;
  if (market === 'matchResult') {
    if (selection === 'home') return `Victoire ${home}`;
    if (selection === 'draw') return 'Match nul';
    if (selection === 'away') return `Victoire ${away}`;
  }
  if (market === 'doubleChance') {
    if (selection === 'homeOrDraw') return `${home} ou nul`;
    if (selection === 'homeOrAway') return `${home} ou ${away}`;
    if (selection === 'drawOrAway') return `Nul ou ${away}`;
  }
  if (market === 'totals') {
    const prefix = selection === 'over' ? 'Plus' : 'Moins';
    const unit = sportUnit(match.sport);
    if (lineMilli == null) return `${prefix} de ${unit}`;
    return `${prefix} de ${formatLineMilli(lineMilli)} ${unit}`;
  }
  if (market === 'handicap') {
    const team = selection === 'home' ? home : away;
    if (lineMilli == null) return `Handicap ${team}`;
    return `Handicap ${team} (${formatSignedLineMilli(lineMilli)})`;
  }
  if (market === 'drawNoBet') {
    const team = selection === 'home' ? home : away;
    return `Victoire ${team} (nul remboursé)`;
  }
  return selection;
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function milliToOdds(milli) {
  return milli == null ? null : milli / 1000;
}

function serializeLiveState(live) {
  if (!live) return null;
  return {
    homeGoals: live.homeGoals,
    awayGoals: live.awayGoals,
    minute: live.minute ?? null,
    period: live.period ?? null,
    updatedAt: toIso(live.updatedAt),
  };
}

function serializeFootballMatch(match) {
  if (!match) return null;
  const markets = match.markets;
  const odds = markets.oddsMilli;
  const score = match.score
    ? { homeGoals: match.score.homeGoals, awayGoals: match.score.awayGoals }
    : null;
  return {
    id: match.id,
    sport: normalizeSport(match.sport),
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    competition: match.competition ?? null,
    startsAt: toIso(match.startsAt),
    status: match.status,
    bettingOpen: Boolean(match.bettingOpen),
    markets: {
      matchResult: {
        enabled: Boolean(markets.matchResult),
        odds: markets.matchResult
          ? {
              home: milliToOdds(odds.home),
              draw: milliToOdds(odds.draw),
              away: milliToOdds(odds.away),
            }
          : null,
      },
      doubleChance: {
        enabled: Boolean(markets.doubleChance),
        odds: markets.doubleChance
          ? {
              homeOrDraw: milliToOdds(odds.homeOrDraw),
              homeOrAway: milliToOdds(odds.homeOrAway),
              drawOrAway: milliToOdds(odds.drawOrAway),
            }
          : null,
      },
      totals: {
        enabled: Boolean(markets.totals),
        line: markets.totals ? markets.totalsLineMilli / 1000 : null,
        odds: markets.totals
          ? {
              over: milliToOdds(odds.over),
              under: milliToOdds(odds.under),
            }
          : null,
      },
      handicap: {
        enabled: Boolean(markets.handicap),
        line: markets.handicap ? markets.handicapLineMilli / 1000 : null,
        odds: markets.handicap
          ? {
              home: milliToOdds(odds.handicapHome),
              away: milliToOdds(odds.handicapAway),
            }
          : null,
      },
      drawNoBet: {
        enabled: Boolean(markets.drawNoBet),
        odds: markets.drawNoBet
          ? {
              home: milliToOdds(odds.drawNoBetHome),
              away: milliToOdds(odds.drawNoBetAway),
            }
          : null,
      },
    },
    score,
    result: score ? { outcome: footballOutcome(score) } : null,
    live: serializeLiveState(match.live),
    source: match.source ?? null,
    externalId: match.externalId ?? null,
    aiManaged: Boolean(match.aiManaged),
    createdAt: toIso(match.createdAt),
    updatedAt: toIso(match.updatedAt),
    closedAt: toIso(match.closedAt),
    settledAt: toIso(match.settledAt),
    cancelledAt: toIso(match.cancelledAt),
    cancelReason: match.cancelReason ?? null,
  };
}

function matchSummary(match) {
  return {
    id: match.id,
    sport: normalizeSport(match.sport),
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    competition: match.competition ?? null,
    startsAt: toIso(match.startsAt),
    status: match.status,
    score: match.score
      ? { homeGoals: match.score.homeGoals, awayGoals: match.score.awayGoals }
      : null,
    live: serializeLiveState(match.live),
  };
}

function serializeFootballBet(bet, { match = null, matchesById = null } = {}) {
  if (!bet) return null;
  const isCombo = bet.type === 'combo' || Array.isArray(bet.legs);
  if (isCombo) {
    const legs = Array.isArray(bet.legs) ? bet.legs : [];
    const legPayload = legs
      .slice()
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((leg) => {
        const legMatch =
          leg.match ??
          (matchesById instanceof Map
            ? matchesById.get(leg.matchId)
            : matchesById?.[leg.matchId]) ??
          null;
        return {
          matchId: leg.matchId,
          position: leg.position ?? 0,
          market: leg.market,
          selection: leg.selection,
          selectionLabel: leg.selectionLabel,
          odds: leg.oddsMilli / 1000,
          line: leg.lineMilli == null ? null : leg.lineMilli / 1000,
          status: leg.status ?? 'pending',
          settledAt: toIso(leg.settledAt),
          ...(legMatch ? { match: matchSummary(legMatch) } : {}),
        };
      });
    return {
      id: bet.id,
      type: 'combo',
      matchId: null,
      userId: bet.userId,
      market: 'combo',
      selection: 'combo',
      selectionLabel:
        bet.selectionLabel || comboSelectionLabel(legs.length),
      odds: bet.oddsMilli / 1000,
      line: null,
      stakeGNF: bet.stakeGNF,
      potentialPayoutGNF: footballPayoutGNF(bet.stakeGNF, bet.oddsMilli),
      status: bet.status,
      payoutGNF: bet.payoutGNF,
      netGNF: bet.netGNF,
      balanceAfterGNF: bet.balanceAfterGNF,
      createdAt: toIso(bet.createdAt),
      settledAt: toIso(bet.settledAt),
      legs: legPayload,
    };
  }
  const payload = {
    id: bet.id,
    type: 'single',
    matchId: bet.matchId,
    userId: bet.userId,
    market: bet.market,
    selection: bet.selection,
    selectionLabel: bet.selectionLabel,
    odds: bet.oddsMilli / 1000,
    line: bet.lineMilli == null ? null : bet.lineMilli / 1000,
    stakeGNF: bet.stakeGNF,
    potentialPayoutGNF: footballPayoutGNF(bet.stakeGNF, bet.oddsMilli),
    status: bet.status,
    payoutGNF: bet.payoutGNF,
    netGNF: bet.netGNF,
    balanceAfterGNF: bet.balanceAfterGNF,
    createdAt: toIso(bet.createdAt),
    settledAt: toIso(bet.settledAt),
  };
  if (match) {
    payload.match = matchSummary(match);
  }
  return payload;
}

function normalizeCancelReason(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string') {
    throw new ApiError('invalid_reason', 'Motif d’annulation invalide');
  }
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new ApiError(
      'invalid_reason',
      'Motif d’annulation invalide (200 caractères maximum)',
    );
  }
  return text;
}

/**
 * Champs canoniques d'un match (création ou mise à jour). Les champs absents
 * d'une mise à jour conservent leur valeur précédente ; marchés et cotes sont
 * fusionnés par `resolveMarkets`. Le sport est figé à la création.
 */
function resolveMatchFields(
  input = {},
  {
    previous = null,
    now = Date.now(),
    allowPastStartsAt = false,
    allowEmptyMarkets = false,
  } = {},
) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError('invalid_body', 'Données du match invalides');
  }
  const isCreate = previous == null;
  let sport;
  if (isCreate) {
    sport = normalizeSport(input.sport);
  } else {
    const previousSport = normalizeSport(previous.sport);
    sport =
      input.sport === undefined || input.sport === null
        ? previousSport
        : normalizeSport(input.sport);
    if (sport !== previousSport) {
      throw new ApiError(
        'invalid_sport',
        'Le sport d’un match ne peut pas être modifié',
      );
    }
  }
  const homeTeam =
    !isCreate && input.homeTeam === undefined
      ? previous.homeTeam
      : normalizeTeamName(input.homeTeam, 'home');
  const awayTeam =
    !isCreate && input.awayTeam === undefined
      ? previous.awayTeam
      : normalizeTeamName(input.awayTeam, 'away');
  if (homeTeam.toLowerCase() === awayTeam.toLowerCase()) {
    throw new ApiError(
      'invalid_team',
      'Les deux équipes doivent être différentes',
    );
  }
  const competition =
    !isCreate && input.competition === undefined
      ? previous.competition ?? null
      : normalizeCompetition(input.competition);
  let startsAt;
  if (!isCreate && input.startsAt === undefined) {
    const raw = previous.startsAt;
    startsAt = raw instanceof Date ? new Date(raw.getTime()) : new Date(raw);
  } else {
    startsAt = normalizeStartsAt(input.startsAt, {
      now,
      allowPast: allowPastStartsAt,
    });
  }
  const markets = resolveMarkets(input, isCreate ? null : previous.markets, {
    allowEmpty: allowEmptyMarkets,
    sport,
  });
  return { sport, homeTeam, awayTeam, competition, startsAt, markets };
}

function publicConfig() {
  const marketsBySport = {};
  for (const sport of FOOTBALL_SPORTS) {
    marketsBySport[sport] = [...FOOTBALL_SPORT_MARKETS[sport]];
  }
  return {
    minStakeGNF: FOOTBALL_MIN_STAKE_GNF,
    maxStakeGNF: FOOTBALL_MAX_STAKE_GNF,
    minOdds: FOOTBALL_MIN_ODDS_MILLI / 1000,
    maxOdds: FOOTBALL_MAX_ODDS_MILLI / 1000,
    maxGoals: FOOTBALL_MAX_GOALS,
    maxPoints: FOOTBALL_MAX_POINTS,
    // `markets` reste la liste historique (compatibilité) ; `marketsBySport`
    // expose tous les marchés disponibles selon le sport.
    markets: [...FOOTBALL_MARKETS],
    marketsBySport,
    sports: [...FOOTBALL_SPORTS],
    selections: FOOTBALL_SELECTIONS,
    oddsKeys: [...FOOTBALL_ODDS_KEYS],
    comboMinLegs: FOOTBALL_COMBO_MIN_LEGS,
    comboMaxLegs: FOOTBALL_COMBO_MAX_LEGS,
    maxComboOdds: FOOTBALL_MAX_COMBO_ODDS_MILLI / 1000,
  };
}

module.exports = {
  FOOTBALL_MARKETS,
  FOOTBALL_ALL_MARKETS,
  FOOTBALL_SPORTS,
  FOOTBALL_SPORT_MARKETS,
  FOOTBALL_SELECTIONS,
  FOOTBALL_ALL_SELECTIONS,
  FOOTBALL_ODDS_KEYS,
  FOOTBALL_ODDS_KEY,
  FOOTBALL_MIN_STAKE_GNF,
  FOOTBALL_MAX_STAKE_GNF,
  FOOTBALL_MIN_ODDS_MILLI,
  FOOTBALL_MAX_ODDS_MILLI,
  FOOTBALL_MAX_GOALS,
  FOOTBALL_MAX_POINTS,
  FOOTBALL_DEFAULT_TOTALS_LINE_MILLI,
  FOOTBALL_DEFAULT_TOTALS_LINE_BY_SPORT,
  FOOTBALL_COMBO_MIN_LEGS,
  FOOTBALL_COMBO_MAX_LEGS,
  FOOTBALL_MAX_COMBO_ODDS_MILLI,
  normalizeSport,
  sportMaxScore,
  sportUnit,
  selectionsFor,
  normalizeTeamName,
  normalizeCompetition,
  normalizeSource,
  normalizeExternalId,
  normalizeLiveState,
  normalizeStartsAt,
  parseOddsMilli,
  parseTotalsLineMilli,
  parseHandicapLineMilli,
  emptyOddsMilli,
  oddsKeyFor,
  selectionLineMilliFor,
  resolveMarkets,
  normalizeCancelReason,
  resolveMatchFields,
  normalizeBetSelection,
  normalizeComboSelections,
  comboOddsMilli,
  comboSelectionLabel,
  normalizeBetAmount,
  validateScore,
  footballOutcome,
  selectionOutcome,
  selectionWins,
  footballPayoutGNF,
  formatLineMilli,
  formatSignedLineMilli,
  selectionLabel,
  serializeFootballMatch,
  serializeFootballBet,
  publicConfig,
};
