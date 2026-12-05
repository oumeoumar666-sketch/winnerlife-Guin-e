'use strict';

// Pendant exact de `test/draughts_test.dart` (côté Flutter). Les deux moteurs
// doivent produire les mêmes coups sur les mêmes positions : si un test casse
// ici alors qu'il passe côté Dart, c'est une divergence de règles.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DraughtsGame,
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
  isPlayableSquare,
} = require('../src/draughts');

/** Index de case à partir de (ligne, colonne), dans un tableau 10×10. */
const sq = (row, col) => row * BOARD_SIZE + col;

/** Construit une position arbitraire pour les tests. */
function position(pieces, options = {}) {
  const cells = new Array(CELL_COUNT).fill(EMPTY);
  for (const [square, cell] of Object.entries(pieces)) {
    cells[Number(square)] = cell;
  }
  return DraughtsGame.fromPosition(cells, options);
}

/** Joue le coup dont le chemin est exactement `path`. */
const playPath = (game, path) => game.play({ path });

test('Position de départ', async (t) => {
  await t.test('20 pions par camp, les blancs commencent', () => {
    const game = DraughtsGame.initial();
    assert.equal(game.pieceCount(SIDE_WHITE), 20);
    assert.equal(game.pieceCount(SIDE_BLACK), 20);
    assert.equal(game.sideToMove, SIDE_WHITE);
    assert.equal(game.status, STATUS.PLAYING);
  });

  await t.test('les pions occupent les 4 premières rangées de chaque camp', () => {
    const game = DraughtsGame.initial();
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        const index = sq(r, c);
        const cell = game.pieceAt(index);
        if (!isPlayableSquare(index)) {
          assert.equal(cell, EMPTY, `case claire en (${r},${c})`);
          continue;
        }
        if (r < 4) assert.equal(cell, BLACK_MAN, `noir en (${r},${c})`);
        else if (r > 5) assert.equal(cell, WHITE_MAN, `blanc en (${r},${c})`);
        else assert.equal(cell, EMPTY, `case vide en (${r},${c})`);
      }
    }
  });

  await t.test('9 coups légaux au premier trait', () => {
    // Seule la rangée 6 peut avancer ; la colonne 9 ne peut aller que d'un
    // côté, d'où 9 coups et non 10.
    assert.equal(DraughtsGame.initial().legalMoves().length, 9);
  });

  await t.test('toutes les cases jouables sont sombres, et uniquement elles', () => {
    let playable = 0;
    for (let i = 0; i < CELL_COUNT; i++) if (isPlayableSquare(i)) playable++;
    assert.equal(playable, 50);
    assert.equal(isPlayableSquare(sq(0, 0)), false);
    assert.equal(isPlayableSquare(sq(0, 1)), true);
  });
});

test('Déplacements simples', async (t) => {
  await t.test('un pion avance en diagonale, jamais en arrière', () => {
    const game = position({ [sq(5, 4)]: WHITE_MAN });
    const moves = game.legalMoves();
    assert.equal(moves.length, 2);
    for (const move of moves) {
      assert.equal(move.from, sq(5, 4));
      assert.equal(Math.floor(move.path[move.path.length - 1] / BOARD_SIZE), 4);
    }
  });

  await t.test('la dame vole sur toute la diagonale', () => {
    const game = position({ [sq(9, 0)]: WHITE_KING });
    const moves = game.legalMoves();
    // Diagonale montante droite : (8,1) à (0,9) = 9 cases.
    assert.equal(moves.length, 9);
    assert.ok(moves.some((m) => m.path[m.path.length - 1] === sq(3, 6)));
  });

  await t.test('la dame ne saute pas une pièce pour se déplacer', () => {
    const game = position({ [sq(9, 0)]: WHITE_KING, [sq(6, 3)]: BLACK_MAN });
    for (const move of game.legalMoves()) {
      assert.ok(move.isCapture, 'aucun déplacement libre au-delà du pion');
    }
  });
});

test('Prise obligatoire', async (t) => {
  await t.test('une prise disponible interdit tout déplacement simple', () => {
    const game = position({
      [sq(5, 4)]: WHITE_MAN,
      [sq(4, 5)]: BLACK_MAN,
      [sq(7, 4)]: WHITE_MAN, // aurait des coups simples
    });
    const moves = game.legalMoves();
    assert.equal(moves.length, 1);
    assert.deepEqual(moves[0].captured, [sq(4, 5)]);
    assert.equal(moves[0].to, sq(3, 6));
  });

  await t.test('le pion prend aussi en arrière', () => {
    const game = position({ [sq(4, 2)]: WHITE_MAN, [sq(5, 3)]: BLACK_MAN });
    const moves = game.legalMoves();
    assert.equal(moves.length, 1);
    assert.deepEqual(moves[0].path, [sq(4, 2), sq(6, 4)]);
    assert.ok(Math.floor(moves[0].to / BOARD_SIZE) > 4);
  });
});

