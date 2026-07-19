// Texas Hold'em table: seats, blinds, betting rounds, side pots, showdown,
// per-player win-equity, and disconnect/reconnect handling.
import { makeDeck, shuffle, cardStr, evaluate, handName, equity } from './cards.js';

const MAX_SEATS = 9;
const NEXT_HAND_DELAY = 6000;      // pause between hands so results can be read
const RUNOUT_DELAY = 1200;         // per-street delay when everyone is all-in
const DISCONNECT_TURN_MS = 15000;  // shortened clock for a disconnected player

export class Table {
  constructor(io, code, config) {
    this.io = io;
    this.code = code;
    this.config = {
      startingStack: clampInt(config.startingStack, 100, 1_000_000, 1000),
      smallBlind: clampInt(config.smallBlind, 1, 100_000, 5),
      bigBlind: clampInt(config.bigBlind, 2, 200_000, 10),
      turnTime: clampInt(config.turnTime, 10, 120, 30),
      allowRebuys: config.allowRebuys !== false,
    };
    if (this.config.bigBlind < this.config.smallBlind)
      this.config.bigBlind = this.config.smallBlind * 2;
    this.players = new Map(); // token -> player
    this.hostToken = null;
    this.phase = 'lobby'; // 'lobby' | 'playing'
    this.hand = null;
    this.dealerSeat = -1;
    this.lastResult = null;
    this.turnTimer = null;
    this.nextHandTimer = null;
    this.lastActivity = Date.now();
    this.nextId = 1;
  }

  // ---------- seating / membership ----------

  addPlayer(name, token) {
    if (this.players.size >= MAX_SEATS) throw new Error('Room is full (9 seats)');
    const taken = new Set([...this.players.values()].map((p) => p.seat));
    let seat = 0;
    while (taken.has(seat)) seat++;
    const player = {
      token,
      id: 'p' + this.nextId++,
      name,
      seat,
      chips: this.config.startingStack,
      socketId: null,
      connected: false,
      sittingOut: false,
      autoActions: 0,
      // per-hand fields
      hole: null, folded: true, allIn: false, committed: 0, roundBet: 0,
      acted: false, equity: null, revealed: false, lastAction: null,
    };
    this.players.set(token, player);
    if (!this.hostToken) this.hostToken = token;
    return player;
  }

  removePlayer(token) {
    const p = this.players.get(token);
    if (!p) return;
    if (this.hand && !p.folded && p.hole) this.forceFold(p);
    this.players.delete(token);
    if (this.hostToken === token) {
      const next = [...this.players.values()].sort((a, b) => a.seat - b.seat)[0];
      this.hostToken = next ? next.token : null;
      if (next) this.log(`${next.name} is the new host`);
    }
    this.maybeScheduleNextHand();
  }

  attach(token, socketId) {
    const p = this.players.get(token);
    if (!p) throw new Error('Unknown player token');
    p.socketId = socketId;
    p.connected = true;
    p.autoActions = 0;
    if (p.sittingOut) p.sittingOut = false;
    this.lastActivity = Date.now();
    // Give a freshly reconnected player their full turn clock back.
    if (this.hand && this.currentPlayer() === p) this.startTurnTimer();
    this.maybeScheduleNextHand();
    return p;
  }

  detach(token) {
    const p = this.players.get(token);
    if (!p) return;
    p.socketId = null;
    p.connected = false;
    this.lastActivity = Date.now();
    // Shorten (not skip) their clock so the game doesn't stall.
    if (this.hand && this.currentPlayer() === p) this.startTurnTimer();
  }

  // ---------- lifecycle ----------

  startGame(token) {
    if (token !== this.hostToken) throw new Error('Only the host can start the game');
    if (this.phase !== 'lobby') return;
    if (this.eligiblePlayers().length < 2) throw new Error('Need at least 2 players');
    this.phase = 'playing';
    this.log(`Game on! Everyone starts with ${this.config.startingStack} chips. Blinds ${this.config.smallBlind}/${this.config.bigBlind}.`);
    this.startHand();
  }

  updateConfig(token, cfg) {
    if (token !== this.hostToken) throw new Error('Only the host can change settings');
    if (this.phase !== 'lobby') throw new Error('Settings are locked once the game starts');
    const fresh = new Table(this.io, this.code, cfg);
    this.config = fresh.config;
    for (const p of this.players.values()) p.chips = this.config.startingStack;
  }

