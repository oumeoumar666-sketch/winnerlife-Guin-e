'use strict';

// Jeux de casino et courses virtuelles.
//
// Toute la décision est prise ici, côté serveur : le client envoie une mise et
// un choix, jamais un résultat. Les tirages utilisent le générateur
// cryptographique de Node (`crypto.randomInt`), pas `Math.random`.
//
// Les multiplicateurs renvoyés sont des gains TOTAUX (mise comprise) :
//   - roulette numéro plein : 36× (35:1 + mise)
//   - rouge/noir, pair/impair, bas/haut : 2× (1:1 + mise)
//   - douzaine/colonne : 3× (2:1 + mise)
//   - machine à sous : 4× à 50× selon trois symboles identiques
//   - course : cote décimale du participant (ex. 5,6×)

const crypto = require('node:crypto');
const { ApiError } = require('./store');

const MIN_BET_GNF = 100;
const MAX_BET_GNF = 500000;
const MAX_PAYOUT_GNF = 100000000;

function randomInt(maxExclusive) {
  return crypto.randomInt(maxExclusive);
}

/** Valide une mise en GNF (entier, bornes du casino). */
function toBetAmount(value) {
  const amount = Number(value);
  if (
    !Number.isInteger(amount) ||
    amount < MIN_BET_GNF ||
    amount > MAX_BET_GNF
  ) {
    throw new ApiError(
      'invalid_bet',
      `Mise invalide : ${MIN_BET_GNF} à ${MAX_BET_GNF} GNF`,
    );
  }
  return amount;
}

function toPayout(stakeGNF, multiplier) {
  const payout = Math.round(stakeGNF * multiplier);
  if (!Number.isSafeInteger(payout) || payout < 0 || payout > MAX_PAYOUT_GNF) {
    throw new ApiError('invalid_payout', 'Gain calculé hors limites');
  }
  return payout;
}

// ---------------------------------------------------------------------------
// Roulette européenne (un seul zéro)
// ---------------------------------------------------------------------------

const RED_NUMBERS = Object.freeze([
  1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36,
]);
const RED_SET = new Set(RED_NUMBERS);
const ROULETTE_BET_TYPES = Object.freeze([
  'number',
  'red',
  'black',
  'even',
  'odd',
  'low',
  'high',
  'dozen',
  'column',
]);

function rouletteColor(number) {
  if (number === 0) return 'green';
  return RED_SET.has(number) ? 'red' : 'black';
}

function normalizeRouletteBet(body) {
  const betType = String(body?.betType ?? '');
  if (!ROULETTE_BET_TYPES.includes(betType)) {
    throw new ApiError('invalid_bet', 'Type de pari roulette inconnu');
  }
  let betValue = null;
  if (betType === 'number') {
    const value = Number(body?.betValue);
    if (!Number.isInteger(value) || value < 0 || value > 36) {
      throw new ApiError('invalid_bet', 'Numéro de roulette invalide (0 à 36)');
    }
    betValue = value;
  } else if (betType === 'dozen' || betType === 'column') {
    const value = Number(body?.betValue);
    if (![1, 2, 3].includes(value)) {
      throw new ApiError('invalid_bet', 'Douzaine ou colonne invalide (1 à 3)');
    }
    betValue = value;
  }
  return { betType, betValue };
}

/** Multiplicateur total du pari pour le numéro sorti (0 = perdu). */
function rouletteMultiplier({ betType, betValue }, number) {
  switch (betType) {
    case 'number':
      return number === betValue ? 36 : 0;
    case 'red':
      return number !== 0 && RED_SET.has(number) ? 2 : 0;
    case 'black':
      return number !== 0 && !RED_SET.has(number) ? 2 : 0;
    case 'even':
      return number !== 0 && number % 2 === 0 ? 2 : 0;
    case 'odd':
      return number !== 0 && number % 2 === 1 ? 2 : 0;
    case 'low':
      return number >= 1 && number <= 18 ? 2 : 0;
    case 'high':
      return number >= 19 && number <= 36 ? 2 : 0;
    case 'dozen':
      return number !== 0 && Math.ceil(number / 12) === betValue ? 3 : 0;
    case 'column':
      return number !== 0 && ((number - 1) % 3) + 1 === betValue ? 3 : 0;
    default:
      return 0;
  }
}

