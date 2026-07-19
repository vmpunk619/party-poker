// Engine unit tests: hand evaluator, equity sanity, side pots, scripted hands.
import assert from 'assert';
import { evaluate, evaluate5, handName, equity, cardStr } from '../server/cards.js';
import { Table, buildPots } from '../server/game.js';

// Build a card int from a string like 'As' or 'Td'.
const RANKS = '23456789TJQKA';
const SUITS = 'shdc';
function C(s) {
  return RANKS.indexOf(s[0]) * 4 + SUITS.indexOf(s[1]);
}
const H = (...ss) => ss.map(C);

// ---------- evaluator ----------
{
  const royal = evaluate5(H('As', 'Ks', 'Qs', 'Js', 'Ts'));
  const quads = evaluate5(H('9s', '9h', '9d', '9c', '2s'));
  const boat = evaluate5(H('Ks', 'Kh', 'Kd', '2c', '2s'));
  const flush = evaluate5(H('As', 'Js', '9s', '5s', '3s'));
  const straight = evaluate5(H('9s', '8h', '7d', '6c', '5s'));
  const wheel = evaluate5(H('As', '2h', '3d', '4c', '5s'));
  const trips = evaluate5(H('7s', '7h', '7d', 'Kc', '2s'));
  const twoPair = evaluate5(H('Js', 'Jh', '4d', '4c', 'As'));
  const pair = evaluate5(H('Ts', 'Th', '8d', '5c', '2s'));
  const high = evaluate5(H('As', 'Jh', '9d', '5c', '2s'));
  const ordered = [royal, quads, boat, flush, straight, wheel, trips, twoPair, pair, high];
  for (let i = 0; i + 1 < ordered.length; i++) {
    assert(ordered[i] > ordered[i + 1], `category ordering broke at index ${i}`);
  }
  assert(handName(royal) === 'Royal Flush', handName(royal));
  assert(handName(wheel).startsWith('Straight, Five'), handName(wheel));
  assert(handName(pair) === 'Pair of Tens', handName(pair));

  // Kickers matter.
  assert(evaluate5(H('As', 'Ah', 'Kd', '5c', '2s')) > evaluate5(H('As', 'Ah', 'Qd', 'Jc', '9s')));
  // 7-card: board plays / best five picked.
  const seven = evaluate(H('2s', '3h', 'Ks', 'Qs', 'Js', 'Ts', '9s'));
  assert(handName(seven).startsWith('Straight Flush'), handName(seven));
  // Split-pot symmetry: same best five from different holes.
  const b = H('As', 'Ks', 'Qh', 'Jd', 'Tc');
  assert(evaluate([...H('2s', '3d'), ...b]) === evaluate([...H('4h', '5c'), ...b]));
  console.log('✓ evaluator');
}

// ---------- equity sanity ----------
{
  // AA heads-up preflop should be ~85%.
  const aa = equity(H('As', 'Ah'), [], 1, 3000);
  assert(aa.win > 0.78 && aa.win < 0.92, `AA equity ${aa.win}`);
  // 72o heads-up should be well under 50%.
  const junk = equity(H('7s', '2h'), [], 1, 3000);
  assert(junk.win < 0.45, `72o equity ${junk.win}`);
  // Nuts on the river = 100%.
  const nuts = equity(H('As', 'Ks'), H('Qs', 'Js', 'Ts', '2h', '3d'), 3, 500);
  assert(nuts.win === 1, `nut equity ${nuts.win}`);
  console.log('✓ equity');
}

// ---------- side pots ----------
{
  const mk = (name, committed, folded = false) => ({ name, committed, folded });
  const a = mk('A', 100), b = mk('B', 300), c = mk('C', 300), d = mk('D', 50, true);
  const pots = buildPots([a, b, c, d]);
  // Main: 50*4=200 hmm — levels: 50 (all four) = 200, then 50 more from a,b,c = 150 → merged? eligibility differs (d folded so excluded from eligible everywhere)
  const total = pots.reduce((s, p) => s + p.amount, 0);
  assert(total === 750, `pot total ${total}`);
  assert(pots[0].eligible.includes(a) && pots[0].eligible.includes(b) && pots[0].eligible.includes(c));
  assert(!pots[0].eligible.includes(d), 'folded player must not be eligible');
  const last = pots[pots.length - 1];
  assert(!last.eligible.includes(a), 'short stack must not be eligible for the side pot');
  console.log('✓ side pots');
}

// ---------- scripted hand via Table ----------
const fakeIo = { to: () => ({ emit: () => {} }) };