test('Rafle majoritaire', async (t) => {
  await t.test('seule la rafle qui prend le plus de pièces est autorisée', () => {
    const game = position({
      [sq(7, 0)]: WHITE_MAN,
      [sq(6, 1)]: BLACK_MAN,
      [sq(4, 3)]: BLACK_MAN,
      [sq(9, 2)]: WHITE_MAN,
      [sq(8, 3)]: BLACK_MAN, // prise simple concurrente
    });
    const moves = game.legalMoves();
    assert.equal(moves.length, 1);
    assert.equal(moves[0].captureCount, 2);
    assert.deepEqual(moves[0].path, [sq(7, 0), sq(5, 2), sq(3, 4)]);
  });

  await t.test('à égalité de prises, le joueur choisit librement', () => {
    const game = position({
      [sq(5, 2)]: WHITE_MAN,
      [sq(4, 1)]: BLACK_MAN,
      [sq(4, 3)]: BLACK_MAN,
    });
    const moves = game.legalMoves();
    assert.equal(moves.length, 2);
    assert.ok(moves.every((m) => m.captureCount === 1));
  });

  await t.test("une rafle doit être menée jusqu'au bout", () => {
    const game = position({
      [sq(8, 1)]: WHITE_MAN,
      [sq(7, 2)]: BLACK_MAN,
      [sq(5, 4)]: BLACK_MAN,
    });
    const moves = game.legalMoves();
    assert.equal(moves.length, 1);
    assert.equal(moves[0].captureCount, 2);
    assert.equal(moves[0].to, sq(4, 5));
  });
});

test('Dame volante en prise', async (t) => {
  await t.test('la dame prend à distance et choisit son atterrissage', () => {
    const game = position({ [sq(9, 0)]: WHITE_KING, [sq(6, 3)]: BLACK_MAN });
    const moves = game.legalMoves();
    assert.equal(moves.length, 6);
    assert.ok(moves.every((m) => m.captureCount === 1));
    assert.deepEqual(new Set(moves.map((m) => m.to)), new Set([
      sq(5, 4),
      sq(4, 5),
      sq(3, 6),
      sq(2, 7),
      sq(1, 8),
      sq(0, 9),
    ]));
  });

  await t.test('les pièces prises restent des obstacles pendant la rafle', () => {
    const game = position({
      [sq(9, 0)]: WHITE_KING,
      [sq(6, 3)]: BLACK_MAN,
      [sq(3, 6)]: BLACK_MAN,
    });
    const moves = game.legalMoves();
    assert.ok(moves.every((m) => m.captureCount === 2));
    for (const move of moves) {
      assert.equal(new Set(move.captured).size, move.captured.length);
    }
  });
});

test('Promotion', async (t) => {
  await t.test('un pion qui atteint la dernière rangée devient dame', () => {
    const game = position({ [sq(1, 0)]: WHITE_MAN, [sq(8, 9)]: BLACK_MAN });
    const moves = game.legalMoves();
    assert.equal(moves.length, 1);
    assert.equal(moves[0].promotes, true);
    assert.equal(game.play(moves[0]), true);
    assert.equal(game.pieceAt(sq(0, 1)), WHITE_KING);
  });

  await t.test(
    'un pion qui traverse la rangée de promotion pendant une rafle reste un pion',
    () => {
      const game = position({
        [sq(2, 3)]: WHITE_MAN,
        [sq(1, 4)]: BLACK_MAN,
        [sq(1, 6)]: BLACK_MAN,
      });
      const moves = game.legalMoves();
      assert.equal(moves.length, 1);
      const move = moves[0];
      assert.deepEqual(move.path, [sq(2, 3), sq(0, 5), sq(2, 7)]);
      assert.equal(move.captureCount, 2);
      assert.equal(move.promotes, false);
      assert.equal(game.play(move), true);
      assert.equal(game.pieceAt(sq(2, 7)), WHITE_MAN);
    },
  );
});