  kick(hostToken, targetId) {
    if (hostToken !== this.hostToken) throw new Error('Only the host can kick');
    const target = [...this.players.values()].find((p) => p.id === targetId);
    if (!target || target.token === hostToken) return null;
    this.log(`${target.name} was removed by the host`);
    this.removePlayer(target.token);
    return target;
  }

  rebuy(token) {
    const p = this.players.get(token);
    if (!p) return;
    if (!this.config.allowRebuys) throw new Error('The host disabled rebuys');
    if (p.chips > 0) throw new Error('You still have chips');
    if (this.hand && p.hole && !p.folded) throw new Error('Wait for the hand to finish');
    p.chips = this.config.startingStack;
    this.log(`${p.name} rebought for ${p.chips} chips`);
    this.maybeScheduleNextHand();
  }

  eligiblePlayers() {
    return [...this.players.values()]
      .filter((p) => p.chips > 0 && !p.sittingOut)
      .sort((a, b) => a.seat - b.seat);
  }

  maybeScheduleNextHand() {
    if (this.phase !== 'playing' || this.hand || this.nextHandTimer) return;
    if (this.eligiblePlayers().length < 2) return;
    this.nextHandTimer = setTimeout(() => {
      this.nextHandTimer = null;
      this.startHand();
      this.pushState();
    }, NEXT_HAND_DELAY);
  }

  // ---------- hand flow ----------

  startHand() {
    const ps = this.eligiblePlayers();
    if (ps.length < 2) { this.log('Waiting for at least 2 players with chips…'); return; }

    const seats = ps.map((p) => p.seat);
    this.dealerSeat = nextInRing(seats, this.dealerSeat);

    const deck = shuffle(makeDeck());
    for (const p of this.players.values()) {
      p.hole = null; p.folded = true; p.allIn = false; p.committed = 0;
      p.roundBet = 0; p.acted = false; p.equity = null; p.revealed = false;
      p.lastAction = null;
    }
    const order = ringOrder(ps, this.dealerSeat); // dealer first
    for (const p of order) {
      p.hole = [deck.pop(), deck.pop()];
      p.folded = false;
    }

    this.hand = {
      deck, board: [], street: 'preflop',
      order,                 // dealer-first ring of players dealt in
      currentBet: 0, minRaise: this.config.bigBlind,
      toActIdx: -1, turnDeadline: null, runout: false,
    };
    this.lastResult = null;

    const sb = this.config.smallBlind, bb = this.config.bigBlind;
    // Heads-up: dealer posts the small blind and acts first preflop.
    const sbPlayer = order.length === 2 ? order[0] : order[1];
    const bbPlayer = order.length === 2 ? order[1] : order[2];
    this.commit(sbPlayer, sb);
    this.commit(bbPlayer, bb);
    this.hand.currentBet = bb;
    sbPlayer.lastAction = `SB ${sbPlayer.roundBet}`;
    bbPlayer.lastAction = `BB ${bbPlayer.roundBet}`;

    const firstIdx = order.indexOf(order.length === 2 ? sbPlayer : (order[3] || order[0]));
    this.hand.toActIdx = this.nextActorFrom(firstIdx - 1);
    this.log(`— New hand. Dealer: ${order[0].name} —`);
    this.computeEquities();

    if (this.hand.toActIdx === -1) this.endStreet();
    else this.startTurnTimer();
  }

  commit(p, amount) {
    const amt = Math.min(amount, p.chips);
    p.chips -= amt;
    p.roundBet += amt;
    p.committed += amt;
    if (p.chips === 0) p.allIn = true;
    return amt;
  }

  currentPlayer() {
    if (!this.hand || this.hand.toActIdx < 0) return null;
    return this.hand.order[this.hand.toActIdx];
  }

  // Next player after index `from` who can still act this street, or -1.
  nextActorFrom(from) {
    const { order } = this.hand;
    for (let step = 1; step <= order.length; step++) {
      const p = order[(from + step) % order.length];
      if (!p.folded && !p.allIn && (p.roundBet < this.hand.currentBet || !p.acted)) {
        return order.indexOf(p);
      }
    }
    return -1;
  }

  liveCount() {
    return this.hand.order.filter((p) => !p.folded).length;
  }

