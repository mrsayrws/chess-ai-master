/*
 * Chess AI Master - Content Script (v5)
 * ------------------------------------------------------------------
 * Orchestrates: board sync -> engine -> UI -> auto play.
 *
 * Design rules (these are what keep it from stalling or blundering):
 *  1. The rules core (scripts/chess.js) is the source of truth. Every move,
 *     ours or the engine's, is proven legal before it is played.
 *  2. Board state is synchronised from chess.com's own game API, with a
 *     one-move diff against our internal position. Unknown jumps reload.
 *  3. Every engine call has a watchdog and a hard timeout. If the engine
 *     dies, a safe legal move is produced locally and the worker restarts.
 *  4. A move is only retried when the board did not change, and never more
 *     than three times, so it can never loop forever.
 */
(function () {
  'use strict';
  if (window.__caiMainV5) return;
  window.__caiMainV5 = true;

  var Chess = window.CAI_Chess;
  var EngineAPI = window.CAI_Engine;
  if (!Chess || !EngineAPI) {
    console.error('[ChessAI] rules/engine core missing');
    return;
  }

  /* ============================ settings ============================ */

  var STORAGE_KEY = 'chess-ai-settings';

  var PRESETS = {
    instant: { label: 'Instant', movetime: 120, maxDepth: 14, moveDelay: 90 },
    fast: { label: 'Fast', movetime: 500, maxDepth: 20, moveDelay: 220 },
    strong: { label: 'Strong', movetime: 1200, maxDepth: 28, moveDelay: 320 },
    max: { label: 'Max', movetime: 3500, maxDepth: 38, moveDelay: 420 }
  };

  var DEFAULTS = {
    running: true,
    autoPlay: true,
    playBothSides: false,
    showArrows: true,
    showEvalBar: true,
    showThreats: true,
    humanize: true,
    clockAware: true,
    strengthFirst: true,
    precompute: true,
    coach: true,
    openingBook: true,
    preset: 'fast',
    movetime: 500,
    maxDepth: 20,
    multiPV: 3,
    moveDelay: 220,
    limitStrength: false,
    elo: 2800,
    skill: 20,
    hash: 128,
    preferFullEngine: false,
    showBestMove: true,
    panel: { left: null, top: null, minimized: false, width: 372 }
  };

  function deepMerge(base, extra) {
    var out = {};
    var k;
    for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
    for (k in extra) {
      if (!Object.prototype.hasOwnProperty.call(extra, k)) continue;
      var v = extra[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' && base[k]) {
        out[k] = deepMerge(base[k], v);
      } else if (v !== undefined) {
        out[k] = v;
      }
    }
    return out;
  }

  var settings = deepMerge(DEFAULTS, {});

  function saveSettings() {
    if (app.panel && !app.panel.classList.contains('cai-mini')) {
      var w = app.panel.offsetWidth;
      if (w > 200) settings.panel.width = w;
    }
    try {
      var payload = {};
      for (var k in settings) if (Object.prototype.hasOwnProperty.call(settings, k)) payload[k] = settings[k];
      chrome.storage.local.set({ 'chess-ai-settings': payload });
    } catch (e) {}
  }

  function loadSettings(cb) {
    try {
      chrome.storage.local.get(STORAGE_KEY, function (res) {
        var raw = (res && res[STORAGE_KEY]) || {};
        settings = deepMerge(DEFAULTS, raw);
        if (cb) cb();
      });
    } catch (e) {
      if (cb) cb();
    }
  }

  /* ============================ state ============================== */

  var app = {
    board: null,
    boardKey: '',
    panel: null,
    svg: null,
    evalBar: null,
    synced: new Chess(),
    syncOk: false,
    syncSource: 'none',
    state: null,
    lastTurn: null,
    lastStateKey: '',
    fenChangedAt: 0,
    running: settings.running,
    engine: null,
    engineState: 'boot',
    engineLabel: '',
    engineBuild: '',
    searching: false,
    searchKey: '',
    searchFen: '',
    searchStartedAt: 0,
    searchHardLimit: 0,
    lines: {},
    best: null,
    pendingPlay: null,
    playedKey: '',
    playAttempts: {},
    log: [],
    stats: { analyses: 0, moves: 0, games: 0, wins: 0, losses: 0, draws: 0 },
    statsLoaded: false,
    lastInfoAt: 0,
    renderQueued: false,
    toastTimer: null,
    autoTimer: null,
    searchTimer: null,
    gameOverKey: '',
    engineError: '',
    fullEngineAvailable: false,
    bootAt: 0,
    searchGen: 0,
    statusText: '',
    lastPanelPos: null,
    bookMove: null,
    pre: null,
    preBusy: false,
    evalByKey: {},
    lastMoveEval: null,
    coachNote: null,
    threatKey: '',
    threatData: null,
    insight: null,
    insightAt: 0
  };

  function fenKey(fen) {
    if (!fen) return '';
    var p = String(fen).split(' ');
    return (p[0] || '') + '|' + (p[1] || '');
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function $(id) { return document.getElementById(id); }

  function setText(id, value) {
    var el = $(id);
    if (!el) return;
    if (el.textContent !== value) el.textContent = value;
  }

  function runtimeURL(path) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
        return chrome.runtime.getURL(path);
      }
    } catch (e) {}
    return null;
  }

  /* The page bridge must run in the page's own JavaScript world to reach
     chess.com's board API, so it is injected as a <script> tag. It is
     idempotent (it guards on a window flag), so re-injecting is harmless. */
  function injectPageBridge() {
    var url = runtimeURL('scripts/page.js');
    if (!url) return false;
    var existing = document.getElementById('cai-page-bridge');
    if (existing && existing.getAttribute('data-src') === url) return true;
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    var script = document.createElement('script');
    script.id = 'cai-page-bridge';
    script.setAttribute('data-src', url);
    script.src = url;
    script.async = false;
    script.onload = function () { bridge.requestState(); };
    (document.head || document.documentElement).appendChild(script);
    return true;
  }

  /* ============================ bridge ============================= */

  var bridge = {
    state: null,
    ready: false,
    lastAt: 0,
    seq: 0,
    waiters: {},
    requestState: function () {
      window.postMessage({
        source: 'chess-ai-content',
        target: 'chess-ai-page',
        type: 'GET_STATE'
      }, '*');
    },
    play: function (uci, expectedFen, timeout) {
      var self = this;
      var id = 'p' + (++this.seq);
      return new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () {
          if (done) return;
          done = true;
          delete self.waiters[id];
          resolve({ ok: false, error: 'timeout' });
        }, timeout || 8000);
        self.waiters[id] = function (res) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          delete self.waiters[id];
          resolve(res);
        };
        window.postMessage({
          source: 'chess-ai-content',
          target: 'chess-ai-page',
          type: 'CHESS_PLAY',
          id: id,
          uci: uci,
          fen: expectedFen || null
        }, '*');
      });
    }
  };

  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || typeof ev.data !== 'object') return;
    var d = ev.data;
    if (d.source !== 'chess-ai-page' || d.target !== 'chess-ai-content') return;

    if (d.type === 'STATE') {
      bridge.state = d;
      bridge.ready = true;
      bridge.lastAt = Date.now();
      onPageState(d);
      return;
    }
    if (d.type === 'BRIDGE_READY') {
      bridge.ready = true;
      bridge.state = d;
      if (d.fen) onPageState(d);
      return;
    }
    if (d.type === 'CHESS_PLAY_RESULT') {
      var w = bridge.waiters[d.id];
      if (w) w(d);
      return;
    }
  });

  /* ====================== board + overlays ========================= */

  var BOARD_SELECTORS = ['wc-chess-board', 'chess-board', '#board-single', '#board'];

  function findBoard() {
    for (var i = 0; i < BOARD_SELECTORS.length; i++) {
      var el = document.querySelector(BOARD_SELECTORS[i]);
      if (el && el.offsetWidth > 40) return el;
    }
    return null;
  }

  function boardFlipped() {
    var b = app.board;
    if (!b) return false;
    if (b.classList && b.classList.contains('flipped')) return true;
    if (b.game && typeof b.game.getOrientation === 'function') {
      try {
        var o = b.game.getOrientation();
        return o === 'black' || o === 'b';
      } catch (e) {}
    }
    return false;
  }

  var FILES = 'abcdefgh';

  function squareXY(sq) {
    var f = FILES.indexOf(sq.charAt(0));
    var r = parseInt(sq.charAt(1), 10) - 1;
    if (f < 0 || r < 0) return null;
    if (boardFlipped()) { f = 7 - f; r = r; } else { r = 7 - r; }
    return { col: f, row: r };
  }

  function ensureBoard() {
    var b = findBoard();
    if (!b) {
      app.board = null;
      return false;
    }
    if (b !== app.board) {
      app.board = b;
      app.svg = null;
      var cs = window.getComputedStyle(b);
      if (cs.position === 'static') b.style.position = 'relative';
      ensureOverlay();
      ensureEvalBar();
    }
    return true;
  }

  function ensureOverlay() {
    if (!app.board) return;
    if (app.svg && app.svg.parentNode === app.board) return;
    var old = document.getElementById('cai-arrows');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'cai-arrows';
    svg.setAttribute('viewBox', '0 0 800 800');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:20;overflow:visible';
    app.board.appendChild(svg);
    app.svg = svg;
  }

  function ensureEvalBar() {
    if (app.evalBar && app.evalBar.parentNode) return;
    var bar = document.createElement('div');
    bar.id = 'cai-evalbar';
    bar.style.cssText = 'position:fixed;width:12px;border-radius:6px;overflow:hidden;z-index:99998;' +
      'background:linear-gradient(#151a2b,#0d1120);border:1px solid rgba(255,255,255,0.16);' +
      'box-shadow:0 6px 18px rgba(0,0,0,0.45);display:none;pointer-events:none';
    var fill = document.createElement('div');
    fill.id = 'cai-evalbar-fill';
    fill.style.cssText = 'position:absolute;left:0;right:0;bottom:0;height:50%;' +
      'background:linear-gradient(180deg,#f7fbff,#cfd8ea);transition:height 140ms linear';
    var mid = document.createElement('div');
    mid.style.cssText = 'position:absolute;left:0;right:0;top:50%;height:1px;background:rgba(0,0,0,0.35);z-index:2';
    bar.appendChild(fill);
    bar.appendChild(mid);
    document.documentElement.appendChild(bar);
    app.evalBar = bar;
  }

  function positionEvalBar() {
    var bar = app.evalBar;
    if (!bar) return;
    if (!settings.showEvalBar || !app.board) {
      bar.style.display = 'none';
      return;
    }
    var r = app.board.getBoundingClientRect();
    if (!r.width || !r.height) { bar.style.display = 'none'; return; }
    var height = Math.max(80, r.height);
    var width = Math.max(8, Math.min(16, Math.round(r.width * 0.014)));
    var left = r.left - width - 8;
    if (left < 4) left = r.left + 6;
    bar.style.display = 'block';
    bar.style.width = width + 'px';
    bar.style.height = height + 'px';
    bar.style.left = Math.round(left) + 'px';
    bar.style.top = Math.round(r.top) + 'px';
  }

  function setEvalBar(cpWhite) {
    var fill = $('cai-evalbar-fill');
    if (!fill) return;
    var pct;
    if (cpWhite === null || cpWhite === undefined || !isFinite(cpWhite)) pct = 50;
    else if (Math.abs(cpWhite) >= 1000) pct = cpWhite > 0 ? 100 : 0;
    else pct = 100 / (1 + Math.pow(10, -cpWhite / 400));
    fill.style.height = clamp(pct, 1.5, 98.5) + '%';
    fill.style.background = pct >= 50
      ? 'linear-gradient(180deg,#ffffff,#dfe7f5)'
      : 'linear-gradient(180deg,#2b3247,#1a2033)';
  }

  /* --------------------------- arrows ------------------------------ */

  function clearArrows() {
    if (app.svg) app.svg.innerHTML = '';
  }

  function drawArrow(from, to, color, width, opacity) {
    if (!app.svg) return;
    var a = squareXY(from);
    var b = squareXY(to);
    if (!a || !b) return;
    var NS = 'http://www.w3.org/2000/svg';
    var unit = 100;
    var x1 = a.col * unit + unit / 2;
    var y1 = a.row * unit + unit / 2;
    var x2 = b.col * unit + unit / 2;
    var y2 = b.row * unit + unit / 2;
    var ang = Math.atan2(y2 - y1, x2 - x1);
    var len = Math.hypot(x2 - x1, y2 - y1);
    if (!len) return;
    var head = Math.min(unit * 0.42, len * 0.38);
    var hw = head * 0.62;
    var bx = x2 - head * Math.cos(ang);
    var by = y2 - head * Math.sin(ang);

    var g = document.createElementNS(NS, 'g');
    g.setAttribute('opacity', String(opacity === undefined ? 0.92 : opacity));

    var line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', x1); line.setAttribute('y1', y1);
    line.setAttribute('x2', bx); line.setAttribute('y2', by);
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', String(width));
    line.setAttribute('stroke-linecap', 'round');
    g.appendChild(line);

    var poly = document.createElementNS(NS, 'polygon');
    poly.setAttribute('points',
      x2 + ',' + y2 + ' ' +
      (bx + hw * Math.cos(ang + Math.PI / 2)) + ',' + (by + hw * Math.sin(ang + Math.PI / 2)) + ' ' +
      (bx + hw * Math.cos(ang - Math.PI / 2)) + ',' + (by + hw * Math.sin(ang - Math.PI / 2)));
    poly.setAttribute('fill', color);
    g.appendChild(poly);

    app.svg.appendChild(g);
  }

  var ARROW_COLORS = ['#00e676', '#3fa9ff', '#ffb300', '#c77dff'];

  function renderArrows() {
    clearArrows();
    if (!settings.showArrows || !app.board || !app.svg) return;
    var lines = sortedLines();
    var max = Math.min(3, lines.length);
    for (var i = 0; i < max; i++) {
      var pv = lines[i].pv;
      if (!pv || !pv[0] || pv[0].length < 4) continue;
      var from = pv[0].slice(0, 2);
      var to = pv[0].slice(2, 4);
      drawArrow(from, to, ARROW_COLORS[i], i === 0 ? 13 : 8, i === 0 ? 0.95 : 0.55);
    }
  }

  /* ------------------------- dom fallback --------------------------- */

  function readDomPlacement() {
    var board = app.board || findBoard();
    if (!board) return null;
    var grid = new Array(64);
    var pieces = board.querySelectorAll('.piece');
    if (!pieces.length) return null;
    for (var i = 0; i < pieces.length; i++) {
      var el = pieces[i];
      var cls = ' ' + (el.className || '') + ' ';
      var m = cls.match(/\bsquare-(\d)(\d)\b/);
      if (!m) continue;
      var file = parseInt(m[1], 10) - 1;
      var rank = parseInt(m[2], 10) - 1;
      if (file < 0 || file > 7 || rank < 0 || rank > 7) continue;
      var code = null;
      var cm = cls.match(/\b([wb])([kqrbnp])\b/);
      if (cm) {
        code = cm[2];
      } else {
        var colorMatch = cls.match(/\b(white|black)\b/);
        var pieceMatch = cls.match(/\b(king|queen|rook|bishop|knight|pawn)\b/);
        if (colorMatch && pieceMatch) {
          var map = { king: 'k', queen: 'q', rook: 'r', bishop: 'b', knight: 'n', pawn: 'p' };
          code = map[pieceMatch[1]];
        }
      }
      if (!code) continue;
      grid[rank * 8 + file] = code;
    }
    var out = '';
    var empty = 0;
    for (var rank2 = 7; rank2 >= 0; rank2--) {
      empty = 0;
      for (var file2 = 0; file2 < 8; file2++) {
        var p = grid[rank2 * 8 + file2];
        if (!p) { empty++; continue; }
        if (empty) { out += empty; empty = 0; }
        out += p;
      }
      if (empty) out += empty;
      if (rank2 > 0) out += '/';
    }
    return out;
  }

  function inferCastling(boardObj) {
    var cas = '';
    var at = function (sq) { return boardObj[sq]; };
    if (at(4) === 'K' && at(7) === 'R') cas += 'K';
    if (at(4) === 'K' && at(0) === 'R') cas += 'Q';
    if (at(60) === 'k' && at(63) === 'r') cas += 'k';
    if (at(60) === 'k' && at(56) === 'r') cas += 'q';
    return cas || '-';
  }

  function placementToFen(placement, turn) {
    var boardObj = new Array(64);
    var rows = placement.split('/');
    for (var r = 0; r < 8; r++) {
      var f = 0;
      for (var i = 0; i < rows[r].length; i++) {
        var c = rows[r].charAt(i);
        if (c >= '1' && c <= '8') f += parseInt(c, 10);
        else { boardObj[(7 - r) * 8 + f] = c; f++; }
      }
    }
    return placement + ' ' + (turn || 'w') + ' ' + inferCastling(boardObj) + ' - 0 1';
  }

  /* ========================= engine boot =========================== */

  function chessComEngineUrls() {
    var urls = [];
    try {
      var nodes = document.querySelectorAll('script[src]');
      for (var i = 0; i < nodes.length; i++) {
        var src = nodes[i].getAttribute('src') || '';
        if (/stockfish/i.test(src) && /\.js(\?|$)/i.test(src)) urls.push(src);
      }
    } catch (e) {}

    // chess.com loads its engine lazily, often without leaving a <script> tag.
    try {
      var entries = performance.getEntriesByType('resource');
      for (var k = 0; k < entries.length; k++) {
        var name = entries[k].name || '';
        if (/stockfish/i.test(name) && /\.js(\?|$)/i.test(name) && name.indexOf('blob:') !== 0) urls.push(name);
      }
    } catch (e2) {}

    urls.push('/bundles/app/js/vendor/jschessengine/stockfish.asm.1abfa10c.js');
    urls.push('/bundles/app/js/vendor/jschessengine/stockfish.js');

    var out = [];
    for (var j = 0; j < urls.length; j++) {
      try {
        var abs = new URL(urls[j], location.href);
        if (abs.origin !== location.origin) continue;
        var path = abs.pathname + abs.search;
        if (out.indexOf(path) < 0) out.push(path);
      } catch (e3) {}
    }
    return out;
  }

  function buildEngineSources() {
    var list = [];
    var lite = runtimeURL('engine/stockfish-19-lite-single.js');
    var full = runtimeURL('engine/stockfish-19-single.js');

    if (settings.preferFullEngine && full) {
      list.push({ label: 'Stockfish 19 full NNUE', url: full, bootTimeout: 90000, readyTimeout: 60000, local: true, full: true });
    }
    if (lite) {
      list.push({ label: 'Stockfish 19 Lite (local)', url: lite, bootTimeout: 25000, readyTimeout: 12000, local: true });
      list.push({ label: 'Stockfish 19 Lite (blob)', url: lite, blob: true, bootTimeout: 25000, readyTimeout: 12000 });
    }
    var cc = chessComEngineUrls();
    for (var i = 0; i < cc.length; i++) {
      list.push({ label: 'Chess.com built-in', url: cc[i], bootTimeout: 12000, readyTimeout: 12000 });
    }
    return list;
  }

  /* The full NNUE build ships inside the extension, so it is always present.
     A HEAD request only tells us whether a packaged build is missing (e.g. a
     trimmed development copy) so the UI can say so up front — never a 99 MB
     download. */
  function probeFullEngine() {
    var full = runtimeURL('engine/stockfish-19-single.js');
    if (!full) return;
    try {
      fetch(full, { method: 'HEAD', cache: 'no-store' }).then(function (r) {
        app.fullEngineAvailable = !!(r && r.ok);
      }).catch(function () { app.fullEngineAvailable = false; });
    } catch (e) {}
  }

  function engineSettingsPayload() {
    return {
      hash: settings.hash,
      multiPV: settings.multiPV,
      skill: settings.skill,
      limitStrength: settings.limitStrength,
      elo: settings.elo,
      showWDL: true
    };
  }

  function startEngine() {
    if (app.engine) {
      try { app.engine.destroy(); } catch (e) {}
      app.engine = null;
    }
    app.engineState = 'boot';
    app.engineBuild = '';
    app.engineLabel = '';
    app.engineError = '';
    app.searchKey = '';
    app.lines = {};
    app.best = null;
    setStatus('Loading engine…');
    queueRender();

    var eng = EngineAPI.create({
      sources: buildEngineSources(),
      onInfo: onEngineInfo,
      onStatus: onEngineStatus
    });
    app.engine = eng;
    eng.configure(engineSettingsPayload());
    eng.start().then(function () {
      app.engineState = 'ready';
      app.engineBuild = eng.name || '';
      app.engineLabel = eng.sourceLabel || 'Stockfish';
      setStatus('Engine ready');
      queueRender();
    }).catch(function (err) {
      app.engineState = 'error';
      app.engineError = (err && err.message) || 'engine unavailable';
      setStatus('Engine unavailable');
      queueRender();
      emergencyMove('no-engine');
    });
  }

  function onEngineStatus(st) {
    if (!st) return;
    if (st.state === 'booting' || st.state === 'booting-failed') {
      app.engineState = 'boot';
      setStatus('Loading ' + (st.label || 'engine') + '…');
    } else if (st.state === 'ready') {
      app.engineState = 'ready';
      app.engineLabel = st.label || app.engineLabel;
      app.engineBuild = st.engine || app.engineBuild;
      app.engineError = '';
      if (app.engineRetryTimer) {
        clearTimeout(app.engineRetryTimer);
        app.engineRetryTimer = null;
      }
      setStatus('Engine ready');
      if (settings.running && !app.searching) scheduleSearch(0, true);
    } else if (st.state === 'restarting') {
      app.engineState = 'boot';
      clearArrows();
      setStatus('Engine restarted');
    } else if (st.state === 'stalled') {
      app.engineState = 'boot';
      app.engineError = st.reason || 'stalled';
      setStatus('Engine stalled — recovering');
      toast('Engine stalled, recovering automatically', 'warn');
    } else if (st.state === 'error') {
      app.engineState = 'error';
      setStatus('Engine unavailable — safe moves');
      emergencyMove('engine-error');
      /* Keep trying in the background: a later attempt often succeeds (for
         example once the site's own engine bundle has finished loading). */
      if (!app.engineRetryTimer) {
        app.engineRetryTimer = setTimeout(function () {
          app.engineRetryTimer = null;
          if (app.engineState !== 'ready') restartEngine();
        }, 20000);
      }
    }
    queueRender();
  }

  function onEngineInfo(info) {
    if (!info || !info.fen) return;
    if (fenKey(info.fen) !== fenKey(app.searchFen)) return;
    var idx = info.multipv || 1;
    app.lines[idx] = info;
    app.lastInfoAt = Date.now();
    queueRender();
  }

  function sortedLines() {
    var keys = [];
    for (var k in app.lines) if (Object.prototype.hasOwnProperty.call(app.lines, k)) keys.push(parseInt(k, 10));
    keys.sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var line = app.lines[keys[i]];
      if (line && line.pv && line.pv.length) out.push(line);
    }
    return out;
  }

  /* ========================== position ============================= */

  var START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

  function moveNumberOf(fen) {
    var p = String(fen || '').split(' ');
    return parseInt(p[5] || '1', 10) || 1;
  }

  function evalForFen(fen) {
    var rec = fen ? app.evalByKey[fenKey(fen)] : null;
    return rec ? rec.cp : null;
  }

  function currentFen() {
    if (app.syncOk) return app.synced.fen();
    if (app.state && app.state.fen) return app.state.fen;
    return null;
  }

  function ourColor() {
    if (!app.state) return null;
    if (settings.playBothSides) return app.state.turn || 'w';
    var c = app.state.playingAs || app.state.color || app.state.orientation;
    if (c === 'b' || c === 'black') return 'b';
    if (c === 'w' || c === 'white') return 'w';
    return boardFlipped() ? 'b' : 'w';
  }

  function isOurTurn() {
    if (!app.state || !app.state.turn) return false;
    return app.state.turn === ourColor();
  }

  function adoptMetadata(parsed) {
    app.synced.castling = parsed.castling;
    app.synced.ep = parsed.ep;
    app.synced.halfmove = parsed.halfmove;
    app.synced.fullmove = parsed.fullmove;
  }

  function logMove(mover, san, fen, beforeKey) {
    if (!san) return;
    app.log.push({ color: mover, san: san, fen: fen });
    if (app.log.length > 90) app.log.shift();
    /* Remember which position the move was played from: when the engine has
       scored both sides of the move, the coach can grade it. */
    app.lastMoveEval = beforeKey
      ? { mover: mover, san: san, beforeKey: beforeKey, afterKey: fenKey(fen), fen: fen, at: Date.now() }
      : null;
  }

  function syncFromFen(fen, st) {
    var parsed;
    try { parsed = new Chess(fen); } catch (e) { return syncFromDom(); }
    var wasSynced = app.syncOk;
    var beforeKey = app.syncOk ? fenKey(app.synced.fen()) : '';

    if (app.synced.placement() === parsed.placement() && app.synced.turn === parsed.turn) {
      if (st && st.boardApi) adoptMetadata(parsed);
      app.syncOk = true;
      app.syncSource = 'api';
      return false;
    }

    var candidates = app.synced.moves();
    var matches = [];
    for (var i = 0; i < candidates.length; i++) {
      var m = candidates[i];
      var played = app.synced.move({ from: m.from, to: m.to, promotion: m.promotion });
      if (played) {
        if (app.synced.placement() === parsed.placement() && app.synced.turn === parsed.turn) {
          matches.push({ uci: played.uci, san: played.san, mover: app.synced.turn === 'w' ? 'b' : 'w' });
        }
        app.synced.undo();
      }
    }

    if (matches.length === 1) {
      var applied = app.synced.move(matches[0].uci);
      if (applied) {
        if (st && st.boardApi) adoptMetadata(parsed);
        app.syncOk = true;
        app.syncSource = 'api';
        logMove(matches[0].mover, applied.san, app.synced.fen(), beforeKey);
        return true;
      }
    }

    // Unknown jump (new game, takeback, reseed): reload authoritatively.
    app.synced.load(fen);
    app.syncOk = true;
    app.syncSource = 'reload';
    if (parsed.placement() === START_PLACEMENT && parsed.fullmove <= 1 && (wasSynced || app.log.length)) onNewGame();
    else if (app.log.length) app.log = [];
    return true;
  }

  function syncFromDom() {
    var placement = readDomPlacement();
    if (!placement) return false;
    if (app.synced.placement() === placement) {
      app.syncOk = true;
      app.syncSource = 'dom';
      return false;
    }
    var beforeKey = app.syncOk ? fenKey(app.synced.fen()) : '';

    var candidates = app.synced.moves();
    var matches = [];
    for (var i = 0; i < candidates.length; i++) {
      var m = candidates[i];
      var played = app.synced.move({ from: m.from, to: m.to, promotion: m.promotion });
      if (played) {
        if (app.synced.placement() === placement) {
          matches.push({ uci: played.uci, san: played.san, mover: app.synced.turn === 'w' ? 'b' : 'w' });
        }
        app.synced.undo();
      }
    }

    if (matches.length >= 1) {
      var applied = app.synced.move(matches[0].uci);
      if (applied) {
        app.syncOk = true;
        app.syncSource = 'dom';
        logMove(matches[0].mover, applied.san, app.synced.fen(), beforeKey);
        return true;
      }
    }

    var turn = app.lastTurn ? (app.lastTurn === 'w' ? 'b' : 'w') : (app.state && app.state.turn) || 'w';
    try {
      app.synced.load(placementToFen(placement, turn));
      app.syncOk = true;
      app.syncSource = 'dom-reload';
      app.log = [];
      return true;
    } catch (e) {
      app.syncOk = false;
      return false;
    }
  }

  /* A fresh game started: drop everything that belongs to the old one so no
     cached reply, eval or book flag can leak into the new game. */
  function onNewGame() {
    app.log = [];
    app.evalByKey = {};
    app.lastMoveEval = null;
    app.pre = null;
    app.bookMove = null;
    app.coachNote = null;
    app.threatKey = '';
    app.threatData = null;
    app.playedKey = '';
    app.searchKey = '';
    app.gameOverKey = '';
    if (app.engine && typeof app.engine.newGame === 'function') app.engine.newGame();
    toast('New game — engine reset');
  }

  function onPageState(st) {
    if (!st) return;
    var prev = app.state;
    app.state = st;
    if (st.turn) app.lastTurn = st.turn;
    bridge.state = st;

    if (!st.fen) syncFromDom();
    else syncFromFen(st.fen, st);

    var key = fenKey(currentFen());
    if (key && key !== app.lastStateKey) {
      app.lastStateKey = key;
      app.fenChangedAt = Date.now();
      app.playedKey = '';
      app.playAttempts = {};
      app.searchKey = '';
      app.best = null;
      app.lines = {};
      app.bookMove = null;
      app.coachNote = null;
      app.searching = false;
      clearArrows();
      /* If we already searched the likely reply on the opponent's clock, show
         and play it instantly; otherwise analyse from scratch. */
      if (!hydratePrecomputed(key)) scheduleSearch(50, false);
      maybeAutoPlay();
    }

    if (st.over) handleGameOver(st);
    else if (app.gameOverKey) app.gameOverKey = '';
    if (prev && prev.over && !st.over) {
      app.gameOverKey = '';
      app.log = [];
    }

    queueRender();
    if (isOurTurn()) maybeAutoPlay();
  }

  /* ========================== analysis ============================= */

  function limitsFor() {
    var preset = PRESETS[settings.preset];
    var movetime = settings.movetime;
    var depth = settings.maxDepth;
    if (preset && preset.movetime) {
      movetime = settings.preset === 'custom' ? settings.movetime : preset.movetime;
      depth = settings.preset === 'custom' ? settings.maxDepth : preset.maxDepth;
    }
    movetime = clamp(parseInt(movetime, 10) || 450, 40, 15000);
    depth = clamp(parseInt(depth, 10) || 18, 4, 45);

    if (settings.clockAware && app.state && app.state.clocks && isOurTurn()) {
      var mine = ourColor() === 'w' ? app.state.clocks.w : app.state.clocks.b;
      if (mine && mine > 0) {
        movetime = Math.min(movetime, Math.max(60, Math.floor(mine / 14)));
        if (mine < 10000) {
          movetime = Math.min(movetime, Math.max(45, Math.floor(mine / 30)));
          depth = Math.min(depth, 14);
        }
        movetime = Math.min(movetime, Math.max(40, mine - 1200));
      }
    }

    /* Strength-first time allocation: a real fight (roughly -6 to +6) rewards
       extra depth far more than a dead-equal or already-decided position, so
       the clock is spent where it changes the result. Never more than 2x and
       never past the clock guard above. */
    if (settings.strengthFirst) {
      var cpNow = evalForFen(currentFen());
      /* The position after the opponent's move is usually not searched yet,
         so fall back to the score of the position they just moved from: it is
         a good estimate of whether this is a real fight. */
      if (cpNow === null && app.lastMoveEval && app.evalByKey[app.lastMoveEval.beforeKey]) {
        cpNow = app.evalByKey[app.lastMoveEval.beforeKey].cp;
      }
      if (cpNow !== null && cpNow !== undefined) {
        var absCp = Math.abs(cpNow);
        if (absCp >= 70 && absCp <= 650) {
          movetime = Math.min(movetime * 1.7, 15000);
          depth = Math.min(48, depth + 3);
        } else if (absCp < 45 && moveNumberOf(currentFen()) > 14) {
          movetime = Math.min(movetime * 1.25, 15000);
          depth = Math.min(48, depth + 1);
        }
      }
    }

    return {
      movetime: Math.round(movetime),
      depth: depth,
      stall: Math.max(2500, Math.round(movetime * 4)),
      hard: Math.max(4000, Math.round(movetime * 5 + 3000))
    };
  }

  /* Last-ditch rescue for a search that somehow did not resolve: stop it,
     invalidate its result, play a safe legal move if it is our turn, and try
     again. The extension must never sit waiting for an answer. */
  function rescueSearch(reason) {
    if (!app.searching) return;
    app.searching = false;
    app.searchGen = (app.searchGen || 0) + 1;   /* abandon in-flight result */
    app.searchKey = '';
    try { if (app.engine) app.engine.stop(); } catch (e) {}
    app.engineError = reason || app.engineError || 'watchdog';
    setStatus('Recovering engine…');
    emergencyMove('watchdog');
    scheduleSearch(120, true);
    queueRender();
  }

  function scheduleSearch(delay, force) {
    if (app.searchTimer) clearTimeout(app.searchTimer);
    app.searchTimer = setTimeout(function () { analyze(force); }, Math.max(0, delay || 0));
  }

  /* ------------------------- book / helpers ------------------------ */

  function bookLookup(fen) {
    if (typeof CAI_Book === 'undefined' || !fen) return null;
    try { return CAI_Book.lookup(Chess, fen); } catch (e) { return null; }
  }

  function uciToSan(fen, uci) {
    try {
      var probe = new Chess(fen);
      var played = probe.move(uci);
      return played ? played.san : '';
    } catch (e) {
      return '';
    }
  }

  /* Cache the evaluation of every position we have seen, so time allocation
     and the coach can reason about how a position changed. */
  function rememberEval(fen, res) {
    var line = topLineOf(res);
    if (!line) return;
    var ws = whiteScore(line);
    var cp = cpOfWhite(ws);
    if (cp === null || cp === undefined) return;
    var key = fenKey(fen);
    var prev = app.evalByKey[key];
    var depth = line.depth || 0;
    if (prev && prev.depth > depth && !prev.mate) return;
    app.evalByKey[key] = { cp: cp, depth: depth, mate: !!(ws && ws.type === 'mate'), at: Date.now() };
    var keys = Object.keys(app.evalByKey);
    if (keys.length > 600) {
      for (var i = 0; i < 200; i++) delete app.evalByKey[keys[i]];
    }
  }

  function topLineOf(res) {
    if (!res) return null;
    var best = null;
    if (res.lines) {
      var keys = [];
      for (var k in res.lines) if (Object.prototype.hasOwnProperty.call(res.lines, k)) keys.push(parseInt(k, 10));
      keys.sort(function (a, b) { return a - b; });
      for (var i = 0; i < keys.length; i++) {
        var l = res.lines[keys[i]];
        if (l && l.pv && l.pv.length) { best = l; break; }
      }
    }
    if (!best && res.info) best = res.info;
    return best;
  }

  /* Use the search that ran on the opponent's clock. */
  function hydratePrecomputed(key) {
    var pre = app.pre;
    if (!settings.precompute || !pre) return false;
    if (pre.key !== key) return false;
    if (Date.now() - pre.at > 30000) { app.pre = null; return false; }
    var uci = pickBest(pre.res);
    if (!uci) { app.pre = null; return false; }
    app.searchKey = key;
    app.searchFen = pre.fen;
    app.lines = pre.res.lines || {};
    app.best = { uci: uci, fen: pre.fen, depth: pre.res.depth || 0, info: pre.res.info || null, precomputed: true };
    app.searching = false;
    app.pre = null;
    app.engineError = '';
    if (!app.evalByKey[key]) rememberEval(pre.fen, pre.res);
    setStatus('Ready • precomputed');
    queueRender();
    return true;
  }

  /* While the opponent thinks, search the most likely reply so our move is
     already on screen the moment our turn starts. */
  function precomputeReply(fen, res) {
    if (!settings.precompute || !settings.running) return;
    if (isOurTurn()) return;
    if (!app.engine || !app.engine.ready) return;
    if (app.preBusy || app.searching) return;
    var line = topLineOf(res);
    if (!line || !line.pv || !line.pv.length) return;

    var probe;
    try { probe = new Chess(fen); } catch (e) { return; }
    var reply = probe.move(line.pv[0]);
    if (!reply) return;
    var nextFen = probe.fen();
    var nextKey = fenKey(nextFen);
    if (app.pre && app.pre.key === nextKey) return;

    var lim = limitsFor();
    var gen = app.searchGen;
    app.preBusy = true;
    app.engine.search({
      fen: nextFen,
      movetime: Math.min(3000, Math.round(lim.movetime * 1.3)),
      depth: Math.min(30, lim.depth + 2),
      multiPV: clamp(settings.multiPV, 1, 5),
      stallMs: lim.stall,
      hardTimeout: lim.hard
    }).then(function (r) {
      app.preBusy = false;
      if (gen !== app.searchGen) return;
      if (!r || r.error || r.superseded || r.stopped) return;
      if (fenKey(currentFen()) === nextKey) return;
      app.pre = { key: nextKey, fen: nextFen, res: r, at: Date.now() };
    }).catch(function () {
      app.preBusy = false;
    });
  }

  /* Grade the last move once both sides of it have been scored. */
  function coachClassify(fen) {
    if (!settings.coach) return;
    var lm = app.lastMoveEval;
    if (!lm) return;
    if (fenKey(fen) !== lm.afterKey) return;
    var before = app.evalByKey[lm.beforeKey];
    var after = app.evalByKey[lm.afterKey];
    if (!before || !after) return;
    if (before.depth < 12 || after.depth < 12) return;
    if (before.mate || after.mate) return;

    /* Positive = the mover lost ground. */
    var loss = lm.mover === 'w' ? before.cp - after.cp : after.cp - before.cp;
    var note;
    if (loss <= -120) note = { kind: 'brilliant', mark: '!!', label: 'Excellent' };
    else if (loss <= 20) note = { kind: 'best', mark: '', label: 'Best' };
    else if (loss <= 60) note = { kind: 'good', mark: '', label: 'Good' };
    else if (loss <= 120) note = { kind: 'inaccuracy', mark: '?!', label: 'Inaccuracy' };
    else if (loss <= 250) note = { kind: 'mistake', mark: '?', label: 'Mistake' };
    else note = { kind: 'blunder', mark: '??', label: 'Blunder' };

    var entry = null;
    for (var i = app.log.length - 1; i >= 0; i--) {
      if (app.log[i].color === lm.mover && fenKey(app.log[i].fen) === lm.afterKey) { entry = app.log[i]; break; }
    }
    if (entry) {
      entry.quality = note.kind;
      entry.mark = note.mark;
    }
    app.lastMoveEval = null;
    app.coachNote = {
      kind: note.kind,
      text: (lm.mover === ourColor() ? 'Your ' : 'Their ') + lm.san + ' — ' + note.label + (note.mark ? ' ' + note.mark : ''),
      at: Date.now()
    };
    queueRender();
  }

  /* Hanging pieces for both sides, recomputed only when the position changes. */
  function threatData() {
    var key = fenKey(currentFen());
    if (app.threatKey === key && app.threatData) return app.threatData;
    app.threatKey = key;
    var data = { mine: [], theirs: [] };
    if (settings.showThreats && app.syncOk && !(app.state && app.state.over)) {
      try {
        var us = ourColor();
        var them = us === 'w' ? 'b' : 'w';
        data.mine = app.synced.threatened(us).filter(function (t) { return t.hanging && t.value >= 3; }).slice(0, 2);
        data.theirs = app.synced.threatened(them).filter(function (t) { return t.hanging && t.value >= 3; }).slice(0, 2);
      } catch (e) {}
    }
    app.threatData = data;
    return data;
  }

  function analyze(force) {
    if (!settings.running) return;
    if (!app.state || app.state.over) return;
    var fen = currentFen();
    if (!fen) return;
    var key = fenKey(fen);
    /* Opening book first: sound theory, played instantly. It needs no engine,
       so a slow or failed boot can never cost the opening. */
    if (settings.openingBook && isOurTurn()) {
      var bookUci = bookLookup(fen);
      if (bookUci) {
        var bookSan = uciToSan(fen, bookUci);
        /* Book move needs no engine: stop anything in flight, invalidate its
           result, and answer instantly. */
        if (app.searching) {
          try { if (app.engine) app.engine.stop(); } catch (e) {}
          app.searchGen = (app.searchGen || 0) + 1;
          app.searching = false;
        }
        app.bookMove = bookUci;
        app.searchKey = key;
        app.searchFen = fen;
        app.lines = {};
        app.best = { uci: bookUci, fen: fen, depth: 0, book: true };
        app.searching = false;
        app.stats.analyses++;
        setStatus('Book • ' + (bookSan || bookUci));
        queueRender();
        maybeAutoPlay();
        return;
      }
    }

    if (!app.engine || !app.engine.ready) return;
    if (!force && key === app.searchKey && app.best) return;
    /* One search at a time per position: a second call would supersede the
       first, and the two would keep cancelling each other out. A short
       cooldown also stops a failing engine from being hammered. */
    if (!force && key === app.searchKey && (app.searching || Date.now() - (app.searchStartedAt || 0) < 1200)) return;

    var lim = limitsFor();
    app.searchKey = key;
    app.searchFen = fen;
    app.searching = true;
    app.searchStartedAt = Date.now();
    app.searchHardLimit = lim.hard;
    app.best = null;
    app.lines = {};
    app.searchGen = (app.searchGen || 0) + 1;
    var gen = app.searchGen;
    queueRender();

    app.engine.search({
      fen: fen,
      movetime: lim.movetime,
      depth: lim.depth,
      multiPV: clamp(settings.multiPV, 1, 6),
      stallMs: lim.stall,
      hardTimeout: lim.hard
    }).then(function (res) {
      if (gen !== app.searchGen) return;
      onSearchDone(res);
    }).catch(function (e) {
      if (gen !== app.searchGen) return;
      app.searching = false;
      emergencyMove('search-error');
    });
  }

  function legalIn(fen, uci) {
    try {
      var probe = new Chess(fen);
      return !!probe.move(uci);
    } catch (e) {
      return false;
    }
  }

  function pickBest(res) {
    if (!res) return null;
    var fen = res.fen;
    if (!fen) return null;
    var uci = res.bestmove;
    if (uci && legalIn(fen, uci)) return uci;

    var lines = [];
    for (var k in res.lines) if (Object.prototype.hasOwnProperty.call(res.lines, k)) lines.push(res.lines[k]);
    lines.sort(function (a, b) { return (a.multipv || 1) - (b.multipv || 1); });
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].pv && lines[i].pv[0] && legalIn(fen, lines[i].pv[0])) return lines[i].pv[0];
    }
    return null;
  }

  function onSearchDone(res) {
    app.searching = false;
    if (!res) return;
    if (res.superseded || res.stopped) return;
    var fen = res.fen;
    if (!fen) return;
    if (fenKey(fen) !== fenKey(currentFen())) return;

    if (res.error) {
      app.engineError = res.error;
      setStatus('Engine timeout — safe move');
      emergencyMove(res.error);
      queueRender();
      return;
    }

    var best = pickBest(res);
    if (!best) {
      emergencyMove('no-move');
      queueRender();
      return;
    }

    app.best = { uci: best, fen: fen, depth: res.depth || 0, info: res.info || null };
    app.stats.analyses++;

    rememberEval(fen, res);
    coachClassify(fen);

    setStatus(isOurTurn() ? 'Your move' : 'Opponent move');
    queueRender();
    maybeAutoPlay();

    /* Opponent's turn: bank a search of the likely reply while we wait. */
    if (!isOurTurn()) precomputeReply(fen, res);
  }

  /* ========================== auto play ============================ */

  function scheduleAutoPlay(delay) {
    if (app.autoTimer) clearTimeout(app.autoTimer);
    app.autoTimer = setTimeout(function () { maybeAutoPlay(); }, Math.max(10, delay));
  }

  function canAutoPlay() {
    if (!settings.running || !settings.autoPlay) return false;
    if (!bridge.ready) return false;
    if (!app.state || app.state.over) return false;
    if (!app.syncOk) return false;
    if (app.pendingPlay) return false;
    if (!isOurTurn()) return false;
    var key = fenKey(currentFen());
    if (!key) return false;
    if (app.playedKey === key) return false;
    return true;
  }

  function maybeAutoPlay() {
    if (!canAutoPlay()) return;
    var key = fenKey(currentFen());
    var best = app.best;
    if (!best || fenKey(best.fen) !== key) {
      if (!app.searching) scheduleSearch(0, false);
      return;
    }

    var baseDelay = clamp(parseInt(settings.moveDelay, 10) || 0, 0, 5000);
    var delay = baseDelay + (settings.humanize ? Math.random() * 140 : 0);
    var elapsed = Date.now() - (app.fenChangedAt || 0);
    if (elapsed < delay) {
      scheduleAutoPlay(delay - elapsed);
      return;
    }
    playBest();
  }

  function playBest(forceFallback) {
    if (!canAutoPlay()) return;
    var key = fenKey(currentFen());
    var fen = currentFen();
    var probe;
    try { probe = new Chess(fen); } catch (e) { return; }

    var played = null;
    if (!forceFallback && app.best && fenKey(app.best.fen) === key) {
      played = probe.move(app.best.uci);
    }
    if (!played) {
      played = probe.safeMove();
      if (played) app.engineError = app.engineError || 'fallback';
    }
    if (!played) {
      app.playedKey = key;
      return;
    }
    attemptPlay(played, probe.fen(), key);
  }

  function pageAllows(uci) {
    var legal = app.state && app.state.legal;
    if (!legal || !legal.length) return true;
    var f = uci.slice(0, 2);
    var t = uci.slice(2, 4);
    var promo = uci.length > 4 ? uci.charAt(4) : null;
    for (var i = 0; i < legal.length; i++) {
      if (legal[i].from !== f || legal[i].to !== t) continue;
      if (promo && legal[i].promotion && legal[i].promotion !== promo) continue;
      return true;
    }
    return false;
  }

  function attemptPlay(played, expectedFen, key) {
    if (app.pendingPlay) return;
    if (!pageAllows(played.uci)) {
      /* The site's legal-move list disagrees with our position. That almost
         always means one of the two is one move stale, so resync and try
         again rather than giving up on the move. */
      var syncKey = 'sync:' + key;
      var tries = (app.playAttempts[syncKey] || 0) + 1;
      app.playAttempts[syncKey] = tries;
      bridge.requestState();
      if (tries >= 3) {
        app.playedKey = key;
        setStatus('Board out of sync — press Resync');
        toast('The board could not be synced. Press Resync in Settings.', 'error');
      } else {
        setStatus('Resyncing board…');
        setTimeout(function () {
          maybeAutoPlay();
        }, 260);
      }
      return;
    }

    app.pendingPlay = { key: key, uci: played.uci, at: Date.now() };
    setStatus('Playing ' + played.san);
    queueRender();

    bridge.play(played.uci, expectedFen, 16000).then(function (res) {
      app.pendingPlay = null;
      if (res && res.ok) {
        app.playedKey = key;
        app.stats.moves++;
        setStatus('Played ' + played.san);
        saveStats();
        if (!res.via || res.via.indexOf('api') !== 0) {
          // DOM fallback worked; nothing else to do
        }
        setTimeout(function () { bridge.requestState(); }, 120);
        queueRender();
        return;
      }

      var attempts = (app.playAttempts[key] || 0) + 1;
      app.playAttempts[key] = attempts;
      app.engineError = (res && res.error) || 'not-applied';

      if (attempts >= 3) {
        app.playedKey = key;
        setStatus('Move blocked — board unchanged');
        toast('Could not apply the move. Resync requested.', 'error');
        bridge.requestState();
        return;
      }

      setStatus('Retrying move…');
      setTimeout(function () {
        app.best = null;
        analyze(true);
        if (attempts >= 2) playBest(true);
      }, 350);
    });
  }

  function emergencyMove(reason) {
    if (!canAutoPlay()) return;
    var key = fenKey(currentFen());
    if (app.playedKey === key || app.pendingPlay) return;
    var probe;
    try { probe = new Chess(currentFen()); } catch (e) { return; }
    var played = probe.safeMove();
    if (!played) return;
    app.engineError = reason || app.engineError;
    attemptPlay(played, probe.fen(), key);
  }

  function handleGameOver(st) {
    var key = fenKey(st.fen) + '|' + (st.result || '');
    if (app.gameOverKey === key) return;
    app.gameOverKey = key;
    clearArrows();
    app.best = null;
    app.lines = {};
    if (app.searchTimer) clearTimeout(app.searchTimer);

    var color = ourColor();
    var result = (st.result || '').toString();
    app.stats.games++;
    if (result.indexOf('1-0') >= 0) {
      if (color === 'w') app.stats.wins++; else app.stats.losses++;
    } else if (result.indexOf('0-1') >= 0) {
      if (color === 'b') app.stats.wins++; else app.stats.losses++;
    } else if (result.indexOf('1/2') >= 0 || /draw/i.test(result)) {
      app.stats.draws++;
    }
    saveStats();
    setStatus('Game over' + (result ? ' • ' + result : ''));
    notifyGameOver(result);
    queueRender();
  }

  function saveStats() {
    try { chrome.storage.local.set({ 'chess-ai-stats': app.stats }); } catch (e) {}
  }

  function loadStats(cb) {
    try {
      chrome.storage.local.get('chess-ai-stats', function (res) {
        if (res && res['chess-ai-stats']) {
          for (var k in app.stats) {
            if (typeof res['chess-ai-stats'][k] === 'number') app.stats[k] = res['chess-ai-stats'][k];
          }
        }
        app.statsLoaded = true;
        if (cb) cb();
      });
    } catch (e) { if (cb) cb(); }
  }

  function notifyGameOver(result) {
    try {
      chrome.runtime.sendMessage({
        action: 'notify',
        title: 'Game over',
        message: result ? 'Result: ' + result : 'The game has finished.'
      });
    } catch (e) {}
  }

  /* ============================== ui css =========================== */

  var CSS = '' +
    '#cai-panel{position:fixed;z-index:99999;width:372px;max-width:96vw;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
    'color:#e8ecf8;background:linear-gradient(160deg,rgba(17,21,36,.97),rgba(10,12,22,.99));border:1px solid rgba(255,255,255,.09);' +
    'border-radius:16px;box-shadow:0 24px 70px rgba(0,0,0,.65),0 0 0 1px rgba(0,0,0,.4);backdrop-filter:blur(16px);' +
    'overflow:hidden;user-select:none;-webkit-user-select:none;font-size:12px;line-height:1.35;box-sizing:border-box}' +
    '#cai-panel *{box-sizing:border-box;font-family:inherit}' +
    '#cai-panel.cai-mini{width:52px!important;height:52px!important;border-radius:50%;cursor:pointer}' +
    '#cai-panel.cai-mini .cai-main,#cai-panel.cai-mini .cai-hdr .cai-head,#cai-panel.cai-mini .cai-hdr .cai-hbtns{display:none}' +
    '#cai-panel.cai-mini .cai-hdr{padding:0;height:100%;justify-content:center;border:0;background:none}' +
    '#cai-panel.cai-mini .cai-logo{font-size:26px}' +
    '#cai-panel.cai-mini #cai-resize{display:none}' +
    '.cai-hdr{display:flex;align-items:center;gap:9px;padding:11px 13px;cursor:grab;background:linear-gradient(135deg,rgba(109,124,255,.16),rgba(80,60,200,.07));border-bottom:1px solid rgba(255,255,255,.06)}' +
    '.cai-hdr:active{cursor:grabbing}' +
    '.cai-logo{font-size:24px;line-height:1;filter:drop-shadow(0 0 10px rgba(109,124,255,.55))}' +
    '.cai-head{flex:1;min-width:0}' +
    '.cai-title{font-size:13px;font-weight:700;letter-spacing:.2px;color:#fff;white-space:nowrap}' +
    '.cai-ver{font-size:9px;font-weight:700;color:#9aa4ff;background:rgba(109,124,255,.16);padding:1px 5px;border-radius:5px;margin-left:2px;vertical-align:1px}' +
    '.cai-sub{display:flex;align-items:center;gap:5px;font-size:10.5px;color:#8b93ab;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.cai-dot{width:6px;height:6px;border-radius:50%;background:#556;flex:0 0 auto;transition:.25s}' +
    '.cai-dot.on{background:#22e39a;box-shadow:0 0 8px #22e39a}' +
    '.cai-dot.busy{background:#ffb020;box-shadow:0 0 8px #ffb020;animation:cai-pulse 1s infinite}' +
    '.cai-dot.err{background:#ff5b6e;box-shadow:0 0 8px #ff5b6e}' +
    '@keyframes cai-pulse{0%,100%{opacity:1}50%{opacity:.35}}' +
    '.cai-hbtns{display:flex;gap:5px}' +
    '.cai-hbtn{width:24px;height:24px;border-radius:7px;border:1px solid rgba(255,255,255,.09);background:rgba(255,255,255,.05);color:#9aa3bd;cursor:pointer;font-size:13px;line-height:1;display:flex;align-items:center;justify-content:center;padding:0}' +
    '.cai-hbtn:hover{background:rgba(255,255,255,.12);color:#fff}' +
    '.cai-main{padding:11px 13px 9px;max-height:calc(78vh - 60px);overflow-y:auto;overflow-x:hidden}' +
    '.cai-main::-webkit-scrollbar{width:5px}.cai-main::-webkit-scrollbar-thumb{background:rgba(255,255,255,.14);border-radius:3px}' +
    '.cai-toprow{display:flex;gap:9px;margin-bottom:9px}' +
    '.cai-eval-wrap{flex:0 0 96px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);border-radius:11px;padding:8px 6px;text-align:center}' +
    '.cai-eval{font-family:ui-monospace,Consolas,monospace;font-size:19px;font-weight:800;letter-spacing:-.3px;color:#e8ecf8}' +
    '.cai-eval.pos{color:#22e39a}.cai-eval.neg{color:#ff5b6e}.cai-eval.mate{color:#ffb020}' +
    '.cai-eval-sub{font-size:9px;color:#7c849c;text-transform:uppercase;letter-spacing:.6px;margin-top:2px;white-space:nowrap}' +
    '.cai-best-wrap{flex:1;min-width:0;background:rgba(34,227,154,.07);border:1px solid rgba(34,227,154,.18);border-radius:11px;padding:7px 10px;display:flex;flex-direction:column;justify-content:center}' +
    '.cai-lbl{font-size:9px;color:#7c849c;text-transform:uppercase;letter-spacing:.8px}' +
    '.cai-best{font-family:ui-monospace,Consolas,monospace;font-size:20px;font-weight:800;color:#22e39a;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.cai-best-uci{font-family:ui-monospace,Consolas,monospace;font-size:9.5px;color:#6d7590;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.cai-insight{display:none;margin:-2px 0 8px;padding:6px 9px;border-radius:8px;font-size:10.5px;line-height:1.4;border:1px solid transparent}' +
    '.cai-insight.on{display:block}' +
    '.cai-insight.warn{background:rgba(255,91,110,.1);border-color:rgba(255,91,110,.3);color:#ffb3bb}' +
    '.cai-insight.good{background:rgba(34,227,154,.09);border-color:rgba(34,227,154,.25);color:#8ff2c9}' +
    '.cai-insight.info{background:rgba(109,124,255,.1);border-color:rgba(109,124,255,.28);color:#c3caff}' +
    '.cai-presets{display:flex;gap:5px;margin-bottom:8px}' +
    '.cai-presets button{flex:1;padding:6px 0;font-size:10.5px;font-weight:600;color:#9aa3bd;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);border-radius:8px;cursor:pointer;transition:.15s}' +
    '.cai-presets button:hover{color:#fff;background:rgba(255,255,255,.09)}' +
    '.cai-presets button.on{color:#fff;background:linear-gradient(135deg,#5a68ff,#7a5cff);border-color:transparent;box-shadow:0 4px 14px rgba(109,124,255,.35)}' +
    '.cai-actions{display:flex;gap:7px;margin-bottom:8px}' +
    '.cai-actions button{flex:1;padding:9px 0;border:none;border-radius:9px;font-size:12px;font-weight:700;cursor:pointer;transition:.15s;color:#fff}' +
    '.cai-primary{background:linear-gradient(135deg,#5a68ff,#7a5cff)}.cai-primary:hover{filter:brightness(1.1)}' +
    '.cai-primary.paused{background:linear-gradient(135deg,#3a4260,#2a3048);color:#b8c0d8}' +
    '.cai-auto{background:linear-gradient(135deg,#1f8f68,#176f51);color:#c9ffe9!important}' +
    '.cai-auto.on{background:linear-gradient(135deg,#22e39a,#12a874);color:#04231a!important;box-shadow:0 0 16px rgba(34,227,154,.35)}' +
    '.cai-switches{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:9px}' +
    '.cai-switches label{display:flex;align-items:center;gap:5px;font-size:10.5px;color:#9aa3bd;cursor:pointer;white-space:nowrap}' +
    '.cai-switches input{accent-color:#6d7cff;width:13px;height:13px;cursor:pointer}' +
    '.cai-tabs{display:flex;gap:2px;border-bottom:1px solid rgba(255,255,255,.07);margin-bottom:8px}' +
    '.cai-tabs button{flex:1;padding:7px 0;background:none;border:none;border-bottom:2px solid transparent;color:#6d7590;font-size:11px;font-weight:600;cursor:pointer}' +
    '.cai-tabs button:hover{color:#c3cae0}' +
    '.cai-tabs button.on{color:#fff;border-bottom-color:#6d7cff}' +
    '.cai-pane{max-height:190px;overflow-y:auto;overflow-x:hidden}' +
    '.cai-pane::-webkit-scrollbar{width:4px}.cai-pane::-webkit-scrollbar-thumb{background:rgba(255,255,255,.13);border-radius:2px}' +
    '.cai-pane[hidden]{display:none}' +
    '.cai-empty{padding:14px 6px;text-align:center;color:#5f677f;font-size:11px}' +
    '.cai-line{display:flex;align-items:center;gap:7px;padding:5px 7px;border-radius:7px;margin-bottom:3px;background:rgba(255,255,255,.025);border:1px solid transparent}' +
    '.cai-line.best{background:rgba(34,227,154,.07);border-color:rgba(34,227,154,.16)}' +
    '.cai-line .n{width:16px;height:16px;flex:0 0 auto;border-radius:4px;background:rgba(255,255,255,.07);color:#8b93ab;font-size:9px;font-weight:700;display:flex;align-items:center;justify-content:center}' +
    '.cai-line.best .n{background:rgba(34,227,154,.18);color:#22e39a}' +
    '.cai-line .sc{font-family:ui-monospace,Consolas,monospace;font-size:11px;font-weight:700;min-width:44px;flex:0 0 auto}' +
    '.cai-line .pv{font-family:ui-monospace,Consolas,monospace;font-size:10.5px;color:#b9c1d6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.cai-move{display:flex;gap:7px;padding:3px 6px;font-family:ui-monospace,Consolas,monospace;font-size:11px;border-radius:5px}' +
    '.cai-move:nth-child(odd){background:rgba(255,255,255,.02)}' +
    '.cai-move .mv{font-weight:700;color:#dfe5f5}.cai-move .mv.us{color:#22e39a}' +
    '.cai-move .no{color:#5f677f;min-width:22px}' +
    '.cai-move .q{font-size:9px;font-weight:800;margin-left:1px;opacity:.9}' +
    '.cai-move.inaccuracy .mv{color:#ffcf6b}.cai-move.inaccuracy .q{color:#ffcf6b}' +
    '.cai-move.mistake .mv{color:#ff9f6b}.cai-move.mistake .q{color:#ff9f6b}' +
    '.cai-move.blunder .mv{color:#ff5b6e}.cai-move.blunder .q{color:#ff5b6e}' +
    '.cai-move.brilliant .mv{color:#4fd1ff}.cai-move.brilliant .q{color:#4fd1ff}' +
    '.cai-row{margin-bottom:10px}' +
    '.cai-row .top{display:flex;justify-content:space-between;font-size:10.5px;color:#9aa3bd;margin-bottom:3px}' +
    '.cai-row .top b{color:#dfe5f5;font-weight:600}' +
    '.cai-row input[type=range]{width:100%;height:4px;-webkit-appearance:none;appearance:none;background:rgba(255,255,255,.11);border-radius:3px;outline:none}' +
    '.cai-row input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:13px;height:13px;border-radius:50%;background:#6d7cff;cursor:pointer;box-shadow:0 0 0 3px rgba(109,124,255,.2)}' +
    '.cai-row select{width:100%;padding:6px 8px;border-radius:7px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.09);color:#dfe5f5;font-size:11px;outline:none}' +
    '.cai-setbtns{display:flex;gap:6px;margin-top:2px}' +
    '.cai-setbtns button{flex:1;padding:7px 0;font-size:10.5px;font-weight:600;border-radius:7px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.05);color:#b9c1d6;cursor:pointer}' +
    '.cai-setbtns button:hover{background:rgba(255,255,255,.1);color:#fff}' +
    '.cai-keys{margin-top:10px;font-size:9.5px;color:#5a627a;line-height:1.7}' +
    '.cai-keys kbd{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.09);border-radius:4px;padding:0 4px;font-family:ui-monospace,monospace;font-size:9px;color:#9aa3bd}' +
    '.cai-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;padding-top:7px;border-top:1px solid rgba(255,255,255,.06);font-size:9.5px;color:#5f677f}' +
    '.cai-engine{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:72%}' +
    '.cai-stat{font-family:ui-monospace,monospace}' +
    '.cai-toast{position:absolute;left:10px;right:10px;bottom:10px;padding:8px 10px;border-radius:9px;font-size:11px;background:rgba(20,24,40,.98);border:1px solid rgba(109,124,255,.35);color:#dfe5f5;opacity:0;transform:translateY(6px);transition:.25s;pointer-events:none;z-index:3}' +
    '.cai-toast.show{opacity:1;transform:none}' +
    '.cai-toast.warn{border-color:rgba(255,176,32,.45)}' +
    '.cai-toast.error{border-color:rgba(255,91,110,.5)}' +
    '#cai-resize{position:absolute;right:3px;bottom:3px;width:14px;height:14px;cursor:nwse-resize;z-index:4;opacity:.5}' +
    '#cai-resize:after{content:"";position:absolute;right:2px;bottom:2px;width:7px;height:7px;border-right:2px solid #6d7590;border-bottom:2px solid #6d7590;border-radius:0 0 2px 0}' +
    '.cai-mini-ico{display:none}' +
    '@media (max-width:520px){#cai-panel{width:min(360px,96vw)}}';

  function injectCss() {
    if ($('cai-style')) return;
    var style = document.createElement('style');
    style.id = 'cai-style';
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  /* ============================== panel ============================ */

  function sliderRow(id, label, min, max, step, value, suffix) {
    return '<div class="cai-row">' +
      '<div class="top"><span>' + label + '</span><b><span id="' + id + '-val">' + value + '</span>' + (suffix || '') + '</b></div>' +
      '<input type="range" id="' + id + '" min="' + min + '" max="' + max + '" step="' + step + '" value="' + value + '">' +
      '</div>';
  }

  function panelHtml() {
    return '' +
      '<div class="cai-hdr" id="cai-hdr">' +
        '<div class="cai-logo">&#9822;</div>' +
        '<div class="cai-head">' +
          '<div class="cai-title">Chess AI Master <span class="cai-ver">v5.1.2</span></div>' +
          '<div class="cai-sub"><span class="cai-dot" id="cai-dot"></span><span id="cai-status">Starting…</span></div>' +
        '</div>' +
        '<div class="cai-hbtns">' +
          '<button class="cai-hbtn" id="cai-btn-min" title="Minimize (Ctrl+Shift+X)">&#8722;</button>' +
        '</div>' +
      '</div>' +
      '<div class="cai-main">' +
        '<div class="cai-toprow">' +
          '<div class="cai-eval-wrap"><div class="cai-eval" id="cai-eval">+0.00</div><div class="cai-eval-sub" id="cai-eval-sub">depth 0</div></div>' +
          '<div class="cai-best-wrap"><div class="cai-lbl">Best move</div><div class="cai-best" id="cai-best">&#8212;</div><div class="cai-best-uci" id="cai-best-uci">waiting for position</div></div>' +
        '</div>' +
        '<div class="cai-insight" id="cai-insight"></div>' +
        '<div class="cai-presets" id="cai-presets">' +
          '<button data-preset="instant">Instant</button>' +
          '<button data-preset="fast">Fast</button>' +
          '<button data-preset="strong">Strong</button>' +
          '<button data-preset="max">Max</button>' +
        '</div>' +
        '<div class="cai-actions">' +
          '<button class="cai-primary" id="cai-btn-run">Pause</button>' +
          '<button class="cai-auto on" id="cai-btn-auto">AUTO</button>' +
        '</div>' +
        '<div class="cai-switches">' +
          '<label><input type="checkbox" id="cai-chk-both"> Both sides</label>' +
          '<label><input type="checkbox" id="cai-chk-arrows" checked> Arrows</label>' +
          '<label><input type="checkbox" id="cai-chk-bar" checked> Eval bar</label>' +
        '</div>' +
        '<div class="cai-tabs" id="cai-tabs">' +
          '<button data-tab="lines" class="on">Lines</button>' +
          '<button data-tab="moves">Moves</button>' +
          '<button data-tab="settings">Settings</button>' +
        '</div>' +
        '<div class="cai-pane" data-pane="lines"><div class="cai-lines" id="cai-lines"><div class="cai-empty">Waiting for a position…</div></div></div>' +
        '<div class="cai-pane" data-pane="moves" hidden><div class="cai-moves" id="cai-moves"><div class="cai-empty">No moves yet</div></div></div>' +
        '<div class="cai-pane" data-pane="settings" hidden>' +
          sliderRow('cai-set-time', 'Think time', 60, 6000, 40, settings.movetime, ' ms') +
          sliderRow('cai-set-depth', 'Max depth', 4, 40, 1, settings.maxDepth, '') +
          sliderRow('cai-set-mpv', 'Lines (MultiPV)', 1, 5, 1, settings.multiPV, '') +
          sliderRow('cai-set-delay', 'Move delay', 0, 1500, 10, settings.moveDelay, ' ms') +
          '<div class="cai-row"><div class="top"><span>Engine</span></div>' +
            '<select id="cai-set-engine">' +
              '<option value="lite">Stockfish 19 Lite — fastest start</option>' +
              '<option value="full">Stockfish 19 full NNUE — max strength</option>' +
            '</select></div>' +
          '<div class="cai-switches" style="margin-bottom:9px">' +
            '<label><input type="checkbox" id="cai-chk-clock" checked> Clock aware</label>' +
            '<label><input type="checkbox" id="cai-chk-human"> Humanised</label>' +
            '<label><input type="checkbox" id="cai-chk-limit"> Limit Elo</label>' +
          '</div>' +
          '<div class="cai-switches" style="margin-bottom:9px">' +
            '<label><input type="checkbox" id="cai-chk-book" checked> Opening book</label>' +
            '<label><input type="checkbox" id="cai-chk-threats" checked> Threats</label>' +
            '<label><input type="checkbox" id="cai-chk-coach" checked> Coach</label>' +
          '</div>' +
          '<div class="cai-switches" style="margin-bottom:9px">' +
            '<label><input type="checkbox" id="cai-chk-pre" checked> Precompute</label>' +
            '<label><input type="checkbox" id="cai-chk-strength" checked> Strength first</label>' +
          '</div>' +
          '<div class="cai-setbtns">' +
            '<button id="cai-btn-restart">Restart engine</button>' +
            '<button id="cai-btn-export">Export</button>' +
            '<button id="cai-btn-resync">Resync</button>' +
          '</div>' +
          '<div class="cai-keys" id="cai-note"></div>' +
          '<div class="cai-keys">' +
            '<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> panel &nbsp; ' +
            '<kbd>S</kbd> start/stop &nbsp; <kbd>P</kbd> auto &nbsp; <kbd>A</kbd> arrows &nbsp; <kbd>E</kbd> bar' +
          '</div>' +
        '</div>' +
        '<div class="cai-foot"><span class="cai-engine" id="cai-engine">Stockfish starting…</span><span class="cai-stat" id="cai-stat">0 moves</span></div>' +
      '</div>' +
      '<div class="cai-toast" id="cai-toast"></div>' +
      '<div id="cai-resize" title="Resize"></div>';
  }

  function createPanel() {
    if ($('cai-panel')) { app.panel = $('cai-panel'); return; }
    injectCss();
    var panel = document.createElement('div');
    panel.id = 'cai-panel';
    panel.innerHTML = panelHtml();
    (document.body || document.documentElement).appendChild(panel);
    app.panel = panel;

    var p = settings.panel || {};
    if (p.left !== null && p.left !== undefined && p.left !== '') panel.style.left = p.left;
    else panel.style.left = Math.max(8, window.innerWidth - 392) + 'px';
    if (p.top !== null && p.top !== undefined && p.top !== '') panel.style.top = p.top;
    else panel.style.top = '84px';
    if (p.width) panel.style.width = clamp(parseInt(p.width, 10) || 372, 320, Math.min(560, window.innerWidth - 16)) + 'px';
    if (p.minimized) panel.classList.add('cai-mini');

    bindPanel(panel);
    clampPanel();
  }

  function clampPanel() {
    var panel = app.panel;
    if (!panel) return;
    var r = panel.getBoundingClientRect();
    var left = clamp(r.left, 0, Math.max(0, window.innerWidth - r.width));
    var top = clamp(r.top, 0, Math.max(0, window.innerHeight - r.height));
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  function setStatus(text) {
    app.statusText = text;
    var el = $('cai-status');
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setDot(kind) {
    var dot = $('cai-dot');
    if (!dot) return;
    dot.className = 'cai-dot' + (kind ? ' ' + kind : '');
  }

  function toast(message, kind) {
    var el = $('cai-toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'cai-toast show' + (kind ? ' ' + kind : '');
    if (app.toastTimer) clearTimeout(app.toastTimer);
    app.toastTimer = setTimeout(function () {
      el.className = 'cai-toast' + (kind ? ' ' + kind : '');
    }, 3200);
  }

  /* ============================ rendering ========================== */

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function whiteScore(line) {
    if (!line || line.score === undefined || line.score === null) return null;
    var turn = String(line.fen || '').split(' ')[1] || 'w';
    return { type: line.scoreType || 'cp', value: turn === 'b' ? -line.score : line.score };
  }

  function fmtScore(s) {
    if (!s) return '—';
    if (s.type === 'mate') {
      if (!s.value) return '#';
      return (s.value > 0 ? '+' : '-') + 'M' + Math.abs(s.value);
    }
    var v = s.value / 100;
    return (v > 0 ? '+' : '') + v.toFixed(2);
  }

  function cpOfWhite(s) {
    if (!s) return null;
    if (s.type === 'mate') return s.value > 0 ? 1500 : -1500;
    return s.value;
  }

  function fmtNps(n) {
    if (!n) return '0';
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'K';
    return String(n);
  }

  function linePvSan(line, limit) {
    if (!line || !line.pv || !line.pv.length) return '';
    var fen = line.fen || currentFen();
    if (!fen) return line.pv.slice(0, limit || 8).join(' ');
    var san = Chess.pvToSan(fen, line.pv, limit || 8);
    return san.length ? san.join(' ') : line.pv.slice(0, limit || 8).join(' ');
  }

  function primaryLine() {
    var lines = sortedLines();
    return lines.length ? lines[0] : null;
  }

  function queueRender() {
    if (app.renderQueued) return;
    app.renderQueued = true;
    var run = function () {
      app.renderQueued = false;
      render();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  var PIECE_NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen' };

  function pieceDesc(t) {
    return (PIECE_NAMES[t.piece] || 'piece') + ' on ' + t.square;
  }

  /* One line that tells the player the most useful thing right now:
     a coach verdict on the last move, or a hanging piece. */
  function renderInsight() {
    var el = $('cai-insight');
    if (!el) return;
    var text = '';
    var kind = '';

    var note = app.coachNote;
    if (settings.coach && note && Date.now() - note.at < 8000) {
      text = note.text;
      if (note.kind === 'blunder' || note.kind === 'mistake') { kind = 'warn'; text = '⚠ ' + text; }
      else if (note.kind === 'inaccuracy') { kind = 'warn'; text = '△ ' + text; }
      else if (note.kind === 'brilliant') { kind = 'info'; text = '★ ' + text; }
      else { kind = 'info'; }
    }

    if (!text && settings.showThreats) {
      var t = threatData();
      if (t.mine.length) {
        text = '⚠ Your ' + pieceDesc(t.mine[0]) + ' is undefended';
        kind = 'warn';
        if (t.mine.length > 1) text += ' (+' + (t.mine.length - 1) + ' more)';
      } else if (t.theirs.length) {
        text = '⚡ Their ' + pieceDesc(t.theirs[0]) + ' is loose';
        kind = 'good';
      }
    }

    if (!text) {
      el.className = 'cai-insight';
      app.insightKind = '';
      if (el.textContent) el.textContent = '';
      return;
    }
    el.className = 'cai-insight on ' + kind;
    app.insightKind = kind;
    if (el.textContent !== text) el.textContent = text;
  }

  function render() {
    if (!app.panel) return;

    var line = primaryLine();
    var score = whiteScore(line);
    var evalEl = $('cai-eval');
    if (evalEl) {
      evalEl.textContent = score ? fmtScore(score) : '+0.00';
      evalEl.className = 'cai-eval' + (!score ? '' : (score.type === 'mate' ? ' mate' : (score.value > 0 ? ' pos' : score.value < 0 ? ' neg' : '')));
    }

    var sub = '';
    if (app.bookMove) {
      sub = 'book move';
    } else if (line) {
      sub = 'depth ' + (line.depth || 0);
      if (line.nps) sub += ' • ' + fmtNps(line.nps) + ' nps';
    } else {
      sub = app.engineState === 'ready' ? 'thinking…' : 'starting…';
    }
    setText('cai-eval-sub', sub);

    var bestUci = app.best ? app.best.uci : (line && line.pv && line.pv[0] ? line.pv[0] : null);
    var bestSan = '—';
    if (bestUci) {
      var fenForSan = (app.best && app.best.fen) || (line && line.fen) || currentFen();
      var arr = fenForSan ? Chess.pvToSan(fenForSan, [bestUci], 1) : [];
      bestSan = arr.length ? arr[0] : bestUci;
    }
    setText('cai-best', bestSan);
    setText('cai-best-uci', bestUci ? bestUci + (app.best && app.best.book ? '  • book' : (app.best && app.best.precomputed ? '  • precomputed' : '')) : 'waiting for position');

    renderInsight();

    setEvalBar(score ? cpOfWhite(score) : null);

    /* lines */
    var linesEl = $('cai-lines');
    if (linesEl) {
      var ls = sortedLines();
      if (!ls.length) {
        linesEl.innerHTML = '<div class="cai-empty">' +
          (app.engineState === 'ready' ? (app.state && app.state.over ? 'Game over' : 'Thinking…') : 'Engine starting…') +
          '</div>';
      } else {
        var html = '';
        var count = Math.min(4, ls.length);
        for (var i = 0; i < count; i++) {
          var l = ls[i];
          var s = whiteScore(l);
          var color = !s ? '#8b93ab' : (s.type === 'mate' ? '#ffb020' : (s.value > 0 ? '#22e39a' : s.value < 0 ? '#ff5b6e' : '#8b93ab'));
          html += '<div class="cai-line' + (i === 0 ? ' best' : '') + '">' +
            '<div class="n">' + (i + 1) + '</div>' +
            '<div class="sc" style="color:' + color + '">' + fmtScore(s) + '</div>' +
            '<div class="pv">' + escapeHtml(linePvSan(l, 10)) + '</div>' +
            '</div>';
        }
        linesEl.innerHTML = html;
      }
    }

    /* moves */
    var movesEl = $('cai-moves');
    if (movesEl) {
      if (!app.log.length) {
        movesEl.innerHTML = '<div class="cai-empty">No moves yet</div>';
      } else {
        var mhtml = '';
        var start = Math.max(0, app.log.length - 40);
        for (var j = start; j < app.log.length; j++) {
          var entry = app.log[j];
          var full = 1;
          try {
            var parts = String(entry.fen || '').split(' ');
            full = parseInt(parts[5] || '1', 10) || 1;
          } catch (e) {}
          var isUs = entry.color === ourColor();
          var no = entry.color === 'b' ? Math.max(1, full - 1) : full;
          var qcls = entry.quality ? ' ' + entry.quality : '';
          mhtml += '<div class="cai-move' + qcls + '">' +
            '<span class="no">' + no + (entry.color === 'b' ? '…' : '.') + '</span>' +
            '<span class="mv' + (isUs ? ' us' : '') + '">' + escapeHtml(entry.san) + '</span>' +
            (entry.mark ? '<span class="q">' + escapeHtml(entry.mark) + '</span>' : '') +
            '</div>';
        }
        movesEl.innerHTML = mhtml;
        movesEl.scrollTop = movesEl.scrollHeight;
      }
    }

    /* controls */
    var runBtn = $('cai-btn-run');
    if (runBtn) {
      runBtn.textContent = settings.running ? 'Pause' : 'Start';
      runBtn.className = 'cai-primary' + (settings.running ? '' : ' paused');
    }
    var autoBtn = $('cai-btn-auto');
    if (autoBtn) {
      autoBtn.textContent = settings.autoPlay ? 'AUTO ON' : 'AUTO OFF';
      autoBtn.className = 'cai-auto' + (settings.autoPlay ? ' on' : '');
    }

    var presetsEl = $('cai-presets');
    if (presetsEl) {
      var btns = presetsEl.querySelectorAll('button');
      for (var b = 0; b < btns.length; b++) {
        var on = btns[b].getAttribute('data-preset') === settings.preset;
        btns[b].className = on ? 'on' : '';
      }
    }

    var chkBoth = $('cai-chk-both');
    if (chkBoth) chkBoth.checked = !!settings.playBothSides;
    var chkArrows = $('cai-chk-arrows');
    if (chkArrows) chkArrows.checked = !!settings.showArrows;
    var chkBar = $('cai-chk-bar');
    if (chkBar) chkBar.checked = !!settings.showEvalBar;
    var chkClock = $('cai-chk-clock');
    if (chkClock) chkClock.checked = !!settings.clockAware;
    var chkHuman = $('cai-chk-human');
    if (chkHuman) chkHuman.checked = !!settings.humanize;
    var chkLimit = $('cai-chk-limit');
    if (chkLimit) chkLimit.checked = !!settings.limitStrength;
    var chkBook = $('cai-chk-book');
    if (chkBook) chkBook.checked = !!settings.openingBook;
    var chkThreats = $('cai-chk-threats');
    if (chkThreats) chkThreats.checked = !!settings.showThreats;
    var chkCoach = $('cai-chk-coach');
    if (chkCoach) chkCoach.checked = !!settings.coach;
    var chkPre = $('cai-chk-pre');
    if (chkPre) chkPre.checked = !!settings.precompute;
    var chkStrength = $('cai-chk-strength');
    if (chkStrength) chkStrength.checked = !!settings.strengthFirst;

    var engSel = $('cai-set-engine');
    if (engSel) engSel.value = settings.preferFullEngine ? 'full' : 'lite';

    var engineEl = $('cai-engine');
    if (engineEl) {
      var label = app.engineLabel || 'Stockfish 19';
      engineEl.textContent = label + (app.stats.moves ? ' • ' + app.stats.moves + ' moves' : '');
    }

    var statEl = $('cai-stat');
    if (statEl) statEl.textContent = app.stats.games + ' games';

    var noteEl = $('cai-note');
    if (noteEl) {
      var bstat = (typeof CAI_Book !== 'undefined' && CAI_Book.map) ? CAI_Book.stats : null;
      var noteTxt = 'Book: ' + (bstat ? bstat.lines + ' lines / ' + bstat.positions + ' positions' : 'loading') +
        ' • engine ' + (app.engineBuild || 'Stockfish 19').replace(/^Stockfish\s*/, 'SF ');
      if (noteEl.textContent !== noteTxt) noteEl.textContent = noteTxt;
    }

    var dot = 'on';
    if (app.engineState === 'error') dot = 'err';
    else if (app.engineState === 'boot' || app.searching) dot = 'busy';
    else if (!app.state || !app.state.board) dot = '';
    setDot(dot);

    if (settings.showArrows) {
      var arrowKey = sortedLines().slice(0, 3).map(function (l) { return (l.pv && l.pv[0]) || ''; }).join(',');
      if (arrowKey !== app.lastArrowKey) {
        app.lastArrowKey = arrowKey;
        renderArrows();
      }
    } else if (app.lastArrowKey !== '') {
      app.lastArrowKey = '';
      clearArrows();
    }

    positionEvalBar();
  }

  /* ============================ controls =========================== */

  function saveAndRender() {
    saveSettings();
    queueRender();
  }

  function applyPreset(name) {
    var p = PRESETS[name];
    if (!p) return;
    settings.preset = name;
    settings.movetime = p.movetime;
    settings.maxDepth = p.maxDepth;
    settings.moveDelay = p.moveDelay;
    syncSettingsInputs();
    saveAndRender();
    scheduleSearch(0, true);
    maybeAutoPlay();
  }

  function syncSettingsInputs() {
    var pairs = [
      ['cai-set-time', 'movetime', 60, 6000],
      ['cai-set-depth', 'maxDepth', 4, 40],
      ['cai-set-mpv', 'multiPV', 1, 5],
      ['cai-set-delay', 'moveDelay', 0, 1500]
    ];
    for (var i = 0; i < pairs.length; i++) {
      var el = $(pairs[i][0]);
      if (!el) continue;
      var value = clamp(settings[pairs[i][1]] | 0, pairs[i][2], pairs[i][3]);
      if (document.activeElement !== el) el.value = value;
      var val = $(pairs[i][0] + '-val');
      if (val) val.textContent = value;
    }
  }

  function toggleRunning(force) {
    settings.running = force === undefined ? !settings.running : !!force;
    if (!settings.running) {
      if (app.engine) app.engine.stop();
      app.searching = false;
      clearArrows();
      setStatus('Paused');
    } else {
      setStatus('Running');
      scheduleSearch(0, true);
      maybeAutoPlay();
    }
    saveAndRender();
  }

  function toggleAuto(force) {
    settings.autoPlay = force === undefined ? !settings.autoPlay : !!force;
    if (settings.autoPlay && settings.running) scheduleSearch(0, true);
    setStatus(settings.autoPlay ? 'Auto play on' : 'Auto play off');
    saveAndRender();
  }

  function applyMultiPV() {
    if (app.engine) app.engine.configure({ multiPV: settings.multiPV });
    app.searchKey = '';
    scheduleSearch(0, true);
  }

  function restartEngine() {
    setStatus('Restarting engine…');
    startEngine();
  }

  function resync() {
    app.lastStateKey = '';
    app.syncOk = false;
    app.playedKey = '';
    app.pendingPlay = null;
    bridge.requestState();
    toast('Board state requested again');
  }

  function pgnFromLog() {
    var parts = [];
    var started = false;
    for (var i = 0; i < app.log.length; i++) {
      var e = app.log[i];
      var full = moveNumberOf(e.fen);
      var no = e.color === 'b' ? Math.max(1, full - 1) : full;
      var tok = e.san + (e.mark || '');
      if (e.color === 'w') {
        parts.push(no + '.');
        started = true;
      } else if (!started) {
        parts.push(no + '...');
        started = true;
      }
      parts.push(tok);
    }
    return parts.join(' ');
  }

  function exportAnalysis() {
    try {
      var fen = currentFen() || '(no position)';
      var txt = 'Chess AI Master — analysis export\n' + new Date().toLocaleString() + '\n\n';
      txt += 'Position: ' + fen + '\n';
      txt += 'Engine:   ' + (app.engineBuild || app.engineLabel || 'Stockfish') + '\n';
      txt += 'Lines:\n';
      var ls = sortedLines();
      for (var i = 0; i < ls.length; i++) {
        var l = ls[i];
        txt += '  #' + (l.multipv || i + 1) + '  ' + fmtScore(whiteScore(l)) + '  depth ' + (l.depth || 0) +
          '  ' + linePvSan(l, 30) + '\n';
      }
      txt += '\nMoves (PGN):\n  ' + (pgnFromLog() || '(none)') + '\n';
      txt += '\nThreats:\n  ' + (($('cai-insight') && $('cai-insight').textContent) || 'none') + '\n';

      var blob = new Blob([txt], { type: 'text/plain' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'chess-ai-analysis.txt';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        try { URL.revokeObjectURL(a.href); } catch (e) {}
        a.remove();
      }, 2000);
      toast('Analysis exported');
    } catch (e) {
      toast('Export failed', 'error');
    }
  }

  function bindPanel(panel) {
    var hdr = $('cai-hdr');
    if (hdr) {
      hdr.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        if (e.target.closest('button')) return;
        e.preventDefault();
        var startX = e.clientX, startY = e.clientY;
        var rect = panel.getBoundingClientRect();
        var baseLeft = rect.left, baseTop = rect.top;
        var moved = false;
        panel.style.transition = 'none';

        function move(ev) {
          var dx = ev.clientX - startX;
          var dy = ev.clientY - startY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
          if (!moved) return;
          panel.style.left = clamp(baseLeft + dx, 0, Math.max(0, window.innerWidth - panel.offsetWidth)) + 'px';
          panel.style.top = clamp(baseTop + dy, 0, Math.max(0, window.innerHeight - panel.offsetHeight)) + 'px';
        }
        function up() {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          panel.style.transition = '';
          if (moved) {
            settings.panel.left = panel.style.left;
            settings.panel.top = panel.style.top;
            saveSettings();
          } else if (panel.classList.contains('cai-mini')) {
            toggleMini(false);
          }
        }
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
      });
    }

    var minBtn = $('cai-btn-min');
    if (minBtn) {
      minBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleMini();
      });
    }

    var resize = $('cai-resize');
    if (resize) {
      resize.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        var startX = e.clientX;
        var startW = panel.offsetWidth;
        function move(ev) {
          panel.style.width = clamp(startW + (ev.clientX - startX), 320, Math.min(560, window.innerWidth - 16)) + 'px';
        }
        function up() {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          settings.panel.width = panel.offsetWidth;
          saveSettings();
        }
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
      });
    }

    var runBtn = $('cai-btn-run');
    if (runBtn) runBtn.addEventListener('click', function () { toggleRunning(); });
    var autoBtn = $('cai-btn-auto');
    if (autoBtn) autoBtn.addEventListener('click', function () { toggleAuto(); });

    var presets = $('cai-presets');
    if (presets) {
      presets.addEventListener('click', function (e) {
        var btn = e.target.closest('button[data-preset]');
        if (btn) applyPreset(btn.getAttribute('data-preset'));
      });
    }

    var tabs = $('cai-tabs');
    if (tabs) {
      tabs.addEventListener('click', function (e) {
        var btn = e.target.closest('button[data-tab]');
        if (!btn) return;
        var name = btn.getAttribute('data-tab');
        var all = tabs.querySelectorAll('button');
        for (var i = 0; i < all.length; i++) all[i].className = all[i] === btn ? 'on' : '';
        var panes = panel.querySelectorAll('.cai-pane');
        for (var j = 0; j < panes.length; j++) {
          panes[j].hidden = panes[j].getAttribute('data-pane') !== name;
        }
        if (name === 'settings') syncSettingsInputs();
      });
    }

    var chkBoth = $('cai-chk-both');
    if (chkBoth) chkBoth.addEventListener('change', function () {
      settings.playBothSides = this.checked;
      saveAndRender();
      maybeAutoPlay();
    });
    var chkArrows = $('cai-chk-arrows');
    if (chkArrows) chkArrows.addEventListener('change', function () {
      settings.showArrows = this.checked;
      app.lastArrowKey = '';
      saveAndRender();
    });
    var chkBar = $('cai-chk-bar');
    if (chkBar) chkBar.addEventListener('change', function () {
      settings.showEvalBar = this.checked;
      positionEvalBar();
      saveAndRender();
    });
    var chkClock = $('cai-chk-clock');
    if (chkClock) chkClock.addEventListener('change', function () {
      settings.clockAware = this.checked;
      saveAndRender();
    });
    var chkHuman = $('cai-chk-human');
    if (chkHuman) chkHuman.addEventListener('change', function () {
      settings.humanize = this.checked;
      saveAndRender();
    });
    var chkLimit = $('cai-chk-limit');
    if (chkLimit) chkLimit.addEventListener('change', function () {
      settings.limitStrength = this.checked;
      if (settings.limitStrength) {
        settings.elo = 2400;
        settings.skill = 12;
      } else {
        settings.elo = 2800;
        settings.skill = 20;
      }
      if (app.engine) app.engine.configure(engineSettingsPayload());
      saveAndRender();
      scheduleSearch(0, true);
    });

    var chkBook = $('cai-chk-book');
    if (chkBook) chkBook.addEventListener('change', function () {
      settings.openingBook = this.checked;
      app.searchKey = '';
      saveAndRender();
      scheduleSearch(0, true);
    });
    var chkThreats = $('cai-chk-threats');
    if (chkThreats) chkThreats.addEventListener('change', function () {
      settings.showThreats = this.checked;
      app.threatKey = '';
      saveAndRender();
    });
    var chkCoach = $('cai-chk-coach');
    if (chkCoach) chkCoach.addEventListener('change', function () {
      settings.coach = this.checked;
      if (!this.checked) app.coachNote = null;
      saveAndRender();
    });
    var chkPre = $('cai-chk-pre');
    if (chkPre) chkPre.addEventListener('change', function () {
      settings.precompute = this.checked;
      if (!this.checked) app.pre = null;
      saveAndRender();
    });
    var chkStrength = $('cai-chk-strength');
    if (chkStrength) chkStrength.addEventListener('change', function () {
      settings.strengthFirst = this.checked;
      saveAndRender();
      scheduleSearch(0, true);
    });

    var timeEl = $('cai-set-time');
    if (timeEl) timeEl.addEventListener('input', function () {
      settings.movetime = parseInt(this.value, 10);
      settings.preset = 'custom';
      var v = $('cai-set-time-val');
      if (v) v.textContent = settings.movetime;
      saveSettings();
      queueRender();
    });
    if (timeEl) timeEl.addEventListener('change', function () { scheduleSearch(0, true); });

    var depthEl = $('cai-set-depth');
    if (depthEl) depthEl.addEventListener('input', function () {
      settings.maxDepth = parseInt(this.value, 10);
      settings.preset = 'custom';
      var v = $('cai-set-depth-val');
      if (v) v.textContent = settings.maxDepth;
      saveSettings();
      queueRender();
    });
    if (depthEl) depthEl.addEventListener('change', function () { scheduleSearch(0, true); });

    var mpvEl = $('cai-set-mpv');
    if (mpvEl) mpvEl.addEventListener('input', function () {
      settings.multiPV = parseInt(this.value, 10);
      var v = $('cai-set-mpv-val');
      if (v) v.textContent = settings.multiPV;
      saveSettings();
      queueRender();
    });
    if (mpvEl) mpvEl.addEventListener('change', function () { applyMultiPV(); });

    var delayEl = $('cai-set-delay');
    if (delayEl) delayEl.addEventListener('input', function () {
      settings.moveDelay = parseInt(this.value, 10);
      var v = $('cai-set-delay-val');
      if (v) v.textContent = settings.moveDelay;
      saveSettings();
      queueRender();
    });

    var engSel = $('cai-set-engine');
    if (engSel) engSel.addEventListener('change', function () {
      settings.preferFullEngine = this.value === 'full';
      saveSettings();
      if (settings.preferFullEngine && !app.fullEngineAvailable) {
        toast('Full build not found — Lite will be used', 'warn');
      } else if (settings.preferFullEngine) {
        toast('Loading full NNUE (uses ~1 GB RAM)…');
      }
      restartEngine();
    });

    var restartBtn = $('cai-btn-restart');
    if (restartBtn) restartBtn.addEventListener('click', restartEngine);
    var exportBtn = $('cai-btn-export');
    if (exportBtn) exportBtn.addEventListener('click', exportAnalysis);
    var resyncBtn = $('cai-btn-resync');
    if (resyncBtn) resyncBtn.addEventListener('click', resync);

    syncSettingsInputs();
  }

  function toggleMini(force) {
    var panel = app.panel;
    if (!panel) return;
    var mini = force === undefined ? !panel.classList.contains('cai-mini') : !!force;
    panel.classList.toggle('cai-mini', mini);
    settings.panel.minimized = mini;
    saveSettings();
    if (!mini) {
      clampPanel();
      queueRender();
    }
  }

  /* =========================== shortcuts =========================== */

  function bindShortcuts() {
    document.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      var code = e.code;
      if (code === 'KeyX') {
        e.preventDefault(); e.stopPropagation();
        toggleMini();
      } else if (code === 'KeyS') {
        e.preventDefault(); e.stopPropagation();
        toggleRunning();
      } else if (code === 'KeyP') {
        e.preventDefault(); e.stopPropagation();
        toggleAuto();
      } else if (code === 'KeyA') {
        e.preventDefault(); e.stopPropagation();
        settings.showArrows = !settings.showArrows;
        app.lastArrowKey = '';
        saveAndRender();
      } else if (code === 'KeyE') {
        e.preventDefault(); e.stopPropagation();
        settings.showEvalBar = !settings.showEvalBar;
        positionEvalBar();
        saveAndRender();
      }
    }, true);
  }

  /* ============================ messaging ========================== */

  function statusSnapshot() {
    var line = primaryLine();
    return {
      ok: true,
      board: !!app.board,
      fen: currentFen(),
      turn: app.state ? app.state.turn : null,
      ourColor: ourColor(),
      ourTurn: isOurTurn(),
      over: !!(app.state && app.state.over),
      engine: app.engineLabel || '',
      engineBuild: app.engineBuild || '',
      engineState: app.engineState,
      running: !!settings.running,
      autoPlay: !!settings.autoPlay,
      preset: settings.preset,
      depth: line ? line.depth || 0 : 0,
      best: app.best ? app.best.uci : null,
      bestSan: (function () {
        var u = app.best && app.best.uci;
        if (!u) return null;
        var f = app.best.fen || currentFen();
        var arr = f ? Chess.pvToSan(f, [u], 1) : [];
        return arr.length ? arr[0] : u;
      })(),
      score: line ? fmtScore(whiteScore(line)) : null,
      book: !!(app.best && app.best.book),
      precomputed: !!(app.best && app.best.precomputed),
      coach: app.coachNote ? app.coachNote.text : null,
      insight: ($('cai-insight') && $('cai-insight').textContent) || null,
      insightKind: app.insightKind || '',
      lines: sortedLines().slice(0, 3).map(function (l) {
        return { score: fmtScore(whiteScore(l)), depth: l.depth || 0, pv: linePvSan(l, 10) };
      }),
      stats: app.stats,
      settings: {
        movetime: settings.movetime,
        maxDepth: settings.maxDepth,
        multiPV: settings.multiPV,
        moveDelay: settings.moveDelay,
        showArrows: settings.showArrows,
        showEvalBar: settings.showEvalBar,
        playBothSides: settings.playBothSides,
        clockAware: settings.clockAware,
        humanize: settings.humanize,
        openingBook: settings.openingBook,
        precompute: settings.precompute,
        coach: settings.coach,
        showThreats: settings.showThreats,
        strengthFirst: settings.strengthFirst,
        preset: settings.preset
      }
    };
  }

  function applyExternalSetting(key, value) {
    switch (key) {
      case 'autoPlay': toggleAuto(!!value); break;
      case 'running': toggleRunning(!!value); break;
      case 'showArrows':
        settings.showArrows = !!value;
        app.lastArrowKey = '';
        saveAndRender();
        break;
      case 'showEvalBar':
        settings.showEvalBar = !!value;
        positionEvalBar();
        saveAndRender();
        break;
      case 'playBothSides':
        settings.playBothSides = !!value;
        saveAndRender();
        maybeAutoPlay();
        break;
      case 'clockAware':
        settings.clockAware = !!value;
        saveAndRender();
        break;
      case 'humanize':
        settings.humanize = !!value;
        saveAndRender();
        break;
      case 'preset': applyPreset(String(value)); break;
      case 'openingBook':
        settings.openingBook = !!value;
        app.searchKey = '';
        saveAndRender();
        scheduleSearch(0, true);
        break;
      case 'showThreats':
        settings.showThreats = !!value;
        app.threatKey = '';
        saveAndRender();
        break;
      case 'coach':
        settings.coach = !!value;
        if (!settings.coach) app.coachNote = null;
        saveAndRender();
        break;
      case 'precompute':
        settings.precompute = !!value;
        if (!settings.precompute) app.pre = null;
        saveAndRender();
        break;
      case 'strengthFirst':
        settings.strengthFirst = !!value;
        saveAndRender();
        scheduleSearch(0, true);
        break;
      case 'movetime':
      case 'maxDepth':
      case 'multiPV':
      case 'moveDelay':
        settings[key] = parseInt(value, 10);
        settings.preset = 'custom';
        syncSettingsInputs();
        saveAndRender();
        if (key === 'multiPV') applyMultiPV();
        else scheduleSearch(0, true);
        break;
      default:
        return false;
    }
    return true;
  }

  function bindMessages() {
    try {
      chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
        if (!msg || !msg.action) return;
        if (msg.action === 'getStatus') {
          sendResponse(statusSnapshot());
          return true;
        }
        if (msg.action === 'setSetting') {
          var applied = applyExternalSetting(msg.key, msg.value);
          sendResponse({ ok: applied, status: statusSnapshot() });
          return true;
        }
        if (msg.action === 'openPanel') {
          toggleMini(false);
          sendResponse({ ok: true });
          return true;
        }
        if (msg.action === 'exportAnalysis') {
          exportAnalysis();
          sendResponse({ ok: true });
          return true;
        }
        if (msg.action === 'resync') {
          resync();
          sendResponse({ ok: true });
          return true;
        }
        if (msg.action === 'restartEngine') {
          restartEngine();
          sendResponse({ ok: true });
          return true;
        }
        return;
      });
    } catch (e) {}

    try {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || !changes[STORAGE_KEY]) return;
        var next = deepMerge(DEFAULTS, changes[STORAGE_KEY].newValue || {});
        var prevFull = settings.preferFullEngine;
        settings = next;
        syncSettingsInputs();
        if (app.engine) app.engine.configure(engineSettingsPayload());
        if (prevFull !== settings.preferFullEngine) restartEngine();
        queueRender();
      });
    } catch (e) {}
  }

  /* ============================ main loop ========================== */

  function tick() {
    ensureBoard();
    if (app.board) {
      ensureOverlay();
      ensureEvalBar();
      positionEvalBar();
    }
    bridge.requestState();

    if (app.pendingPlay && Date.now() - app.pendingPlay.at > 14000) {
      app.playedKey = app.pendingPlay.key;
      app.pendingPlay = null;
      toast('Move timed out', 'warn');
    }

    if (settings.running && app.state && !app.state.over) {
      var key = fenKey(currentFen());
      if (!app.searching) {
        if (key && key !== app.searchKey) scheduleSearch(0, false);
        else if (key && !app.best && Date.now() - (app.searchStartedAt || 0) > 6000) scheduleSearch(0, true);
      } else if (key === app.searchKey) {
        /* Belt and braces: no search may outlive its hard timeout by more
           than a grace period, no matter what happens inside the engine. */
        var ceiling = Math.max(20000, (app.searchHardLimit || 0) + 4000);
        if (Date.now() - (app.searchStartedAt || 0) > ceiling) rescueSearch('watchdog');
      }
    }

    /* No working engine must never mean a missed turn: once the engine has
       definitively failed, fall back to a locally computed legal move so the
       game always continues. (During normal boot this never fires.) */
    if (settings.running && settings.autoPlay && !app.pendingPlay && isOurTurn() && app.engineState === 'error') {
      emergencyMove('no-engine');
    }

    if (!bridge.ready && Date.now() - app.bootAt > 2500) {
      domOnlyState();
      setStatus('Reading board from page');
      if (!app.nextBridgeAt || Date.now() > app.nextBridgeAt) {
        app.nextBridgeAt = Date.now() + 2500;
        var stale = document.getElementById('cai-page-bridge');
        if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
        injectPageBridge();
      }
    } else if (!app.board && settings.running) {
      setStatus('Open a chess game');
    } else if (!bridge.ready && settings.running) {
      setStatus('Connecting to board…');
    }
  }

  /* Last-resort state source: parse the pieces straight out of the DOM.
     Analysis still works even if the page bridge is blocked. */
  function domOnlyState() {
    if (!app.board) return;
    var placement = readDomPlacement();
    if (!placement) return;
    if (!app.syncOk) {
      try {
        app.synced.load(placementToFen(placement, app.lastTurn || 'w'));
        app.syncOk = true;
        app.syncSource = 'dom-only';
        app.lastStateKey = '';
      } catch (e) {
        return;
      }
    } else {
      syncFromDom();
    }
    var fen = currentFen();
    if (!fen) return;
    var turn = fen.split(' ')[1];
    var color = boardFlipped() ? 'b' : 'w';
    onPageState({
      fen: fen,
      turn: turn,
      color: color,
      playingAs: null,
      orientation: color,
      isPlayerTurn: turn === color,
      legal: null,
      over: false,
      board: true,
      boardApi: false
    });
  }

  function init() {
    app.bootAt = Date.now();
    if (typeof CAI_Book !== 'undefined') {
      try { CAI_Book.build(Chess); } catch (e) {}
    }
    loadSettings(function () {
      app.running = settings.running;
      loadStats(function () {
        injectCss();
        createPanel();
        probeFullEngine();
        bindShortcuts();
        bindMessages();
        startEngine();
        bridge.requestState();
        queueRender();
        setInterval(tick, 450);
        window.addEventListener('resize', function () {
          positionEvalBar();
          clampPanel();
        });
        window.addEventListener('scroll', positionEvalBar, true);

        setTimeout(bridge.requestState, 300);
        setTimeout(bridge.requestState, 1200);
        setTimeout(function () {
          if (!bridge.ready) setStatus('Bridge blocked — reload the page');
        }, 2600);
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  /* Re-attach after chess.com's SPA navigation. */
  var lastHref = location.href;
  setInterval(function () {
    if (location.href !== lastHref) {
      lastHref = location.href;
      app.board = null;
      app.svg = null;
      app.lastStateKey = '';
      app.searchKey = '';
      app.best = null;
      app.lines = {};
      app.log = [];
      app.playedKey = '';
      app.gameOverKey = '';
      clearArrows();
      ensureBoard();
      bridge.requestState();
      queueRender();
      setTimeout(function () { scheduleSearch(0, true); }, 700);
    }
  }, 800);

  /* Support / smoke-test handle. It exposes no privileges: only references to
     the already-running objects in this isolated world. */
  try {
    window.__caiDebug = {
      app: app,
      bridge: bridge,
      get settings() { return settings; },
      scheduleSearch: scheduleSearch,
      maybeAutoPlay: maybeAutoPlay,
      startEngine: startEngine
    };
  } catch (e) {}
})();
