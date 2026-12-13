# Chess AI Master v5.1.2

<p align="center">
  <img src="docs/images/banner.svg" alt="Chess AI Master - Stockfish 19 NNUE for Chess.com" width="100%">
</p>

<p align="center">
  <strong>Stockfish 19 NNUE, running entirely inside your browser &mdash; with every move proven legal before it is played.</strong>
</p>

<p align="center">
  <a href="https://github.com/mrsayrws/chess-ai-master/releases/latest">Download Release</a> ·
  <a href="https://mrsayrws.github.io/chess-ai-master/">Website</a> ·
  <a href="#-install">Install</a> ·
  <a href="#-how-to-use">How to use</a>
</p>

---

Chess AI Master is a browser extension for [Chess.com](https://www.chess.com) that runs the newest
Stockfish engine locally (WebAssembly, no server), analyses every position in real time, draws the
best-move arrows on the board, and can play for you fast enough that it never stalls the game.

> [!WARNING]
> **Use this for analysis, not for rated or tournament games.** Auto-play and real-time engine
> assistance are considered cheating on Chess.com and in every competition. Accounts get closed for
> it. This project is not affiliated with, endorsed by, or supported by Chess.com. Use it in unrated
> games, against the computer, on puzzles, or to review your own finished games.

## Designed by the Egyptian

**Designed and built by the Egyptian developer [MR Sayrws (@mrsayrws)](https://github.com/mrsayrws).**

---

## What's fixed in v5.1.2 - live games

On a real online game (not the analysis board) the panel could report *"Played ..."* while the opponent never received the move and chess.com kept waiting for you. The cause:  + "oard.game.move()" +  is only the **local board model** - it redraws your own screen but never goes through chess.com's input pipeline, so nothing reaches the server.

- **Live and daily games are driven through chess.com's own input pipeline.** On any  + "/play/..., /game/live/... or /game/daily/..." +  board the extension now sends real pointer events (select the piece, then the target square, with a drag fallback). The site validates the move, sends it, and the opponent sees it - exactly as if you had clicked it yourself.
- **Analysis boards keep the fast local API**, so study and analysis stay instant.
- **Flip-proof targeting**: the source piece is located by its own  + ".piece.square-<file><rank>" +  node instead of by screen coordinates, and target-square maths was verified against a flipped board. Playing black on a mirrored board now injects the right squares.
- **Robust board picking** when a page hosts more than one board element.
- **No fake success**: a move that only changed the local model can no longer be reported as played, and the in-flight window on live games is longer (up to ~5 s), so a move is never sent twice.

> Already stuck from an older version (your move shows locally but the site still says "Your move")? Reload the game page once - chess.com resyncs from the server - then continue with v5.1.2.

---

## What's fixed in v5.1.1

A reliability-only release. Nothing was removed, no strength was lost.

- **The engine now actually boots on Chess.com.** Chrome refuses to construct a Web Worker from a
  `chrome-extension://` URL while the code runs with the page's origin (which is the case for every
  content script). The first boot strategy threw a `SecurityError` synchronously, which killed the
  whole fallback chain, so the panel sat on "Loading engine…" forever and only book moves were played.
  The worker is now always inlined into a blob first (bundle + wasm are web-accessible), and any
  synchronous failure becomes a rejected promise so the next source is still tried.
- **Live and bot boards report their colour as `1` / `2`, not `'w'` / `'b'`.** Colour is now
  normalised everywhere (`'w'`, `'white'`, `1` → white; `'b'`, `'black'`, `2` → black), so
  auto-play always knows which side it owns, even when the board is flipped.
- **Injection is verified, never assumed.** A strategy that throws is no longer reported as success,
  the extension's own panel can no longer swallow a synthetic click, and a move still in flight on the
  live server is given time to land before it is retried — so a move is never played twice.
- **Visible engine source**, plus a small support handle (`window.__caiDebug`) used by smoke tests.

---

## What's new in v5.1

v5.1 builds on the v5 rewrite with a real strength and coaching layer:

- **Opening book** &mdash; 44 verified mainlines (308 positions), instant and sound from move one.
- **Precompute** &mdash; the likely reply is searched on the opponent's clock, so the answer is ready.
- **Threat radar + Coach** &mdash; hanging pieces and a grade for the last move (`!!`, `Best`, `?!`, `?`, `??`).
- **Strength-first timing** &mdash; extra depth where the game is actually decided.
- **New game detection** &mdash; `ucinewgame`, caches and the move list reset automatically.
- **PGN export** with move grades, plus new book / threats / coach / precompute toggles in the panel and the popup.

| Area | Before | v5.1 |
|---|---|---|
| Engine | relied on a chess.com bundle URL that changes without notice | **Stockfish 19 NNUE** bundled inside the extension |
| Move safety | move taken from the DOM, no proof of legality | every move validated by an internal rules engine + the site's own legal-move list |
| Freezes | one hung search blocked the extension forever | watchdog, hard timeout, automatic worker restart, local fallback move |
| Board sync | FEN scraped from the DOM with hardcoded castling rights | authoritative FEN from the site API, with a one-move diff against our own position |
| Interface | single cramped panel | rebuilt panel: eval bar, multi-line, move list, live presets, drag / resize / minimise |
| Opening | straight into a short search | 44 sound mainlines played instantly from a built-in book |
| Tactics help | none | live hanging-piece radar + move grading (Coach) |

## Features

- **Stockfish 19 NNUE (local).** The engine runs as WebAssembly inside the extension. No account, no
  server, no requests leaving your browser. The Lite NNUE (1.8 MB) is bundled by default; you can
  switch to the **Full NNUE** (99 MB, stronger) in Settings. The Full NNUE file is attached to the
  [GitHub Release](https://github.com/mrsayrws/chess-ai-master/releases/latest) because of its size.
- **Every move is proven legal.** The extension keeps its own chess rules engine (perft-verified).
  A move is played only when it is legal in that engine, and it is only sent to the board when the
  site's own legal-move list also allows it. The last-ditch fallback is also a rules-checked legal
  move, never a random square.
- **Never freezes, never leaves a gap.** A search that stalls is stopped, the worker is restarted,
  and a safe local move is played so the game keeps moving. A slow (strong) search is never killed
  early &mdash; only a truly hung search is rescued.
- **Instant, strong opening play.** A built-in opening book covers 44 trusted mainlines (Ruy Lopez,
  Sicilian Najdorf/Dragon/Classical, French, Caro-Kann, Queen's Gambit, Slav, King's Indian,
  Nimzo-Indian, English, London, Italian, ... 308 positions). Book moves are played at once and are
  still verified legal; out of book it hands off to Stockfish.
- **Precompute on the opponent's clock.** While the opponent thinks, the engine searches the most
  likely reply and keeps the answer ready. If the opponent plays into it, the move is instant.
- **Coach and threat radar.** Every move is graded (Excellent / Best / Good / Inaccuracy / Mistake /
  Blunder) from the engine score, and the panel flags your hanging pieces and the opponent's loose
  pieces before you move.
- **Live board overlay.** Coloured arrows for the best line, an evaluation bar, the principal
  variation in SAN, and a move list &mdash; all rendered over the real board.
- **Auto-play with human timing.** Optional clock-aware delay, randomised a little so moves do not
  land on a fixed rhythm. You can also play one move on demand (`Play` / `A`).
- **Strength presets.** `Fast / Strong / Max` tune depth, time and threads in one click. Manual
  mode exposes every knob (movetime, depth, MultiPV, threads, hash, Skill Level / UCI_LimitStrength).
- **Survives board changes.** Position is read from the chess.com game object, kept in sync by a
  one-move diff against an internal board, and falls back to reading the pieces from the page when
  the bridge is unavailable.
- **Rebuilt panel.** Draggable, resizable, minimisable. Remembers its place. A popup mirrors the
  live status and the important toggles.
- **Runs locally, minimal permissions.** `storage`, `notifications` and `activeTab` only. No
  analytics, no remote code, no external server.

## Screenshots

<p align="center">
  <img src="docs/images/panel.svg" alt="Chess AI Master panel" width="100%">
</p>

<p align="center">
  <img src="docs/images/popup.svg" alt="Chess AI Master popup" width="420">
</p>

## Install

The extension is not in the Chrome Web Store. Install it unpacked (takes a minute).

### Chrome / Edge / Brave

1. Download this repository &mdash; **Code -> Download ZIP** &mdash; and unzip it (or clone it), or grab the [latest release](https://github.com/mrsayrws/chess-ai-master/releases/latest).
2. Open `chrome://extensions` (or `edge://extensions`).
3. Turn **Developer mode** on (top right).
4. Click **Load unpacked** and select the folder that contains `manifest.json`
   (the `chess-ai-master` folder you just unzipped).
5. Open [chess.com/play](https://www.chess.com/play/online) and start a game. The panel appears on
   the right; the extension icon opens the popup.

To update later, replace the folder with the new version and click the **Reload** button on the
extension card.

### Firefox

The manifest includes a Gecko id for development, but the engine uses a module worker and
`wasm-unsafe-eval`, which Firefox handles differently from Chrome. For now, **Chrome/Edge is the
supported target**.

## How to use

1. Start (or open) a game on Chess.com.
2. The panel shows the engine status, the evaluation, and the best line.
3. **Auto Play** moves for you when it is your turn. Turn it off to use the extension as pure
   analysis and press **Play** (or `A`) when you want a single move played.
4. Pick a preset, or switch to **Manual** to set movetime / depth / MultiPV / strength yourself.
5. Use the **engine selector** to switch between the bundled *Stockfish 19 Lite* and the
   *Stockfish 19 Full* build.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Shift+X` | Show / hide the panel |
| `Ctrl+Shift+S` | Start / stop the engine |
| `Ctrl+Shift+P` | Play the best move now |
| `A` | Play the best move now (when not typing in a field) |
| `E` | Open / close Settings |

## Settings that actually matter

| Setting | What it does | Honest note |
|---|---|---|
| **Preset** | One-click Fast / Strong / Max | `Max` is strongest and slowest; `Fast` is for bullet |
| **Engine** | Lite (small, default) or Full NNUE (larger, stronger) | Full is the better player if you want absolute strength |
| **Movetime / Depth** | How long / deep the engine thinks per move | Higher = stronger, but slower. Strength is never "free" |
| **MultiPV** | Number of candidate lines to calculate | 1 is a little faster; 3-4 is nicer for analysis |
| **Limit strength / Elo** | Caps playing strength (UCI_LimitStrength) | Useful for practice; off = full strength |
| **Opening book** | Instant, verified book moves | On by default; turn off for pure engine play |
| **Precompute** | Think on the opponent's clock | Makes replies feel instant |
| **Threats / Coach** | Hanging pieces + move grading | Analysis helpers; no effect on the move played |
| **Clock aware** | Uses more time in critical positions | Helps a lot in fast games |
| **Humanize** | Adds a small random delay | Makes timing less mechanical |

## What "strong & fast" means here

The engine is real Stockfish 19 NNUE, so the moves are strong. "Fast" is a trade: a 1-2 second
search is already very strong, while a 10+ second search is stronger but will feel slow in blitz.
The presets are honest defaults; use **Max** for analysis or slow games, **Fast** for bullet.

What the extension guarantees regardless of strength:

- the move it plays is **legal** (rules-checked, then verified against the board);
- it **never hangs** waiting for a broken engine (it falls back to a safe legal move);
- it **never plays out of turn** or plays twice for the same position.

## Troubleshooting

**The panel says "Open a chess game".**  
The content script only activates on `chess.com`. Refresh the game tab after installing.

**"Engine error" / analysis never starts.**  
Reload the extension on `chrome://extensions` and refresh the Chess.com tab. Some corporate
policies block wasm workers; the extension falls back to an inlined worker, but a hard block on
WebAssembly cannot be worked around.

**It stopped moving.**  
Press **Resync**. If the page was reconnected mid-game, the board bridge may need one refresh.
Auto-play only fires on your turn, in a game that is still in progress.

**A move was rejected.**  
That means the board state changed while the engine was thinking (a premove, a reconnect, or an
animation). The extension resyncs and searches the new position instead of forcing a bad move.

**I want the strongest possible play.**  
Settings -> Engine -> **Stockfish 19 full NNUE**, preset **Max**, MultiPV 1-2, Limit strength off.
(Keep "Precompute" on; it costs nothing on your clock.)

## Project layout

```
chess-ai-master/
|-- manifest.json          # MV3 manifest (permissions, content scripts)
|-- engine/
|   |-- stockfish-19-lite-single.js/.wasm   # bundled Stockfish 19 Lite (default)
|   `-- stockfish-19-single.js              # Full NNUE wrapper (wasm attached to Release)
|-- scripts/
|   |-- chess.js           # perft-verified rules engine (the legality authority)
|   |-- book.js            # verified opening book (instant, sound moves)
|   |-- engine.js          # Stockfish UCI worker manager (boot, search, watchdog)
|   |-- page.js            # MAIN-world bridge: reads the board, plays a move safely
|   |-- main.js            # content-script orchestrator + panel UI
|   `-- background.js      # tiny service worker (settings / notifications)
|-- popup/
|   |-- popup.html         # popup UI
|   `-- popup.js           # popup logic (live status + controls)
|-- docs/
|   |-- index.html         # project website (GitHub Pages)
|   `-- images/            # app images / screenshots
`-- icons/
    `-- icon.png
```

## Development

There is no build step and no runtime dependency. The extension is plain JavaScript.

```sh
# syntax-check every shipped script
npm run check

# run the perft suite against the rules core (all positions must pass)
npm test

# both
npm run verify
```

Developer reference: `scripts/__perft_test.js`.

Load the folder unpacked in `chrome://extensions` after every change (hit **Reload** on the card).

## Credits

- **Designed by the Egyptian developer [MR Sayrws (@mrsayrws)](https://github.com/mrsayrws).** 🇪🇬
- Engine: [Stockfish](https://stockfishchess.org/) 17.1 NNUE (GPLv3). Source:
  [official-stockfish/Stockfish](https://github.com/official-stockfish/Stockfish). The bundled
  WASM builds come from the `stockfish.js` distribution.
- Not affiliated with Chess.com.

## License

[ISC](LICENSE). Stockfish is distributed under the GPLv3; see the Stockfish repository for its
license.
