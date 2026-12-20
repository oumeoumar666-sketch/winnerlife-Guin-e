'use strict';

// Moteur d'échecs (règles FIDE) côté serveur.
//
// Le client n'envoie qu'un départ, une arrivée et éventuellement une pièce de
// promotion ; c'est ce module qui vérifie la légalité, détecte l'échec et mat,
// les nulles et tient l'historique. Il expose l'interface attendue par
// `games.js` (moteur de parties en ligne).
//
// Représentation : tableau de 64 cases, index 0 = a1, 7 = h1, 56 = a8,
// 63 = h8. Les pièces blanches sont en majuscules, les noires en minuscules.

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
  CHECKMATE: 'checkmate',
  STALEMATE: 'stalemate',
  FIFTY_MOVE: 'fiftyMoveRule',
  THREEFOLD_REPETITION: 'threefoldRepetition',
  INSUFFICIENT_MATERIAL: 'insufficientMaterial',
  TIMEOUT: 'timeout',
  RESIGNATION: 'resignation',
  ABANDONMENT: 'abandonment',
  AGREEMENT: 'agreement',
});

const BOARD_SIZE = 8;
const CELL_COUNT = BOARD_SIZE * BOARD_SIZE;

const PIECES = new Set(['P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k']);
const PROMOTION_PIECES = Object.freeze(['Q', 'R', 'B', 'N']);

const KNIGHT_DELTAS = Object.freeze([
  [1, 2],
  [2, 1],
  [2, -1],
  [1, -2],
  [-1, -2],
  [-2, -1],
  [-2, 1],
  [-1, 2],
]);

const KING_DELTAS = Object.freeze([
  [0, 1],
  [1, 1],
  [1, 0],
  [1, -1],
  [0, -1],
  [-1, -1],
  [-1, 0],
  [-1, 1],
]);

const BISHOP_DIRECTIONS = Object.freeze([
  [1, 1],
  [1, -1],
  [-1, -1],
  [-1, 1],
]);

const ROOK_DIRECTIONS = Object.freeze([
  [0, 1],
  [1, 0],
  [0, -1],
  [-1, 0],
]);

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

function rowOf(index) {
  return Math.floor(index / BOARD_SIZE);
}

function colOf(index) {
  return index % BOARD_SIZE;
}

function indexOf(row, col) {
  return row * BOARD_SIZE + col;
}

const FILES = 'abcdefgh';

/** Nom algébrique d'une case : 0 → `a1`, 63 → `h8`. */
function squareName(index) {
  return `${FILES[colOf(index)]}${rowOf(index) + 1}`;
}

function inBoard(row, col) {
  return row >= 0 && row < BOARD_SIZE && col >= 0 && col < BOARD_SIZE;
}

function isWhitePiece(piece) {
  return typeof piece === 'string' && piece >= 'A' && piece <= 'Z';
}

function isBlackPiece(piece) {
  return typeof piece === 'string' && piece >= 'a' && piece <= 'z';
}

function sideOf(piece) {
  if (isWhitePiece(piece)) return SIDE_WHITE;
  if (isBlackPiece(piece)) return SIDE_BLACK;
  return null;
}

function typeOf(piece) {
  return typeof piece === 'string' ? piece.toUpperCase() : null;
}

function pawnDirection(side) {
  return side === SIDE_WHITE ? 1 : -1;
}

function pawnStartRow(side) {
  return side === SIDE_WHITE ? 1 : 6;
}

function pawnPromotionRow(side) {
  return side === SIDE_WHITE ? 7 : 0;
}

/** Résultat complet d'une partie (statut, raison, vainqueur, compteur de coups). */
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

const INITIAL_CELLS = (() => {
  const cells = new Array(CELL_COUNT).fill(null);
  const backRank = ['R', 'N', 'B', 'Q', 'K', 'B', 'N', 'R'];
  for (let col = 0; col < BOARD_SIZE; col++) {
    cells[indexOf(0, col)] = backRank[col];
    cells[indexOf(1, col)] = 'P';
    cells[indexOf(6, col)] = 'p';
    cells[indexOf(7, col)] = backRank[col].toLowerCase();
  }
  return Object.freeze(cells);
})();

