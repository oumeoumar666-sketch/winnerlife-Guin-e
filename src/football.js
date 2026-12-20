'use strict';

// Règles du module paris sportifs football : validation des saisies
// administrateur (équipes, heure, marchés, cotes, score), calcul des gains et
// évaluation des sélections. Aucune écriture ici : le stockage, les débits et
// les crédits vivent dans src/store.js, l'autorité reste côté serveur.

const { ApiError } = require('./errors');

const FOOTBALL_MARKETS = Object.freeze([
  'matchResult',
  'doubleChance',
  'totals',
]);

const FOOTBALL_SELECTIONS = Object.freeze({
  matchResult: Object.freeze(['home', 'draw', 'away']),
  doubleChance: Object.freeze(['homeOrDraw', 'homeOrAway', 'drawOrAway']),
  totals: Object.freeze(['over', 'under']),
});

const FOOTBALL_ALL_SELECTIONS = Object.freeze(
  FOOTBALL_MARKETS.flatMap((market) => [...FOOTBALL_SELECTIONS[market]]),
);

const FOOTBALL_MIN_STAKE_GNF = 100;
const FOOTBALL_MAX_STAKE_GNF = 500000;
const FOOTBALL_MIN_ODDS_MILLI = 1010; // 1,01
const FOOTBALL_MAX_ODDS_MILLI = 100000; // 100,00
const FOOTBALL_MAX_GOALS = 30;
const FOOTBALL_DEFAULT_TOTALS_LINE_MILLI = 2500; // 2,5 buts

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