/**
 * Joue un pari roulette. `draw` est injectable pour les tests ; en production
 * c'est `crypto.randomInt(37)`.
 */
function playRoulette(body, { draw = () => randomInt(37) } = {}) {
  const bet = normalizeRouletteBet(body);
  const stakeGNF = toBetAmount(body?.amountGNF);
  const number = draw();
  if (!Number.isInteger(number) || number < 0 || number > 36) {
    throw new Error('Tirage roulette invalide');
  }
  const multiplier = rouletteMultiplier(bet, number);
  const payoutGNF = toPayout(stakeGNF, multiplier);
  return {
    game: 'roulette',
    number,
    color: rouletteColor(number),
    betType: bet.betType,
    betValue: bet.betValue,
    multiplier,
    stakeGNF,
    payoutGNF,
    netGNF: payoutGNF - stakeGNF,
    won: payoutGNF > 0,
  };
}

// ---------------------------------------------------------------------------
// Machine à sous (3 rouleaux)
// ---------------------------------------------------------------------------

// Poids sur 100. Le rendement théorique est d'environ 96,7 % : la maison garde
// une marge, mais le joueur peut réellement gagner.
const SLOT_SYMBOLS = Object.freeze([
  { code: 'cerise', label: 'Cerise', emoji: '🍒', weight: 30, tripleMultiplier: 4 },
  { code: 'citron', label: 'Citron', emoji: '🍋', weight: 25, tripleMultiplier: 5 },
  { code: 'cloche', label: 'Cloche', emoji: '🔔', weight: 20, tripleMultiplier: 8 },
  { code: 'etoile', label: 'Étoile', emoji: '⭐', weight: 12, tripleMultiplier: 12 },
  { code: 'sept', label: 'Sept', emoji: '7️⃣', weight: 8, tripleMultiplier: 25 },
  { code: 'diamant', label: 'Diamant', emoji: '💎', weight: 5, tripleMultiplier: 50 },
]);

const SLOT_BY_CODE = new Map(SLOT_SYMBOLS.map((symbol) => [symbol.code, symbol]));
const SLOT_TOTAL_WEIGHT = SLOT_SYMBOLS.reduce(
  (total, symbol) => total + symbol.weight,
  0,
);

function drawSlotSymbol() {
  let roll = randomInt(SLOT_TOTAL_WEIGHT);
  for (const symbol of SLOT_SYMBOLS) {
    if (roll < symbol.weight) return symbol.code;
    roll -= symbol.weight;
  }
  return SLOT_SYMBOLS[SLOT_SYMBOLS.length - 1].code;
}

/** Multiplicateur total des trois rouleaux (0 = perdu). */
function slotsMultiplier(reels) {
  if (!Array.isArray(reels) || reels.length !== 3) {
    throw new Error('Rouleaux invalides');
  }
  for (const code of reels) {
    if (!SLOT_BY_CODE.has(code)) throw new Error(`Symbole inconnu : ${code}`);
  }

  if (reels[0] === reels[1] && reels[1] === reels[2]) {
    return SLOT_BY_CODE.get(reels[0]).tripleMultiplier;
  }

  let pairCode = null;
  if (reels[0] === reels[1]) pairCode = reels[0];
  else if (reels[1] === reels[2]) pairCode = reels[1];
  else if (reels[0] === reels[2]) pairCode = reels[0];

  if (pairCode == null) return 0;
  // Deux cerises rapportent 2× la mise ; n'importe quelle autre paire rend la
  // mise (1×), ce qui évite les séries trop décourageantes.
  return pairCode === 'cerise' ? 2 : 1;
}

/**
 * Tourne les rouleaux. `drawSymbol` est injectable pour les tests.
 */