function normalizePromotion(value) {
  const promotion = String(value ?? '').toUpperCase();
  return PROMOTION_PIECES.includes(promotion) ? promotion : null;
}

function validSquare(value) {
  return Number.isInteger(value) && value >= 0 && value < CELL_COUNT;
}

class ChessGame {
  /**
   * @param {Array<string|null>} cells Plateau de 64 cases.
   * @param {string} sideToMove Camp au trait.
   * @param {object} [options] État complet (rechargement) ou options.
   */
  constructor(cells, sideToMove = SIDE_WHITE, options = {}) {
    if (!Array.isArray(cells) || cells.length !== CELL_COUNT) {
      throw new RuleError(`Le plateau doit contenir ${CELL_COUNT} cases.`, 'bad_board');
    }
    if (cells.some((piece) => piece !== null && !PIECES.has(piece))) {
      throw new RuleError('Pièce inconnue sur le plateau.', 'bad_board');
    }

    this._cells = [...cells];
    this.sideToMove = sideToMove === SIDE_BLACK ? SIDE_BLACK : SIDE_WHITE;
    this._castling = options.castling ?? 'KQkq';
    this._enPassant = validSquare(options.enPassant) ? options.enPassant : null;
    this._halfmoveClock = Number.isInteger(options.halfmoveClock)
      ? options.halfmoveClock
      : 0;
    this._fullmoveNumber = Number.isInteger(options.fullmoveNumber)
      ? options.fullmoveNumber
      : 1;
    this._history = Array.isArray(options.history)
      ? options.history.map((move) => ({ ...move }))
      : [];
    this._lastMove = options.lastMove ? { ...options.lastMove } : null;
    this._positionCounts = new Map();

    if (options.positionCounts) {
      for (const [key, count] of Object.entries(options.positionCounts)) {
        this._positionCounts.set(key, Number(count) || 0);
      }
    } else {
      this._positionCounts.set(this._positionKey, 1);
    }

    // Une position construite directement (test, reprise) doit connaître son
    // résultat immédiatement : mat, pat ou matériel insuffisant.
    this._outcome =
      options.outcome && options.outcome.status
        ? new Outcome(options.outcome.status, options.outcome.reason ?? REASON.NONE)
        : this._computeOutcome();
  }

  /** Position de départ officielle : les blancs jouent. */
  static initial(options = {}) {
    return new ChessGame([...INITIAL_CELLS], SIDE_WHITE, options);
  }

  static fromPosition(cells, options = {}) {
    const { sideToMove = SIDE_WHITE, ...rest } = options;
    return new ChessGame(cells, sideToMove, rest);
  }

  /** Recharge une partie sérialisée (reprise après redémarrage). */
  static fromJSON(json) {
    if (!json || !Array.isArray(json.cells) || json.cells.length !== CELL_COUNT) {
      throw new RuleError('État de partie invalide.', 'bad_state');
    }
    return new ChessGame(json.cells, json.sideToMove, {
      castling: json.castling,
      enPassant: json.enPassant,
      halfmoveClock: json.halfmoveClock,
      fullmoveNumber: json.fullmoveNumber,
      history: json.history,
      lastMove: json.lastMove,
      outcome: json.outcome,
      positionCounts: json.positionCounts,
    });
  }

  get cells() {
    return [...this._cells];
  }

  get history() {
    return this._history.map((move) => ({ ...move }));
  }

  get lastMove() {
    return this._lastMove ? { ...this._lastMove } : null;
  }

  get outcome() {
    return this._outcome;
  }

  get castling() {
    return this._castling;
  }

  get enPassant() {
    return this._enPassant;
  }

  get halfmoveClock() {
    return this._halfmoveClock;
  }

  get fullmoveNumber() {
    return this._fullmoveNumber;
  }

  pieceAt(index) {
    return this._cells[index] ?? null;
  }

  /** Le joueur au trait est-il en échec ? */
  inCheck(side = this.sideToMove) {
    const king = this._cells.indexOf(side === SIDE_WHITE ? 'K' : 'k');
    if (king < 0) return false;
    return this._isAttacked(this._cells, king, opponentOf(side));
  }