test('Fin de partie', async (t) => {
  await t.test('un camp sans coup possible perd', () => {
    const game = position(
      {
        [sq(0, 1)]: BLACK_MAN,
        [sq(1, 0)]: WHITE_MAN,
        [sq(1, 2)]: WHITE_MAN,
        [sq(2, 3)]: WHITE_MAN,
      },
      { sideToMove: SIDE_BLACK },
    );
    assert.equal(game.legalMoves().length, 0);
    assert.equal(game.status, STATUS.WHITE_WINS);
  });

  await t.test('un camp sans pièce perd', () => {
    const game = position({ [sq(5, 4)]: WHITE_MAN });
    assert.equal(game.status, STATUS.WHITE_WINS);
  });

  await t.test('triple répétition de position = nulle', () => {
    const game = position({ [sq(9, 2)]: WHITE_KING, [sq(0, 7)]: BLACK_KING });
    const whiteShuffle = [sq(9, 2), sq(8, 3)];
    const blackShuffle = [sq(0, 7), sq(1, 6)];
    const whiteBack = [...whiteShuffle].reverse();
    const blackBack = [...blackShuffle].reverse();
    for (let i = 0; i < 2; i++) {
      assert.equal(playPath(game, whiteShuffle), true);
      assert.equal(playPath(game, blackShuffle), true);
      assert.equal(playPath(game, whiteBack), true);
      assert.equal(playPath(game, blackBack), true);
    }
    assert.equal(game.status, STATUS.DRAW);
  });
});

test('Nulles (règles FMJD)', async (t) => {
  await t.test('finale de dames : nulle au seuil de coups sans progrès', () => {
    const game = position(
      { [sq(9, 2)]: WHITE_KING, [sq(0, 7)]: BLACK_KING },
      { kingsOnlyDrawPlies: 4 },
    );
    assert.equal(playPath(game, [sq(9, 2), sq(8, 3)]), true);
    assert.equal(playPath(game, [sq(0, 7), sq(1, 6)]), true);
    assert.equal(game.outcome.isOver, false);
    assert.equal(playPath(game, [sq(8, 3), sq(9, 2)]), true);
    assert.equal(playPath(game, [sq(1, 6), sq(0, 7)]), true);

    assert.equal(game.outcome.status, STATUS.DRAW);
    assert.equal(game.outcome.reason, REASON.KINGS_ONLY_TOO_LONG);
  });

  await t.test('trois dames contre une : nulle sans victoire à temps', () => {
    const game = position(
      {
        [sq(9, 0)]: WHITE_KING,
        [sq(9, 4)]: WHITE_KING,
        [sq(9, 8)]: WHITE_KING,
        [sq(0, 3)]: BLACK_KING,
      },
      { threeKingsVsOneMoves: 2 },
    );

    assert.equal(playPath(game, [sq(9, 0), sq(8, 1)]), true);
    assert.equal(playPath(game, [sq(0, 3), sq(1, 4)]), true);
    assert.equal(playPath(game, [sq(8, 1), sq(9, 0)]), true);
    assert.equal(playPath(game, [sq(1, 4), sq(0, 3)]), true);
    assert.equal(game.outcome.isOver, false);

    assert.equal(playPath(game, [sq(9, 0), sq(8, 1)]), true);
    assert.equal(game.outcome.status, STATUS.DRAW);
    assert.equal(game.outcome.reason, REASON.THREE_KINGS_VS_ONE_TOO_LONG);
  });

  await t.test('une prise remet le compteur de progression à zéro', () => {
    const game = position(
      {
        [sq(7, 0)]: WHITE_MAN,
        [sq(8, 9)]: WHITE_KING,
        [sq(6, 1)]: BLACK_MAN,
        [sq(0, 1)]: BLACK_KING,
      },
      { sideToMove: SIDE_BLACK },
    );

    assert.equal(playPath(game, [sq(0, 1), sq(1, 0)]), true);
    assert.equal(game.pliesWithoutProgress, 1);

    assert.equal(playPath(game, [sq(7, 0), sq(5, 2)]), true);
    assert.equal(game.pliesWithoutProgress, 0);
  });

  await t.test('le temps écoulé termine la partie et reste annulable', () => {
    const game = DraughtsGame.initial();
    assert.equal(game.play(game.legalMoves()[0]), true);

    game.loseBy(SIDE_BLACK, REASON.TIMEOUT);
    assert.equal(game.outcome.status, STATUS.WHITE_WINS);
    assert.equal(game.outcome.reason, REASON.TIMEOUT);
    assert.equal(game.play(game.legalMoves()[0]), false);

    assert.equal(game.undo(), true);
    assert.equal(game.outcome.isOver, false);
    assert.equal(game.outcome.reason, REASON.NONE);
  });

  await t.test('un abandon désigne le perdant explicitement', () => {
    const game = DraughtsGame.initial();
    game.loseBy(SIDE_WHITE, REASON.RESIGNATION);
    assert.equal(game.outcome.status, STATUS.BLACK_WINS);
    assert.equal(game.outcome.reason, REASON.RESIGNATION);
  });
});