/** Convertit une date ISO en Date, obligatoirement postérieure à `now`. */
function normalizeStartsAt(raw, { now = Date.now() } = {}) {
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
  if (date.getTime() <= now) {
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

/** Ligne de buts (2,5…) → millièmes entiers (2500), par pas d'un demi-but. */
function parseTotalsLineMilli(value) {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value.replace(',', '.'))
        : Number.NaN;
  if (!Number.isFinite(numeric)) {
    throw new ApiError(
      'invalid_totals_line',
      'Ligne de buts invalide (0,5 à 9,5 par pas de 0,5)',
    );
  }
  const milli = Math.round(numeric * 1000);
  if (milli < 500 || milli > 9500 || milli % 1000 !== 500) {
    throw new ApiError(
      'invalid_totals_line',
      'Ligne de buts invalide (0,5 à 9,5 par pas de 0,5)',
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
  };
}

/**
 * Fusionne les marchés/cotes reçus avec l'état précédent (création ou mise à
 * jour). Retourne la forme canonique stockée :
 * `{ matchResult, doubleChance, totals, totalsLineMilli, oddsMilli }`.
 */
function resolveMarkets(body = {}, previous = null) {
  const isCreate = previous == null;
  const base = previous ?? {
    matchResult: false,
    doubleChance: false,
    totals: false,
    totalsLineMilli: FOOTBALL_DEFAULT_TOTALS_LINE_MILLI,
    oddsMilli: emptyOddsMilli(),
  };
  const flags = {
    matchResult: Boolean(base.matchResult),
    doubleChance: Boolean(base.doubleChance),
    totals: Boolean(base.totals),
  };

  if (body.markets !== undefined) {
    if (
      body.markets === null ||
      typeof body.markets !== 'object' ||
      Array.isArray(body.markets)
    ) {
      throw new ApiError('invalid_markets', 'Marchés invalides');
    }
    for (const [key, value] of Object.entries(body.markets)) {
      if (!FOOTBALL_MARKETS.includes(key)) {
        throw new ApiError('invalid_markets', `Marché inconnu : ${key}`);
      }
      if (typeof value !== 'boolean') {
        throw new ApiError(
          'invalid_markets',
          `Le marché ${key} doit valoir true ou false`,
        );
      }
      flags[key] = value;
    }
  } else if (isCreate) {
    for (const market of FOOTBALL_MARKETS) flags[market] = true;
  }

  let totalsLineMilli = base.totalsLineMilli;
  if (body.totalsLine !== undefined && body.totalsLine !== null) {
    totalsLineMilli = parseTotalsLineMilli(body.totalsLine);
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
      if (!FOOTBALL_ALL_SELECTIONS.includes(key)) {
        throw new ApiError('invalid_odds', `Sélection inconnue : ${key}`);
      }
      oddsInput[key] = value === null ? null : parseOddsMilli(value);
    }
  }

  for (const market of FOOTBALL_MARKETS) {
    if (flags[market]) continue;
    for (const selection of FOOTBALL_SELECTIONS[market]) {
      if (oddsInput[selection] != null) {
        throw new ApiError(
          'market_disabled',
          `Le marché ${market} est désactivé : retirez ses cotes`,
        );
      }
    }
  }

  const oddsMilli = emptyOddsMilli();
  let enabledCount = 0;
  for (const market of FOOTBALL_MARKETS) {
    if (!flags[market]) continue;
    enabledCount += 1;
    for (const selection of FOOTBALL_SELECTIONS[market]) {
      let value;
      if (Object.prototype.hasOwnProperty.call(oddsInput, selection)) {
        value = oddsInput[selection];
      } else if (!isCreate && base[market]) {
        value = base.oddsMilli[selection];
      } else {
        value = null;
      }
      if (value == null) {
        throw new ApiError(
          'missing_odds',
          `Cote manquante pour ${market}.${selection}`,
        );
      }
      oddsMilli[selection] = value;
    }
  }
  if (enabledCount === 0) {
    throw new ApiError(
      'no_markets',
      'Activez au moins un marché et renseignez ses cotes',
    );
  }

  return {
    matchResult: flags.matchResult,
    doubleChance: flags.doubleChance,
    totals: flags.totals,
    totalsLineMilli,
    oddsMilli,
  };
}

function normalizeBetSelection(marketRaw, selectionRaw) {
  const market = String(marketRaw ?? '').trim();
  if (!FOOTBALL_MARKETS.includes(market)) {
    throw new ApiError('invalid_market', 'Marché inconnu');
  }
  const selection = String(selectionRaw ?? '').trim();
  if (!FOOTBALL_SELECTIONS[market].includes(selection)) {
    throw new ApiError(
      'invalid_selection',
      'Sélection inconnue pour ce marché',
    );
  }
  return { market, selection };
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

function parseGoals(value, label) {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || value.trim() === '')
  ) {
    throw new ApiError('invalid_score', 'Score invalide');
  }
  const numeric = Number(value);
  if (
    !Number.isInteger(numeric) ||
    numeric < 0 ||
    numeric > FOOTBALL_MAX_GOALS
  ) {
    throw new ApiError(
      'invalid_score',
      `Score invalide : ${label} entre 0 et ${FOOTBALL_MAX_GOALS}`,
    );
  }
  return numeric;
}

function validateScore(homeGoals, awayGoals) {
  return {
    homeGoals: parseGoals(homeGoals, 'buts à domicile'),
    awayGoals: parseGoals(awayGoals, 'buts à l’extérieur'),
  };
}

function footballOutcome(score) {
  if (score.homeGoals > score.awayGoals) return 'home';
  if (score.homeGoals < score.awayGoals) return 'away';
  return 'draw';
}

/** La sélection gagne-t-elle pour le score final donné ? */
function selectionWins(bet, score) {
  const outcome = footballOutcome(score);
  switch (bet.market) {
    case 'matchResult':
      return outcome === bet.selection;
    case 'doubleChance':
      if (bet.selection === 'homeOrDraw') return outcome !== 'away';
      if (bet.selection === 'homeOrAway') return outcome !== 'draw';
      if (bet.selection === 'drawOrAway') return outcome !== 'home';
      return false;
    case 'totals': {
      if (bet.lineMilli == null) return false;
      const totalMilli = (score.homeGoals + score.awayGoals) * 1000;
      if (bet.selection === 'over') return totalMilli > bet.lineMilli;
      if (bet.selection === 'under') return totalMilli < bet.lineMilli;
      return false;
    }
    default:
      return false;
  }
}

