'use strict';

// Moteur de règles des dames internationales 10×10 (règles FMJD), côté serveur.
//
// Portage fidèle de `lib/game/draughts.dart` : mêmes règles, mêmes noms de
// concepts, mêmes cas limites. C'est volontairement une réécriture complète et
// non un partage de code, car le client ne doit jamais faire autorité : le
// serveur rejoue chaque coup et c'est *lui* qui décide de l'état de la partie.
//
// Toute divergence entre les deux implémentations est un bug : les tests de
// `test/draughts.test.js` sont le pendant exact de `test/draughts_test.dart`.

const BOARD_SIZE = 10;
const CELL_COUNT = BOARD_SIZE * BOARD_SIZE;

// Règle FMJD 8.2 : plus que des dames, nulle après 25 coups de chaque joueur
// sans prise (on compte les demi-coups, d'où 50).
const KINGS_ONLY_DRAW_PLIES = 50;

// Règle FMJD 8.3 : trois dames (ou plus) contre une, le camp fort doit gagner
// en 16 de ses propres coups, sinon nulle.
const THREE_KINGS_VS_ONE_MOVES = 16;

// Encodage compact d'une case : un entier suffit, ce qui rend l'état
// sérialisable tel quel sur le réseau et comparable sans allocation.
const EMPTY = 0;
const WHITE_MAN = 1;
const WHITE_KING = 2;
const BLACK_MAN = 3;
const BLACK_KING = 4;

const SIDE_WHITE = 'white';
const SIDE_BLACK = 'black';

const STATUS = Object.freeze({
  PLAYING: 'playing',
  WHITE_WINS: 'whiteWins',
  BLACK_WINS: 'blackWins',
  DRAW: 'draw',
});

const REASON = Object.freeze({
  NONE: 'none',
  NO_PIECES: 'noPieces',
  NO_MOVES: 'noMoves',
  THREEFOLD_REPETITION: 'threefoldRepetition',
  KINGS_ONLY_TOO_LONG: 'kingsOnlyTooLong',
  THREE_KINGS_VS_ONE_TOO_LONG: 'threeKingsVsOneTooLong',
  TIMEOUT: 'timeout',
  RESIGNATION: 'resignation',
  ABANDONMENT: 'abandonment',
});

// Les quatre directions diagonales, sous forme [deltaLigne, deltaColonne].
const DIAGONALS = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
];

class RuleError extends Error {
  constructor(message, code = 'illegal_move') {
    super(message);
    this.name = 'RuleError';
    this.code = code;
  }
}

function opponentOf(side) {
  return side === SIDE_WHITE ? SIDE_BLACK : SIDE_WHITE;
}

function sideOf(cell) {
  if (cell === WHITE_MAN || cell === WHITE_KING) return SIDE_WHITE;
  if (cell === BLACK_MAN || cell === BLACK_KING) return SIDE_BLACK;
  return null;
}

function isKing(cell) {
  return cell === WHITE_KING || cell === BLACK_KING;
}

function isPlayableSquare(index) {
  return (rowOf(index) + colOf(index)) % 2 === 1;
}

function rowOf(index) {
  return Math.floor(index / BOARD_SIZE);
}

function colOf(index) {
  return index % BOARD_SIZE;
}

function inBoard(row, col) {
  return row >= 0 && row < BOARD_SIZE && col >= 0 && col < BOARD_SIZE;
}

function indexOf(row, col) {
  return row * BOARD_SIZE + col;
}

// Sens de marche des pions : les blancs montent (lignes décroissantes), les
// noirs descendent (les blancs occupent le bas du plateau).
function forwardOf(side) {
  return side === SIDE_WHITE ? -1 : 1;
}

function promotionRowOf(side) {
  return side === SIDE_WHITE ? 0 : BOARD_SIZE - 1;
}

/**
 * Un coup légal, complet : une rafle est un seul coup, quel que soit le nombre
 * de pièces prises.
 */
class Move {
  constructor({ from, to, captured = [], path = [], promotes = false }) {
    this.from = from;
    this.to = to;
    this.captured = Object.freeze([...captured]);
    this.path = Object.freeze([...path]);
    this.promotes = Boolean(promotes);
  }

  get isCapture() {
    return this.captured.length > 0;
  }