  /** Coups légaux du camp au trait, sous forme simple pour le client. */
  legalMoves() {
    return this._allLegalMoves().map((move) => ({
      from: move.from,
      to: move.to,
      ...(move.promotion ? { promotion: move.promotion } : {}),
    }));
  }

  /** Coups légaux complets (pièce, capture, drapeaux) pour l'arbitrage. */
  _allLegalMoves() {
    const moves = [];
    for (const move of this._pseudoMoves(this.sideToMove)) {
      if (this._isLegal(move, this.sideToMove)) {
        moves.push(move);
      }
    }
    return moves;
  }

  /**
   * Joue un coup. Renvoie `false` sans rien modifier s'il est illégal.
   * `move` : { from, to, promotion? }.
   */
  play(move) {
    if (this._outcome.isOver) return false;
    if (!move || !validSquare(move.from) || !validSquare(move.to)) return false;
    if (move.from === move.to) return false;

    const requestedPromotion = normalizePromotion(move.promotion);
    const legalMoves = this._allLegalMoves();
    const candidates = legalMoves.filter(
      (candidate) => candidate.from === move.from && candidate.to === move.to,
    );
    if (candidates.length === 0) return false;

    let match;
    if (candidates.length > 1) {
      // Plusieurs pièces de promotion sur la même arrivée : la dame par
      // défaut, sinon la pièce demandée.
      match =
        candidates.find((candidate) => candidate.promotion === requestedPromotion) ??
        (requestedPromotion
          ? undefined
          : candidates.find((candidate) => candidate.promotion === 'Q'));
    } else {
      match = candidates[0];
      if (match.promotion && requestedPromotion && match.promotion !== requestedPromotion) {
        return false;
      }
    }
    if (!match) return false;

    this._applyMove(match, legalMoves);
    return true;
  }

  /** Abandon, forfait ou temps écoulé : le camp `side` perd. */
  loseBy(side, reason = REASON.RESIGNATION) {
    if (this._outcome.isOver) return;
    const loser = side === SIDE_BLACK ? SIDE_BLACK : SIDE_WHITE;
    this._outcome = new Outcome(
      loser === SIDE_WHITE ? STATUS.BLACK_WINS : STATUS.WHITE_WINS,
      reason,
    );
  }

  /** Nulle par accord mutuel des deux joueurs. */
  agreeDraw(reason = REASON.AGREEMENT) {
    if (this._outcome.isOver) return;
    this._outcome = new Outcome(STATUS.DRAW, reason);
  }

  toJSON() {
    return {
      game: 'chess',
      cells: [...this._cells],
      sideToMove: this.sideToMove,
      castling: this._castling,
      enPassant: this._enPassant,
      halfmoveClock: this._halfmoveClock,
      fullmoveNumber: this._fullmoveNumber,
      history: this.history,
      lastMove: this.lastMove,
      outcome: this._outcome.toJSON(),
      positionCounts: Object.fromEntries(this._positionCounts),
    };
  }

  // -------------------------------------------------------------------
  // Génération des coups
  // -------------------------------------------------------------------

  _pseudoMoves(side) {
    const moves = [];
    for (let from = 0; from < CELL_COUNT; from++) {
      const piece = this._cells[from];
      if (sideOf(piece) !== side) continue;
      switch (typeOf(piece)) {
        case 'P':
          this._pawnMoves(from, piece, side, moves);
          break;
        case 'N':
          this._knightMoves(from, piece, side, moves);
          break;
        case 'B':
          this._slidingMoves(from, piece, side, moves, BISHOP_DIRECTIONS);
          break;
        case 'R':
          this._slidingMoves(from, piece, side, moves, ROOK_DIRECTIONS);
          break;
        case 'Q':
          this._slidingMoves(from, piece, side, moves, [
            ...BISHOP_DIRECTIONS,
            ...ROOK_DIRECTIONS,
          ]);
          break;
        case 'K':
          this._kingMoves(from, piece, side, moves);
          break;
        default:
          break;
      }
    }
    return moves;
  }

