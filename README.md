# ♠ Party Poker

Private **Texas Hold'em** tables to play online with friends — built to fix the
things that hurt on pokernow-style sites:

| Problem elsewhere | Here |
|---|---|
| No reconnect — drop your connection, lose your seat | **Full reconnect**: your seat, chips and even your current hole cards survive a refresh, a network drop, or switching devices' tabs. Reopen the page and you're back in the hand. |
| Every joiner picks their own random buy-in | **The room creator decides**: starting stack, blinds, turn clock and whether rebuys are allowed. Friends only bring a name. |
| No idea how strong your hand is | **Live win-odds**: each street, the server runs a Monte Carlo simulation and privately shows you your current hand ("Two Pair, Kings up") and your approximate % chance of winning against the players still in. |

## Features

- Rooms with 5-letter invite codes, up to **9 players**
- Full Hold'em engine: blinds (incl. heads-up rules), min-raise tracking,
  all-ins, **side pots**, split pots, showdown with revealed hands
- Turn timer (host-configurable 10–120s) with auto check/fold; a disconnected
  player gets a shortened clock so the game never stalls, and is sat out after
  two missed turns (they're dealt back in the moment they return)
- Rebuys (host can disable), host can kick, host transfers if the host leaves
- Table chat + full action log
- Mobile-friendly single-page client, no accounts, nothing to install

## Run

```bash
npm install
npm start          # http://localhost:3000
```

Open the URL, create a table, share the room code (or the link) with friends on
the same network / your deployed URL.

### Deploy

Any Node host that supports WebSockets works (Render, Railway, Fly.io, a VPS…):
the server is a single process, `PORT` is read from the environment. Note that
game state lives in memory, so run exactly one instance (no serverless).

## Tests

```bash
npm test
```

- `test/engine.test.js` — hand evaluator rankings, equity sanity (AA ≈ 85%
  heads-up, nuts = 100%), side-pot construction, heads-up blind order, and
  30 randomized hands asserting chip conservation after every action.
- `test/integration.test.js` — real Socket.IO clients: host-set stacks,
  card privacy, equity delivery, **mid-hand reconnect** (same seat/chips/cards),
  and a full hand settling the pot.

## How the win % works

For your hole cards + the visible board, the server simulates ~500–700 random
runouts, dealing random hands to every opponent still in the pot, and counts
how often you end up best. That's shown as `~N% to win`, alongside the fair
share (100% / players) so you can tell whether you're ahead of or behind an
average hand. It's an approximation (opponents' real ranges are unknown), which
is exactly what the "approximate chance of winning" indicator is meant to be.

## Project layout

```
server/index.js   HTTP + Socket.IO wiring, rooms, join/rejoin protocol
server/game.js    Table engine: seats, betting, pots, timers, state per player
server/cards.js   Deck, 7-card evaluator, Monte Carlo equity
public/           Single-page client (vanilla JS)
test/             Engine + socket integration tests
```
