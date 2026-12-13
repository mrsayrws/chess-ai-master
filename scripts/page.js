/*
 * Chess AI Master - Page Bridge (v5, runs in the page's MAIN world)
 * ------------------------------------------------------------------
 * Responsibilities:
 *   - read the authoritative position (FEN, legal moves, clocks, result)
 *     from chess.com's own board API when it is available;
 *   - push state changes to the content script as fast as they happen;
 *   - play a move, verifying afterwards that the board really changed,
 *     with three independent injection strategies.
 *
 * It never throws into the page: every entry point is wrapped.
 */
(function () {
  'use strict';
  if (window.__chessAiBridgeV5) return;
  window.__chessAiBridgeV5 = true;

  var FILES = 'abcdefgh';

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  function post(type, data) {
    var msg = { source: 'chess-ai-page', target: 'chess-ai-content', type: type, v: 5 };
    if (data) {
      for (var k in data) {
        if (Object.prototype.hasOwnProperty.call(data, k)) msg[k] = data[k];
      }
    }
    try { window.postMessage(msg, '*'); } catch (e) {}
  }

  /* ------------------------- board discovery ------------------------ */

  function boardElements() {
    var list = [];
    var sel = ['wc-chess-board', 'chess-board', '#board-single', '#board', '.board'];
    for (var i = 0; i < sel.length; i++) {
      var found = document.querySelectorAll(sel[i]);
      for (var j = 0; j < found.length; j++) {
        if (list.indexOf(found[j]) < 0) list.push(found[j]);
      }
    }
    return list;
  }

  function boardScore(b) {
    var g = gameOf(b);
    if (!g) return -1;
    var area = 0;
    var r = safe(function () { return b.getBoundingClientRect(); }, null);
    if (r && r.width > 0 && r.height > 0) area = r.width * r.height;
    var legal = 0;
    try { legal = (g.getLegalMoves && g.getLegalMoves() || []).length; } catch (e) {}
    var fen = '';
    try { fen = (g.getFEN && g.getFEN()) || ''; } catch (e) {}
    return (fen ? 1e9 : 0) + (legal ? 1e6 : 0) + area;
  }

  function getBoard() {
    var list = boardElements();
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < list.length; i++) {
      var s = boardScore(list[i]);
      if (s > bestScore) { bestScore = s; best = list[i]; }
    }
    return best || list[0] || null;
  }

  function gameOf(board) {
    if (!board) return null;
    return safe(function () { return board.game; }, null) ||
      safe(function () { return board._game; }, null) ||
      safe(function () { return board.chessboard && board.chessboard.game; }, null) ||
      null;
  }

  function getGame() {
    var board = getBoard();
    var g = gameOf(board);
    if (g) return g;
    return safe(function () { return window.chesscom && window.chesscom.game; }, null) ||
      safe(function () { return window.game; }, null) ||
      null;
  }

  /* Analysis boards apply a move locally; a live/daily game must also send it
     to chess.com's server. On those boards the API "succeeds" locally without
     ever reaching the opponent, so they have to be driven through the site's
     own input pipeline (real pointer events) instead. */
  function isServerGame() {
    var href = location.href || '';
    if (/\/analysis|\/practice|\/library|\/explorer|\/articles|\/puzzles/.test(href)) return false;
    if (/\/play\//.test(href) || /\/game\/live/.test(href) || /\/game\/daily/.test(href)) return true;
    return !!document.querySelector('.clock-white, .clock-black, .clock-time-monotonic');
  }

  function isFlipped() {
    var b = getBoard();
    if (!b) return false;
    if (b.classList && b.classList.contains('flipped')) return true;
    var o = safe(function () { return b.game && b.game.getOrientation && b.game.getOrientation(); }, null);
    if (o === 'black' || o === 'b' || o === 2) return true;
    o = safe(function () { return b.getOrientation && b.getOrientation(); }, null);
    return o === 'black' || o === 'b' || o === 2;
  }

  function getOrientation() {
    return isFlipped() ? 'b' : 'w';
  }

  /* --------------------------- state -------------------------------- */

  function getFEN() {
    var g = getGame();
    if (g) {
      var fen = safe(function () { return typeof g.getFEN === 'function' ? g.getFEN() : null; }, null);
      if (fen && typeof fen === 'string' && fen.split(' ').length >= 2) return fen.trim();
      fen = safe(function () { return typeof g.fen === 'function' ? g.fen() : null; }, null);
      if (fen && typeof fen === 'string' && fen.split(' ').length >= 2) return fen.trim();
    }
    var b = getBoard();
    if (b) {
      var bf = safe(function () { return typeof b.getFEN === 'function' ? b.getFEN() : null; }, null);
      if (bf && typeof bf === 'string') return bf.trim();
    }
    return null;
  }

  /* chess.com speaks several dialects for colour: 'w'/'b', 'white'/'black'
     and the internal numeric codes 1 (white) / 2 (black). Normalise them all,
     otherwise a live/bot board reports no playing colour and auto-play has to
     guess from the board orientation (wrong whenever the board is flipped). */
  function normColor(v) {
    if (v === 1) return 'w';
    if (v === 2) return 'b';
    if (typeof v === 'string') {
      var s = v.toLowerCase();
      if (s === 'w' || s === 'white' || s === '1') return 'w';
      if (s === 'b' || s === 'black' || s === '2') return 'b';
    }
    if (v && typeof v === 'object') {
      if (typeof v.color !== 'undefined') return normColor(v.color);
      if (typeof v.value !== 'undefined') return normColor(v.value);
    }
    return null;
  }

  function normalizeSquare(v) {
    if (typeof v === 'string') return v.slice(0, 2).toLowerCase();
    if (typeof v === 'number') {
      // chess.com sometimes uses 0..63 (a8 = 0)
      var f = v % 8, r = 7 - Math.floor(v / 8);
      if (f < 0 || f > 7 || r < 0 || r > 7) return '';
      return FILES.charAt(f) + (r + 1);
    }
    if (v && typeof v === 'object') {
      if (typeof v.file === 'number' && typeof v.rank === 'number') {
        return FILES.charAt(v.file) + (v.rank + 1);
      }
    }
    return '';
  }

  function normalizeLegalMove(m) {
    if (!m) return null;
    if (typeof m === 'string') {
      var u = m.trim().toLowerCase();
      if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(u)) {
        return { from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length === 5 ? u.charAt(4) : null };
      }
      return null;
    }
    var from = normalizeSquare(m.from || m.start || m.source || m.fromSquare);
    var to = normalizeSquare(m.to || m.end || m.target || m.toSquare);
    if (!from || !to) return null;
    var promo = m.promotion || m.promote || null;
    if (promo && typeof promo === 'string') promo = promo.toLowerCase().charAt(0);
    else promo = null;
    return { from: from, to: to, promotion: promo };
  }

  function getLegalMoves() {
    var g = getGame();
    if (!g) return null;
    var raw = safe(function () { return typeof g.getLegalMoves === 'function' ? g.getLegalMoves() : null; }, null);
    if (!raw || !raw.length) return null;
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var m = normalizeLegalMove(raw[i]);
      if (m) out.push(m);
    }
    return out.length ? out : null;
  }

  function getPlayingAs() {
    var g = getGame();
    if (g) {
      var c = safe(function () { return g.getPlayingAs && g.getPlayingAs(); }, null);
      var n = normColor(c);
      if (n) return n;
      c = safe(function () { return g.getPlayerColor && g.getPlayerColor(); }, null);
      n = normColor(c);
      if (n) return n;
    }
    /* Last resort: the board's own "player is" widget, which is the exact
       element chess.com highlights for the side you control. */
    var me = document.querySelector('[data-player-color], .board-player-you [data-color], .player-you [data-color]');
    if (me) {
      var d = me.getAttribute('data-player-color') || me.getAttribute('data-color');
      var dn = normColor(d);
      if (dn) return dn;
      if (me.classList.contains('white') || me.classList.contains('w')) return 'w';
      if (me.classList.contains('black') || me.classList.contains('b')) return 'b';
    }
    return null;
  }

  function getResult() {
    var g = getGame();
    if (!g) return null;
    var over = safe(function () { return g.isGameOver && g.isGameOver(); }, false);
    var res = safe(function () { return g.getResult && g.getResult(); }, null);
    if (over) {
      var txt = '';
      if (typeof res === 'string') txt = res;
      else if (res && typeof res === 'object') txt = res.result || res.reason || '';
      return { over: true, result: txt || null };
    }
    if (res && typeof res === 'object' && res.result) return { over: true, result: res.result };
    // DOM fallback
    var modal = document.querySelector('.game-over-modal, .modal-game-over, [class*="game-over-modal"], .result-modal');
    if (modal && modal.offsetParent !== null) return { over: true, result: null };
    return { over: false, result: null };
  }

  function parseClockText(text) {
    if (!text) return null;
    var t = String(text).trim().replace(/\s+/g, '');
    var m = t.match(/^(\d+):(\d{1,2})(?:\.(\d+))?$/);
    if (!m) {
      var secs = parseFloat(t);
      return isNaN(secs) ? null : Math.round(secs * 1000);
    }
    var ms = (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) * 1000;
    if (m[3]) ms += Math.round(parseFloat('0.' + m[3]) * 1000);
    return ms;
  }

  function clockOf(color) {
    var selectors = [
      '.clock-' + (color === 'w' ? 'white' : 'black') + ' .clock-time-monotonic',
      '.clock-' + (color === 'w' ? 'white' : 'black') + ' .clock-time',
      '.clock-' + (color === 'w' ? 'white' : 'black'),
      '[data-color="' + color + '"] .clock-time',
      '.clock-' + (color === 'w' ? 'white' : 'black') + ' .clock-time-monotonic'
    ];
    for (var i = 0; i < selectors.length; i++) {
      var el = document.querySelector(selectors[i]);
      if (el && el.textContent) {
        var ms = parseClockText(el.textContent);
        if (ms !== null) return ms;
      }
    }
    return null;
  }

  function getClocks() {
    var w = clockOf('w');
    var b = clockOf('b');
    if (w === null && b === null) return null;
    var turn = null;
    var fen = getFEN();
    if (fen) turn = fen.split(' ')[1];
    var active = document.querySelector('.clock-player-turn, .clock-active, .clock-running');
    var activeColor = null;
    if (active) {
      if (active.classList.contains('clock-white')) activeColor = 'w';
      else if (active.classList.contains('clock-black')) activeColor = 'b';
    }
    return { w: w, b: b, active: activeColor || turn };
  }

  function getState() {
    var board = getBoard();
    var fen = getFEN();
    var legal = getLegalMoves();
    var playingAs = getPlayingAs();
    var orientation = getOrientation();
    var result = getResult();
    var turn = fen ? fen.split(' ')[1] : null;

    return {
      at: Date.now(),
      board: !!board,
      boardApi: !!getGame(),
      fen: fen,
      turn: turn,
      color: playingAs || orientation,
      playingAs: playingAs,
      orientation: orientation,
      isPlayerTurn: !!(fen && (playingAs || orientation) === turn),
      legal: legal,
      over: !!(result && result.over),
      result: result ? result.result : null,
      clocks: getClocks(),
      href: location.href
    };
  }

  /* ----------------------- move injection --------------------------- */

  function parseUci(uci) {
    if (typeof uci !== 'string') return null;
    var u = uci.trim().toLowerCase();
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(u)) return null;
    return {
      from: u.slice(0, 2),
      to: u.slice(2, 4),
      promotion: u.length === 5 ? u.charAt(4) : null
    };
  }

  function findLegalObject(uci) {
    var legal = getLegalMoves();
    var p = parseUci(uci);
    if (!legal || !p) return null;
    for (var i = 0; i < legal.length; i++) {
      var m = legal[i];
      if (m.from !== p.from || m.to !== p.to) continue;
      if (p.promotion) {
        if (m.promotion === p.promotion) return m;
      } else if (!m.promotion) {
        return m;
      }
    }
    return null;
  }

  function boardRect() {
    var b = getBoard();
    if (!b) return null;
    var r = b.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return r;
  }

  function squarePoint(sq) {
    var rect = boardRect();
    if (!rect) return null;
    var f = FILES.indexOf(sq.charAt(0));
    var r = parseInt(sq.charAt(1), 10) - 1;
    if (f < 0 || r < 0 || r > 7) return null;
    var flipped = isFlipped();
    var col = flipped ? 7 - f : f;
    var row = flipped ? r : 7 - r;
    return {
      x: rect.left + (col + 0.5) * rect.width / 8,
      y: rect.top + (row + 0.5) * rect.height / 8
    };
  }

  function fire(el, type, x, y, buttons) {
    if (!el) return;
    var opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons: buttons === undefined ? 0 : buttons,
      view: window
    };
    var ev;
    try {
      if (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') {
        opts.pointerId = 1;
        opts.pointerType = 'mouse';
        opts.isPrimary = true;
        ev = new PointerEvent(type, opts);
      } else {
        ev = new MouseEvent(type, opts);
      }
      el.dispatchEvent(ev);
    } catch (e) {}
  }

  function elementAt(x, y) {
    var b = getBoard();
    /* Our own panel / eval bar / toasts can sit above the squares. Prefer any
       element from the hit-stack that really belongs to the board, so the
       synthetic click still reaches chess.com's handler. */
    var stack = safe(function () { return document.elementsFromPoint(x, y); }, []) || [];
    for (var i = 0; i < stack.length; i++) {
      if (b && stack[i] !== b && b.contains(stack[i])) return stack[i];
    }
    var el = safe(function () { return document.elementFromPoint(x, y); }, null);
    if (!el) return b;
    if (b && !b.contains(el)) return b;
    return el;
  }

  function pieceElementAt(sq) {
    var b = getBoard();
    if (!b) return null;
    var idx = FILES.indexOf(sq.charAt(0));
    if (idx < 0) return null;
    var cls = 'square-' + (idx + 1) + sq.charAt(1);
    return safe(function () { return b.querySelector('.piece.' + cls); }, null) ||
      safe(function () { return b.querySelector('.' + cls); }, null);
  }

  function domClick(sq) {
    var p = squarePoint(sq);
    /* chess.com positions every piece as an absolutely placed `.piece
       .square-<file><rank>` node, which is a much steadier target than a
       coordinate lookup (it survives board padding, zoom and our own
       overlays). Only empty target squares need the coordinate fallback. */
    var direct = pieceElementAt(sq);
    if (direct) {
      var dr = direct.getBoundingClientRect();
      var dx = dr.left + dr.width / 2;
      var dy = dr.top + dr.height / 2;
      fire(direct, 'pointerover', dx, dy, 0);
      fire(direct, 'mouseover', dx, dy, 0);
      fire(direct, 'pointerdown', dx, dy, 1);
      fire(direct, 'mousedown', dx, dy, 1);
      fire(direct, 'pointerup', dx, dy, 0);
      fire(direct, 'mouseup', dx, dy, 0);
      fire(direct, 'click', dx, dy, 0);
      return true;
    }
    if (!p) return false;
    var el = elementAt(p.x, p.y);
    fire(el, 'pointerover', p.x, p.y, 0);
    fire(el, 'mouseover', p.x, p.y, 0);
    fire(el, 'pointerdown', p.x, p.y, 1);
    fire(el, 'mousedown', p.x, p.y, 1);
    fire(el, 'pointerup', p.x, p.y, 0);
    fire(el, 'mouseup', p.x, p.y, 0);
    fire(el, 'click', p.x, p.y, 0);
    return true;
  }

  function domDrag(from, to) {
    var a = squarePoint(from);
    var b = squarePoint(to);
    if (!a || !b) return false;
    var el = elementAt(a.x, a.y);
    fire(el, 'pointerover', a.x, a.y, 0);
    fire(el, 'mouseover', a.x, a.y, 0);
    fire(el, 'pointerdown', a.x, a.y, 1);
    fire(el, 'mousedown', a.x, a.y, 1);
    var midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
    fire(elementAt(midX, midY), 'pointermove', midX, midY, 1);
    fire(elementAt(midX, midY), 'mousemove', midX, midY, 1);
    fire(elementAt(b.x, b.y), 'pointermove', b.x, b.y, 1);
    fire(elementAt(b.x, b.y), 'mousemove', b.x, b.y, 1);
    fire(elementAt(b.x, b.y), 'pointerup', b.x, b.y, 0);
    fire(elementAt(b.x, b.y), 'mouseup', b.x, b.y, 0);
    return true;
  }

  function clickPromotion(pieceChar) {
    var sel = [
      '.promotion-window .promotion-piece.w' + pieceChar,
      '.promotion-window .promotion-piece.b' + pieceChar,
      '.promotion-piece.w' + pieceChar,
      '.promotion-piece.b' + pieceChar
    ];
    for (var i = 0; i < sel.length; i++) {
      var el = document.querySelector(sel[i]);
      if (el) {
        var r = el.getBoundingClientRect();
        fire(el, 'pointerdown', r.left + r.width / 2, r.top + r.height / 2, 1);
        fire(el, 'pointerup', r.left + r.width / 2, r.top + r.height / 2, 0);
        fire(el, 'mousedown', r.left + r.width / 2, r.top + r.height / 2, 1);
        fire(el, 'mouseup', r.left + r.width / 2, r.top + r.height / 2, 0);
        fire(el, 'click', r.left + r.width / 2, r.top + r.height / 2, 0);
        return true;
      }
    }
    return false;
  }

  function wait(ms) {
    return new Promise(function (res) { setTimeout(res, ms); });
  }

  function placementOf(fen) {
    if (!fen) return null;
    var parts = String(fen).split(' ');
    return parts[0] || null;
  }

  /* Read the placement straight out of the rendered board. Used only when the
     site's own FEN is unavailable, so we can still tell whether a move landed. */
  function domPlacement() {
    var b = getBoard();
    if (!b) return null;
    var pieces = b.querySelectorAll('.piece');
    if (!pieces.length) return null;
    var grid = new Array(64);
    var map = { king: 'k', queen: 'q', rook: 'r', bishop: 'b', knight: 'n', pawn: 'p' };
    for (var i = 0; i < pieces.length; i++) {
      var el = pieces[i];
      var cls = ' ' + (el.className || '') + ' ';
      var sq = cls.match(/\bsquare-(\d)(\d)\b/);
      if (!sq) continue;
      var file = parseInt(sq[1], 10) - 1;
      var rank = parseInt(sq[2], 10) - 1;
      if (file < 0 || file > 7 || rank < 0 || rank > 7) continue;
      var code = null;
      var fast = cls.match(/\b([wb])([kqrbnp])\b/);
      if (fast) {
        code = fast[2];
      } else {
        var colour = cls.match(/\b(white|black)\b/);
        var kind = cls.match(/\b(king|queen|rook|bishop|knight|pawn)\b/);
        if (colour && kind) {
          code = map[kind[1]];
          if (colour[1] === 'white') code = code.toUpperCase();
        }
      }
      if (code) grid[rank * 8 + file] = code;
    }
    var out = '';
    for (var r = 7; r >= 0; r--) {
      var empty = 0;
      for (var f = 0; f < 8; f++) {
        var p = grid[r * 8 + f];
        if (!p) { empty++; continue; }
        if (empty) { out += empty; empty = 0; }
        out += p;
      }
      if (empty) out += empty;
      if (r > 0) out += '/';
    }
    return out;
  }

  /** Verify the board actually advanced.
   *
   *  The single most important property here is that we never apply the same
   *  move twice: as soon as the placement differs from the position we started
   *  from, the move landed and no further strategy may run.
   */
  function moved(expectedFen, beforeFen) {
    var fen = getFEN();
    var nowPl = fen ? placementOf(fen) : domPlacement();
    if (!nowPl) return false;
    var beforePl = placementOf(beforeFen);
    if (!beforePl) return false;
    if (nowPl === beforePl) return false;
    var expPl = placementOf(expectedFen);
    if (expPl && nowPl === expPl) return true;
    /* Placement changed but not to the square we predicted — still treat it as
       applied so the retry loop cannot double-move. The content script
       reconciles the real position from the FEN anyway. */
    return true;
  }

  function attemptApi(uci, expectedFen, beforeFen) {
    var game = getGame();
    if (!game || typeof game.move !== 'function') return false;
    var p = parseUci(uci);
    if (!p) return false;

    var plain = { from: p.from, to: p.to };
    if (p.promotion) plain.promotion = p.promotion;

    // (a) plain API call, cheapest and closest to a human move
    try { game.move(plain); } catch (e) { return false; }
    return true;
  }

  function attemptApiLegal(uci) {
    var game = getGame();
    if (!game || typeof game.move !== 'function') return false;
    var legal = findLegalObject(uci);
    if (!legal) return false;
    var payload = {};
    for (var k in legal) {
      if (Object.prototype.hasOwnProperty.call(legal, k)) payload[k] = legal[k];
    }
    payload.animate = false;
    payload.userGenerated = true;
    try { game.move(payload); } catch (e) { return false; }
    return true;
  }

  function attemptInfinite(uci) {
    var game = getGame();
    if (!game || typeof game.move !== 'function') return false;
    var p = parseUci(uci);
    if (!p) return false;
    var payload = { from: p.from, to: p.to };
    if (p.promotion) payload.promotion = p.promotion;
    payload.animate = false;
    payload.userGenerated = true;
    payload.premove = false;
    try { game.move(payload); } catch (e) { return false; }
    return true;
  }

  function attemptClick(uci) {
    var p = parseUci(uci);
    if (!p) return false;
    domClick(p.from);
    setTimeout(function () {
      domClick(p.to);
      if (p.promotion) setTimeout(function () { clickPromotion(p.promotion); }, 220);
    }, 110);
    return true;
  }

  function attemptDrag(uci) {
    var p = parseUci(uci);
    if (!p) return false;
    domDrag(p.from, p.to);
    if (p.promotion) setTimeout(function () { clickPromotion(p.promotion); }, 220);
    return true;
  }

  async function play(req) {
    var uci = req && req.uci;
    var expectedFen = req && req.fen;
    var beforeFen = getFEN();
    var p = parseUci(uci);
    if (!p) return { ok: false, error: 'bad-uci', fen: beforeFen };

    var server = isServerGame();
    var strategies = server
      ? [
          // On a live/daily board game.move() only rewrites the local model:
          // the opponent never receives it. Let chess.com's own input handler
          // validate and send the move instead.
          { name: 'click', run: function () { return attemptClick(uci); } },
          { name: 'drag', run: function () { return attemptDrag(uci); } },
          { name: 'click-again', run: function () { return attemptClick(uci); } }
        ]
      : [
          { name: 'api', run: function () { return attemptApi(uci, expectedFen, beforeFen); } },
          { name: 'api-legal', run: function () { return attemptApiLegal(uci); } },
          { name: 'api-noanim', run: function () { return attemptInfinite(uci); } },
          { name: 'click', run: function () { return attemptClick(uci); } },
          { name: 'drag', run: function () { return attemptDrag(uci); } }
        ];

    var rounds = server ? 8 : 4;
    var gap = server ? 260 : 140;

    for (var i = 0; i < strategies.length; i++) {
      var s = strategies[i];
      var started = false;
      try { started = s.run(); } catch (e) { started = false; }
      if (!started) continue;
      // give the site time to apply + animate
      for (var w = 0; w < rounds; w++) {
        await wait(w === 0 ? 140 : gap);
        if (moved(expectedFen, beforeFen)) {
          return { ok: true, via: s.name, fen: getFEN(), before: beforeFen, server: server };
        }
      }
    }

    /* A move that went through chess.com's live server can take noticeably
       longer than a local analysis board to be reflected. Wait a little
       longer before reporting failure, so the caller never retries a move
       that is still in flight (which would play twice). */
    var late = server ? 20 : 10;
    for (var g = 0; g < late; g++) {
      await wait(server ? 250 : 200);
      if (moved(expectedFen, beforeFen)) {
        return { ok: true, via: 'late', fen: getFEN(), before: beforeFen, server: server };
      }
    }
    return { ok: false, error: 'not-applied', fen: getFEN(), before: beforeFen, server: server };
  }

  /* --------------------------- messaging ---------------------------- */

  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || typeof ev.data !== 'object') return;
    var d = ev.data;
    if (d.source !== 'chess-ai-content' || d.target !== 'chess-ai-page') return;

    if (d.type === 'CHESS_PLAY') {
      play(d).then(function (res) {
        post('CHESS_PLAY_RESULT', {
          id: d.id,
          ok: res.ok,
          via: res.via || null,
          error: res.error || null,
          fen: res.fen || null,
          before: res.before || null,
          server: !!res.server
        });
      }).catch(function (e) {
        post('CHESS_PLAY_RESULT', { id: d.id, ok: false, error: String(e && e.message || e) });
      });
      return;
    }

    if (d.type === 'GET_STATE' || d.type === 'PING') {
      post('STATE', getState());
      return;
    }

    if (d.type === 'CHESS_NEW_GAME') {
      safe(function () {
        var g = getGame();
        if (g && typeof g.reset === 'function') g.reset();
      });
    }
  });

  /* ---------------------------- pushing ----------------------------- */

  var lastKey = '';

  function push(force) {
    var st = safe(getState, null);
    if (!st) return;
    var key = [
      st.fen || '',
      st.over ? '1' : '0',
      st.orientation,
      st.playingAs || '',
      st.clocks ? (st.clocks.w + ':' + st.clocks.b) : '',
      st.legal ? st.legal.length : ''
    ].join('|');
    if (!force && key === lastKey) return;
    lastKey = key;
    post('STATE', st);
  }

  // Event hooks: chess.com boards emit Move / GameOver on the game object.
  var hookedGame = null;
  function hookGameEvents() {
    var g = getGame();
    if (!g || g === hookedGame) return;
    hookedGame = g;
    if (typeof g.on !== 'function') return;
    var bump = function () { setTimeout(function () { push(true); }, 40); };
    safe(function () { g.on('Move', bump); });
    safe(function () { g.on('move', bump); });
    safe(function () { g.on('GameOver', bump); });
    safe(function () { g.on('GameStart', bump); });
    safe(function () { g.on('NewGame', bump); });
  }

  setInterval(function () {
    hookGameEvents();
    push(false);
  }, 240);

  // Mutation hook gives near-instant reaction to DOM-only boards.
  var pending = false;
  try {
    var mo = new MutationObserver(function () {
      if (pending) return;
      pending = true;
      setTimeout(function () { pending = false; push(false); }, 100);
    });
    var attach = function () {
      var b = getBoard();
      if (b) { safe(function () { mo.observe(b, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] }); }); }
      else setTimeout(attach, 400);
    };
    attach();
  } catch (e) {}

  window.addEventListener('hashchange', function () { setTimeout(function () { push(true); }, 300); });
  window.addEventListener('resize', function () { push(true); });

  push(true);
  setTimeout(function () { push(true); }, 300);
  setTimeout(function () { push(true); }, 1200);

  post('BRIDGE_READY', getState());
})();