  _pawnMoves(from, piece, side, out) {
    const row = rowOf(from);
    const col = colOf(from);
    const direction = pawnDirection(side);
    const promotionRow = pawnPromotionRow(side);

    const push = (to, flags) => {
      if (row + direction === promotionRow) {
        for (const promotion of PROMOTION_PIECES) {
          out.push({ from, to, piece, captured: null, promotion, flags });
        }
      } else {
        out.push({ from, to, piece, captured: null, promotion: null, flags });
      }
    };

    const oneRow = row + direction;
    if (inBoard(oneRow, col)) {
      const one = indexOf(oneRow, col);
      if (this._cells[one] === null) {
        push(one, 'normal');
        if (row === pawnStartRow(side)) {
          const twoRow = row + direction * 2;
          const two = indexOf(twoRow, col);
          if (this._cells[two] === null) {
            out.push({
              from,
              to: two,
              piece,
              captured: null,
              promotion: null,
              flags: 'double',
            });
          }
        }
      }
    }

    for (const deltaCol of [-1, 1]) {
      const targetCol = col + deltaCol;
      if (!inBoard(oneRow, targetCol)) continue;
      const to = indexOf(oneRow, targetCol);
      const target = this._cells[to];
      if (target !== null && sideOf(target) !== side) {
        if (oneRow === promotionRow) {
          for (const promotion of PROMOTION_PIECES) {
            out.push({ from, to, piece, captured: target, promotion, flags: 'capture' });
          }
        } else {
          out.push({
            from,
            to,
            piece,
            captured: target,
            promotion: null,
            flags: 'capture',
          });
        }
      } else if (target === null && to === this._enPassant) {
        const capturedSquare = indexOf(row, targetCol);
        out.push({
          from,
          to,
          piece,
          captured: this._cells[capturedSquare],
          promotion: null,
          flags: 'enPassant',
        });
      }
    }
  }

  _knightMoves(from, piece, side, out) {
    const row = rowOf(from);
    const col = colOf(from);
    for (const [deltaRow, deltaCol] of KNIGHT_DELTAS) {
      const targetRow = row + deltaRow;
      const targetCol = col + deltaCol;
      if (!inBoard(targetRow, targetCol)) continue;
      const to = indexOf(targetRow, targetCol);
      const target = this._cells[to];
      if (target === null || sideOf(target) !== side) {
        out.push({
          from,
          to,
          piece,
          captured: target,
          promotion: null,
          flags: target === null ? 'normal' : 'capture',
        });
      }
    }
  }

  _slidingMoves(from, piece, side, out, directions) {
    const row = rowOf(from);
    const col = colOf(from);
    for (const [deltaRow, deltaCol] of directions) {
      let targetRow = row + deltaRow;
      let targetCol = col + deltaCol;
      while (inBoard(targetRow, targetCol)) {
        const to = indexOf(targetRow, targetCol);
        const target = this._cells[to];
        if (target === null) {
          out.push({
            from,
            to,
            piece,
            captured: null,
            promotion: null,
            flags: 'normal',
          });
        } else {
          if (sideOf(target) !== side) {
            out.push({
              from,
              to,
              piece,
              captured: target,
              promotion: null,
              flags: 'capture',
            });
          }
          break;
        }
        targetRow += deltaRow;
        targetCol += deltaCol;
      }
    }
  }