  handleAction(token, { type, amount }) {
    const p = this.players.get(token);
    const cur = this.currentPlayer();
    if (!p || !this.hand || cur !== p) throw new Error('Not your turn');
    this.applyAction(p, type, amount, false);
  }

  applyAction(p, type, amount, isAuto) {
    const h = this.hand;
    const owed = h.currentBet - p.roundBet;

    switch (type) {
      case 'fold':
        p.folded = true;
        p.lastAction = 'Fold';
        break;
      case 'check':
        if (owed > 0) throw new Error("You can't check — there's a bet to call");
        p.lastAction = 'Check';
        break;
      case 'call': {
        if (owed <= 0) { p.lastAction = 'Check'; break; }
        this.commit(p, owed);
        p.lastAction = p.allIn ? `All-in ${p.roundBet}` : `Call ${h.currentBet}`;
        break;
      }
      case 'raise': {
        // `amount` is the total this-street bet to raise TO.
        const target = Math.floor(Number(amount));
        if (!Number.isFinite(target) || target <= h.currentBet) throw new Error('Invalid raise amount');
        // A player facing only an all-in under-raise may not re-raise.
        if (p.acted && owed > 0 && owed < h.minRaise) throw new Error('You can only call or fold here');
        const maxTo = p.roundBet + p.chips;
        const to = Math.min(target, maxTo);
        const isAllIn = to === maxTo;
        if (to < h.currentBet + h.minRaise && !isAllIn)
          throw new Error(`Minimum raise is to ${h.currentBet + h.minRaise}`);
        this.commit(p, to - p.roundBet);
        const increase = p.roundBet - h.currentBet;
        if (increase >= h.minRaise) {
          h.minRaise = increase;
          for (const q of h.order) if (q !== p) q.acted = false;
        }
        h.currentBet = p.roundBet;
        p.lastAction = p.allIn ? `All-in ${p.roundBet}` : (owed > 0 ? `Raise to ${p.roundBet}` : `Bet ${p.roundBet}`);
        break;
      }
      default:
        throw new Error('Unknown action');
    }

    p.acted = true;
    p.autoActions = isAuto ? p.autoActions + 1 : 0;
    if (isAuto && p.autoActions >= 2 && !p.connected) {
      p.sittingOut = true;
      this.log(`${p.name} is sitting out (away)`);
    }
    this.log(`${p.name}: ${p.lastAction}${isAuto ? ' (auto)' : ''}`);
    this.clearTurnTimer();

    if (this.liveCount() === 1) return this.awardUncontested();

    const next = this.nextActorFrom(this.hand.toActIdx);
    if (next === -1) this.endStreet();
    else {
      this.hand.toActIdx = next;
      this.startTurnTimer();
    }
  }

  forceFold(p) {
    if (this.currentPlayer() === p) {
      const canCheck = this.hand.currentBet - p.roundBet <= 0;
      this.applyAction(p, canCheck ? 'check' : 'fold', 0, true);
    } else {
      p.folded = true;
      p.lastAction = 'Fold';
      if (this.hand && this.liveCount() === 1) this.awardUncontested();
    }
  }

  endStreet() {
    const h = this.hand;
    for (const p of h.order) { p.roundBet = 0; p.acted = false; }
    h.currentBet = 0;
    h.minRaise = this.config.bigBlind;

    if (h.street === 'river') return this.showdown();

    const nextStreet = { preflop: 'flop', flop: 'turn', turn: 'river' }[h.street];
    const dealCount = nextStreet === 'flop' ? 3 : 1;
    for (let i = 0; i < dealCount; i++) h.board.push(h.deck.pop());
    h.street = nextStreet;
    this.log(`${cap(nextStreet)}: ${h.board.map(cardStr).join(' ')}`);
    this.computeEquities();

    const canAct = h.order.filter((p) => !p.folded && !p.allIn);
    if (canAct.length <= 1) {
      // Everyone (or all but one) is all-in — run the board out street by street.
      h.runout = true;
      h.toActIdx = -1;
      for (const p of h.order) if (!p.folded) p.revealed = true;
      this.pushState();
      this.turnTimer = setTimeout(() => this.endStreet(), RUNOUT_DELAY);
      return;
    }
    h.toActIdx = this.nextActorFrom(0); // first eligible player left of the dealer
    this.startTurnTimer();
  }

