/* Chess AI Master - popup (v5)
 * Reads live status from the content script on the active chess.com tab and
 * pushes setting changes back to it.
 */
(function () {
  'use strict';

  var tabId = null;
  var connected = false;
  var pollTimer = null;
  var last = null;

  function $(id) { return document.getElementById(id); }

  function queryActiveTab(cb) {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var tab = tabs && tabs[0];
      if (chrome.runtime.lastError || !tab) { cb(null); return; }
      cb(tab);
    });
  }

  function send(action, extra, cb) {
    if (!tabId) { if (cb) cb(null); return; }
    var msg = { action: action };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k];
    chrome.tabs.sendMessage(tabId, msg, function (res) {
      if (chrome.runtime.lastError) { connected = false; renderOffline(); if (cb) cb(null); return; }
      connected = true;
      if (cb) cb(res || null);
    });
  }

  function renderOffline() {
    $('notice').classList.add('show');
    $('dot').className = 'dot err';
    $('engine-label').textContent = 'Not connected';
  }

  function markConnected() {
    $('notice').classList.remove('show');
  }

  function setText(id, value) {
    var el = $(id);
    if (el && el.textContent !== String(value)) el.textContent = String(value);
  }

  function render(st) {
    if (!st) return;
    markConnected();
    last = st;

    if (st.engineState === 'error') { $('dot').className = 'dot err'; }
    else if (st.engineState === 'boot' || (st.depth && !st.best)) { $('dot').className = 'dot busy'; }
    else { $('dot').className = 'dot on'; }

    var label = st.engine || 'Stockfish 19';
    if (st.engineBuild && st.engineBuild !== label) label = st.engineBuild;
    $('engine-label').textContent = label + (st.board ? '' : ' • no board');

    setText('best', st.bestSan || (st.best ? prettyMove(st.best) : '—'));
    var tag = st.book ? ' • book' : (st.precomputed ? ' • precomputed' : '');
    setText('best-uci', (st.best ? st.best + tag : (st.board ? 'searching…' : 'open a game')));
    setText('turn', !st.board ? '—' : (st.over ? 'Game over' : (st.ourTurn ? 'Your move' : 'Opponent')));

    var ins = $('insight');
    if (ins) {
      if (st.insight) {
        ins.textContent = st.insight;
        ins.className = 'insight show' + (st.insightKind ? ' ' + st.insightKind : '');
      } else if (ins.textContent) {
        ins.textContent = '';
        ins.className = 'insight';
      }
    }

    var evalEl = $('eval');
    evalEl.textContent = st.score || '0.00';
    evalEl.className = 'v' + (!st.score ? '' : (st.score.indexOf('+') === 0 ? ' pos' : (st.score.indexOf('-') === 0 ? ' neg' : '')));
    setText('depth', st.depth || 0);
    setText('mode', !st.running ? 'Paused' : (st.autoPlay ? 'Auto' : 'Manual'));

    var runBtn = $('btn-run');
    runBtn.textContent = st.running ? 'Pause' : 'Start';
    var autoBtn = $('btn-auto');
    autoBtn.textContent = st.autoPlay ? 'AUTO ON' : 'AUTO OFF';
    autoBtn.className = 'btn-auto' + (st.autoPlay ? ' on' : '');

    var chips = $('presets').querySelectorAll('button');
    for (var i = 0; i < chips.length; i++) {
      chips[i].className = chips[i].getAttribute('data-preset') === st.preset ? 'on' : '';
    }

    if (st.settings) {
      var s = st.settings;
      if (document.activeElement !== $('time')) {
        $('time').value = s.movetime;
        setText('time-val', s.movetime);
      }
      if (document.activeElement !== $('delay')) {
        $('delay').value = s.moveDelay;
        setText('delay-val', s.moveDelay);
      }
      $('t-arrows').checked = !!s.showArrows;
      $('t-bar').checked = !!s.showEvalBar;
      $('t-both').checked = !!s.playBothSides;
      $('t-clock').checked = !!s.clockAware;
      $('t-book').checked = !!s.openingBook;
      $('t-coach').checked = !!s.coach;
    }

    var stats = st.stats || {};
    setText('s-moves', stats.moves || 0);
    setText('s-games', stats.games || 0);
    setText('s-analyses', stats.analyses || 0);
  }

  function prettyMove(uci) {
    if (!uci || uci.length < 4) return '—';
    return uci.slice(0, 2).toUpperCase() + '→' + uci.slice(2, 4).toUpperCase() + (uci[4] ? '=' + uci[4].toUpperCase() : '');
  }

  function refresh() {
    send('getStatus', null, function (st) {
      if (st && st.ok) render(st);
      else renderOffline();
    });
  }

  function setSetting(key, value) {
    send('setSetting', { key: key, value: value }, function (res) {
      if (res && res.status) render(res.status);
    });
  }

  function bind() {
    $('btn-run').addEventListener('click', function () {
      setSetting('running', !(last && last.running));
    });
    $('btn-auto').addEventListener('click', function () {
      setSetting('autoPlay', !(last && last.autoPlay));
    });
    $('btn-restart').addEventListener('click', function () {
      send('restartEngine');
    });
    $('btn-panel').addEventListener('click', function () {
      send('openPanel', null, function () { window.close(); });
    });
    $('btn-export').addEventListener('click', function () { send('exportAnalysis'); });
    $('btn-resync').addEventListener('click', function () { send('resync'); });

    $('presets').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-preset]');
      if (btn) setSetting('preset', btn.getAttribute('data-preset'));
    });

    $('time').addEventListener('input', function () {
      setText('time-val', this.value);
    });
    $('time').addEventListener('change', function () {
      setSetting('movetime', parseInt(this.value, 10));
    });

    $('delay').addEventListener('input', function () {
      setText('delay-val', this.value);
    });
    $('delay').addEventListener('change', function () {
      setSetting('moveDelay', parseInt(this.value, 10));
    });

    var toggles = [
      ['t-arrows', 'showArrows'],
      ['t-bar', 'showEvalBar'],
      ['t-both', 'playBothSides'],
      ['t-clock', 'clockAware'],
      ['t-book', 'openingBook'],
      ['t-coach', 'coach']
    ];
    toggles.forEach(function (pair) {
      $(pair[0]).addEventListener('change', function () {
        setSetting(pair[1], this.checked);
      });
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    bind();
    queryActiveTab(function (tab) {
      if (!tab) { renderOffline(); return; }
      var url = tab.url || '';
      if (url.indexOf('chess.com') < 0) { renderOffline(); return; }
      tabId = tab.id;
      refresh();
      pollTimer = setInterval(refresh, 900);
    });
  });

  window.addEventListener('unload', function () {
    if (pollTimer) clearInterval(pollTimer);
  });
})();