  _kingMoves(from, piece, side, out) {
    const row = rowOf(from);
    const col = colOf(from);
    for (const [deltaRow, deltaCol] of KING_DELTAS) {
      const targetRow = row + deltaRow;
      const targetCol = col + deltaCol;
      if (!inBoard(targetRow, targetCol)) continue;
      const to = indexOf(targetRow, targetCol);
      const target = this._cells[to];
      if (target === null || sideOf(target) !== side) {
        out.push({
          from,
          to,
          piece,
          captured: target,
          promotion: null,
          flags: target === null ? 'normal' : 'capture',
        });
      }
    }

    // Roque : droits conservés, cases vides, roi et traversée non attaqués.
    const opponent = opponentOf(side);
    if (side === SIDE_WHITE && from === 4) {
      if (
        this._castling.includes('K') &&
        this._cells[7] === 'R' &&
        this._cells[5] === null &&
        this._cells[6] === null &&
        !this._isAttacked(this._cells, 4, opponent) &&
        !this._isAttacked(this._cells, 5, opponent) &&
        !this._isAttacked(this._cells, 6, opponent)
      ) {
        out.push({
          from: 4,
          to: 6,
          piece,
          captured: null,
          promotion: null,
          flags: 'castleKingside',
        });
      }
      if (
        this._castling.includes('Q') &&
        this._cells[0] === 'R' &&
        this._cells[1] === null &&
        this._cells[2] === null &&
        this._cells[3] === null &&
        !this._isAttacked(this._cells, 4, opponent) &&
        !this._isAttacked(this._cells, 3, opponent) &&
        !this._isAttacked(this._cells, 2, opponent)
      ) {
        out.push({
          from: 4,
          to: 2,
          piece,
          captured: null,
          promotion: null,
          flags: 'castleQueenside',
        });
      }
    } else if (side === SIDE_BLACK && from === 60) {
      if (
        this._castling.includes('k') &&
        this._cells[63] === 'r' &&
        this._cells[61] === null &&
        this._cells[62] === null &&
        !this._isAttacked(this._cells, 60, opponent) &&
        !this._isAttacked(this._cells, 61, opponent) &&
        !this._isAttacked(this._cells, 62, opponent)
      ) {
        out.push({
          from: 60,
          to: 62,
          piece,
          captured: null,
          promotion: null,
          flags: 'castleKingside',
        });
      }
      if (
        this._castling.includes('q') &&
        this._cells[56] === 'r' &&
        this._cells[57] === null &&
        this._cells[58] === null &&
        this._cells[59] === null &&
        !this._isAttacked(this._cells, 60, opponent) &&
        !this._isAttacked(this._cells, 59, opponent) &&
        !this._isAttacked(this._cells, 58, opponent)
      ) {
        out.push({
          from: 60,
          to: 58,
          piece,
          captured: null,
          promotion: null,
          flags: 'castleQueenside',
        });
      }
    }
  }

  _legalMovesFrom(from) {
    return this._allLegalMoves().filter((move) => move.from === from);
  }

  /** Le coup laisse-t-il le roi du joueur en sécurité ? */
  _isLegal(move, side) {
    const cells = [...this._cells];
    this._applyMoveToCells(cells, move);
    const king = cells.indexOf(side === SIDE_WHITE ? 'K' : 'k');
    if (king < 0) return false;
    return !this._isAttacked(cells, king, opponentOf(side));
  }

  // -------------------------------------------------------------------
  // Application d'un coup
  // -------------------------------------------------------------------

  _applyMove(move, legalMoves = null) {
    const mover = this.sideToMove;
    const piece = move.piece;
    const captured = move.captured ?? null;
    const isPawn = typeOf(piece) === 'P';
    // La notation algébrique se calcule sur la position d'avant le coup
    // (lever d'ambiguïté), puis reçoit le suffixe d'échec après application.
    const sanBase = this._sanBase(move, legalMoves);

    this._applyMoveToCells(this._cells, move);
    this._updateCastlingRights(move, captured);

    this._enPassant =
      move.flags === 'double'
        ? indexOf((rowOf(move.from) + rowOf(move.to)) / 2, colOf(move.from))
        : null;

    if (isPawn || captured) {
      this._halfmoveClock = 0;
    } else {
      this._halfmoveClock++;
    }
    if (mover === SIDE_BLACK) this._fullmoveNumber++;

    this.sideToMove = opponentOf(mover);
    this._lastMove = {
      from: move.from,
      to: move.to,
      ...(move.promotion ? { promotion: move.promotion } : {}),
    };

    const key = this._positionKey;
    this._positionCounts.set(key, (this._positionCounts.get(key) ?? 0) + 1);
    this._outcome = this._computeOutcome();

    let suffix = '';
    if (this._outcome.reason === REASON.CHECKMATE) suffix = '#';
    else if (this.inCheck(this.sideToMove)) suffix = '+';

    this._history.push({
      from: move.from,
      to: move.to,
      piece,
      captured,
      promotion: move.promotion ?? null,
      flags: move.flags,
      san: `${sanBase}${suffix}`,
    });
  }

