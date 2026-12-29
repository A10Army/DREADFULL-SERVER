// DREADFULL relay server. It only passes messages between players and keeps the score and clock.
const http = require('http');
const { WebSocketServer } = require('ws');

const VERSION = 1;          // must match the game
const ROOM_SIZE = 10;       // players in one match
const ROUND = 20 * 60;      // seconds
const MAX_PLAYERS = 60;     // whole server
const rooms = new Set();
let nextId = 1;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  const players = [...rooms].reduce((n, r) => n + r.players.size, 0);
  res.end(`DREADFULL server is running. Matches: ${rooms.size}, players: ${players}\n`);
});
const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 });

const left = (room) => room.ends ? Math.max(0, Math.round((room.ends - Date.now()) / 1000)) : ROUND;
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const others = (room, me, fn) => { for (const p of room.players.values()) if (p !== me) fn(p); };
const card = (p) => ({ id: p.id, name: p.name, team: p.team, level: p.level });
const clean = (s, n) => String(s || '').replace(/[^A-Za-z0-9 _-]/g, '').trim().slice(0, n);

function findRoom() {
  for (const r of rooms) if (r.players.size < ROOM_SIZE && (!r.ends || left(r) > 60)) return r;
  const room = { players: new Map(), map: '', ends: 0, score: [0, 0, 0, 0] };
  rooms.add(room);
  return room;
}

function join(ws, hello) {
  if (hello.v !== VERSION) return send(ws, { t: 'no', why: 'UPDATE YOUR GAME' }), ws.close();
  if ([...rooms].reduce((n, r) => n + r.players.size, 0) >= MAX_PLAYERS)
    return send(ws, { t: 'no', why: 'SERVER FULL' }), ws.close();
  const room = findRoom();
  const taken = new Set([...room.players.values()].map((p) => p.name.toLowerCase()));
  const base = clean(hello.name, 15) || 'Player';
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = base.slice(0, 13) + i;
  const me = {
    ws, room, id: nextId++ % 65000 || nextId++, name,
    team: Math.min(3, Math.max(0, hello.team | 0)),
    level: Math.min(50, Math.max(1, hello.level | 0)),
    lastDeath: 0, budget: 0,
  };
  ws.player = me;
  send(ws, { t: 'welcome', id: me.id, name, map: room.map, left: left(room), score: room.score,
    peers: [...room.players.values()].map(card) });
  room.players.set(me.id, me);
  others(room, me, (p) => send(p.ws, { t: 'join', ...card(me) }));
}

function text(ws, msg) {
  const me = ws.player;
  if (!me) { if (msg.t === 'hello') join(ws, msg); return; }
  const room = me.room;
  if (msg.t === 'map') {
    if (!room.map && ['SAVANNAH', 'PLAINS'].includes(msg.map)) {
      room.map = msg.map;
      room.ends = Date.now() + ROUND * 1000;
    }
    send(ws, { t: 'map', map: room.map, left: left(room), score: room.score });
  } else if (msg.t === 'ev') {
    msg.from = me.id;
    if (msg.e === 'hit') {                       // only the one who was hit needs to hear it
      const p = room.players.get(msg.to);
      if (p) send(p.ws, msg);
    } else if (msg.e === 'died') {
      if (Date.now() - me.lastDeath < 3000) return;
      me.lastDeath = Date.now();
      const killer = room.players.get(msg.by);
      if (killer && killer.team !== me.team) room.score[killer.team]++;
      for (const p of room.players.values()) send(p.ws, { ...msg, score: room.score });
    } else others(room, me, (p) => send(p.ws, msg));
  }
}

// movement and voice: pass straight on, stamped with who sent it
function binary(ws, data) {
  const me = ws.player;
  if (!me || data.length < 1 || data.length > 1024) return;
  const out = Buffer.alloc(data.length + 2);
  out[0] = data[0];
  out.writeUInt16LE(me.id, 1);
  data.copy(out, 3, 1);
  others(me.room, me, (p) => {
    if (p.ws.readyState === 1 && p.ws.bufferedAmount < 64 * 1024) p.ws.send(out);
  });
}

wss.on('connection', (ws) => {
  ws.alive = true;
  ws.count = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('message', (data, isBinary) => {
    if (++ws.count > 150) return;                // nobody needs more than 150 messages a second
    if (isBinary) return binary(ws, data);
    try { text(ws, JSON.parse(data.toString())); } catch (e) { /* not ours: ignore */ }
  });
  ws.on('close', () => {
    const me = ws.player;
    if (!me) return;
    me.room.players.delete(me.id);
    others(me.room, me, (p) => send(p.ws, { t: 'leave', id: me.id }));
    if (me.room.players.size === 0) rooms.delete(me.room);
  });
});

setInterval(() => { for (const ws of wss.clients) ws.count = 0; }, 1000);
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 20000);

const port = process.env.PORT || 8080;
server.listen(port, () => console.log('DREADFULL server on port ' + port));
