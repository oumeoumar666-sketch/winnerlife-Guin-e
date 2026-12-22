'use strict';

// Tests du moteur d'échecs. Le serveur est l'arbitre : ces tests couvrent les
// règles FIDE (roque, prise en passant, promotion), l'échec et mat, les nulles
// et la sérialisation utilisée pour reprendre une partie après redémarrage.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  ChessGame,
  REASON,
  STATUS,
  SIDE_WHITE,
  SIDE_BLACK,
} = require('../src/chess');

/** Construit une position à partir de cases nommées, plus simple à lire. */
function position(pieces, sideToMove = SIDE_WHITE, options = {}) {
  const cells = new Array(64).fill(null);
  for (const [square, piece] of Object.entries(pieces)) {
    cells[squareIndex(square)] = piece;
  }
  return ChessGame.fromPosition(cells, { sideToMove, ...options });
}

const FILES = 'abcdefgh';
function squareIndex(square) {
  const file = FILES.indexOf(square[0]);
  const rank = Number(square[1]) - 1;
  assert.ok(file >= 0 && rank >= 0 && rank < 8, `case invalide : ${square}`);
  return rank * 8 + file;
}

function move(game, from, to, promotion) {
  const fromIndex = typeof from === 'number' ? from : squareIndex(from);
  const toIndex = typeof to === 'number' ? to : squareIndex(to);
  return game.play({ from: fromIndex, to: toIndex, promotion });
}

function perft(game, depth) {
  if (depth === 0) return 1;
  let nodes = 0;
  for (const candidate of game.legalMoves()) {
    const clone = ChessGame.fromJSON(game.toJSON());
    assert.equal(clone.play(candidate), true, `coup refusé : ${JSON.stringify(candidate)}`);
    nodes += perft(clone, depth - 1);
  }
  return nodes;
}

describe('Position de départ', () => {
  test('20 coups légaux, les blancs commencent', () => {
    const game = ChessGame.initial();
    assert.equal(game.sideToMove, SIDE_WHITE);
    assert.equal(game.legalMoves().length, 20);
    assert.equal(game.cells.length, 64);
    assert.equal(game.cells[4], 'K');
    assert.equal(game.cells[60], 'k');
    assert.equal(game.cells[8], 'P');
    assert.equal(game.cells[48], 'p');
    assert.equal(game.inCheck(SIDE_WHITE), false);
    assert.equal(game.outcome.isOver, false);
  });

  test('le perft de référence est respecté', () => {
    const game = ChessGame.initial();
    assert.equal(perft(game, 1), 20);
    assert.equal(perft(game, 2), 400);
    assert.equal(perft(game, 3), 8902);
  });
});

describe('Déplacements des pièces', () => {
  test('un pion avance d’une ou deux cases, jamais en arrière', () => {
    const game = ChessGame.initial();
    assert.equal(move(game, 'e2', 'e4'), true);
    assert.equal(game.cells[squareIndex('e4')], 'P');
    assert.equal(game.cells[squareIndex('e2')], null);
    assert.equal(move(game, 'a7', 'a6'), true);
    assert.equal(move(game, 'e4', 'e3'), false);
    assert.equal(move(game, 'e4', 'e5'), true);
  });

  test('le cavalier saute par-dessus les pièces', () => {
    const game = ChessGame.initial();
    const targets = game.legalMoves()
      .filter((candidate) => candidate.from === squareIndex('g1'))
      .map((candidate) => candidate.to)
      .sort((a, b) => a - b);
    assert.deepEqual(targets, [squareIndex('f3'), squareIndex('h3')].sort((a, b) => a - b));
    assert.equal(move(game, 'g1', 'f3'), true);
  });

  test('un pion capture en diagonale, pas tout droit', () => {
    const game = position({
      e1: 'K',
      e8: 'k',
      d4: 'P',
      e5: 'p',
    });
    assert.equal(move(game, 'd4', 'e5'), true);
    assert.equal(game.cells[squareIndex('e5')], 'P');
  });

  test('une pièce clouée ne peut pas exposer son roi', () => {
    const game = position({
      e1: 'K',
      e8: 'k',
      e2: 'R',
      e7: 'r',
    });
    assert.equal(move(game, 'e2', 'a2'), false);
    assert.equal(move(game, 'e2', 'e7'), true);
  });
});

