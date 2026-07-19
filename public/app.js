/* Party Poker client */
const $ = (id) => document.getElementById(id);
const socket = io();

const SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
const SESSION_KEY = 'partyPokerSession';

const S = {
  session: loadSession(),
  state: null,
  inRoom: false,
  timerInterval: null,
};

function loadSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { return null; }
}
function saveSession(s) { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); S.session = s; }
function clearSession() { localStorage.removeItem(SESSION_KEY); S.session = null; }

/* ---------- view switching ---------- */
function showHome() {
  S.inRoom = false;
  $('view-home').classList.remove('hidden');
  $('view-table').classList.add('hidden');
  const r = S.session;
  $('resume-box').classList.toggle('hidden', !r);
  if (r) { $('resume-code').textContent = r.roomCode; $('resume-name').textContent = r.name; }
}
function showTable() {
  S.inRoom = true;
  $('view-home').classList.add('hidden');
  $('view-table').classList.remove('hidden');
}

/* ---------- toast ---------- */
let toastTimer = null;
function toast(msg, ok = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (ok ? ' ok' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
}

/* ---------- connection & reconnect ---------- */
socket.on('connect', () => {
  if (S.session) {
    socket.emit('rejoin', S.session, (res) => {
      if (res.ok) {
        saveSession({ roomCode: res.roomCode, token: res.token, name: res.name });
        showTable();
      } else {
        clearSession();
        showHome();
        toast(res.error);
      }
    });
  } else {
    showHome();
  }
});

socket.on('disconnect', () => {
  if (S.inRoom) toast('Connection lost — reconnecting…');
});

socket.on('kicked', () => {
  clearSession();
  showHome();
  toast('You were removed from the table');
});

/* ---------- home actions ---------- */
$('btn-create').onclick = () => {
  const name = $('create-name').value;
  const config = {
    startingStack: +$('cfg-stack').value,
    smallBlind: +$('cfg-sb').value,
    bigBlind: +$('cfg-bb').value,
    turnTime: +$('cfg-turn').value,
    allowRebuys: $('cfg-rebuy').checked,
  };
  socket.emit('createRoom', { name, config }, (res) => {
    if (!res.ok) return ($('home-error').textContent = res.error);
    saveSession({ roomCode: res.roomCode, token: res.token, name: name.trim() });
    showTable();
  });
};

$('btn-join').onclick = () => {
  const name = $('join-name').value;
  const roomCode = $('join-code').value;
  socket.emit('joinRoom', { roomCode, name }, (res) => {
    if (!res.ok) return ($('home-error').textContent = res.error);
    saveSession({ roomCode: res.roomCode, token: res.token, name: name.trim() });
    showTable();
  });
};

$('btn-resume').onclick = () => {
  socket.emit('rejoin', S.session, (res) => {
    if (res.ok) showTable();
    else { clearSession(); showHome(); toast(res.error); }
  });
};
$('btn-forget').onclick = () => { clearSession(); showHome(); };

/* ---------- table actions ---------- */
$('btn-leave').onclick = () => {
  if (!confirm('Leave the table? Your chips are forfeited.')) return;
  socket.emit('leaveRoom', () => {});
  clearSession();
  showHome();
};

$('btn-copy').onclick = () => {
  const code = S.state ? S.state.code : '';
  navigator.clipboard.writeText(`Join my poker table! Code: ${code} — ${location.origin}`)
    .then(() => toast('Invite copied', true));
};

$('btn-start').onclick = () => socket.emit('startGame', (res) => { if (!res.ok) toast(res.error); });
$('btn-rebuy').onclick = () => socket.emit('rebuy', (res) => { if (!res.ok) toast(res.error); });

function act(type, amount) {
  socket.emit('action', { type, amount }, (res) => { if (!res.ok) toast(res.error); });
  $('raise-row').classList.add('hidden');
}
$('btn-fold').onclick = () => act('fold');
$('btn-check').onclick = () => act('check');
$('btn-call').onclick = () => act('call');
$('btn-allin').onclick = () => {
  const o = S.state && S.state.options;
  if (o) act('raise', o.maxRaiseTo);
};
$('btn-raise').onclick = () => $('raise-row').classList.toggle('hidden');
$('btn-raise-confirm').onclick = () => act('raise', +$('raise-amount').value);
$('raise-slider').oninput = () => ($('raise-amount').value = $('raise-slider').value);
$('raise-amount').oninput = () => ($('raise-slider').value = $('raise-amount').value);

$('chat-form').onsubmit = (e) => {
  e.preventDefault();
  const msg = $('chat-input').value.trim();
  if (msg) socket.emit('chat', { msg });
  $('chat-input').value = '';
};

/* ---------- log ---------- */
function appendLog(html, cls) {
  const el = document.createElement('div');
  el.className = cls;
  el.innerHTML = html;
  const log = $('log');
  log.appendChild(el);
  while (log.children.length > 200) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}
socket.on('log', ({ msg }) => appendLog(escapeHtml(msg), 'sys'));
socket.on('chat', ({ from, msg }) => appendLog(`<b>${escapeHtml(from)}:</b> ${escapeHtml(msg)}`, 'chatmsg'));

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- rendering ---------- */
socket.on('state', (st) => {
  S.state = st;
  render(st);
});

function cardEl(str, small) {
  const div = document.createElement('div');
  if (!str) {
    div.className = 'card back' + (small ? ' small' : '');
    return div;
  }
  const rank = str[0] === 'T' ? '10' : str[0];
  const suit = str[1];
  div.className = 'card' + (small ? ' small' : '') + (suit === 'h' || suit === 'd' ? ' red' : '');
  div.innerHTML = `<span>${rank}</span><span class="suit">${SUIT_SYM[suit]}</span>`;
  return div;
}

// Seat positions (percent of felt) for the rotated ring — index 0 is "you", bottom center.
function seatPositions(n) {
  const pos = [];
  for (let i = 0; i < n; i++) {
    const theta = Math.PI / 2 + (i / n) * Math.PI * 2;
    pos.push([50 + 44 * Math.cos(theta), 50 + 41 * Math.sin(theta)]);
  }
  return pos;
}

function render(st) {
  $('tb-code').textContent = st.code;
  $('tb-blinds').textContent =
    `Blinds ${st.config.smallBlind}/${st.config.bigBlind} · Buy-in ${st.config.startingStack}` +
    (st.config.allowRebuys ? ' · rebuys on' : '');

  renderLobby(st);
  renderSeats(st);
  renderBoard(st);
  renderOdds(st);
  renderActions(st);
  renderResult(st);
  $('rebuy-box').classList.toggle('hidden', !st.canRebuy);
}

function renderLobby(st) {
  const overlay = $('lobby-overlay');
  if (st.phase !== 'lobby') { overlay.classList.add('hidden'); return; }
  overlay.classList.remove('hidden');
  $('lobby-info').textContent =
    `Share code ${st.code}. Everyone starts with ${st.config.startingStack} chips (host's choice).`;
  const box = $('lobby-players');
  box.innerHTML = '';
  for (const p of st.players) {
    const tag = document.createElement('span');
    tag.className = 'chip-tag';
    tag.textContent = `${p.name}${p.isHost ? ' 👑' : ''}${p.connected ? '' : ' (offline)'}`;
    if (st.isHost && !p.isYou) {
      const k = document.createElement('button');
      k.className = 'kick';
      k.textContent = '✕';
      k.onclick = () => socket.emit('kick', { playerId: p.id }, (r) => { if (!r.ok) toast(r.error); });
      tag.appendChild(k);
    }
    box.appendChild(tag);
  }
  const canStart = st.isHost && st.players.length >= 2;
  $('btn-start').classList.toggle('hidden', !canStart);
  $('lobby-wait').textContent = st.isHost
    ? (st.players.length < 2 ? 'Waiting for at least one friend to join…' : '')
    : 'Waiting for the host to start the game…';
}

function renderSeats(st) {
  const wrap = $('seats');
  wrap.innerHTML = '';
  const players = st.players;
  if (!players.length) return;
  const myIdx = Math.max(0, players.findIndex((p) => p.isYou));
  const rotated = [...players.slice(myIdx), ...players.slice(0, myIdx)];
  const pos = seatPositions(rotated.length);

  rotated.forEach((p, i) => {
    const seat = document.createElement('div');
    seat.className = 'seat' +
      (p.isTurn ? ' turn' : '') +
      (p.folded ? ' folded' : '') +
      (p.isYou ? ' you' : '') +
      (st.lastResult && st.lastResult.winnerIds.includes(p.id) ? ' winner' : '');
    seat.style.left = pos[i][0] + '%';
    seat.style.top = pos[i][1] + '%';

    const box = document.createElement('div');
    box.className = 'avatar-box';
    if (p.isDealer) box.innerHTML += '<span class="dealer-btn">D</span>';
    if (p.lastAction && st.hand) box.innerHTML += `<span class="lastact">${escapeHtml(p.lastAction)}</span>`;
    box.innerHTML += `
      <div class="pname">${escapeHtml(p.name)}${p.isHost ? ' 👑' : ''}</div>
      <div class="pchips">${p.chips} ${p.allIn && p.inHand ? '· ALL-IN' : ''}</div>
      <div class="status">${p.connected ? (p.sittingOut ? 'sitting out' : '') : '<span class="off">⚡ reconnecting…</span>'}</div>`;

    const cards = document.createElement('div');
    cards.className = 'holecards';
    if (p.dealtIn && !p.folded) {
      if (p.cards) p.cards.forEach((c) => cards.appendChild(cardEl(c, true)));
      else { cards.appendChild(cardEl(null, true)); cards.appendChild(cardEl(null, true)); }
    }
    box.appendChild(cards);
    seat.appendChild(box);

    if (p.roundBet > 0) {
      const bet = document.createElement('div');
      bet.className = 'betchip';
      bet.textContent = '● ' + p.roundBet;
      seat.appendChild(bet);
    }
    wrap.appendChild(seat);
  });
}

function renderBoard(st) {
  const board = $('board');
  board.innerHTML = '';
  const cards = st.hand ? st.hand.board : (st.lastResult ? st.lastResult.board : []);
  cards.forEach((c) => board.appendChild(cardEl(c)));
  $('pot').textContent = st.hand ? `Pot: ${st.hand.potTotal}` : '';
  $('pot').style.display = st.hand ? '' : 'none';
}

function renderOdds(st) {
  const box = $('odds');
  const e = st.myEquity;
  if (!e) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  $('odds-hand').textContent = e.hand;
  const pct = e.win;
  $('odds-fill').style.width = pct + '%';
  $('odds-label').textContent = `~${pct}% to win`;
  const fair = Math.round(100 / e.players);
  $('odds-sub').textContent =
    `${e.players} players in · even share would be ${fair}%` + (e.tie > 0 ? ` · tie ~${e.tie}%` : '');
}

function renderActions(st) {
  const box = $('actions');
  const o = st.options;
  if (!o) {
    box.classList.add('hidden');
    stopTimer();
    return;
  }
  box.classList.remove('hidden');
  $('btn-check').classList.toggle('hidden', !o.canCheck);
  $('btn-call').classList.toggle('hidden', o.canCheck || o.callAmount <= 0);
  $('btn-call').textContent = `Call ${o.callAmount}`;
  $('btn-raise').classList.toggle('hidden', !o.canRaise);
  $('btn-allin').classList.toggle('hidden', !o.canRaise);
  $('btn-raise').textContent = o.canCheck ? 'Bet' : 'Raise';
  $('btn-raise-confirm').textContent = o.canCheck ? 'Bet' : 'Raise to';

  const slider = $('raise-slider'), amt = $('raise-amount');
  slider.min = o.minRaiseTo; slider.max = o.maxRaiseTo; slider.step = 1;
  amt.min = o.minRaiseTo; amt.max = o.maxRaiseTo;
  if (+amt.value < o.minRaiseTo || +amt.value > o.maxRaiseTo) {
    amt.value = o.minRaiseTo;
    slider.value = o.minRaiseTo;
  }
  startTimer(st);
}

function startTimer(st) {
  stopTimer();
  if (!st.hand || !st.hand.turnDeadline) return;
  const total = st.hand.turnTotalMs || 30000;
  const tick = () => {
    const left = Math.max(0, st.hand.turnDeadline - Date.now());
    $('timer-fill').style.width = (left / total) * 100 + '%';
    if (left <= 0) stopTimer();
  };
  tick();
  S.timerInterval = setInterval(tick, 250);
}
function stopTimer() {
  if (S.timerInterval) { clearInterval(S.timerInterval); S.timerInterval = null; }
}

function renderResult(st) {
  const banner = $('result-banner');
  if (!st.lastResult || st.hand) { banner.classList.add('hidden'); return; }
  banner.classList.remove('hidden');
  let html = st.lastResult.lines.map((l) => `<div class="line">${escapeHtml(l)}</div>`).join('');
  if (st.lastResult.reveals.length) {
    html += st.lastResult.reveals
      .map((r) => `<div class="reveal">${escapeHtml(r.name)}: ${r.cards.join(' ')} — ${escapeHtml(r.hand)}</div>`)
      .join('');
  }
  banner.innerHTML = html;
}
