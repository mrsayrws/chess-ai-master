/*
 * Chess AI Master - Rules Core (v5)
 * ------------------------------------------------------------------
 * A complete, dependency-free chess rules implementation.
 *
 * Why it exists: the extension never trusts the board blindly and never
 * plays a move it cannot prove legal. Every engine suggestion is checked
 * here first, and if the engine ever fails to answer, a safe legal move is
 * produced locally so the AI can never freeze on an empty turn.
 *
 * Verified with perft against the standard test positions (see README).
 */
(function (root, factory) {
  var Chess = factory();
  root.CAI_Chess = Chess;
  if (typeof module !== 'undefined' && module.exports) module.exports = Chess;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  var FILES = 'abcdefgh';
  var PIECE_TYPES = 'pnbrqk';
  var PROMOTIONS = ['q', 'r', 'b', 'n'];

  var KNIGHT_DELTAS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  var KING_DELTAS = [[0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1]];
  var BISHOP_DIRS = [[1, 1], [1, -1], [-1, -1], [-1, 1]];
  var ROOK_DIRS = [[0, 1], [1, 0], [0, -1], [-1, 0]];
  var PAWN_ATTACKS = { w: [[-1, 1], [1, 1]], b: [[-1, -1], [1, -1]] };

  function fileOf(sq) { return sq & 7; }
  function rankOf(sq) { return sq >> 3; }
  function onBoard(f, r) { return f >= 0 && f < 8 && r >= 0 && r < 8; }
  function sqIndex(f, r) { return r * 8 + f; }
  function sqName(sq) { return FILES[fileOf(sq)] + (rankOf(sq) + 1); }
  function nameToSq(name) {
    if (typeof name !== 'string' || name.length < 2) return -1;
    var f = FILES.indexOf(name.charAt(0).toLowerCase());
    var r = parseInt(name.charAt(1), 10) - 1;
    if (f < 0 || r < 0 || r > 7) return -1;
    return sqIndex(f, r);
  }
  function colorOf(piece) { return piece ? piece.charAt(0) : null; }
  function typeOf(piece) { return piece ? piece.charAt(1) : null; }

  function emptyGrid() {
    var a = new Array(64);
    for (var i = 0; i < 64; i++) a[i] = null;
    return a;
  }

  /* ------------------------------------------------------------------ */
  /* Chess                                                              */
  /* ------------------------------------------------------------------ */

  function Chess(fen) {
    this.board = emptyGrid();
    this.turn = 'w';
    this.castling = { wK: false, wQ: false, bK: false, bQ: false };
    this.ep = null;
    this.halfmove = 0;
    this.fullmove = 1;
    this.history = [];
    this.positions = Object.create(null);
    this._undo = [];
    this.load(fen || START_FEN);
  }

  Chess.START_FEN = START_FEN;
  Chess.sqName = sqName;
  Chess.nameToSq = nameToSq;
  Chess.fileOf = fileOf;
  Chess.rankOf = rankOf;

  /* ---------------------------- FEN --------------------------------- */

  Chess.prototype.load = function (fen) {
    if (typeof fen !== 'string') throw new Error('FEN must be a string');
    var parts = fen.trim().split(/\s+/);
    if (parts.length < 2) throw new Error('Malformed FEN: ' + fen);
    var rows = parts[0].split('/');
    if (rows.length !== 8) throw new Error('Malformed FEN board: ' + fen);

    var board = emptyGrid();
    for (var r = 0; r < 8; r++) {
      var rank = 7 - r;
      var file = 0;
      for (var i = 0; i < rows[r].length; i++) {
        var ch = rows[r].charAt(i);
        if (ch >= '1' && ch <= '8') {
          file += parseInt(ch, 10);
        } else {
          var lower = ch.toLowerCase();
          if (PIECE_TYPES.indexOf(lower) < 0) throw new Error('Bad piece in FEN: ' + ch);
          if (file > 7) throw new Error('Too many squares in FEN rank');
          board[sqIndex(file, rank)] = (ch === lower ? 'b' : 'w') + lower;
          file++;
        }
      }
      if (file !== 8) throw new Error('Bad FEN rank length: ' + rows[r]);
    }

    this.board = board;
    this.turn = parts[1] === 'b' ? 'b' : 'w';

    var cas = parts[2] || '-';
    this.castling = {
      wK: cas.indexOf('K') >= 0,
      wQ: cas.indexOf('Q') >= 0,
      bK: cas.indexOf('k') >= 0,
      bQ: cas.indexOf('q') >= 0
    };

    this.ep = (parts[3] && parts[3] !== '-') ? nameToSq(parts[3]) : null;
    if (this.ep !== null && this.ep < 0) this.ep = null;
    this.halfmove = Math.max(0, parseInt(parts[4] || '0', 10) || 0);
    this.fullmove = Math.max(1, parseInt(parts[5] || '1', 10) || 1);
    this.history = [];
    this.positions = Object.create(null);
    this._undo = [];
    this._countPosition(1);
    return this;
  };

  Chess.prototype.fen = function () {
    var out = '';
    for (var rank = 7; rank >= 0; rank--) {
      var empty = 0;
      for (var file = 0; file < 8; file++) {
        var p = this.board[sqIndex(file, rank)];
        if (!p) { empty++; continue; }
        if (empty) { out += empty; empty = 0; }
        out += colorOf(p) === 'w' ? typeOf(p).toUpperCase() : typeOf(p);
      }
      if (empty) out += empty;
      if (rank > 0) out += '/';
    }
    var cas = '';
    if (this.castling.wK) cas += 'K';
    if (this.castling.wQ) cas += 'Q';
    if (this.castling.bK) cas += 'k';
    if (this.castling.bQ) cas += 'q';
    return out + ' ' + this.turn + ' ' + (cas || '-') + ' ' +
      (this.ep === null ? '-' : sqName(this.ep)) + ' ' + this.halfmove + ' ' + this.fullmove;
  };

  Chess.prototype.placement = function () { return this.fen().split(' ')[0]; };

  /* --------------------------- lookups ------------------------------ */

  Chess.prototype.get = function (sq) {
    var i = typeof sq === 'string' ? nameToSq(sq) : sq;
    if (i < 0 || i > 63) return null;
    return this.board[i];
  };

  Chess.prototype.kingSquare = function (color) {
    var target = (color || this.turn) + 'k';
    for (var i = 0; i < 64; i++) if (this.board[i] === target) return i;
    return -1;
  };

  /* --------------------------- attacks ------------------------------ */

  Chess.prototype._attacked = function (sq, byColor) {
    var b = this.board;
    var f = fileOf(sq), r = rankOf(sq);
    var i, nf, nr, p;

    // pawns
    var pawnDirs = PAWN_ATTACKS[byColor];
    for (i = 0; i < 2; i++) {
      nf = f + pawnDirs[i][0];
      nr = r - pawnDirs[i][1];
      if (onBoard(nf, nr) && b[sqIndex(nf, nr)] === byColor + 'p') return true;
    }

    // knights
    for (i = 0; i < 8; i++) {
      nf = f + KNIGHT_DELTAS[i][0];
      nr = r + KNIGHT_DELTAS[i][1];
      if (onBoard(nf, nr) && b[sqIndex(nf, nr)] === byColor + 'n') return true;
    }

    // king
    for (i = 0; i < 8; i++) {
      nf = f + KING_DELTAS[i][0];
      nr = r + KING_DELTAS[i][1];
      if (onBoard(nf, nr) && b[sqIndex(nf, nr)] === byColor + 'k') return true;
    }

    // sliders
    for (i = 0; i < 4; i++) {
      var df = BISHOP_DIRS[i][0], dr = BISHOP_DIRS[i][1];
      nf = f + df; nr = r + dr;
      while (onBoard(nf, nr)) {
        p = b[sqIndex(nf, nr)];
        if (p) {
          if (colorOf(p) === byColor && (typeOf(p) === 'b' || typeOf(p) === 'q')) return true;
          break;
        }
        nf += df; nr += dr;
      }
    }
    for (i = 0; i < 4; i++) {
      var rf = ROOK_DIRS[i][0], rr = ROOK_DIRS[i][1];
      nf = f + rf; nr = r + rr;
      while (onBoard(nf, nr)) {
        p = b[sqIndex(nf, nr)];
        if (p) {
          if (colorOf(p) === byColor && (typeOf(p) === 'r' || typeOf(p) === 'q')) return true;
          break;
        }
        nf += rf; nr += rr;
      }
    }
    return false;
  };

  Chess.prototype.inCheck = function (color) {
    var k = this.kingSquare(color || this.turn);
    if (k < 0) return false;
    return this._attacked(k, (color || this.turn) === 'w' ? 'b' : 'w');
  };

  /** Every square from which `byColor` attacks `sq`. */
  Chess.prototype.attackersOf = function (sq, byColor) {
    var i = typeof sq === 'string' ? nameToSq(sq) : sq;
    if (i < 0 || i > 63) return [];
    var b = this.board;
    var f = fileOf(i), r = rankOf(i);
    var out = [];
    var nf, nr, p, j;

    var pawnDirs = PAWN_ATTACKS[byColor];
    for (j = 0; j < 2; j++) {
      nf = f + pawnDirs[j][0];
      nr = r - pawnDirs[j][1];
      if (onBoard(nf, nr) && b[sqIndex(nf, nr)] === byColor + 'p') out.push(sqIndex(nf, nr));
    }
    for (j = 0; j < 8; j++) {
      nf = f + KNIGHT_DELTAS[j][0];
      nr = r + KNIGHT_DELTAS[j][1];
      if (onBoard(nf, nr) && b[sqIndex(nf, nr)] === byColor + 'n') out.push(sqIndex(nf, nr));
    }
    for (j = 0; j < 8; j++) {
      nf = f + KING_DELTAS[j][0];
      nr = r + KING_DELTAS[j][1];
      if (onBoard(nf, nr) && b[sqIndex(nf, nr)] === byColor + 'k') out.push(sqIndex(nf, nr));
    }
    for (j = 0; j < 4; j++) {
      var df = BISHOP_DIRS[j][0], dr = BISHOP_DIRS[j][1];
      nf = f + df; nr = r + dr;
      while (onBoard(nf, nr)) {
        p = b[sqIndex(nf, nr)];
        if (p) {
          if (colorOf(p) === byColor && (typeOf(p) === 'b' || typeOf(p) === 'q')) out.push(sqIndex(nf, nr));
          break;
        }
        nf += df; nr += dr;
      }
    }
    for (j = 0; j < 4; j++) {
      var rf = ROOK_DIRS[j][0], rr = ROOK_DIRS[j][1];
      nf = f + rf; nr = r + rr;
      while (onBoard(nf, nr)) {
        p = b[sqIndex(nf, nr)];
        if (p) {
          if (colorOf(p) === byColor && (typeOf(p) === 'r' || typeOf(p) === 'q')) out.push(sqIndex(nf, nr));
          break;
        }
        nf += rf; nr += rr;
      }
    }
    return out;
  };

  /** Pieces of `color` (default: side to move) that are attacked, worst first.
   *  `hanging` means attacked and not defended — the moves that actually lose
   *  material if they are left alone. */
  Chess.prototype.threatened = function (color) {
    var c = color || this.turn;
    var enemy = c === 'w' ? 'b' : 'w';
    var values = { p: 1, n: 3, b: 3, r: 5, q: 9 };
    var out = [];
    for (var i = 0; i < 64; i++) {
      var p = this.board[i];
      if (!p || colorOf(p) !== c) continue;
      var type = typeOf(p);
      if (type === 'k') continue;
      if (!this._attacked(i, enemy)) continue;
      var attackers = this.attackersOf(i, enemy);
      var defended = this._attacked(i, c);
      out.push({
        square: sqName(i),
        piece: type,
        value: values[type] || 0,
        hanging: !defended,
        attackers: attackers.map(sqName)
      });
    }
    out.sort(function (a, b) {
      return (b.hanging ? 1 : 0) - (a.hanging ? 1 : 0) || b.value - a.value;
    });
    return out;
  };

  /** Material balance in centipawns from White's point of view. */
  Chess.prototype.material = function () {
    var values = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
    var score = 0;
    for (var i = 0; i < 64; i++) {
      var p = this.board[i];
      if (!p) continue;
      var v = values[typeOf(p)] || 0;
      score += colorOf(p) === 'w' ? v : -v;
    }
    return score;
  };

  /* ------------------------ move generation ------------------------- */

  Chess.prototype._mk = function (from, to, promotion, epCapture) {
    var captured = this.board[to];
    return {
      from: from,
      to: to,
      piece: this.board[from],
      captured: captured || null,
      promotion: promotion || null,
      epCapture: !!epCapture,
      flags: (captured ? 'c' : '') + (promotion ? 'p' : '') + (epCapture ? 'e' : '')
    };
  };

  Chess.prototype._pseudo = function (color) {
    var moves = [];
    var b = this.board;
    var sq, f, r, p, t, i, nf, nr, to, target;

    for (sq = 0; sq < 64; sq++) {
      p = b[sq];
      if (!p || colorOf(p) !== color) continue;
      f = fileOf(sq);
      r = rankOf(sq);
      t = typeOf(p);

      if (t === 'p') {
        var dir = color === 'w' ? 1 : -1;
        var startRank = color === 'w' ? 1 : 6;
        var promoRank = color === 'w' ? 7 : 0;
        nr = r + dir;
        if (nr >= 0 && nr < 8) {
          var one = sqIndex(f, nr);
          if (!b[one]) {
            if (nr === promoRank) {
              for (i = 0; i < 4; i++) moves.push(this._mk(sq, one, PROMOTIONS[i]));
            } else {
              moves.push(this._mk(sq, one));
              if (r === startRank) {
                var two = sqIndex(f, r + dir * 2);
                if (!b[two]) moves.push(this._mk(sq, two));
              }
            }
          }
          var caps = PAWN_ATTACKS[color];
          for (i = 0; i < 2; i++) {
            var cf = f + caps[i][0], cr = r + caps[i][1];
            if (!onBoard(cf, cr)) continue;
            to = sqIndex(cf, cr);
            target = b[to];
            if (target && colorOf(target) !== color) {
              if (cr === promoRank) {
                for (var j = 0; j < 4; j++) moves.push(this._mk(sq, to, PROMOTIONS[j]));
              } else {
                moves.push(this._mk(sq, to));
              }
            } else if (!target && this.ep === to) {
              moves.push(this._mk(sq, to, null, true));
            }
          }
        }
      } else if (t === 'n' || t === 'k') {
        var deltas = t === 'n' ? KNIGHT_DELTAS : KING_DELTAS;
        for (i = 0; i < 8; i++) {
          nf = f + deltas[i][0];
          nr = r + deltas[i][1];
          if (!onBoard(nf, nr)) continue;
          to = sqIndex(nf, nr);
          target = b[to];
          if (target && colorOf(target) === color) continue;
          moves.push(this._mk(sq, to));
        }
      } else {
        var dirs;
        if (t === 'b') dirs = BISHOP_DIRS;
        else if (t === 'r') dirs = ROOK_DIRS;
        else dirs = BISHOP_DIRS.concat(ROOK_DIRS);
        for (i = 0; i < dirs.length; i++) {
          nf = f + dirs[i][0];
          nr = r + dirs[i][1];
          while (onBoard(nf, nr)) {
            to = sqIndex(nf, nr);
            target = b[to];
            if (!target) {
              moves.push(this._mk(sq, to));
            } else {
              if (colorOf(target) !== color) moves.push(this._mk(sq, to));
              break;
            }
            nf += dirs[i][0];
            nr += dirs[i][1];
          }
        }
      }
    }

    // castling
    var homeRank = color === 'w' ? 0 : 7;
    var kingSq = sqIndex(4, homeRank);
    if (b[kingSq] === color + 'k' && !this._attacked(kingSq, color === 'w' ? 'b' : 'w')) {
      var enemy = color === 'w' ? 'b' : 'w';
      var kRight = color === 'w' ? this.castling.wK : this.castling.bK;
      var qRight = color === 'w' ? this.castling.wQ : this.castling.bQ;
      if (kRight && b[sqIndex(7, homeRank)] === color + 'r' &&
          !b[sqIndex(5, homeRank)] && !b[sqIndex(6, homeRank)] &&
          !this._attacked(sqIndex(5, homeRank), enemy) &&
          !this._attacked(sqIndex(6, homeRank), enemy)) {
        var castleK = this._mk(kingSq, sqIndex(6, homeRank));
        castleK.flags += 'k';
        moves.push(castleK);
      }
      if (qRight && b[sqIndex(0, homeRank)] === color + 'r' &&
          !b[sqIndex(1, homeRank)] && !b[sqIndex(2, homeRank)] && !b[sqIndex(3, homeRank)] &&
          !this._attacked(sqIndex(3, homeRank), enemy) &&
          !this._attacked(sqIndex(2, homeRank), enemy)) {
        var castleQ = this._mk(kingSq, sqIndex(2, homeRank));
        castleQ.flags += 'q';
        moves.push(castleQ);
      }
    }

    return moves;
  };

  Chess.prototype._make = function (m) {
    var b = this.board;
    var from = m.from, to = m.to;
    var piece = b[from];
    var color = colorOf(piece);
    var type = typeOf(piece);

    var undo = {
      move: m,
      turn: this.turn,
      ep: this.ep,
      castling: {
        wK: this.castling.wK, wQ: this.castling.wQ,
        bK: this.castling.bK, bQ: this.castling.bQ
      },
      halfmove: this.halfmove,
      fullmove: this.fullmove,
      capturedSq: -1,
      capturedPiece: null,
      rook: null
    };

    if (m.epCapture) {
      var capSq = to + (color === 'w' ? -8 : 8);
      undo.capturedSq = capSq;
      undo.capturedPiece = b[capSq];
      b[capSq] = null;
    } else if (b[to]) {
      undo.capturedPiece = b[to];
      undo.capturedSq = to;
    }

    b[to] = m.promotion ? color + m.promotion : piece;
    b[from] = null;

    if (type === 'k' && Math.abs(to - from) === 2) {
      var rookFrom, rookTo;
      if (to > from) { rookFrom = from + 3; rookTo = from + 1; }
      else { rookFrom = from - 4; rookTo = from - 1; }
      if (b[rookFrom] && typeOf(b[rookFrom]) === 'r') {
        b[rookTo] = b[rookFrom];
        b[rookFrom] = null;
        undo.rook = { from: rookFrom, to: rookTo };
      }
    }

    if (type === 'k') {
      if (color === 'w') { this.castling.wK = false; this.castling.wQ = false; }
      else { this.castling.bK = false; this.castling.bQ = false; }
    }
    if (type === 'r') {
      if (from === 0) this.castling.wQ = false;
      if (from === 7) this.castling.wK = false;
      if (from === 56) this.castling.bQ = false;
      if (from === 63) this.castling.bK = false;
    }
    if (undo.capturedPiece === 'wr') {
      if (to === 0) this.castling.wQ = false;
      if (to === 7) this.castling.wK = false;
    }
    if (undo.capturedPiece === 'br') {
      if (to === 56) this.castling.bQ = false;
      if (to === 63) this.castling.bK = false;
    }

    this.ep = null;
    if (type === 'p' && Math.abs(to - from) === 16) this.ep = (from + to) >> 1;

    if (type === 'p' || undo.capturedPiece) this.halfmove = 0;
    else this.halfmove++;
    if (this.turn === 'b') this.fullmove++;
    this.turn = this.turn === 'w' ? 'b' : 'w';

    this._undo.push(undo);
    return undo;
  };

  Chess.prototype._unmake = function () {
    var u = this._undo.pop();
    if (!u) return null;
    var b = this.board;
    var m = u.move;

    b[m.from] = m.piece;
    b[m.to] = null;

    if (u.capturedSq >= 0) {
      b[u.capturedSq] = u.capturedPiece;
    }
    if (u.rook) {
      b[u.rook.from] = b[u.rook.to];
      b[u.rook.to] = null;
    }

    this.turn = u.turn;
    this.ep = u.ep;
    this.castling = u.castling;
    this.halfmove = u.halfmove;
    this.fullmove = u.fullmove;
    return u;
  };

  /**
   * Legal moves. Options: { square: 'e2' | 12, color: 'w', verbose: false }
   */
  Chess.prototype.moves = function (opts) {
    opts = opts || {};
    var color = opts.color || this.turn;
    var pseudo = this._pseudo(color);
    var legal = [];
    var checkColor = color === 'w' ? 'b' : 'w';
    var square = opts.square;
    var fromFilter = -1;
    if (square !== undefined && square !== null) {
      fromFilter = typeof square === 'string' ? nameToSq(square) : square;
    }

    for (var i = 0; i < pseudo.length; i++) {
      var m = pseudo[i];
      if (fromFilter >= 0 && m.from !== fromFilter) continue;
      this._make(m);
      var kingSafe = !this._attacked(this.kingSquare(color), checkColor);
      this._unmake();
      if (kingSafe) legal.push(m);
    }
    return legal;
  };

  /** Match SAN input ("Nf3", "exd5", "O-O", "e8=Q") against legal moves. */
  Chess.prototype._matchSan = function (input) {
    var normalize = function (s) {
      return String(s).replace(/e\.p\./gi, '').replace(/[+#!?=\s]/g, '').replace(/0/g, 'O');
    };
    var loose = function (s) {
      return s.replace(/^([KQRBN])[a-h]?[1-8]?(x?)/, '$1$2');
    };
    var want = normalize(input);
    if (!want) return null;
    var legal = this.moves();

    for (var i = 0; i < legal.length; i++) {
      if (normalize(this._sanFor(legal[i], legal)) === want) return legal[i];
    }
    var wantLoose = loose(want);
    for (var j = 0; j < legal.length; j++) {
      var san = normalize(this._sanFor(legal[j], legal));
      if (loose(san) === wantLoose) return legal[j];
    }
    return null;
  };

  Chess.prototype.isLegal = function (from, to, promotion) {
    var f = typeof from === 'string' ? nameToSq(from) : from;
    var t = typeof to === 'string' ? nameToSq(to) : to;
    var list = this.moves({ square: f });
    for (var i = 0; i < list.length; i++) {
      if (list[i].to !== t) continue;
      if (list[i].promotion) {
        if (!promotion) return true;
        if (list[i].promotion === promotion) return true;
        continue;
      }
      if (!promotion) return true;
    }
    return false;
  };

  /* ---------------------------- SAN --------------------------------- */

  Chess.prototype._sanFor = function (m, legal) {
    if ((m.flags || '').indexOf('k') >= 0 && typeOf(m.piece) === 'k') return 'O-O';
    if ((m.flags || '').indexOf('q') >= 0 && typeOf(m.piece) === 'k') return 'O-O-O';

    var pieceType = typeOf(m.piece);
    var dest = sqName(m.to);
    var san = '';

    if (pieceType === 'p') {
      if (m.captured || m.epCapture) san += FILES.charAt(fileOf(m.from)) + 'x';
      san += dest;
      if (m.promotion) san += '=' + m.promotion.toUpperCase();
      return san;
    }

    san += pieceType.toUpperCase();

    var rivals = [];
    for (var i = 0; i < legal.length; i++) {
      var o = legal[i];
      if (o.to !== m.to) continue;
      if (typeOf(o.piece) !== pieceType) continue;
      if (o.from === m.from) continue;
      rivals.push(o);
    }
    if (rivals.length) {
      var sameFile = false, sameRank = false;
      for (var j = 0; j < rivals.length; j++) {
        if (fileOf(rivals[j].from) === fileOf(m.from)) sameFile = true;
        if (rankOf(rivals[j].from) === rankOf(m.from)) sameRank = true;
      }
      if (!sameFile) san += FILES.charAt(fileOf(m.from));
      else if (!sameRank) san += String(rankOf(m.from) + 1);
      else san += sqName(m.from);
    }

    if (m.captured || m.epCapture) san += 'x';
    san += dest;
    return san;
  };

  Chess.prototype._applyMove = function (m) {
    var legal = this.moves();
    var chosen = null;
    for (var i = 0; i < legal.length; i++) {
      if (legal[i].from === m.from && legal[i].to === m.to &&
          (legal[i].promotion || null) === (m.promotion || null)) {
        chosen = legal[i];
        break;
      }
    }
    if (!chosen) return null;

    var san = this._sanFor(chosen, legal);
    this._make(chosen);

    var suffix = '';
    if (this.inCheck()) {
      suffix = this.moves().length === 0 ? '#' : '+';
    }
    chosen.san = san + suffix;
    chosen.uci = sqName(chosen.from) + sqName(chosen.to) + (chosen.promotion || '');
    this.history.push(chosen);
    this._countPosition(1);
    return chosen;
  };

  /**
   * Play a move. Accepts { from, to, promotion } or a UCI string.
   * Returns the played move object (with .san and .uci) or null if illegal.
   */
  Chess.prototype.move = function (input) {
    if (!input) return null;
    var from, to, promotion;
    if (typeof input === 'string') {
      var raw = input.trim();
      var u = raw.toLowerCase();
      if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(u)) {
        from = nameToSq(u.slice(0, 2));
        to = nameToSq(u.slice(2, 4));
        promotion = u.length === 5 ? u.charAt(4) : null;
      } else {
        var sanMove = this._matchSan(raw);
        if (!sanMove) return null;
        from = sanMove.from;
        to = sanMove.to;
        promotion = sanMove.promotion || null;
      }
    } else {
      from = typeof input.from === 'string' ? nameToSq(input.from) : input.from;
      to = typeof input.to === 'string' ? nameToSq(input.to) : input.to;
      promotion = input.promotion ? String(input.promotion).toLowerCase().charAt(0) : null;
      if (promotion && PROMOTIONS.indexOf(promotion) < 0) promotion = 'q';
    }
    if (from < 0 || to < 0) return null;

    var legal = this.moves({ square: from });
    var target = null;
    for (var i = 0; i < legal.length; i++) {
      var m = legal[i];
      if (m.to !== to) continue;
      if (m.promotion) {
        if (!promotion || m.promotion === promotion) { target = m; break; }
        continue;
      }
      if (!promotion) { target = m; break; }
    }
    if (!target) return null;

    return this._applyMove({ from: from, to: to, promotion: target.promotion || null });
  };

  /** Play the first matching legal move from a list of UCI candidates. */
  Chess.prototype.moveAny = function (candidates) {
    for (var i = 0; i < candidates.length; i++) {
      var played = this.move(candidates[i]);
      if (played) return played;
    }
    return null;
  };

  Chess.prototype.undo = function () {
    if (!this.history.length) return null;
    var m = this.history.pop();
    this._countPosition(-1);
    this._unmake();
    return m;
  };

  /* ------------------------- game status ---------------------------- */

  Chess.prototype._countPosition = function (delta) {
    if (!this.positions) this.positions = Object.create(null);
    var key = this._repetitionKey();
    this.positions[key] = (this.positions[key] || 0) + delta;
    if (this.positions[key] <= 0) delete this.positions[key];
  };

  Chess.prototype._repetitionKey = function () {
    var cas = (this.castling.wK ? 'K' : '') + (this.castling.wQ ? 'Q' : '') +
      (this.castling.bK ? 'k' : '') + (this.castling.bQ ? 'q' : '');
    // en-passant only matters when a capture is actually available
    var ep = '';
    if (this.ep !== null) {
      var enemy = this.turn === 'w' ? 'b' : 'w';
      var f = fileOf(this.ep);
      var rank = rankOf(this.ep) + (this.turn === 'w' ? -1 : 1);
      for (var df = -1; df <= 1; df += 2) {
        var nf = f + df;
        if (!onBoard(nf, rank)) continue;
        if (this.board[sqIndex(nf, rank)] === enemy + 'p') { ep = sqName(this.ep); break; }
      }
    }
    return this.fen().split(' ')[0] + '|' + this.turn + '|' + (cas || '-') + '|' + (ep || '-');
  };

  Chess.prototype.isCheckmate = function () {
    return this.inCheck() && this.moves().length === 0;
  };

  Chess.prototype.isStalemate = function () {
    return !this.inCheck() && this.moves().length === 0;
  };

  Chess.prototype.isInsufficientMaterial = function () {
    var counts = { w: {}, b: {} };
    var bishops = [];
    for (var i = 0; i < 64; i++) {
      var p = this.board[i];
      if (!p) continue;
      var c = colorOf(p), t = typeOf(p);
      counts[c][t] = (counts[c][t] || 0) + 1;
      if (t === 'b') bishops.push({ color: c, light: ((fileOf(i) + rankOf(i)) % 2) === 0 });
    }
    var strong = function (c) {
      return (counts[c].p || 0) + (counts[c].r || 0) + (counts[c].q || 0) + (counts[c].n || 0);
    };
    if (strong('w') || strong('b')) return false;
    var wB = counts.w.b || 0, bB = counts.b.b || 0;
    if (wB === 0 && bB === 0) return true;                 // K vs K
    if (wB === 1 && bB === 0) return true;                 // K+B vs K
    if (bB === 1 && wB === 0) return true;                 // K vs K+B
    if (wB === 1 && bB === 1) {                            // K+B vs K+B
      for (var a = 0; a < bishops.length; a++) {
        for (var b2 = a + 1; b2 < bishops.length; b2++) {
          if (bishops[a].color !== bishops[b2].color && bishops[a].light !== bishops[b2].light) return false;
        }
      }
      return true;
    }
    return false;
  };

  Chess.prototype.isThreefold = function () {
    return (this.positions[this._repetitionKey()] || 0) >= 3;
  };

  Chess.prototype.isFiftyMove = function () { return this.halfmove >= 100; };

  Chess.prototype.status = function () {
    var moves = this.moves();
    var inCheck = this.inCheck();
    if (!moves.length) {
      if (inCheck) {
        return { over: true, result: this.turn === 'w' ? '0-1' : '1-0', checkmate: true, inCheck: true, winner: this.turn === 'w' ? 'b' : 'w' };
      }
      return { over: true, result: '1/2-1/2', stalemate: true, draw: true, inCheck: false, reason: 'stalemate' };
    }
    if (this.isInsufficientMaterial()) {
      return { over: true, result: '1/2-1/2', draw: true, inCheck: inCheck, reason: 'insufficient material' };
    }
    if (this.isThreefold()) {
      return { over: true, result: '1/2-1/2', draw: true, inCheck: inCheck, reason: 'threefold repetition' };
    }
    if (this.isFiftyMove()) {
      return { over: true, result: '1/2-1/2', draw: true, inCheck: inCheck, reason: 'fifty-move rule' };
    }
    return { over: false, inCheck: inCheck, legalMoves: moves.length };
  };

  /* --------------------------- helpers ------------------------------ */

  Chess.prototype.legalUci = function () {
    var out = [];
    var list = this.moves();
    for (var i = 0; i < list.length; i++) {
      out.push(sqName(list[i].from) + sqName(list[i].to) + (list[i].promotion || ''));
    }
    return out;
  };

  Chess.prototype.clone = function () {
    var c = new Chess(this.fen());
    c.history = this.history.slice();
    c.positions = Object.create(null);
    for (var k in this.positions) c.positions[k] = this.positions[k];
    return c;
  };

  /**
   * Best-move fallback used only if the engine dies or times out.
   * Deterministic, fast and always legal: prefer mate, then captures,
   * then checks, then central development.
   */
  Chess.prototype.safeMove = function () {
    var legal = this.moves();
    if (!legal.length) return null;
    var self = this;
    var center = [27, 28, 35, 36];
    var scored = [];
    for (var i = 0; i < legal.length; i++) {
      var m = legal[i];
      var score = 0;
      var val = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
      if (m.captured) score += val[typeOf(m.captured)] * 10 - val[typeOf(m.piece)];
      if (m.epCapture) score += 900;
      if (m.promotion) score += val[m.promotion] * 9;
      this._make(m);
      var mate = this.moves().length === 0 && this.inCheck();
      var givesCheck = this.inCheck();
      this._unmake();
      if (mate) score += 100000;
      if (givesCheck) score += 60;
      if (center.indexOf(m.to) >= 0) score += 20;
      if (typeOf(m.piece) === 'p' && (rankOf(m.to) === 3 || rankOf(m.to) === 4)) score += 12;
      // avoid moving into an immediate recapture for free
      scored.push({ move: m, score: score });
    }
    scored.sort(function (a, b) { return b.score - a.score; });
    return self._applyMove({
      from: scored[0].move.from,
      to: scored[0].move.to,
      promotion: scored[0].move.promotion
    });
  };

  /** Convert a UCI PV into SAN, for display. */
  Chess.pvToSan = function (fen, pv, limit) {
    var out = [];
    if (!pv || !pv.length) return out;
    var c;
    try { c = new Chess(fen); } catch (e) { return out; }
    var max = limit || pv.length;
    for (var i = 0; i < pv.length && i < max; i++) {
      var played = c.move(pv[i]);
      if (!played) break;
      out.push(played.san);
    }
    return out;
  };

  Chess.prototype.perft = function (depth) {
    if (depth <= 0) return 1;
    var moves = this.moves();
    if (depth === 1) return moves.length;
    var nodes = 0;
    for (var i = 0; i < moves.length; i++) {
      this._make(moves[i]);
      nodes += this.perft(depth - 1);
      this._unmake();
    }
    return nodes;
  };

  return Chess;
});