describe('Roque', () => {
  test('le petit roque déplace le roi et la tour', () => {
    const game = position({
      e1: 'K',
      h1: 'R',
      e8: 'k',
    });
    assert.equal(move(game, 'e1', 'g1'), true);
    assert.equal(game.cells[squareIndex('g1')], 'K');
    assert.equal(game.cells[squareIndex('f1')], 'R');
    assert.equal(game.cells[squareIndex('e1')], null);
    assert.equal(game.cells[squareIndex('h1')], null);
  });

  test('le grand roque déplace le roi et la tour', () => {
    const game = position({
      e1: 'K',
      a1: 'R',
      e8: 'k',
    });
    assert.equal(move(game, 'e1', 'c1'), true);
    assert.equal(game.cells[squareIndex('c1')], 'K');
    assert.equal(game.cells[squareIndex('d1')], 'R');
  });

  test('le roque est interdit si une case est attaquée ou occupée', () => {
    const attacked = position({
      e1: 'K',
      h1: 'R',
      e8: 'k',
      f8: 'r',
    });
    assert.equal(move(attacked, 'e1', 'g1'), false);

    const blocked = position({
      e1: 'K',
      h1: 'R',
      g1: 'N',
      e8: 'k',
    });
    assert.equal(move(blocked, 'e1', 'g1'), false);
  });

  test('les droits de roque disparaissent après un déplacement de tour', () => {
    const game = position({
      e1: 'K',
      h1: 'R',
      e8: 'k',
    });
    assert.equal(move(game, 'h1', 'h2'), true);
    assert.equal(move(game, 'e8', 'e7'), true);
    assert.equal(move(game, 'e1', 'g1'), false);
  });
});

describe('Prise en passant et promotion', () => {
  test('la prise en passant retire le pion voisin', () => {
    const game = position({
      e1: 'K',
      e8: 'k',
      e5: 'P',
      d7: 'p',
    }, SIDE_BLACK);
    // Les noirs jouent d7-d5 : le pion blanc e5 peut le prendre en passant.
    assert.equal(move(game, 'd7', 'd5'), true);
    assert.equal(game.enPassant, squareIndex('d6'));
    assert.equal(move(game, 'e5', 'd6'), true);
    assert.equal(game.cells[squareIndex('d5')], null);
    assert.equal(game.cells[squareIndex('d6')], 'P');
  });

  test('le pion promeut et la dame est choisie par défaut', () => {
    const game = position({
      e1: 'K',
      h8: 'k',
      e7: 'P',
    });
    assert.equal(move(game, 'e7', 'e8'), true);
    assert.equal(game.cells[squareIndex('e8')], 'Q');
    assert.equal(game.outcome.status, STATUS.PLAYING);
  });

  test('la promotion peut choisir une tour, un fou ou un cavalier', () => {
    for (const [piece, expected] of [
      ['R', 'R'],
      ['B', 'B'],
      ['N', 'N'],
    ]) {
      const game = position({
        e1: 'K',
        h8: 'k',
        e7: 'P',
      });
      assert.equal(move(game, 'e7', 'e8', piece), true);
      assert.equal(game.cells[squareIndex('e8')], expected);
    }
  });
});