test('Intégrité des coups', async (t) => {
  await t.test('un coup illégal est refusé sans modifier la position', () => {
    const game = DraughtsGame.initial();
    const before = game.cells;
    const invented = { path: [sq(0, 1), sq(5, 5)] };
    assert.equal(game.play(invented), false);
    assert.deepEqual(game.cells, before);
    assert.equal(game.sideToMove, SIDE_WHITE);
  });

  await t.test("l'annulation restaure exactement l'état précédent", () => {
    const game = DraughtsGame.initial();
    const before = game.cells;
    const move = game.legalMoves()[0];
    assert.equal(game.play(move), true);
    assert.notDeepEqual(game.cells, before);
    assert.equal(game.undo(), true);
    assert.deepEqual(game.cells, before);
    assert.equal(game.sideToMove, SIDE_WHITE);
    assert.equal(game.lastMove, null);
  });

  await t.test('alternance des camps après chaque coup', () => {
    const game = DraughtsGame.initial();
    assert.equal(game.play(game.legalMoves()[0]), true);
    assert.equal(game.sideToMove, SIDE_BLACK);
  });

  await t.test('parties aléatoires complètes : aucune règle violée', () => {
    for (let seed = 0; seed < 40; seed++) {
      const game = DraughtsGame.initial();
      let plies = 0;
      while (game.status === STATUS.PLAYING && plies < 200) {
        const moves = game.legalMoves();
        assert.ok(moves.length > 0);
        const captures = moves.filter((m) => m.isCapture);
        if (captures.length > 0) {
          const max = Math.max(...captures.map((m) => m.captureCount));
          assert.ok(moves.every((m) => m.isCapture), 'prise obligatoire');
          assert.ok(
            moves.every((m) => m.captureCount === max),
            'rafle majoritaire',
          );
          for (const move of captures) {
            assert.equal(new Set(move.captured).size, move.captured.length);
          }
        }
        assert.equal(game.play(moves[(seed + plies) % moves.length]), true);
        plies++;
      }
      assert.ok(plies > 0);
    }
  });

  await t.test('un déplacement simple ne prend aucune pièce', () => {
    const game = DraughtsGame.initial();
    const before = game.pieceCount(SIDE_BLACK);
    assert.equal(game.play(game.legalMoves()[0]), true);
    assert.equal(game.pieceCount(SIDE_BLACK), before);
  });
});

test('Sérialisation', async (t) => {
  await t.test('toJSON puis fromJSON redonne une partie identique', () => {
    const game = DraughtsGame.initial();
    game.play(game.legalMoves()[0]);
    game.play(game.legalMoves()[0]);

    const restored = DraughtsGame.fromJSON(game.toJSON());
    assert.deepEqual(restored.cells, game.cells);
    assert.equal(restored.sideToMove, game.sideToMove);
    assert.equal(restored.pliesWithoutProgress, game.pliesWithoutProgress);
    assert.deepEqual(
      restored.legalMoves().map((m) => m.toJSON()),
      game.legalMoves().map((m) => m.toJSON()),
    );
  });

  await t.test('un résultat imposé survit à la sérialisation', () => {
    const game = DraughtsGame.initial();
    game.loseBy(SIDE_BLACK, REASON.TIMEOUT);
    const restored = DraughtsGame.fromJSON(JSON.parse(JSON.stringify(game.toJSON())));
    assert.equal(restored.status, STATUS.WHITE_WINS);
    assert.equal(restored.endReason, REASON.TIMEOUT);
    assert.equal(restored.play(restored.legalMoves()[0]), false);
  });
});

// Les constantes exportées sont le contrat avec le reste du serveur.
test('Constantes', () => {
  assert.equal(BOARD_SIZE, 10);
  assert.equal(CELL_COUNT, 100);
  assert.equal(KINGS_ONLY_DRAW_PLIES, 50);
  assert.equal(THREE_KINGS_VS_ONE_MOVES, 16);
});