  /**
   * Notation algébrique abrégée (SAN) sans le suffixe +/# : `Nbd2`, `exd5`,
   * `e8=Q`, `O-O`… Le roi n'a jamais besoin de lever d'ambiguïté (un seul roi
   * par camp) et les règles interdisent deux rois ; on garde quand même le
   * calcul générique par sécurité.
   */
  _sanBase(move, legalMoves = null) {
    if (move.flags === 'castleKingside') return 'O-O';
    if (move.flags === 'castleQueenside') return 'O-O-O';

    const type = typeOf(move.piece);
    const destination = squareName(move.to);
    const isCapture = move.captured !== null && move.captured !== undefined;

    if (type === 'P') {
      const files = isCapture ? `${FILES[colOf(move.from)]}x` : '';
      const promotion = move.promotion ? `=${move.promotion}` : '';
      return `${files}${destination}${promotion}`;
    }

    const moves = legalMoves ?? this._allLegalMoves();
    const rivals = moves.filter(
      (candidate) =>
        candidate.from !== move.from &&
        candidate.to === move.to &&
        candidate.piece === move.piece,
    );

    let disambiguation = '';
    if (rivals.length > 0) {
      const sameFile = rivals.some(
        (rival) => colOf(rival.from) === colOf(move.from),
      );
      const sameRank = rivals.some(
        (rival) => rowOf(rival.from) === rowOf(move.from),
      );
      if (!sameFile) disambiguation = FILES[colOf(move.from)];
      else if (!sameRank) disambiguation = String(rowOf(move.from) + 1);
      else disambiguation = `${FILES[colOf(move.from)]}${rowOf(move.from) + 1}`;
    }

    return `${type}${disambiguation}${isCapture ? 'x' : ''}${destination}`;
  }

  _applyMoveToCells(cells, move) {
    if (move.flags === 'enPassant') {
      const direction = pawnDirection(sideOf(move.piece));
      const capturedSquare = indexOf(rowOf(move.to) - direction, colOf(move.to));
      cells[capturedSquare] = null;
    }
    if (move.flags === 'castleKingside') {
      if (move.to === 6) {
        cells[5] = cells[7];
        cells[7] = null;
      } else {
        cells[61] = cells[63];
        cells[63] = null;
      }
    } else if (move.flags === 'castleQueenside') {
      if (move.to === 2) {
        cells[3] = cells[0];
        cells[0] = null;
      } else {
        cells[59] = cells[56];
        cells[56] = null;
      }
    }

    cells[move.to] = move.promotion
      ? sideOf(move.piece) === SIDE_WHITE
        ? move.promotion
        : move.promotion.toLowerCase()
      : move.piece;
    cells[move.from] = null;
  }

  _updateCastlingRights(move, captured) {
    const rights = new Set(this._castling);
    const remove = (chars) => {
      for (const char of chars) rights.delete(char);
    };

    if (move.piece === 'K') remove('KQ');
    if (move.piece === 'k') remove('kq');
    if (move.from === 0 || move.to === 0) remove('Q');
    if (move.from === 7 || move.to === 7) remove('K');
    if (move.from === 56 || move.to === 56) remove('q');
    if (move.from === 63 || move.to === 63) remove('k');
    if (captured === 'R') {
      if (move.to === 0) remove('Q');
      if (move.to === 7) remove('K');
    }
    if (captured === 'r') {
      if (move.to === 56) remove('q');
      if (move.to === 63) remove('k');
    }
    this._castling = ['K', 'Q', 'k', 'q'].filter((char) => rights.has(char)).join('');
  }

  // -------------------------------------------------------------------
  // Détection d'attaque, résultat et nulles
  // -------------------------------------------------------------------