describe('Échec, mat et pat', () => {
  test('le mat du berger termine la partie', () => {
    const game = ChessGame.initial();
    assert.equal(move(game, 'f2', 'f3'), true);
    assert.equal(move(game, 'e7', 'e5'), true);
    assert.equal(move(game, 'g2', 'g4'), true);
    assert.equal(move(game, 'd8', 'h4'), true);
    assert.equal(game.outcome.status, STATUS.BLACK_WINS);
    assert.equal(game.outcome.reason, REASON.CHECKMATE);
    assert.equal(game.outcome.winner, SIDE_BLACK);
    assert.equal(game.inCheck(SIDE_WHITE), true);
    assert.deepEqual(game.legalMoves(), []);
  });

  test('un roi pat ne peut pas jouer : partie nulle', () => {
    // Roi noir a8, roi blanc c7, dame blanche b6 : aucune case libre.
    const game = position({
      a8: 'k',
      c7: 'K',
      b6: 'Q',
    }, SIDE_BLACK);
    assert.equal(game.outcome.status, STATUS.DRAW);
    assert.equal(game.outcome.reason, REASON.STALEMATE);
    assert.deepEqual(game.legalMoves(), []);
  });

  test('le joueur en échec doit parer l’échec', () => {
    const game = position({
      e1: 'K',
      a8: 'k',
      e8: 'r',
    });
    assert.equal(game.inCheck(SIDE_WHITE), true);
    // Le roi ne peut pas rester sur la colonne e.
    assert.equal(move(game, 'e1', 'e2'), false);
    assert.equal(move(game, 'e1', 'd2'), true);
  });
});

describe('Nulles', () => {
  test('la règle des 50 coups déclare la nulle', () => {
    const game = position({
      e1: 'K',
      e8: 'k',
      a1: 'R',
    }, SIDE_WHITE, { halfmoveClock: 99 });
    assert.equal(move(game, 'a1', 'a2'), true);
    assert.equal(game.outcome.status, STATUS.DRAW);
    assert.equal(game.outcome.reason, REASON.FIFTY_MOVE);
  });

  test('trois répétitions de la position déclarent la nulle', () => {
    const game = ChessGame.initial();
    for (const [from, to] of [
      ['g1', 'f3'],
      ['g8', 'f6'],
      ['f3', 'g1'],
      ['f6', 'g8'],
    ]) {
      assert.equal(move(game, from, to), true);
    }
    assert.equal(game.outcome.isOver, false, 'deux répétitions seulement');
    for (const [from, to] of [
      ['g1', 'f3'],
      ['g8', 'f6'],
      ['f3', 'g1'],
      ['f6', 'g8'],
    ]) {
      assert.equal(move(game, from, to), true);
    }
    assert.equal(game.outcome.status, STATUS.DRAW);
    assert.equal(game.outcome.reason, REASON.THREEFOLD_REPETITION);
  });

  test('le matériel insuffisant déclare la nulle', () => {
    const kings = position({ e1: 'K', e8: 'k' });
    assert.equal(kings.outcome.status, STATUS.DRAW);
    assert.equal(kings.outcome.reason, REASON.INSUFFICIENT_MATERIAL);

    const bishop = position({ e1: 'K', e8: 'k', c1: 'B' });
    assert.equal(bishop.outcome.status, STATUS.DRAW);

    const sameColorBishops = position({
      e1: 'K',
      e8: 'k',
      c1: 'B',
      f8: 'b',
    });
    assert.equal(sameColorBishops.outcome.status, STATUS.DRAW);

    const oppositeColorBishops = position({
      e1: 'K',
      e8: 'k',
      c1: 'B',
      c8: 'b',
    });
    assert.equal(oppositeColorBishops.outcome.status, STATUS.PLAYING);
  });
});

