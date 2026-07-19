// Integration test over real sockets: host-set stacks, hidden cards, equity,
// mid-hand reconnect keeping seat/chips/cards, and a completed hand.
import assert from 'assert';
import { spawn } from 'child_process';
import { io as ioc } from 'socket.io-client';

const PORT = 3999;
const URL = `http://localhost:${PORT}`;

function emitAck(sock, ev, payload) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`ack timeout for ${ev}`)), 5000);
    sock.emit(ev, payload, (res) => {
      clearTimeout(t);
      if (res && res.ok === false) reject(new Error(res.error));
      else resolve(res);
    });
  });
}

function nextState(sock, pred, tag = '?', ms = 10000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`state timeout (${tag})`)), ms);
    const h = (st) => {
      if (pred(st)) {
        clearTimeout(t);
        sock.off('state', h);
        resolve(st);
      }
    };
    sock.on('state', h);
  });
}

function connect() {
  return new Promise((resolve, reject) => {
    const s = ioc(URL, { transports: ['websocket'] });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

const server = spawn('node', ['server/index.js'], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'inherit'],
});

async function main() {
  await new Promise((r) => server.stdout.on('data', r)); // wait for listen log

  // --- create & join: host decides everyone's stack ---
  const A = await connect();
  const B = await connect();
  const created = await emitAck(A, 'createRoom', {
    name: 'Alice',
    config: { startingStack: 500, smallBlind: 5, bigBlind: 10, turnTime: 30 },
  });
  assert(created.roomCode.length === 5 && created.token, 'room created');

  const joinStateP = nextState(B, (st) => st.players.length === 2, 'join');
  const joined = await emitAck(B, 'joinRoom', { roomCode: created.roomCode.toLowerCase(), name: 'Bob' });
  const lobbySt = await joinStateP;
  assert(lobbySt.players.every((p) => p.chips === 500), 'everyone gets the host-set stack');
  assert(lobbySt.phase === 'lobby', 'starts in lobby');
  console.log('✓ create/join, host-set stacks');

  // --- non-host cannot start ---
  await assert.rejects(emitAck(B, 'startGame', undefined), /host/);

  // --- start: cards are private, equity arrives ---
  const aHandP = nextState(A, (st) => st.hand && st.hand.street === 'preflop', 'A-preflop');
  const bHandP = nextState(B, (st) => st.hand && st.hand.street === 'preflop', 'B-preflop');
  await emitAck(A, 'startGame', undefined);
  const [aSt, bSt] = [await aHandP, await bHandP];

  const aMe = aSt.players.find((p) => p.isYou);
  const aOpp = aSt.players.find((p) => !p.isYou);
  assert(aMe.cards && aMe.cards.length === 2, 'you see your own cards');
  assert(aOpp.cards === null, "you can't see opponent cards");
  assert(aSt.myEquity && aSt.myEquity.win >= 0 && aSt.myEquity.win <= 100, 'win % present');
  assert(typeof aSt.myEquity.hand === 'string', 'hand label present');
  console.log(`✓ private cards & equity (Alice: ${aSt.myEquity.hand}, ~${aSt.myEquity.win}% win)`);

  // --- reconnect mid-hand: same seat, chips, cards ---
  const bMeBefore = bSt.players.find((p) => p.isYou);
  B.disconnect();
  const bOfflineSeen = await nextState(A, (st) => st.players.some((p) => !p.connected), 'B-offline');
  assert(bOfflineSeen, 'others see the disconnect');

  const B2 = await connect();
  const bSt2P = nextState(B2, (st) => !!st.hand, 'B2-state');
  const rejoined = await emitAck(B2, 'rejoin', { roomCode: created.roomCode, token: joined.token });
  assert(rejoined.name === 'Bob', 'rejoin returns identity');
  const bSt2 = await bSt2P;
  const bMeAfter = bSt2.players.find((p) => p.isYou);
  assert.deepStrictEqual(bMeAfter.cards, bMeBefore.cards, 'same hole cards after reconnect');
  assert(bMeAfter.chips === bMeBefore.chips, 'same chips after reconnect');
  assert(bMeAfter.seat === bMeBefore.seat, 'same seat after reconnect');
  console.log('✓ mid-hand reconnect keeps seat, chips and cards');

  // --- play the hand: dealer folds, other wins the blinds ---
  const actor = aSt.options ? { sock: A, st: aSt } : { sock: B2, st: bSt2 };
  const other = actor.sock === A ? B2 : A;
  const resultP = nextState(other, (st) => !st.hand && !!st.lastResult, 'result');
  await emitAck(actor.sock, 'action', { type: 'fold' });
  const endSt = await resultP;
  assert(endSt.lastResult.lines[0].includes('folded'), 'uncontested result reported');
  const chips = endSt.players.map((p) => p.chips).sort((x, y) => x - y);
  assert.deepStrictEqual(chips, [495, 505], `blinds settled: ${chips}`);
  console.log('✓ full hand over sockets, pot awarded');

  // --- rejoin with a dead token fails cleanly ---
  const C = await connect();
  await assert.rejects(emitAck(C, 'rejoin', { roomCode: created.roomCode, token: 'bogus' }), /Seat/);
  console.log('✓ bogus token rejected');

  A.disconnect(); B2.disconnect(); C.disconnect();
  console.log('\nAll integration tests passed.');
}

main()
  .then(() => { server.kill(); process.exit(0); })
  .catch((err) => { console.error('✗ ' + err.message); server.kill(); process.exit(1); });
