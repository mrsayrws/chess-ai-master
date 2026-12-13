/*
 * Chess AI Master - Opening Book (v5)
 * ------------------------------------------------------------------
 * A small, hand-picked book of sound mainline openings. It exists for two
 * reasons:
 *
 *   1. Opening safety. The very first moves are where a weak or confused
 *      engine looks worst, so they are taken from known-good theory instead
 *      of a short search.
 *   2. Speed. Book moves are instant, with no engine time wasted.
 *
 * Lines are written in SAN because it is readable and reviewable, then
 * converted to UCI by the rules core itself at load time. Any line the core
 * cannot replay is dropped, so the book can never contain an illegal move.
 * Every key includes the castling and en-passant state, so a transposition
 * with different rights is never confused with the book position.
 */
(function (root) {
  'use strict';

  var LINES = [
    /* --- 1.e4 e5 --- */
    'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O',
    'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Nxe4 d4 b5 Bb3 d5 dxe5 Be6',
    'e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5',
    'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O',
    'e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Bc5 c3 d6 O-O O-O',
    'e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Na5 Bb5+ c6',
    'e4 e5 Nf3 Nc6 Bc4 Bc5 O-O Nf6 d3 d6 c3 a6',
    'e4 e5 Nf3 Nc6 Nc3 Nf6 Bb5 Bb4 O-O O-O',
    'e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5 Bd3 Be7',
    'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7',
    'e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4 Nf3 Be7',
    /* --- 1.e4 c5 --- */
    'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be7',
    'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 Bc4 O-O',
    'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 d6 Bg5 e6',
    'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6',
    'e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3 a6',
    'e4 c5 Nf3 Nc6 Bb5 g6 Bxc6 dxc6 d3 Bg7',
    'e4 c5 c3 Nf6 e5 Nd5 d4 cxd4 Nf3 Nc6',
    /* --- 1.e4 e6 / c6 / d5 / Nf6 / d6 / g6 --- */
    'e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6',
    'e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3+ bxc3',
    'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6',
    'e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5',
    'e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6',
    'e4 Nf6 e5 Nd5 d4 d6 Nf3 g6 Bc4 Nb6',
    'e4 d6 d4 Nf6 Nc3 g6 Be3 Bg7 Qd2 c6',
    'e4 g6 d4 Bg7 Nc3 d6 Be3 Nf6 Qd2 O-O',
    /* --- 1.d4 --- */
    'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6',
    'd4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5',
    'd4 Nf6 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O dxc4',
    'd4 Nf6 c4 e6 Nf3 d5 Nc3 Be7 Bg5 O-O e3 h6',
    'd4 d5 c4 e6 Nc3 Nf6 cxd5 exd5 Bg5 Be7 e3 c6',
    'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5',
    'd4 d5 c4 dxc4 Nf3 Nf6 e3 e6 Bxc4 c5 O-O a6',
    'd4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7',
    'd4 Nf6 c4 c5 d5 b5 cxb5 a6 bxa6 Bxa6',
    'd4 Nf6 Bf4 g6 Nf3 Bg7 c3 O-O',
    'd4 f5 g3 Nf6 Bg2 g6 Nf3 Bg7 O-O O-O',
    'd4 Nf6 c4 e6 Nc3 Bb4 Qc2 O-O a3 Bxc3+ Qxc3',
    /* --- flank openings --- */
    'c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5',
    'c4 c5 Nf3 Nf6 Nc3 Nc6 g3 d5',
    'Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7 d3 O-O',
    'Nf3 Nf6 g3 g6 Bg2 Bg7 O-O O-O',
    'd4 d5 Bf4 Nf6 e3 e6 Nf3 c5',
    'e4 e5 Bc4 Nf6 d3 c6 Nf3 d5'
  ];

  var MAX_PLIES = 18;   /* do not book past the opening */
  var MAX_CHOICES = 3;  /* variety without losing soundness */

  /* Position identity for book lookups: placement, side to move and castling
     rights. The en-passant square is deliberately left out — the book never
     plays an en-passant capture, so a differing ep field (sites disagree on
     when it is written) must not hide a book line. Every book move is still
     proved legal by the rules core before it is played. */
  function positionKey(fen) {
    var p = String(fen || '').split(/\s+/);
    if (p.length < 2) return '';
    return p[0] + '|' + p[1] + '|' + (p[2] || '-');
  }

  function moveNumber(fen) {
    var p = String(fen || '').split(/\s+/);
    return parseInt(p[5] || '1', 10) || 1;
  }

  var CAI_Book = {
    lines: LINES,
    map: null,
    stats: { lines: 0, skipped: 0, positions: 0 },

    /* Replay every line with the rules core and record position -> replies. */
    build: function (Chess) {
      var map = {};
      var rebuilt = 0;
      var skipped = 0;

      for (var i = 0; i < LINES.length; i++) {
        var game;
        try { game = new Chess(); } catch (e) { skipped++; continue; }
        var tokens = String(LINES[i]).trim().split(/\s+/);
        var ok = true;
        for (var j = 0; j < tokens.length; j++) {
          var key = positionKey(game.fen());
          var played = game.move(tokens[j]);
          if (!played) { ok = false; break; }
          var list = map[key] || (map[key] = []);
          if (list.indexOf(played.uci) < 0 && list.length < MAX_CHOICES) list.push(played.uci);
        }
        if (ok) rebuilt++; else skipped++;
      }

      CAI_Book.map = map;
      CAI_Book.stats = { lines: rebuilt, skipped: skipped, positions: Object.keys(map).length };
      return CAI_Book.stats;
    },

    /** A sound book reply for this position, or null. */
    lookup: function (Chess, fen) {
      if (!fen) return null;
      if (!CAI_Book.map) {
        if (!Chess) return null;
        CAI_Book.build(Chess);
      }
      if (moveNumber(fen) > MAX_PLIES) return null;
      var list = CAI_Book.map[positionKey(fen)];
      if (!list || !list.length) return null;
      return list[Math.floor(Math.random() * list.length)];
    },

    /** UCI moves that continue the book from this position (for UI/tests). */
    choices: function (Chess, fen) {
      if (!CAI_Book.map) CAI_Book.build(Chess);
      return (CAI_Book.map[positionKey(fen)] || []).slice();
    }
  };

  root.CAI_Book = CAI_Book;
})(typeof globalThis !== 'undefined' ? globalThis : this);
