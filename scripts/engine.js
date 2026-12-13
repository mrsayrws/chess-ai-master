/*
 * Chess AI Master - Engine Manager (v5)
 * ------------------------------------------------------------------
 * Wraps a UCI chess engine (Stockfish 19 NNUE compiled to WASM) running
 * inside a Web Worker.
 *
 * Reliability rules baked in here:
 *   - several boot strategies are attempted in order, so a blocked path
 *     or a missing file can never leave the extension without an engine;
 *   - every search has a stall watchdog and a hard timeout;
 *   - a dead worker is detected, replaced and re-initialised automatically;
 *   - requests are serialised (UCI is a stateful protocol) but the newest
 *     request always wins.
 */
(function (root) {
  'use strict';

  var noop = function () {};

  function now() { return Date.now(); }

  function parseInfoLine(line) {
    var o = {};
    var m;
    if ((m = line.match(/\bdepth (\d+)/))) o.depth = +m[1];
    if ((m = line.match(/\bseldepth (\d+)/))) o.seldepth = +m[1];
    if ((m = line.match(/\bmultipv (\d+)/))) o.multipv = +m[1];
    if ((m = line.match(/\bscore (cp|mate) (-?\d+)(?: (lowerbound|upperbound))?/))) {
      o.scoreType = m[1];
      o.score = +m[2];
      if (m[3]) o.bound = m[3];
    }
    if ((m = line.match(/\bwdl (\d+) (\d+) (\d+)/))) {
      o.wdl = [+m[1], +m[2], +m[3]];
    }
    if ((m = line.match(/\bnodes (\d+)/))) o.nodes = +m[1];
    if ((m = line.match(/\bnps (\d+)/))) o.nps = +m[1];
    if ((m = line.match(/\btime (\d+)/))) o.timeMs = +m[1];
    if ((m = line.match(/\bhashfull (\d+)/))) o.hashfull = +m[1];
    if ((m = line.match(/\btbhits (\d+)/))) o.tbhits = +m[1];
    if ((m = line.match(/\bcurrmove (\S+)/))) o.currmove = m[1];
    if ((m = line.match(/\bcurrmovenumber (\d+)/))) o.currmovenumber = +m[1];
    if ((m = line.match(/\bpv (.+)$/))) o.pv = m[1].trim().split(/\s+/).filter(Boolean);
    if ((m = line.match(/\bstring (.+)$/))) o.string = m[1];
    return o;
  }

  /* ------------------------------------------------------------------ */

  function UciEngine(opts) {
    opts = opts || {};
    this.sources = opts.sources || [];
    this.onInfo = opts.onInfo || noop;
    this.onStatus = opts.onStatus || noop;

    this.worker = null;
    this.ready = false;
    this.name = '';
    this.source = null;
    this.sourceLabel = '';
    this.options = {};
    this.failed = false;

    this._job = null;
    this._queued = null;
    this._searchId = 0;
    this._stopSent = 0;
    this._lastActivity = 0;
    this._booting = false;
    this._restarting = false;
    this._awaiting = false;
    this._awaitingSince = 0;
    this._readyWaiter = null;
    this._bootBuffer = null;
    this._watch = null;

    this.settings = {
      hash: 64,
      multiPV: 3,
      skill: 20,
      moveOverhead: 30,
      slowMover: 100,
      limitStrength: false,
      elo: 2800,
      showWDL: true
    };
  }

  UciEngine.prototype._post = function (cmd) {
    if (!this.worker) return false;
    try {
      this.worker.postMessage(cmd);
      return true;
    } catch (e) {
      return false;
    }
  };

  /* --------------------------- boot --------------------------------- */

  UciEngine.prototype.start = function () {
    var self = this;
    if (this._booting) return this._bootPromise || Promise.reject(new Error('booting'));
    this._booting = true;
    var index = 0;

    var tryNext = function () {
      if (index >= self.sources.length) {
        self._booting = false;
        self._bootPromise = null;
        self.failed = true;
        self.onStatus({ state: 'error', label: 'No engine available' });
        return Promise.reject(new Error('no-engine'));
      }
      var src = self.sources[index++];
      self.onStatus({ state: 'booting', label: src.label || src.url || 'engine' });
      var attempt;
      try {
        attempt = self._spawn(src);
      } catch (e) {
        /* A synchronous throw (e.g. the page refuses to construct the
           worker) must never abort the whole boot chain: turn it into a
           rejected promise so the next source is tried. */
        attempt = Promise.reject(e);
      }
      return attempt.then(function () {
        return self._handshake(src);
      }).then(function () {
        self.ready = true;
        self.failed = false;
        self.source = src;
        self.sourceLabel = src.label || 'engine';
        self.onStatus({
          state: 'ready',
          label: self.sourceLabel,
          engine: self.name,
          source: src.label || src.url
        });
        self._startWatchdog();
        self._booting = false;
        return self;
      }).catch(function (err) {
        self._destroyWorker();
        self.onStatus({ state: 'booting-failed', label: (src.label || 'engine') + ': ' + (err && err.message || err) });
        return tryNext();
      });
    };

    this._bootPromise = Promise.resolve().then(tryNext);
    return this._bootPromise;
  };

  UciEngine.prototype._spawn = function (src) {
    var self = this;

    /* The bundled builds locate their .wasm next to the script. When the
       script is inlined into a blob (the CSP-friendly path), "next to" no
       longer resolves, so the build is told the wasm URL through the hash —
       stockfish.js reads location.hash[0] as the wasm path. */
    var srcUrl = String(src.url || '');
    var wasmUrl = src.wasm || srcUrl.replace(/\.js(\?[^#]*)?$/i, '.wasm');

    function sameOrigin(url) {
      try {
        return new URL(url, location.href).origin === location.origin;
      } catch (e) {
        return false;
      }
    }

    function blobWorker() {
      return fetch(srcUrl).then(function (r) {
        if (!r.ok) throw new Error('engine fetch ' + r.status);
        return r.text();
      }).then(function (text) {
        var blobUrl = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
        var target = blobUrl + (wasmUrl ? '#' + encodeURIComponent(wasmUrl) : '');
        return { worker: new Worker(target), blobUrl: blobUrl };
      });
    }

    function makeWorker() {
      /* Chrome refuses to construct a Worker from a chrome-extension:// URL
         while the code runs with the page's origin (content scripts), even
         when the file is web-accessible. Same-origin engine scripts are
         started directly; anything else is fetched and inlined into a blob
         worker first. */
      var crossOrigin = !sameOrigin(srcUrl);
      if (!src.blob && !crossOrigin) {
        try {
          return Promise.resolve({ worker: new Worker(srcUrl), blobUrl: null });
        } catch (e) {
          /* fall through to the blob strategy */
        }
      }
      return blobWorker();
    }


    self._destroyWorker();

    return makeWorker().then(function (made) {
      return new Promise(function (resolve, reject) {
        var w = made.worker;
        var blobUrl = made.blobUrl;
        self.worker = w;
        self._bootBuffer = [];
        var settled = false;
        var timer = setTimeout(function () {
          done(new Error('boot timeout'));
        }, src.bootTimeout || 15000);

        function cleanup() {
          clearTimeout(timer);
          try { w.onmessage = null; w.onerror = null; } catch (e) {}
        }
        function done(err) {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) {
            try { w.terminate(); } catch (e) {}
            if (self.worker === w) self.worker = null;
            if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch (e2) {} }
            reject(err);
          } else {
            // The worker has loaded its script; the blob may be released.
            if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch (e2) {} }
            w.onmessage = function (ev) { self._handleMessage(ev); };
            w.onerror = function (ev) { self._handleWorkerError(ev); };
            resolve(w);
          }
        }

        w.onmessage = function (ev) {
          var d = ev.data;
          if (typeof d !== 'string') return;
          self._bootBuffer.push(d);
          if (d.indexOf('uciok') >= 0) done(null);
        };
        w.onerror = function (ev) {
          done(new Error('worker error: ' + ((ev && ev.message) || 'blocked')));
        };
        try {
          w.postMessage('uci');
        } catch (e) {
          done(e);
        }
      });
    });
  };

  UciEngine.prototype._handshake = function (src) {
    var self = this;
    // replay anything the engine said while booting (id name, options...)
    if (this._bootBuffer) {
      for (var i = 0; i < this._bootBuffer.length; i++) this._absorb(this._bootBuffer[i]);
      this._bootBuffer = null;
    }
    this._applyOptions();
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        self._readyWaiter = null;
        reject(new Error('readyok timeout'));
      }, src.readyTimeout || 20000);
      self._readyWaiter = function () {
        clearTimeout(timer);
        self._readyWaiter = null;
        self._post('ucinewgame');
        self._post('isready');
        resolve();
      };
      self._post('isready');
    });
  };

  UciEngine.prototype._absorb = function (line) {
    var m;
    if ((m = line.match(/^id name (.+)$/))) this.name = m[1].trim();
    if ((m = line.match(/^option name (.+?) type (\w+)(.*)$/))) {
      this.options[m[1]] = { type: m[2], raw: m[3] };
    }
  };

  UciEngine.prototype._applyOptions = function () {
    var s = this.settings;
    this._post('setoption name Hash value ' + Math.max(8, s.hash | 0));
    this._post('setoption name MultiPV value ' + Math.max(1, s.multiPV | 0));
    this._post('setoption name Threads value 1');
    this._post('setoption name Move Overhead value ' + Math.max(0, s.moveOverhead | 0));
    this._post('setoption name Slow Mover value ' + Math.max(10, s.slowMover | 0));
    this._post('setoption name Ponder value false');
    this._post('setoption name UCI_Chess960 value false');
    this._post('setoption name UCI_ShowWDL value ' + (s.showWDL ? 'true' : 'false'));
    if (s.limitStrength) {
      this._post('setoption name UCI_LimitStrength value true');
      this._post('setoption name UCI_Elo value ' + Math.max(1320, Math.min(3200, s.elo | 0)));
      this._post('setoption name Skill Level value ' + Math.max(0, Math.min(20, s.skill | 0)));
    } else {
      this._post('setoption name UCI_LimitStrength value false');
      this._post('setoption name Skill Level value 20');
    }
  };

  UciEngine.prototype.configure = function (settings) {
    var changed = false;
    for (var k in settings) {
      if (!Object.prototype.hasOwnProperty.call(settings, k)) continue;
      if (this.settings[k] !== settings[k]) {
        this.settings[k] = settings[k];
        changed = true;
      }
    }
    if (changed && this.ready) {
      this._applyOptions();
      this._post('isready');
    }
    return changed;
  };

  /* -------------------------- lifecycle ----------------------------- */

  UciEngine.prototype._destroyWorker = function () {
    if (this.worker) {
      try {
        this.worker.postMessage('stop');
        this.worker.postMessage('quit');
      } catch (e) {}
      try { this.worker.terminate(); } catch (e) {}
      this.worker = null;
    }
    this.ready = false;
    this._awaiting = false;
  };

  UciEngine.prototype._handleWorkerError = function () {
    if (this._job) {
      var job = this._job;
      this._job = null;
      job.resolve({ bestmove: null, error: 'worker-error', fen: job.req.fen });
    }
    this._queued = null;
    this._restart();
  };

  UciEngine.prototype._restart = function () {
    var self = this;
    if (this._restarting) return;
    this._restarting = true;
    this._destroyWorker();
    this.onStatus({ state: 'restarting' });
    setTimeout(function () {
      self._restarting = false;
      self._booting = false;
      self.start().catch(function () { /* status already reported */ });
    }, 250);
  };

  UciEngine.prototype.stop = function () {
    if (this._job) {
      var job = this._job;
      this._job = null;
      job.resolve({ bestmove: null, stopped: true, fen: job.req.fen });
      this._post('stop');
      this._awaiting = true;
      this._awaitingSince = now();
    }
    this._queued = null;
  };

  /* --------------------------- search ------------------------------- */

  UciEngine.prototype.search = function (req) {
    var self = this;
    if (!this.ready || !this.worker) {
      return Promise.resolve({ bestmove: null, error: 'not-ready', fen: req && req.fen });
    }
    req = req || {};
    if (!req.fen) return Promise.resolve({ bestmove: null, error: 'no-fen' });

    return new Promise(function (resolve) {
      var job = {
        req: req,
        id: ++self._searchId,
        resolve: resolve,
        bestDepth: 0,
        bestInfo: null,
        lines: {},
        startedAt: 0
      };

      if (self._job) {
        // UCI is serial: ask the current search to stop and queue this one.
        var prev = self._job;
        self._job = null;
        prev.resolve({ bestmove: null, superseded: true, fen: prev.req.fen });
        if (self._queued) self._queued.resolve({ bestmove: null, superseded: true, fen: self._queued.req.fen });
        self._queued = job;
        self._post('stop');
        self._stopSent = now();
        self._awaiting = true;
        self._awaitingSince = now();
      } else if (self._awaiting) {
        if (self._queued) self._queued.resolve({ bestmove: null, superseded: true, fen: self._queued.req.fen });
        self._queued = job;
        self._post('stop');
      } else {
        self._begin(job);
      }
    });
  };

  UciEngine.prototype._begin = function (job) {
    var req = job.req;
    this._job = job;
    this._awaiting = false;
    this._stopSent = 0;
    job.startedAt = now();
    this._lastActivity = now();

    var mpv = Math.max(1, Math.min(6, req.multiPV || this.settings.multiPV || 1));
    this._post('setoption name MultiPV value ' + mpv);
    this._post('position fen ' + req.fen);

    var go = 'go';
    if (req.wtime && req.btime) {
      go += ' wtime ' + (req.wtime | 0) + ' btime ' + (req.btime | 0) +
        ' winc ' + (req.winc | 0) + ' binc ' + (req.binc | 0);
      if (req.movestogo) go += ' movestogo ' + (req.movestogo | 0);
      if (req.depth) go += ' depth ' + req.depth;
    } else if (req.movetime) {
      go += ' movetime ' + (req.movetime | 0);
      if (req.depth) go += ' depth ' + req.depth;
    } else if (req.depth) {
      go += ' depth ' + req.depth;
    } else {
      go += ' infinite';
    }
    this._post(go);
    this.onStatus({ state: 'searching', id: job.id, fen: req.fen });
  };

  UciEngine.prototype._finishJob = function (bestmove, ponder) {
    var job = this._job;
    this._job = null;
    this._stopSent = 0;
    this._awaiting = false;
    if (job) {
      var best = job.bestInfo;
      var result = {
        bestmove: bestmove,
        ponder: ponder || null,
        fen: job.req.fen,
        info: best,
        lines: job.lines,
        depth: job.bestDepth,
        id: job.id,
        elapsed: now() - job.startedAt
      };
      job.resolve(result);
    }
    var queued = this._queued;
    this._queued = null;
    if (queued) this._begin(queued);
    else this.onStatus({ state: 'idle' });
  };

  UciEngine.prototype._handleMessage = function (ev) {
    var d = ev && ev.data;
    if (typeof d !== 'string') return;
    this._lastActivity = now();

    if (d === 'uciok') return;
    if (d === 'readyok') {
      if (this._readyWaiter) this._readyWaiter();
      return;
    }
    if (d.indexOf('bestmove') === 0) {
      var parts = d.split(/\s+/);
      var bm = parts[1] || null;
      if (bm === '(none)' || bm === 'none') bm = null;
      var ponder = parts[2] === 'ponder' ? parts[3] : null;
      this._finishJob(bm, ponder);
      return;
    }
    if (d.indexOf('info ') === 0) {
      if (!this._job) return;
      var info = parseInfoLine(d);
      if (!info.depth && !info.pv) return;
      var idx = info.multipv || 1;
      var job = this._job;
      var prev = job.lines[idx];
      var merged = Object.assign({}, prev || {}, info);
      merged.fen = job.req.fen;
      merged.multipv = idx;
      job.lines[idx] = merged;
      if (info.depth) job.bestDepth = Math.max(job.bestDepth, info.depth);
      if (idx === 1 && info.pv) job.bestInfo = merged;
      this.onInfo(merged, job);
      return;
    }
    this._absorb(d);
  };

  /* -------------------------- watchdog ------------------------------ */

  UciEngine.prototype._startWatchdog = function () {
    var self = this;
    if (this._watch) return;
    this._watch = setInterval(function () {
      if (!self.worker) return;
      var job = self._job;

      if (!job) {
        if (self._queued && (!self._awaiting || now() - self._awaitingSince > 2200)) {
          var q = self._queued;
          self._queued = null;
          self._begin(q);
        }
        return;
      }

      var t = now();
      var req = job.req;
      var stallLimit = req.stallMs || 4000;
      var hardLimit = req.hardTimeout || (Math.max(1000, req.movetime || 3000) * 3 + 3000);

      if (!self._stopSent && t - self._lastActivity > stallLimit) {
        self._stopSent = t;
        self._post('stop');
      }

      if (self._stopSent && t - self._stopSent > 1800) {
        self._failJob('stalled', job);
        return;
      }
      if (t - job.startedAt > hardLimit) {
        self._failJob('timeout', job);
      }
    }, 200);
  };

  UciEngine.prototype._failJob = function (reason, job) {
    this._job = null;
    this._queued = null;
    this._stopSent = 0;
    this._awaiting = false;
    if (job) {
      job.resolve({ bestmove: null, error: reason, fen: job.req.fen, info: job.bestInfo });
    }
    this.onStatus({ state: 'stalled', reason: reason });
    this._restart();
  };

  UciEngine.prototype.destroy = function () {
    if (this._watch) { clearInterval(this._watch); this._watch = null; }
    this.stop();
    this._destroyWorker();
  };

  /** Tell the engine a new game started so it drops its hash history. */
  UciEngine.prototype.newGame = function () {
    if (!this.ready) return false;
    this._post('ucinewgame');
    this._post('isready');
    return true;
  };

  /* ------------------------------------------------------------------ */

  var CAI_Engine = {
    create: function (opts) { return new UciEngine(opts); },
    Engine: UciEngine,
    parseInfoLine: parseInfoLine
  };

  root.CAI_Engine = CAI_Engine;
})(typeof globalThis !== 'undefined' ? globalThis : this);