/** Gain total (mise comprise) en GNF, arrondi à l'entier le plus proche. */
function footballPayoutGNF(stakeGNF, oddsMilli) {
  if (!Number.isInteger(stakeGNF) || stakeGNF <= 0) return 0;
  if (!Number.isInteger(oddsMilli) || oddsMilli <= 0) return 0;
  return Math.round((stakeGNF * oddsMilli) / 1000);
}

function formatLineMilli(lineMilli) {
  const whole = Math.floor(lineMilli / 1000);
  const frac = String(lineMilli % 1000).padStart(3, '0').replace(/0+$/, '');
  return frac ? `${whole},${frac}` : String(whole);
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
    if (lineMilli == null) return `${prefix} de buts`;
    return `${prefix} de ${formatLineMilli(lineMilli)} buts`;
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

function serializeFootballMatch(match) {
  if (!match) return null;
  const markets = match.markets;
  const odds = markets.oddsMilli;
  const score = match.score
    ? { homeGoals: match.score.homeGoals, awayGoals: match.score.awayGoals }
    : null;
  return {
    id: match.id,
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
    },
    score,
    result: score ? { outcome: footballOutcome(score) } : null,
    createdAt: toIso(match.createdAt),
    updatedAt: toIso(match.updatedAt),
    closedAt: toIso(match.closedAt),
    settledAt: toIso(match.settledAt),
    cancelledAt: toIso(match.cancelledAt),
    cancelReason: match.cancelReason ?? null,
  };
}

function serializeFootballBet(bet, { match = null } = {}) {
  if (!bet) return null;
  const payload = {
    id: bet.id,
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
    payload.match = {
      id: match.id,
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      competition: match.competition ?? null,
      startsAt: toIso(match.startsAt),
      status: match.status,
      score: match.score
        ? { homeGoals: match.score.homeGoals, awayGoals: match.score.awayGoals }
        : null,
    };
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
 * fusionnés par `resolveMarkets`.
 */
function resolveMatchFields(input = {}, { previous = null, now = Date.now() } = {}) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError('invalid_body', 'Données du match invalides');
  }
  const isCreate = previous == null;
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
    startsAt = normalizeStartsAt(input.startsAt, { now });
  }
  const markets = resolveMarkets(input, isCreate ? null : previous.markets);
  return { homeTeam, awayTeam, competition, startsAt, markets };
}

function publicConfig() {
  return {
    minStakeGNF: FOOTBALL_MIN_STAKE_GNF,
    maxStakeGNF: FOOTBALL_MAX_STAKE_GNF,
    minOdds: FOOTBALL_MIN_ODDS_MILLI / 1000,
    maxOdds: FOOTBALL_MAX_ODDS_MILLI / 1000,
    maxGoals: FOOTBALL_MAX_GOALS,
    markets: [...FOOTBALL_MARKETS],
    selections: FOOTBALL_SELECTIONS,
  };
}

module.exports = {
  FOOTBALL_MARKETS,
  FOOTBALL_SELECTIONS,
  FOOTBALL_ALL_SELECTIONS,
  FOOTBALL_MIN_STAKE_GNF,
  FOOTBALL_MAX_STAKE_GNF,
  FOOTBALL_MIN_ODDS_MILLI,
  FOOTBALL_MAX_ODDS_MILLI,
  FOOTBALL_MAX_GOALS,
  FOOTBALL_DEFAULT_TOTALS_LINE_MILLI,
  normalizeTeamName,
  normalizeCompetition,
  normalizeStartsAt,
  parseOddsMilli,
  parseTotalsLineMilli,
  emptyOddsMilli,
  resolveMarkets,
  normalizeCancelReason,
  resolveMatchFields,
  normalizeBetSelection,
  normalizeBetAmount,
  validateScore,
  footballOutcome,
  selectionWins,
  footballPayoutGNF,
  formatLineMilli,
  selectionLabel,
  serializeFootballMatch,
  serializeFootballBet,
  publicConfig,
};
