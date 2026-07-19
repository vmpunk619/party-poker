// Card engine: deck, 7-card hand evaluation, Monte Carlo win-equity.
// A card is an int 0..51: rank = (c >> 2) + 2 (2..14, 14 = Ace), suit = c & 3.

export const RANK_CHARS = '23456789TJQKA';
export const SUIT_CHARS = 'shdc';
export const SUIT_SYMBOLS = { s: '♠', h: '♥', d: '♦', c: '♣' };

export function cardStr(c) {
  return RANK_CHARS[c >> 2] + SUIT_CHARS[c & 3];
}

export function makeDeck() {
  const d = [];
  for (let c = 0; c < 52; c++) d.push(c);
  return d;
}

export function shuffle(arr, rng = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// All 21 ways to choose 5 cards out of 7.
const COMBOS = [];
for (let a = 0; a < 3; a++)
  for (let b = a + 1; b < 4; b++)
    for (let c = b + 1; c < 5; c++)
      for (let d = c + 1; d < 6; d++)
        for (let e = d + 1; e < 7; e++) COMBOS.push([a, b, c, d, e]);

// Score a 5-card hand. Higher score = better hand. Encodes
// category (0..8) plus up to five tiebreak ranks in base 15.
export function evaluate5(cards) {
  const ranks = cards.map((x) => (x >> 2) + 2).sort((a, b) => b - a);
  const flush =
    (cards[0] & 3) === (cards[1] & 3) &&
    (cards[0] & 3) === (cards[2] & 3) &&
    (cards[0] & 3) === (cards[3] & 3) &&
    (cards[0] & 3) === (cards[4] & 3);

  const cnt = new Map();
  for (const r of ranks) cnt.set(r, (cnt.get(r) || 0) + 1);
  const groups = [...cnt.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  let straightHigh = 0;
  if (groups.length === 5) {
    if (ranks[0] - ranks[4] === 4) straightHigh = ranks[0];
    else if (ranks[0] === 14 && ranks[1] === 5) straightHigh = 5; // wheel A-2-3-4-5
  }

  let cat, tie;
  if (flush && straightHigh) { cat = 8; tie = [straightHigh]; }
  else if (groups[0][1] === 4) { cat = 7; tie = [groups[0][0], groups[1][0]]; }
  else if (groups[0][1] === 3 && groups[1][1] === 2) { cat = 6; tie = [groups[0][0], groups[1][0]]; }
  else if (flush) { cat = 5; tie = ranks; }
  else if (straightHigh) { cat = 4; tie = [straightHigh]; }
  else if (groups[0][1] === 3) { cat = 3; tie = [groups[0][0], groups[1][0], groups[2][0]]; }
  else if (groups[0][1] === 2 && groups[1][1] === 2) { cat = 2; tie = [groups[0][0], groups[1][0], groups[2][0]]; }
  else if (groups[0][1] === 2) { cat = 1; tie = [groups[0][0], groups[1][0], groups[2][0], groups[3][0]]; }
  else { cat = 0; tie = ranks; }

  let score = cat;
  for (let i = 0; i < 5; i++) score = score * 15 + (tie[i] || 0);
  return score;
}

// Best 5-card score out of 5, 6 or 7 cards.
export function evaluate(cards) {
  if (cards.length === 5) return evaluate5(cards);
  let best = 0;
  if (cards.length === 6) {
    const buf = new Array(5);
    for (let skip = 0; skip < 6; skip++) {
      let k = 0;
      for (let i = 0; i < 6; i++) if (i !== skip) buf[k++] = cards[i];
      const s = evaluate5(buf);
      if (s > best) best = s;
    }
    return best;
  }
  for (const combo of COMBOS) {
    const s = evaluate5([cards[combo[0]], cards[combo[1]], cards[combo[2]], cards[combo[3]], cards[combo[4]]]);
    if (s > best) best = s;
  }
  return best;
}

const CAT_NAMES = [
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight',
  'Flush', 'Full House', 'Four of a Kind', 'Straight Flush',
];
const RANK_NAMES = {
  2: 'Twos', 3: 'Threes', 4: 'Fours', 5: 'Fives', 6: 'Sixes', 7: 'Sevens',
  8: 'Eights', 9: 'Nines', 10: 'Tens', 11: 'Jacks', 12: 'Queens', 13: 'Kings', 14: 'Aces',
};
const RANK_NAMES_SING = {
  2: 'Two', 3: 'Three', 4: 'Four', 5: 'Five', 6: 'Six', 7: 'Seven', 8: 'Eight',
  9: 'Nine', 10: 'Ten', 11: 'Jack', 12: 'Queen', 13: 'King', 14: 'Ace',
};

// Human-readable name for an evaluated score, e.g. "Pair of Kings".
export function handName(score) {
  const P4 = 15 ** 4, P5 = 15 ** 5;
  const cat = Math.floor(score / P5);
  const top = Math.floor(score / P4) % 15;
  switch (cat) {
    case 8: return top === 14 ? 'Royal Flush' : `Straight Flush, ${RANK_NAMES_SING[top]} high`;
    case 7: return `Four of a Kind, ${RANK_NAMES[top]}`;
    case 6: return `Full House, ${RANK_NAMES[top]} full`;
    case 5: return `Flush, ${RANK_NAMES_SING[top]} high`;
    case 4: return `Straight, ${RANK_NAMES_SING[top]} high`;
    case 3: return `Three of a Kind, ${RANK_NAMES[top]}`;
    case 2: return `Two Pair, ${RANK_NAMES[top]} up`;
    case 1: return `Pair of ${RANK_NAMES[top]}`;
    default: return `${RANK_NAMES_SING[top]} High`;
  }
}

// Monte Carlo equity: chance `hole` beats `oppCount` random opponents given
// the current community cards. Returns { win, tie } as fractions of 0..1.
export function equity(hole, board, oppCount, iters = 600) {
  const used = new Set([...hole, ...board]);
  const rest = [];
  for (let c = 0; c < 52; c++) if (!used.has(c)) rest.push(c);

  const need = 5 - board.length;
  const k = need + 2 * oppCount;
  let win = 0, tie = 0;

  for (let it = 0; it < iters; it++) {
    // Partial Fisher-Yates: only the first k cards need to be random.
    for (let i = 0; i < k; i++) {
      const j = i + Math.floor(Math.random() * (rest.length - i));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    const fullBoard = board.concat(rest.slice(0, need));
    const myScore = evaluate([...hole, ...fullBoard]);
    let beaten = false, tied = false;
    for (let o = 0; o < oppCount; o++) {
      const s = evaluate([rest[need + 2 * o], rest[need + 2 * o + 1], ...fullBoard]);
      if (s > myScore) { beaten = true; break; }
      if (s === myScore) tied = true;
    }
    if (!beaten) { if (tied) tie++; else win++; }
  }
  return { win: win / iters, tie: tie / iters };
}