  get captureCount() {
    return this.captured.length;
  }

  /** Deux coups sont identiques s'ils suivent le même chemin, case par case. */
  hasSamePath(other) {
    if (!other || !Array.isArray(other.path)) return false;
    if (other.path.length !== this.path.length) return false;
    for (let i = 0; i < this.path.length; i++) {
      if (this.path[i] !== other.path[i]) return false;
    }
    return true;
  }

  toJSON() {
    return {
      from: this.from,
      to: this.to,
      captured: [...this.captured],
      path: [...this.path],
      promotes: this.promotes,
    };
  }
}

/** Résultat complet d'une partie : état + raison. */
class Outcome {
  constructor(status, reason) {
    this.status = status;
    this.reason = reason;
  }

  get isOver() {
    return this.status !== STATUS.PLAYING;
  }

  get winner() {
    if (this.status === STATUS.WHITE_WINS) return SIDE_WHITE;
    if (this.status === STATUS.BLACK_WINS) return SIDE_BLACK;
    return null;
  }

  toJSON() {
    return { status: this.status, reason: this.reason, isOver: this.isOver };
  }
}

const PLAYING = new Outcome(STATUS.PLAYING, REASON.NONE);

class DraughtsGame {
  /**
   * Partie à partir d'un plateau donné. `cells` : tableau de 100 entiers.
   * Le plateau est copié : l'appelant ne peut pas modifier la partie.
   */
  constructor(cells, sideToMove = SIDE_WHITE, options = {}) {
    if (!Array.isArray(cells) || cells.length !== CELL_COUNT) {
      throw new RuleError(`Le plateau doit contenir ${CELL_COUNT} cases.`, 'bad_board');
    }
    this._cells = Int8Array.from(cells);
    this.sideToMove = sideToMove === SIDE_BLACK ? SIDE_BLACK : SIDE_WHITE;
    this._kingsOnlyDrawPlies =
      options.kingsOnlyDrawPlies ?? KINGS_ONLY_DRAW_PLIES;
    this._threeKingsVsOneMoves =
      options.threeKingsVsOneMoves ?? THREE_KINGS_VS_ONE_MOVES;
    this._pliesWithoutProgress = 0;
    this._strongerSideMoves = 0;
    this._forced = null;
    this._snapshots = [this._snapshot()];
    this._history = [];
    this._positionCounts = new Map([[this._positionKey, 1]]);
  }