function playSlots(body, { drawSymbol = drawSlotSymbol } = {}) {
  const stakeGNF = toBetAmount(body?.amountGNF);
  const reels = [drawSymbol(), drawSymbol(), drawSymbol()];
  const multiplier = slotsMultiplier(reels);
  const payoutGNF = toPayout(stakeGNF, multiplier);
  return {
    game: 'slots',
    reels,
    symbols: reels.map((code) => {
      const symbol = SLOT_BY_CODE.get(code);
      return { code, label: symbol.label, emoji: symbol.emoji };
    }),
    multiplier,
    stakeGNF,
    payoutGNF,
    netGNF: payoutGNF - stakeGNF,
    won: payoutGNF > stakeGNF,
  };
}

// ---------------------------------------------------------------------------
// Courses virtuelles : F1, Moto GP, Jockeys
// ---------------------------------------------------------------------------

// Les cotes sont fixées pour que la somme des probabilités implicites reste
// légèrement supérieure à 1 : le rendement attendu du joueur est de 92 à 96 %.
const RACING_EVENTS = Object.freeze({
  f1: {
    id: 'f1',
    title: 'Grand Prix de Conakry',
    subtitle: 'Course F1 3D',
    icon: 'f1',
    participants: [
      { id: 'f1_1', name: 'Amadou Diallo', team: 'Écurie Conakry', number: 7, odds: 3.6, color: '#E53935' },
      { id: 'f1_2', name: 'Fatoumata Bah', team: 'Team Kaloum', number: 11, odds: 4.6, color: '#1E88E5' },
      { id: 'f1_3', name: 'Ibrahim Sow', team: 'Racing Fouta', number: 23, odds: 5.6, color: '#43A047' },
      { id: 'f1_4', name: 'Mariama Condé', team: 'Étoile du Niger', number: 5, odds: 6.6, color: '#FB8C00' },
      { id: 'f1_5', name: 'Sékou Touré', team: 'Aigle de Guinée', number: 44, odds: 7.6, color: '#8E24AA' },
      { id: 'f1_6', name: 'Aïcha Camara', team: 'Vitesse Kindia', number: 9, odds: 9.6, color: '#00ACC1' },
    ],
  },
  moto: {
    id: 'moto',
    title: 'Moto GP de Guinée',
    subtitle: 'Moto GP 3D',
    icon: 'moto',
    participants: [
      { id: 'moto_1', name: 'Ousmane Barry', team: 'Moto Club Conakry', number: 21, odds: 3.7, color: '#F4511E' },
      { id: 'moto_2', name: 'Kadiatou Sylla', team: 'Les Amazones', number: 3, odds: 4.7, color: '#3949AB' },
      { id: 'moto_3', name: 'Mamadou Keita', team: 'Sahel Racing', number: 17, odds: 5.7, color: '#00897B' },
      { id: 'moto_4', name: 'Hawa Soumah', team: 'Team Boké', number: 8, odds: 6.7, color: '#D81B60' },
      { id: 'moto_5', name: 'Alpha Yansané', team: 'Tonnerre de Labé', number: 33, odds: 7.7, color: '#6D4C41' },
      { id: 'moto_6', name: 'Néné Traoré', team: 'Éclair de Kankan', number: 12, odds: 9.7, color: '#7CB342' },
    ],
  },
  jockeys: {
    id: 'jockeys',
    title: 'Prix des Grandes Écuries',
    subtitle: 'Jockeys 3D',
    icon: 'jockeys',
    participants: [
      { id: 'jockeys_1', name: 'Étoile de Guinée', team: 'Jockey Moussa Camara', number: 1, odds: 3.5, color: '#C62828' },
      { id: 'jockeys_2', name: 'Fleuve Niger', team: 'Jockey Binta Diallo', number: 2, odds: 4.5, color: '#1565C0' },
      { id: 'jockeys_3', name: 'Mont Nimba', team: 'Jockey Saliou Bah', number: 3, odds: 5.5, color: '#2E7D32' },
      { id: 'jockeys_4', name: 'Baie de Sangaréya', team: 'Jockey Aminata Touré', number: 4, odds: 6.5, color: '#EF6C00' },
      { id: 'jockeys_5', name: 'Sahel Doré', team: 'Jockey Ibrahima Condé', number: 5, odds: 7.5, color: '#6A1B9A' },
      { id: 'jockeys_6', name: 'Nuit de Conakry', team: 'Jockey Fanta Kourouma', number: 6, odds: 9.5, color: '#00838F' },
    ],
  },
});