function makeTable(n, stack = 1000) {
  const t = new Table(fakeIo, 'TEST1', { startingStack: stack, smallBlind: 5, bigBlind: 10, turnTime: 30 });
  const tokens = [];
  for (let i = 0; i < n; i++) {
    const tok = 'tok' + i;
    t.addPlayer('P' + i, tok);
    t.attach(tok, 'sock' + i);
    tokens.push(tok);
  }
  return { t, tokens };
}

function totalChips(t) {
  let sum = [...t.players.values()].reduce((s, p) => s + p.chips, 0);
  if (t.hand) sum += t.hand.order.reduce((s, p) => s + p.committed, 0);
  return sum;
}

{
  // 3 players, run 30 random hands; chips must always be conserved.
  const { t, tokens } = makeTable(3);
  t.startGame(tokens[0]);
  let expectedTotal = 3000;
  let hands = 0;
  let guard = 0;
  while (hands < 30 && guard++ < 10000) {
    if (!t.hand) {
      // Simulate the between-hands timer synchronously; auto-rebuy busted stacks.
      if (t.nextHandTimer) { clearTimeout(t.nextHandTimer); t.nextHandTimer = null; }
      for (const p of t.players.values()) if (p.chips === 0) { p.chips = 1000; expectedTotal += 1000; }
      t.startHand();
      hands++;
      continue;
    }
    const cur = t.currentPlayer();
    if (!cur) {
      // All-in runout in progress — flush the street timer synchronously.
      if (t.turnTimer) { clearTimeout(t.turnTimer); t.turnTimer = null; t.endStreet(); }
      continue;
    }
    const o = t.stateFor(cur.token).options;
    const r = Math.random();
    if (r < 0.15 && !o.canCheck) t.handleAction(cur.token, { type: 'fold' });
    else if (r < 0.55 || !o.canRaise) t.handleAction(cur.token, { type: o.canCheck ? 'check' : 'call' });
    else {
      const to = o.minRaiseTo + Math.floor(Math.random() * (o.maxRaiseTo - o.minRaiseTo + 1));
      t.handleAction(cur.token, { type: 'raise', amount: to });
    }
    assert(totalChips(t) === expectedTotal, `chips leaked: ${totalChips(t)} vs ${expectedTotal}`);
  }
  t.destroy();
  assert(hands >= 30, `only played ${hands} hands (guard=${guard})`);
  console.log('✓ 30 random hands, chips conserved, no engine errors');
}

{
  // Heads-up blind structure: dealer posts SB and acts first preflop.
  const { t, tokens } = makeTable(2);
  t.startGame(tokens[0]);
  const dealer = t.hand.order[0];
  const other = t.hand.order[1];
  assert(dealer.committed === 5, 'HU dealer must post SB');
  assert(other.committed === 10, 'HU non-dealer must post BB');
  assert(t.currentPlayer() === dealer, 'HU dealer acts first preflop');
  // Dealer calls, BB checks -> flop; postflop BB acts first.
  t.handleAction(dealer.token, { type: 'call' });
  t.handleAction(other.token, { type: 'check' });
  assert(t.hand.street === 'flop', 'should reach flop');
  assert(t.currentPlayer() === other, 'HU non-dealer acts first postflop');
  t.destroy();
  console.log('✓ heads-up blinds & order');
}

{
  // All-in short stack creates a side pot the short stack cannot win.
  const t = new Table(fakeIo, 'TEST2', { startingStack: 1000, smallBlind: 5, bigBlind: 10 });
  const toks = ['a', 'b', 'c'];
  toks.forEach((tok, i) => { t.addPlayer('P' + tok, tok); t.attach(tok, 's' + tok); });
  t.players.get('a').chips = 100; // short stack
  t.startGame('a');
  // Push everyone all-in.
  let guard = 0;
  while (t.hand && guard++ < 20) {
    const cur = t.currentPlayer();
    if (!cur) break;
    const st = t.stateFor(cur.token).options;
    if (st.canRaise) t.handleAction(cur.token, { type: 'raise', amount: st.maxRaiseTo });
    else t.handleAction(cur.token, { type: 'call' });
  }
  // Board runs out via timers — flush them synchronously.
  guard = 0;
  while (t.hand && guard++ < 10) {
    if (t.turnTimer) { clearTimeout(t.turnTimer); t.turnTimer = null; t.endStreet(); }
    else break;
  }
  assert(!t.hand, 'hand should be finished');
  const sum = [...t.players.values()].reduce((s, p) => s + p.chips, 0);
  assert(sum === 2100, `chips conserved after all-in showdown, got ${sum}`);
  // Short stack can at most triple up through the main pot.
  assert(t.players.get('a').chips <= 300, `short stack won too much: ${t.players.get('a').chips}`);
  t.destroy();
  console.log('✓ all-in showdown with side pot');
}

console.log('\nAll engine tests passed.');
