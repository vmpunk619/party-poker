// HTTP + Socket.IO server: room registry, join/rejoin (reconnect), and
// forwarding of player actions to the Table engine.
import express from 'express';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';
import { Table } from './game.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, '..', 'public')));

const rooms = new Map(); // code -> Table

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no confusable 0/O/1/I/L
function genCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 5; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
}

function cleanName(name) {
  const n = String(name || '').trim().slice(0, 20);
  if (!n) throw new Error('Please enter a name');
  return n;
}

// Rooms with no connected players for an hour get reclaimed.
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [code, table] of rooms) {
    const anyConnected = [...table.players.values()].some((p) => p.connected);
    if (!anyConnected && table.lastActivity < cutoff) {
      table.destroy();
      rooms.delete(code);
    }
  }
}, 5 * 60 * 1000);

function ack(cb, fn) {
  try {
    const result = fn();
    if (typeof cb === 'function') cb({ ok: true, ...result });
  } catch (err) {
    if (typeof cb === 'function') cb({ ok: false, error: err.message });
  }
}

io.on('connection', (socket) => {
  const table = () => rooms.get(socket.data.roomCode);

  const bind = (t, player) => {
    socket.data.roomCode = t.code;
    socket.data.token = player.token;
    socket.join(t.code);
  };

  socket.on('createRoom', ({ name, config }, cb) => ack(cb, () => {
    const n = cleanName(name);
    const t = new Table(io, genCode(), config || {});
    rooms.set(t.code, t);
    const token = crypto.randomUUID();
    const player = t.addPlayer(n, token);
    bind(t, player);
    t.attach(token, socket.id);
    t.log(`${n} created the room`);
    t.pushState();
    return { roomCode: t.code, token };
  }));

  socket.on('joinRoom', ({ roomCode, name }, cb) => ack(cb, () => {
    const code = String(roomCode || '').trim().toUpperCase();
    const t = rooms.get(code);
    if (!t) throw new Error('Room not found — check the code');
    const n = cleanName(name);
    const token = crypto.randomUUID();
    const player = t.addPlayer(n, token);
    bind(t, player);
    t.attach(token, socket.id);
    t.log(`${n} joined (${t.players.size} at the table)`);
    t.pushState();
    return { roomCode: t.code, token };
  }));

  // Reconnect: same token = same seat, same chips, same hand.
  socket.on('rejoin', ({ roomCode, token }, cb) => ack(cb, () => {
    const code = String(roomCode || '').trim().toUpperCase();
    const t = rooms.get(code);
    if (!t) throw new Error('That room has ended');
    if (!t.players.has(token)) throw new Error('Seat no longer exists');
    const player = t.players.get(token);
    // Replace any stale socket.
    bind(t, player);
    t.attach(token, socket.id);
    t.log(`${player.name} reconnected`);
    t.pushState();
    return { roomCode: t.code, token, name: player.name };
  }));

  socket.on('startGame', (arg, cb) => ack(typeof arg === 'function' ? arg : cb, () => {
    const t = table();
    if (!t) throw new Error('Not in a room');
    t.startGame(socket.data.token);
    t.pushState();
  }));

  socket.on('updateConfig', (cfg, cb) => ack(cb, () => {
    const t = table();
    if (!t) throw new Error('Not in a room');
    t.updateConfig(socket.data.token, cfg || {});
    t.log('Host updated the game settings');
    t.pushState();
  }));

  socket.on('action', (payload, cb) => ack(cb, () => {
    const t = table();
    if (!t) throw new Error('Not in a room');
    t.handleAction(socket.data.token, payload || {});
    t.pushState();
  }));

  socket.on('rebuy', (arg, cb) => ack(typeof arg === 'function' ? arg : cb, () => {
    const t = table();
    if (!t) throw new Error('Not in a room');
    t.rebuy(socket.data.token);
    t.pushState();
  }));

  socket.on('kick', ({ playerId }, cb) => ack(cb, () => {
    const t = table();
    if (!t) throw new Error('Not in a room');
    const target = t.kick(socket.data.token, playerId);
    if (target && target.socketId) {
      io.to(target.socketId).emit('kicked');
      io.sockets.sockets.get(target.socketId)?.leave(t.code);
    }
    t.pushState();
  }));

  socket.on('leaveRoom', (cb) => ack(cb, () => {
    const t = table();
    if (t) {
      const p = t.players.get(socket.data.token);
      if (p) t.log(`${p.name} left the table`);
      t.removePlayer(socket.data.token);
      socket.leave(t.code);
      if (t.players.size === 0) { t.destroy(); rooms.delete(t.code); }
      else t.pushState();
    }
    socket.data.roomCode = null;
    socket.data.token = null;
  }));

  socket.on('chat', ({ msg }) => {
    const t = table();
    const p = t && t.players.get(socket.data.token);
    if (!t || !p) return;
    const text = String(msg || '').trim().slice(0, 200);
    if (text) io.to(t.code).emit('chat', { from: p.name, msg: text, t: Date.now() });
  });

  socket.on('disconnect', () => {
    const t = table();
    if (t && socket.data.token) {
      const p = t.players.get(socket.data.token);
      // Only mark disconnected if this socket is still the active one
      // (a rejoin from a new tab may already have replaced it).
      if (p && p.socketId === socket.id) {
        t.detach(socket.data.token);
        t.log(`${p.name} disconnected — seat and chips are safe, they can rejoin`);
        t.pushState();
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Party Poker running on http://localhost:${PORT}`);
});