/** Liste publique des courses, sans aucune donnée de résultat. */
function listRacingEvents() {
  return Object.values(RACING_EVENTS).map((event) => ({
    id: event.id,
    title: event.title,
    subtitle: event.subtitle,
    icon: event.icon,
    participants: event.participants.map((participant) => ({ ...participant })),
  }));
}

function raceProbabilities(participants) {
  const inverses = participants.map((participant) => 1 / participant.odds);
  const total = inverses.reduce((sum, value) => sum + value, 0);
  return inverses.map((value) => value / total);
}

/** Tire un gagnant selon les cotes (probabilité ∝ 1/cote). */
function drawRaceWinner(event, random) {
  const probabilities = raceProbabilities(event.participants);
  const roll = random();
  let cumulative = 0;
  for (let index = 0; index < event.participants.length; index += 1) {
    cumulative += probabilities[index];
    if (roll < cumulative) return event.participants[index];
  }
  return event.participants[event.participants.length - 1];
}

function shuffle(items, random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

/**
 * Joue une course. `random` est injectable pour les tests ; en production on
 * utilise `Math.random` uniquement pour l'ordre d'arrivée décoratif, tandis
 * que le gagnant est tiré avec `crypto.randomInt` via `drawRaceWinner` si
 * aucun générateur n'est fourni.
 */
function playRace(body, { random = null } = {}) {
  const eventType = String(body?.eventType ?? '');
  const event = RACING_EVENTS[eventType];
  if (!event) throw new ApiError('invalid_event', 'Course inconnue', 404);

  const participant = event.participants.find(
    (candidate) => candidate.id === String(body?.participantId ?? ''),
  );
  if (!participant) {
    throw new ApiError('invalid_participant', 'Participant inconnu');
  }

  const stakeGNF = toBetAmount(body?.amountGNF);
  const cryptoRandom = () => randomInt(1_000_000) / 1_000_000;
  const source = random ?? cryptoRandom;
  const winner = drawRaceWinner(event, source);
  const others = shuffle(
    event.participants.filter((candidate) => candidate.id !== winner.id),
    source,
  );
  const order = [winner.id, ...others.map((candidate) => candidate.id)];
  const won = participant.id === winner.id;
  const payoutGNF = won ? toPayout(stakeGNF, participant.odds) : 0;

  return {
    game: 'racing',
    eventType,
    eventTitle: event.title,
    participantId: participant.id,
    participantName: participant.name,
    odds: participant.odds,
    winnerId: winner.id,
    winnerName: winner.name,
    order,
    stakeGNF,
    payoutGNF,
    netGNF: payoutGNF - stakeGNF,
    won,
  };
}

/** Configuration publique : bornes, payouts et courses. */
function publicConfig() {
  return {
    minBetGNF: MIN_BET_GNF,
    maxBetGNF: MAX_BET_GNF,
    roulette: {
      redNumbers: RED_NUMBERS,
      payouts: {
        number: 36,
        red: 2,
        black: 2,
        even: 2,
        odd: 2,
        low: 2,
        high: 2,
        dozen: 3,
        column: 3,
      },
    },
    slots: {
      symbols: SLOT_SYMBOLS.map((symbol) => ({
        code: symbol.code,
        label: symbol.label,
        emoji: symbol.emoji,
        tripleMultiplier: symbol.tripleMultiplier,
      })),
      cherryPairMultiplier: 2,
      otherPairMultiplier: 1,
    },
    racing: listRacingEvents(),
  };
}

module.exports = {
  MIN_BET_GNF,
  MAX_BET_GNF,
  MAX_PAYOUT_GNF,
  RED_NUMBERS,
  SLOT_SYMBOLS,
  RACING_EVENTS,
  toBetAmount,
  rouletteColor,
  rouletteMultiplier,
  normalizeRouletteBet,
  playRoulette,
  slotsMultiplier,
  playSlots,
  listRacingEvents,
  raceProbabilities,
  playRace,
  publicConfig,
};