  _isAttacked(cells, square, bySide) {
    const row = rowOf(square);
    const col = colOf(square);
    const pawn = bySide === SIDE_WHITE ? 'P' : 'p';
    const pawnRow = row - pawnDirection(bySide);
    for (const deltaCol of [-1, 1]) {
      const pawnCol = col + deltaCol;
      if (!inBoard(pawnRow, pawnCol)) continue;
      if (cells[indexOf(pawnRow, pawnCol)] === pawn) return true;
    }

    const knight = bySide === SIDE_WHITE ? 'N' : 'n';
    for (const [deltaRow, deltaCol] of KNIGHT_DELTAS) {
      const targetRow = row + deltaRow;
      const targetCol = col + deltaCol;
      if (!inBoard(targetRow, targetCol)) continue;
      if (cells[indexOf(targetRow, targetCol)] === knight) return true;
    }

    const king = bySide === SIDE_WHITE ? 'K' : 'k';
    for (const [deltaRow, deltaCol] of KING_DELTAS) {
      const targetRow = row + deltaRow;
      const targetCol = col + deltaCol;
      if (!inBoard(targetRow, targetCol)) continue;
      if (cells[indexOf(targetRow, targetCol)] === king) return true;
    }

    const rook = bySide === SIDE_WHITE ? 'R' : 'r';
    const queen = bySide === SIDE_WHITE ? 'Q' : 'q';
    const bishop = bySide === SIDE_WHITE ? 'B' : 'b';

    const rays = (directions, attackers) => {
      for (const [deltaRow, deltaCol] of directions) {
        let targetRow = row + deltaRow;
        let targetCol = col + deltaCol;
        while (inBoard(targetRow, targetCol)) {
          const piece = cells[indexOf(targetRow, targetCol)];
          if (piece !== null) {
            if (attackers.includes(piece)) return true;
            break;
          }
          targetRow += deltaRow;
          targetCol += deltaCol;
        }
      }
      return false;
    };

    if (rays(ROOK_DIRECTIONS, [rook, queen])) return true;
    if (rays(BISHOP_DIRECTIONS, [bishop, queen])) return true;
    return false;
  }

  _computeOutcome() {
    const side = this.sideToMove;
    if (this.legalMoves().length === 0) {
      if (this.inCheck(side)) {
        return new Outcome(
          side === SIDE_WHITE ? STATUS.BLACK_WINS : STATUS.WHITE_WINS,
          REASON.CHECKMATE,
        );
      }
      return new Outcome(STATUS.DRAW, REASON.STALEMATE);
    }
    if (this._halfmoveClock >= 100) {
      return new Outcome(STATUS.DRAW, REASON.FIFTY_MOVE);
    }
    if ((this._positionCounts.get(this._positionKey) ?? 0) >= 3) {
      return new Outcome(STATUS.DRAW, REASON.THREEFOLD_REPETITION);
    }
    if (this._insufficientMaterial()) {
      return new Outcome(STATUS.DRAW, REASON.INSUFFICIENT_MATERIAL);
    }
    return PLAYING;
  }

  _insufficientMaterial() {
    const minors = [];
    for (let index = 0; index < CELL_COUNT; index++) {
      const piece = this._cells[index];
      if (piece === null) continue;
      const type = typeOf(piece);
      if (type === 'K') continue;
      if (type === 'P' || type === 'R' || type === 'Q') return false;
      minors.push({ type, side: sideOf(piece), square: index });
    }
    if (minors.length === 0) return true;
    if (minors.length === 1) return true;
    if (minors.length === 2) {
      const [first, second] = minors;
      if (
        first.type === 'B' &&
        second.type === 'B' &&
        first.side !== second.side &&
        (rowOf(first.square) + colOf(first.square)) % 2 ===
          (rowOf(second.square) + colOf(second.square)) % 2
      ) {
        return true;
      }
    }
    return false;
  }

  get _positionKey() {
    return [
      this._cells.map((piece) => piece ?? '.').join(''),
      this.sideToMove,
      this._castling,
      this._enPassant === null ? '-' : this._enPassant,
    ].join('|');
  }
}

module.exports = {
  ChessGame,
  Outcome,
  Status: STATUS,
  STATUS,
  Reason: REASON,
  REASON,
  SIDE_WHITE,
  SIDE_BLACK,
  CELL_COUNT,
  opponentOf,
  squareName,
  RuleError,
};