  awardUncontested() {
    const winner = this.hand.order.find((p) => !p.folded);
    const total = this.hand.order.reduce((s, p) => s + p.committed, 0);
    winner.chips += total;
    this.finishHand([{ text: `${winner.name} wins ${total} — everyone else folded`, winnerIds: [winner.id] }]);
  }

  showdown() {
    const h = this.hand;
    const contenders = h.order.filter((p) => !p.folded);
    for (const p of contenders) p.revealed = true;

    const scores = new Map();
    for (const p of contenders) scores.set(p, evaluate([...p.hole, ...h.board]));

    const results = [];
    const pots = buildPots(h.order);
    pots.forEach((pot, i) => {
      const eligible = pot.eligible.filter((p) => !p.folded);
      const best = Math.max(...eligible.map((p) => scores.get(p)));
      const winners = eligible.filter((p) => scores.get(p) === best);
      const share = Math.floor(pot.amount / winners.length);
      let odd = pot.amount - share * winners.length;
      // Odd chips go to the earliest winner(s) left of the dealer.
      for (const w of winners) {
        w.chips += share + (odd > 0 ? 1 : 0);
        if (odd > 0) odd--;
      }
      const potLabel = pots.length > 1 ? (i === 0 ? 'Main pot' : `Side pot ${i}`) : 'Pot';
      results.push({
        text: `${potLabel} (${pot.amount}): ${winners.map((w) => w.name).join(', ')} win${winners.length > 1 ? '' : 's'} with ${handName(best)}`,
        winnerIds: winners.map((w) => w.id),
      });
    });
    this.finishHand(results);
  }

  finishHand(results) {
    this.clearTurnTimer();
    const reveals = this.hand.order
      .filter((p) => p.revealed)
      .map((p) => ({ id: p.id, name: p.name, cards: p.hole.map(cardStr), hand: handName(evaluate([...p.hole, ...this.hand.board])) }));
    this.lastResult = {
      lines: results.map((r) => r.text),
      winnerIds: results.flatMap((r) => r.winnerIds),
      board: this.hand.board.map(cardStr),
      reveals,
    };
    for (const r of results) this.log(r.text);
    for (const p of this.players.values()) {
      if (p.chips === 0 && p.hole) this.log(`${p.name} is out of chips${this.config.allowRebuys ? ' — rebuy available' : ''}`);
    }
    this.hand = null;
    this.maybeScheduleNextHand();
    this.pushState();
  }

  // ---------- timers ----------

  startTurnTimer() {
    this.clearTurnTimer();
    const p = this.currentPlayer();
    if (!p) return;
    const ms = p.connected ? this.config.turnTime * 1000 : DISCONNECT_TURN_MS;
    this.hand.turnDeadline = Date.now() + ms;
    this.turnTimer = setTimeout(() => {
      const cur = this.currentPlayer();
      if (!cur) return;
      const canCheck = this.hand.currentBet - cur.roundBet <= 0;
      this.applyAction(cur, canCheck ? 'check' : 'fold', 0, true);
      this.pushState();
    }, ms);
    this.pushState();
  }

  clearTurnTimer() {
    if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
    if (this.hand) this.hand.turnDeadline = null;
  }

  destroy() {
    this.clearTurnTimer();
    if (this.nextHandTimer) clearTimeout(this.nextHandTimer);
  }

  // ---------- equity ----------

  computeEquities() {
    const h = this.hand;
    const live = h.order.filter((p) => !p.folded);
    for (const p of live) {
      const e = equity(p.hole, h.board, live.length - 1, h.board.length ? 700 : 500);
      p.equity = {
        win: Math.round(e.win * 100),
        tie: Math.round(e.tie * 100),
        hand: h.board.length ? handName(evaluate([...p.hole, ...h.board])) : holeName(p.hole),
        players: live.length,
      };
    }
  }

  // ---------- state / io ----------

  log(msg) {
    this.io.to(this.code).emit('log', { t: Date.now(), msg });
  }

  pushState() {
    this.lastActivity = Date.now();
    for (const p of this.players.values()) {
      if (p.socketId) this.io.to(p.socketId).emit('state', this.stateFor(p.token));
    }
  }