describe('Notation algébrique (SAN)', () => {
  test('le mat du berger est noté avec le dièse', () => {
    const game = ChessGame.initial();
    for (const [from, to] of [
      ['f2', 'f3'],
      ['e7', 'e5'],
      ['g2', 'g4'],
      ['d8', 'h4'],
    ]) {
      assert.equal(move(game, from, to), true);
    }
    assert.deepEqual(
      game.history.map((entry) => entry.san),
      ['f3', 'e5', 'g4', 'Qh4#'],
    );
  });

  test('roque, prise, prise en passant et promotion', () => {
    const castle = position({ e1: 'K', h1: 'R', e8: 'k' });
    assert.equal(move(castle, 'e1', 'g1'), true);
    assert.equal(castle.history.at(-1).san, 'O-O');

    const bigCastle = position({ e1: 'K', a1: 'R', e8: 'k' });
    assert.equal(move(bigCastle, 'e1', 'c1'), true);
    assert.equal(bigCastle.history.at(-1).san, 'O-O-O');

    const capture = ChessGame.initial();
    assert.equal(move(capture, 'e2', 'e4'), true);
    assert.equal(move(capture, 'd7', 'd5'), true);
    assert.equal(move(capture, 'e4', 'd5'), true);
    assert.deepEqual(
      capture.history.map((entry) => entry.san),
      ['e4', 'd5', 'exd5'],
    );

    const enPassant = position({
      e1: 'K',
      e8: 'k',
      e5: 'P',
      d7: 'p',
    }, SIDE_BLACK);
    assert.equal(move(enPassant, 'd7', 'd5'), true);
    assert.equal(move(enPassant, 'e5', 'd6'), true);
    assert.deepEqual(
      enPassant.history.map((entry) => entry.san),
      ['d5', 'exd6'],
    );

    const promotion = position({ e1: 'K', a8: 'k', e7: 'P' });
    assert.equal(move(promotion, 'e7', 'e8'), true);
    assert.equal(promotion.history.at(-1).san, 'e8=Q+');
  });

  test('les pièces ambiguës sont départagées par colonne puis rangée', () => {
    const knights = position({ e1: 'K', e8: 'k', b1: 'N', f3: 'N' });
    assert.equal(move(knights, 'b1', 'd2'), true);
    assert.equal(knights.history.at(-1).san, 'Nbd2');

    const rooks = position({ e1: 'K', e8: 'k', a1: 'R', a3: 'R' });
    assert.equal(move(rooks, 'a1', 'a2'), true);
    assert.equal(rooks.history.at(-1).san, 'R1a2');
  });

  test('une capture de pièce est notée avec x et le SAN survit à la sérialisation', () => {
    const game = ChessGame.initial();
    assert.equal(move(game, 'e2', 'e4'), true);
    assert.equal(move(game, 'd7', 'd5'), true);
    assert.equal(move(game, 'e4', 'd5'), true);
    const clone = ChessGame.fromJSON(game.toJSON());
    assert.deepEqual(clone.history, game.history);
    assert.equal(clone.history.at(-1).san, 'exd5');
  });
});

describe('Nulle par accord', () => {
  test('agreeDraw termine la partie sans vainqueur', () => {
    const game = ChessGame.initial();
    game.agreeDraw();
    assert.equal(game.outcome.status, STATUS.DRAW);
    assert.equal(game.outcome.reason, REASON.AGREEMENT);
    assert.equal(game.outcome.winner, null);
    assert.equal(game.play({ from: 12, to: 28 }), false);
  });

  test('agreeDraw ne réécrit pas une partie déjà terminée', () => {
    const game = ChessGame.initial();
    game.loseBy(SIDE_WHITE, REASON.RESIGNATION);
    game.agreeDraw();
    assert.equal(game.outcome.status, STATUS.BLACK_WINS);
  });
});

describe('Sérialisation et abandon', () => {
  test('toJSON puis fromJSON redonne une partie identique', () => {
    const game = ChessGame.initial();
    assert.equal(move(game, 'e2', 'e4'), true);
    assert.equal(move(game, 'c7', 'c5'), true);

    const clone = ChessGame.fromJSON(game.toJSON());
    assert.deepEqual(clone.cells, game.cells);
    assert.equal(clone.sideToMove, game.sideToMove);
    assert.equal(clone.castling, game.castling);
    assert.equal(clone.enPassant, game.enPassant);
    assert.equal(clone.halfmoveClock, game.halfmoveClock);
    assert.equal(clone.fullmoveNumber, game.fullmoveNumber);
    assert.deepEqual(clone.history, game.history);
    assert.deepEqual(clone.legalMoves(), game.legalMoves());
  });

  test('un abandon donne la victoire à l’adversaire', () => {
    const game = ChessGame.initial();
    game.loseBy(SIDE_WHITE, REASON.RESIGNATION);
    assert.equal(game.outcome.status, STATUS.BLACK_WINS);
    assert.equal(game.outcome.reason, REASON.RESIGNATION);
    assert.equal(game.outcome.winner, SIDE_BLACK);
    assert.equal(game.play({ from: 8, to: 16 }), false);
  });
});
