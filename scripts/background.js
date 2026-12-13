/* Chess AI Master - background service worker (v5)
 *
 * Small and deliberate: it only stores settings, shows notifications and
 * forwards "open the panel" requests. All chess logic lives in the content
 * script so the engine never has to cross a process boundary.
 */

'use strict';

const ICON = 'icons/icon.png';

/* ---------- notifications ---------- */

function notify(title, message, id) {
  try {
    chrome.notifications.create(id || ('cai-' + Date.now()), {
      type: 'basic',
      iconUrl: chrome.runtime.getURL(ICON),
      title: title || 'Chess AI Master',
      message: message || '',
      priority: 2
    });
  } catch (e) {
    /* notifications can be unavailable (e.g. kiosk); never fail the caller */
  }
}

/* ---------- messaging ---------- */

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || !request.action) return;

  switch (request.action) {
    case 'getSettings':
      chrome.storage.local.get('chess-ai-settings', (result) => {
        sendResponse((result && result['chess-ai-settings']) || {});
      });
      return true;

    case 'saveSettings':
      chrome.storage.local.set({ 'chess-ai-settings': request.data || {} }, () => {
        sendResponse({ ok: true });
      });
      return true;

    case 'notify':
    case 'showNotification':
      notify(request.title, request.message);
      sendResponse({ ok: true });
      return true;

    case 'getStats':
      chrome.storage.local.get('chess-ai-stats', (result) => {
        sendResponse((result && result['chess-ai-stats']) || {});
      });
      return true;

    default:
      sendResponse({ ok: false, error: 'unknown action' });
      return true;
  }
});

/* ---------- lifecycle ---------- */

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    notify(
      'Chess AI Master installed',
      'Open any game on chess.com. The panel docks on the right; Ctrl+Shift+X hides or shows it.'
    );
  } else if (details.reason === 'update') {
    notify(
      'Chess AI Master updated to v5',
      'New engine (Stockfish 19 NNUE), verified legal moves and a rebuilt control panel.'
    );
  }
});

/* Keep the service worker warm while a chess.com tab is open, so settings
   changes and notifications stay instant. */
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.get('chess-ai-settings', () => {});
});