  stateFor(token) {
    const me = this.players.get(token);
    const h = this.hand;
    const cur = this.currentPlayer();
    const potTotal = h ? h.order.reduce((s, p) => s + p.committed, 0) : 0;

    const players = [...this.players.values()].sort((a, b) => a.seat - b.seat).map((p) => ({
      id: p.id,
      name: p.name,
      seat: p.seat,
      chips: p.chips,
      connected: p.connected,
      sittingOut: p.sittingOut,
      isHost: p.token === this.hostToken,
      inHand: !!(h && p.hole && !p.folded),
      folded: !!(h && p.hole && p.folded),
      dealtIn: !!(h && p.hole),
      allIn: p.allIn,
      roundBet: h ? p.roundBet : 0,
      lastAction: h ? p.lastAction : null,
      isDealer: h ? h.order[0].id === p.id : false,
      isTurn: cur === p,
      isYou: p.token === token,
      cards: h && p.hole && (p.token === token || p.revealed) ? p.hole.map(cardStr) : null,
    }));

    let options = null;
    if (me && cur === me && h) {
      const owed = h.currentBet - me.roundBet;
      const maxTo = me.roundBet + me.chips;
      const noReraise = me.acted && owed > 0 && owed < h.minRaise;
      options = {
        canCheck: owed <= 0,
        callAmount: Math.min(owed, me.chips),
        canRaise: !noReraise && maxTo > h.currentBet,
        minRaiseTo: Math.min(h.currentBet + h.minRaise, maxTo),
        maxRaiseTo: maxTo,
        bigBlind: this.config.bigBlind,
      };
    }

    return {
      code: this.code,
      phase: this.phase,
      config: this.config,
      isHost: me ? me.token === this.hostToken : false,
      myId: me ? me.id : null,
      players,
      hand: h ? {
        street: h.street,
        board: h.board.map(cardStr),
        potTotal,
        currentBet: h.currentBet,
        turnDeadline: h.turnDeadline,
        turnTotalMs: cur ? (cur.connected ? this.config.turnTime * 1000 : DISCONNECT_TURN_MS) : null,
      } : null,
      myEquity: me && h && me.hole && !me.folded ? me.equity : null,
      options,
      lastResult: this.lastResult,
      canRebuy: !!(me && me.chips === 0 && this.config.allowRebuys && this.phase === 'playing' && !(h && me.hole && !me.folded)),
    };
  }
}

// ---------- helpers ----------

function clampInt(v, min, max, dflt) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}

function nextInRing(seats, after) {
  for (const s of seats) if (s > after) return s;
  return seats[0];
}

// Players ordered around the table starting from dealerSeat.
function ringOrder(players, dealerSeat) {
  const sorted = [...players].sort((a, b) => a.seat - b.seat);
  const i = sorted.findIndex((p) => p.seat >= dealerSeat);
  const start = i === -1 ? 0 : i;
  return [...sorted.slice(start), ...sorted.slice(0, start)];
}

// Side pots from per-player committed totals (folded money stays in the pots).
export function buildPots(order) {
  const entries = order.map((p) => ({ p, left: p.committed }));
  const pots = [];
  for (;;) {
    const active = entries.filter((e) => e.left > 0);
    if (!active.length) break;
    const lvl = Math.min(...active.map((e) => e.left));
    const pot = { amount: 0, eligible: [] };
    for (const e of active) {
      pot.amount += lvl;
      e.left -= lvl;
      if (!e.p.folded) pot.eligible.push(e.p);
    }
    const prev = pots[pots.length - 1];
    if (prev && sameSet(prev.eligible, pot.eligible)) prev.amount += pot.amount;
    else pots.push(pot);
  }
  return pots;
}

function sameSet(a, b) {
  return a.length === b.length && a.every((x) => b.includes(x));
}

function cap(s) { return s[0].toUpperCase() + s.slice(1); }

function holeName(hole) {
  const r = (c) => (c >> 2) + 2;
  const chars = '  23456789TJQKA';
  const [a, b] = [...hole].sort((x, y) => r(y) - r(x));
  if (r(a) === r(b)) return `Pocket ${chars[r(a)]}${chars[r(a)]}`;
  const suited = (a & 3) === (b & 3) ? ' suited' : ' offsuit';
  return `${chars[r(a)]}${chars[r(b)]}${suited}`;
}