  /** Position de départ officielle : 20 pions par camp, les blancs jouent. */
  static initial(options = {}) {
    const cells = new Array(CELL_COUNT).fill(EMPTY);
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        const index = indexOf(r, c);
        if (!isPlayableSquare(index)) continue;
        if (r < 4) cells[index] = BLACK_MAN;
        else if (r > BOARD_SIZE - 5) cells[index] = WHITE_MAN;
      }
    }
    return new DraughtsGame(cells, SIDE_WHITE, options);
  }

  static fromPosition(cells, options = {}) {
    const { sideToMove = SIDE_WHITE, ...rest } = options;
    return new DraughtsGame(cells, sideToMove, rest);
  }

  /**
   * Recharge une partie sérialisée. Utilisé pour reprendre une partie après un
   * redémarrage du serveur : l'état doit être identique, compteurs compris.
   */
  static fromJSON(json) {
    if (!json || !Array.isArray(json.cells)) {
      throw new RuleError('État de partie invalide.', 'bad_state');
    }
    const game = new DraughtsGame(json.cells, json.sideToMove, {
      kingsOnlyDrawPlies: json.kingsOnlyDrawPlies,
      threeKingsVsOneMoves: json.threeKingsVsOneMoves,
    });
    game._pliesWithoutProgress = json.pliesWithoutProgress ?? 0;
    game._strongerSideMoves = json.strongerSideMoves ?? 0;
    game._positionCounts = new Map(
      Array.isArray(json.positionCounts) ? json.positionCounts : [],
    );
    if (!game._positionCounts.has(game._positionKey)) {
      game._positionCounts.set(game._positionKey, 1);
    }
    if (json.forced && json.forced.status) {
      game._forced = new Outcome(json.forced.status, json.forced.reason);
    }
    return game;
  }

  toJSON() {
    return {
      cells: Array.from(this._cells),
      sideToMove: this.sideToMove,
      kingsOnlyDrawPlies: this._kingsOnlyDrawPlies,
      threeKingsVsOneMoves: this._threeKingsVsOneMoves,
      pliesWithoutProgress: this._pliesWithoutProgress,
      strongerSideMoves: this._strongerSideMoves,
      positionCounts: Array.from(this._positionCounts.entries()),
      forced: this._forced ? this._forced.toJSON() : null,
    };
  }

  get cells() {
    return Array.from(this._cells);
  }

  pieceAt(index) {
    return this._cells[index] ?? EMPTY;
  }

  pieceCount(side) {
    let count = 0;
    for (const cell of this._cells) {
      if (sideOf(cell) === side) count++;
    }
    return count;
  }

  kingCount(side) {
    let count = 0;
    for (const cell of this._cells) {
      if (sideOf(cell) === side && isKing(cell)) count++;
    }
    return count;
  }

  get hasMen() {
    for (const cell of this._cells) {
      if (cell !== EMPTY && !isKing(cell)) return true;
    }
    return false;
  }

  get pliesWithoutProgress() {
    return this._pliesWithoutProgress;
  }

  get history() {
    return this._history.map((move) => move.toJSON());
  }

  get lastMove() {
    return this._history.length === 0
      ? null
      : this._history[this._history.length - 1].toJSON();
  }

  /** Cases où le camp au trait possède une pièce. */
  get squaresToMove() {
    const result = [];
    for (let i = 0; i < CELL_COUNT; i++) {
      if (sideOf(this._cells[i]) === this.sideToMove) result.push(i);
    }
    return result;
  }

  /**
   * Coups légaux du camp au trait. Si une prise est possible, seules les
   * rafles maximales sont renvoyées (règle de la majorité).
   */
  legalMoves() {
    const captures = [];
    // La pièce qui rafle ne doit pas obstruer son propre parcours : on la
    // retire du plateau de travail, puis on la remet.
    const working = Int8Array.from(this._cells);
    for (let square = 0; square < CELL_COUNT; square++) {
      const cell = this._cells[square];
      if (sideOf(cell) !== this.sideToMove) continue;
      working[square] = EMPTY;
      this._collectCaptures({
        from: square,
        cell,
        path: [square],
        captured: [],
        cells: working,
        out: captures,
      });
      working[square] = cell;
    }

    if (captures.length > 0) {
      let maxCaptures = 0;
      for (const move of captures) {
        if (move.captureCount > maxCaptures) maxCaptures = move.captureCount;
      }
      return captures.filter((move) => move.captureCount === maxCaptures);
    }

    const quiet = [];
    for (let square = 0; square < CELL_COUNT; square++) {
      const cell = this._cells[square];
      if (sideOf(cell) !== this.sideToMove) continue;
      this._collectQuietMoves(square, cell, quiet);
    }
    return quiet;
  }

  legalMovesFrom(square) {
    return this.legalMoves().filter((move) => move.from === square);
  }

  /**
   * Joue un coup. Renvoie `false` sans rien modifier si le coup n'est pas légal.
   * C'est le point d'entrée que le serveur utilise pour faire autorité.
   */
  play(move) {
    if (this.outcome.isOver) return false;

    const match = this.legalMoves().find((candidate) =>
      candidate.hasSamePath(move),
    );
    if (!match) return false;

    const mover = this.sideToMove;
    const cell = this._cells[match.from];
    const movedMan = !isKing(cell);

    for (const square of match.captured) this._cells[square] = EMPTY;
    this._cells[match.from] = EMPTY;
    this._cells[match.to] = match.promotes
      ? cell === WHITE_MAN
        ? WHITE_KING
        : BLACK_KING
      : cell;

    this._history.push(match);
    this.sideToMove = opponentOf(mover);

    if (match.isCapture || movedMan) {
      this._pliesWithoutProgress = 0;
    } else {
      this._pliesWithoutProgress++;
    }

    const stronger = this._threeKingsVsOneSide;
    if (stronger === null) {
      this._strongerSideMoves = 0;
    } else if (stronger === mover) {
      this._strongerSideMoves++;
    }
    this._forced = null;

    this._snapshots.push(this._snapshot());
    const key = this._positionKey;
    this._positionCounts.set(key, (this._positionCounts.get(key) ?? 0) + 1);
    return true;
  }

  /** Annule le dernier coup (entraînement / analyse locale uniquement). */
  undo() {
    if (this._snapshots.length <= 1) return false;
    const key = this._positionKey;
    const count = (this._positionCounts.get(key) ?? 1) - 1;
    if (count <= 0) this._positionCounts.delete(key);
    else this._positionCounts.set(key, count);

    this._snapshots.pop();
    this._history.pop();
    const previous = this._snapshots[this._snapshots.length - 1];
    this._cells = Int8Array.from(previous.cells);
    this.sideToMove = previous.sideToMove;
    this._pliesWithoutProgress = previous.pliesWithoutProgress;
    this._strongerSideMoves = previous.strongerSideMoves;
    this._forced = null;
    return true;
  }

  /** Résultat complet de la partie. Recalcule les coups légaux. */
  get outcome() {
    if (this._forced) return this._forced;
    if (this.pieceCount(SIDE_WHITE) === 0) {
      return new Outcome(STATUS.BLACK_WINS, REASON.NO_PIECES);
    }
    if (this.pieceCount(SIDE_BLACK) === 0) {
      return new Outcome(STATUS.WHITE_WINS, REASON.NO_PIECES);
    }
    if (this.legalMoves().length === 0) {
      return new Outcome(
        this.sideToMove === SIDE_WHITE ? STATUS.BLACK_WINS : STATUS.WHITE_WINS,
        REASON.NO_MOVES,
      );
    }
    if ((this._positionCounts.get(this._positionKey) ?? 0) >= 3) {
      return new Outcome(STATUS.DRAW, REASON.THREEFOLD_REPETITION);
    }
    if (!this.hasMen && this._pliesWithoutProgress >= this._kingsOnlyDrawPlies) {
      return new Outcome(STATUS.DRAW, REASON.KINGS_ONLY_TOO_LONG);
    }
    if (
      this._threeKingsVsOneSide !== null &&
      this._strongerSideMoves > this._threeKingsVsOneMoves
    ) {
      return new Outcome(STATUS.DRAW, REASON.THREE_KINGS_VS_ONE_TOO_LONG);
    }
    return PLAYING;
  }

  get status() {
    return this.outcome.status;
  }

  get endReason() {
    return this.outcome.reason;
  }

  /** Termine la partie de l'extérieur : temps écoulé, forfait, abandon. */
  forceResult(status, reason) {
    if (status === STATUS.PLAYING) {
      throw new RuleError('Un résultat imposé doit terminer la partie.', 'bad_result');
    }
    if (!reason || reason === REASON.NONE) {
      throw new RuleError('La raison doit être explicite.', 'bad_reason');
    }
    this._forced = new Outcome(status, reason);
  }

  /** Le camp `loser` perd (abandon, forfait, déconnexion définitive). */
  loseBy(loser, reason) {
    this.forceResult(
      loser === SIDE_WHITE ? STATUS.BLACK_WINS : STATUS.WHITE_WINS,
      reason,
    );
  }

  /** Camp qui possède au moins trois dames face à une seule, sans pion. */
  get _threeKingsVsOneSide() {
    if (this.hasMen) return null;
    const whiteKings = this.kingCount(SIDE_WHITE);
    const blackKings = this.kingCount(SIDE_BLACK);
    if (whiteKings >= 3 && blackKings === 1) return SIDE_WHITE;
    if (blackKings >= 3 && whiteKings === 1) return SIDE_BLACK;
    return null;
  }

  _snapshot() {
    return {
      cells: Int8Array.from(this._cells),
      sideToMove: this.sideToMove,
      pliesWithoutProgress: this._pliesWithoutProgress,
      strongerSideMoves: this._strongerSideMoves,
    };
  }

  get _positionKey() {
    const chars = new Array(CELL_COUNT);
    for (let i = 0; i < CELL_COUNT; i++) {
      const cell = this._cells[i];
      chars[i] =
        cell === EMPTY
          ? '.'
          : cell === WHITE_KING
            ? 'W'
            : cell === WHITE_MAN
              ? 'w'
              : cell === BLACK_KING
                ? 'B'
                : 'b';
    }
    return `${this.sideToMove}:${chars.join('')}`;
  }

  // -------------------------------------------------------------------
  // Génération des prises (exploration exhaustive, puis filtrage majoritaire)
  // -------------------------------------------------------------------

  _collectCaptures({ from, cell, path, captured, cells, out }) {
    let extended = false;

    for (const [dr, dc] of DIAGONALS) {
      if (isKing(cell)) {
        // Dame volante : première pièce rencontrée sur la diagonale, puis
        // toutes les cases vides au-delà sont des arrivées possibles.
        let r = rowOf(from) + dr;
        let c = colOf(from) + dc;
        while (inBoard(r, c) && cells[indexOf(r, c)] === EMPTY) {
          r += dr;
          c += dc;
        }
        if (!inBoard(r, c)) continue;

        const victimSquare = indexOf(r, c);
        const victim = cells[victimSquare];
        if (sideOf(victim) === sideOf(cell)) continue;
        if (captured.includes(victimSquare)) continue;

        let lr = r + dr;
        let lc = c + dc;
        while (inBoard(lr, lc) && cells[indexOf(lr, lc)] === EMPTY) {
          const landing = indexOf(lr, lc);
          extended = true;
          this._collectCaptures({
            from: landing,
            cell,
            path: [...path, landing],
            captured: [...captured, victimSquare],
            cells,
            out,
          });
          lr += dr;
          lc += dc;
        }
      } else {
        const vr = rowOf(from) + dr;
        const vc = colOf(from) + dc;
        const lr = rowOf(from) + 2 * dr;
        const lc = colOf(from) + 2 * dc;
        if (!inBoard(vr, vc) || !inBoard(lr, lc)) continue;

        const victimSquare = indexOf(vr, vc);
        const landing = indexOf(lr, lc);
        const victim = cells[victimSquare];
        if (victim === EMPTY || sideOf(victim) === sideOf(cell)) continue;
        if (captured.includes(victimSquare)) continue;
        if (cells[landing] !== EMPTY) continue;

        extended = true;
        this._collectCaptures({
          from: landing,
          cell,
          path: [...path, landing],
          captured: [...captured, victimSquare],
          cells,
          out,
        });
      }
    }

    // Une rafle se termine seulement quand aucune continuation n'est possible.
    if (!extended && captured.length > 0) {
      const to = path[path.length - 1];
      out.push(
        new Move({
          from: path[0],
          to,
          captured,
          path,
          promotes: this._promotes(cell, to),
        }),
      );
    }
  }

  _collectQuietMoves(from, cell, out) {
    for (const [dr, dc] of DIAGONALS) {
      if (isKing(cell)) {
        let r = rowOf(from) + dr;
        let c = colOf(from) + dc;
        while (inBoard(r, c) && this._cells[indexOf(r, c)] === EMPTY) {
          const landing = indexOf(r, c);
          out.push(
            new Move({
              from,
              to: landing,
              captured: [],
              path: [from, landing],
              promotes: false,
            }),
          );
          r += dr;
          c += dc;
        }
      } else {
        if (dr !== forwardOf(sideOf(cell))) continue; // un pion ne recule pas
        const r = rowOf(from) + dr;
        const c = colOf(from) + dc;
        if (!inBoard(r, c)) continue;
        const landing = indexOf(r, c);
        if (this._cells[landing] !== EMPTY) continue;
        out.push(
          new Move({
            from,
            to: landing,
            captured: [],
            path: [from, landing],
            promotes: this._promotes(cell, landing),
          }),
        );
      }
    }
  }

  _promotes(cell, landing) {
    return !isKing(cell) && rowOf(landing) === promotionRowOf(sideOf(cell));
  }
}

module.exports = {
  DraughtsGame,
  Move,
  Outcome,
  RuleError,
  BOARD_SIZE,
  CELL_COUNT,
  KINGS_ONLY_DRAW_PLIES,
  THREE_KINGS_VS_ONE_MOVES,
  EMPTY,
  WHITE_MAN,
  WHITE_KING,
  BLACK_MAN,
  BLACK_KING,
  SIDE_WHITE,
  SIDE_BLACK,
  STATUS,
  REASON,
  opponentOf,
  sideOf,
  isKing,
  isPlayableSquare,
  rowOf,
  colOf,
  indexOf,
};
