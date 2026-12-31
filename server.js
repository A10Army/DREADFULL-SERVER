// DREADFULL relay server. It only passes messages between players and keeps the score and clock.
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const VERSION = 1;          // must match the game
const TEAMS = [2, 3];       // cartel and military
const TEAM_SIZE = 10;       // players a side
const ROUND = 20 * 60;      // seconds
const MAX_PLAYERS = 60;     // whole server
const OWNERS = ['80b67e0e7dba0ba0'];   // these headsets get OWNER over their head
const HOOK = process.env.DISCORD_WEBHOOK || '';   // set this on Render, never in the code
const recent = new Map();   // name -> last time you were told, so reconnects don't spam you
const rooms = new Set();

// ---------------- owner controls
// Only the private owner copy of the game holds the key; this is its fingerprint, which is safe
// to show. The ID alone is not enough, as the scoreboard shows it.
const KEY_HASH = 'fdaecc6b218b9d87d0b04f3459b531258f3ba0cfb205594634f123a25d80dede';
const FOREVER = 8640000000000000;
const bans = new Map();    // key -> { key, name, ip, until }
const kicked = new Map();  // key -> a kicked player may come back after this
const online = () => [...rooms].flatMap((r) => [...r.players.values()]);
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const hide = (ip) => digest('dreadfull' + ip).toString('hex').slice(0, 16);   // never keep or send real addresses

function proves(uid, secret) {
  if (!OWNERS.includes(uid) || typeof secret !== 'string' || !secret) return false;
  return crypto.timingSafeEqual(digest(secret), Buffer.from(KEY_HASH, 'hex'));
}
function banFor(key, ip) {
  for (const b of bans.values()) {
    if (b.until <= Date.now()) { bans.delete(b.key); continue; }
    if (b.key === key || b.ip === ip) return b;
  }
  return null;
}
function lasts(until) {
  if (until >= FOREVER) return 'BANNED FOR GOOD';
  const m = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return 'BANNED: ' + (m < 120 ? m + ' MINUTES' : m < 2880 ? Math.ceil(m / 60) + ' HOURS' : Math.ceil(m / 1440) + ' DAYS') + ' LEFT';
}
function throwOut(p, why) {
  send(p.ws, { t: 'no', why });
  p.ws.close();
}
function sweep() {
  for (const p of online()) {
    const b = !p.admin && banFor(p.key, p.ip);
    if (b) throwOut(p, lasts(b.until));
  }
}
function report(me, why) {
  sweep();
  send(me.ws, { t: 'admin', ok: me.admin, why: why || '', title: me.owner,
    players: online().filter((p) => p !== me && p.ws.readyState === 1).map((p) => ({ id: p.id, name: p.name, team: p.team })),
    bans: [...bans.values()].filter((b) => b.until > Date.now()) });
}
function setTitle(me, on) {
  me.owner = on;
  for (const p of me.room.players.values()) if (p !== me) send(p.ws, { t: 'owner', id: me.id, on });
}
function admin(me, msg) {
  if (!me.admin) return;
  if (msg.cmd === 'title') setTitle(me, !!msg.on);
  if (msg.cmd === 'restore') {   // the owner's headset remembers bans over restarts
    for (const b of Array.isArray(msg.bans) ? msg.bans.slice(0, 200) : []) {
      if (!b || typeof b.key !== 'string' || !(Number(b.until) > Date.now()) || bans.has(b.key)) continue;
      bans.set(b.key, { key: b.key.slice(0, 40), name: clean(b.name, 15), ip: String(b.ip || '').slice(0, 16), until: Math.min(FOREVER, Number(b.until)) });
    }
  }
  const p = online().find((q) => q.id === msg.id && q !== me && !q.admin);
  if (p && msg.cmd === 'kick') {
    kicked.set(p.key, Date.now() + 60 * 1000);
    throwOut(p, 'YOU WERE KICKED');
  }
  if (p && msg.cmd === 'ban') {
    const secs = Math.floor(Number(msg.secs));
    if (secs >= 0) {
      bans.set(p.key, { key: p.key, name: p.name, ip: p.ip, until: secs === 0 ? FOREVER : Math.min(FOREVER, Date.now() + secs * 1000) });
      throwOut(p, lasts(bans.get(p.key).until));
    }
  }
  if (msg.cmd === 'unban') bans.delete(String(msg.key));
  report(me);
}
const joins = [];           // the last 50 players to join, for the desktop alerts
let joinSeq = Date.now();   // keeps counting up even after a restart
let nextId = 1;

// this month's faction war. A free server forgets when it restarts, so each game
// remembers the biggest count it has seen and hands it back when it connects.
const thisMonth = () => new Date().toISOString().slice(0, 7);
let faction = { month: thisMonth(), c: 0, m: 0 };
function war() {
  if (faction.month !== thisMonth()) faction = { month: thisMonth(), c: 0, m: 0 };
  return faction;
}
function winPoint(team) { war()[team === 2 ? 'c' : 'm']++; }
function restore(seen) {
  const now = war();
  if (!seen || seen.month !== now.month) return;
  for (const k of ['c', 'm']) now[k] = Math.max(now[k], Math.min(1000000, Math.floor(Number(seen[k])) || 0));
}

// the all time scoreboard, one line per headset. Like the faction war it is handed back
// by the games after a restart; the biggest numbers seen win.
const ever = new Map();
const whole = (v) => Math.max(0, Math.min(1000000, Math.floor(Number(v)) || 0));
function record(p, name, team) {
  if (!p || !/^[a-f0-9]{8,32}$/.test(p.uid)) return;
  const nm = clean(name, 15);
  if (!nm || (!ever.has(p.uid) && ever.size >= 2000)) return;
  const old = ever.get(p.uid) || { k: 0, d: 0 };
  ever.set(p.uid, { uid: p.uid, name: nm, team: TEAMS.includes(team) ? team : TEAMS[0],
    k: Math.max(old.k, whole(p.k)), d: Math.max(old.d, whole(p.d)) });
}
const top = () => [...ever.values()].sort((a, b) => b.k - a.k || a.d - b.d).slice(0, 20);

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] === '/faction') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...war(), top: top() }));
  }
  if (req.url.split('?')[0] === '/joins') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(joins));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  const players = [...rooms].reduce((n, r) => n + r.players.size, 0);
  res.end(`DREADFULL server is running. Matches: ${rooms.size}, players: ${players}\n`);
});
const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 });

const left = (room) => room.ends ? Math.max(0, Math.round((room.ends - Date.now()) / 1000)) : ROUND;
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const others = (room, me, fn) => { for (const p of room.players.values()) if (p !== me) fn(p); };
function tell(name, team, code) {
  const now = Date.now();
  if (!HOOK || now - (recent.get(name) || 0) < 5 * 60 * 1000) return;
  if (recent.size > 1000) recent.clear();
  recent.set(name, now);
  const online = [...rooms].reduce((n, r) => n + r.players.size, 0);
  const side = team === 2 ? 'Cartel' : 'Military';
  const content = `**${name}** joined DREADFULL (${side}${code ? ', private match' : ''}). Players online: ${online}`;
  fetch(HOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) }).catch(() => {});
}
const card = (p) => ({ id: p.id, name: p.name, team: p.team, level: p.level, owner: p.owner });
const clean = (s, n) => String(s || '').replace(/[^A-Za-z0-9 _-]/g, '').trim().slice(0, n);

// code '' is the public match; a number is a private one that only the same number reaches.
// Of the matches with space on your side, you get the one with the most players.
function findRoom(code, team) {
  let best = null;
  for (const r of rooms) {
    if (r.code !== code) continue;
    if (r.ends && left(r) <= (code ? 10 : 60)) continue;   // nearly over
    const side = [...r.players.values()].filter((p) => p.team === team).length;
    if (side >= TEAM_SIZE) { if (code) return null; else continue; }
    if (!best || r.players.size > best.players.size) best = r;
  }
  if (best) return best;
  const room = { code, players: new Map(), map: '', ends: 0, score: [0, 0, 0, 0], host: 0 };
  rooms.add(room);
  return room;
}

// One player's game runs the bots that fill the empty places: the longest-connected one
// who is actually in the match and still sending.
function pickHost(room) {
  const now = Date.now();
  let best = 0;
  for (const p of room.players.values()) if (now - p.seen < 4000 && (!best || p.id < best)) best = p.id;
  if (best === room.host) return;
  room.host = best;
  for (const p of room.players.values()) send(p.ws, { t: 'host', id: best });
}

function join(ws, hello) {
  if (hello.v !== VERSION) return send(ws, { t: 'no', why: 'UPDATE YOUR GAME' }), ws.close();
  if ([...rooms].reduce((n, r) => n + r.players.size, 0) >= MAX_PLAYERS)
    return send(ws, { t: 'no', why: 'SERVER FULL' }), ws.close();
  const team = TEAMS.includes(hello.team) ? hello.team : TEAMS[0];
  const uid = String(hello.uid || (hello.me && hello.me.uid) || '').slice(0, 32);
  const key = uid || 'ip:' + ws.ip;
  const boss = proves(uid, hello.key);
  if (!boss) {
    const b = banFor(key, ws.ip);
    if (b) return send(ws, { t: 'no', why: lasts(b.until) }), ws.close();
    if ((kicked.get(key) || 0) > Date.now()) return send(ws, { t: 'no', why: 'YOU WERE KICKED. WAIT A MINUTE' }), ws.close();
  }
  const room = findRoom(String(hello.code || '').replace(/\D/g, '').slice(0, 6), team);
  if (!room) return send(ws, { t: 'no', why: 'THAT TEAM IS FULL' }), ws.close();
  const taken = new Set([...room.players.values()].map((p) => p.name.toLowerCase()));
  const base = clean(hello.name, 15) || 'Player';
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = base.slice(0, 13) + i;
  const me = {
    ws, room, id: nextId++ % 65000 || nextId++, name,
    team,
    level: Math.min(50, Math.max(1, hello.level | 0)),
    lastDeath: 0, seen: 0,
    uid, key, ip: ws.ip, admin: boss, owner: boss && hello.title !== false,
  };
  ws.player = me;
  restore(hello.faction);
  if (Array.isArray(hello.top))   // what this game remembers; never overwrites a name we already have
    for (const p of hello.top.slice(0, 20)) if (p) record(p, ever.has(p.uid) ? ever.get(p.uid).name : p.name, p.team);
  record(hello.me, name, team);
  send(ws, { t: 'welcome', admin: boss, id: me.id, name, code: room.code, bots: true, host: room.host, map: room.map, left: left(room), score: room.score,
    peers: [...room.players.values()].map(card) });
  room.players.set(me.id, me);
  others(room, me, (p) => send(p.ws, { t: 'join', ...card(me) }));
  tell(name, team, room.code);
  joins.push({ n: ++joinSeq, name, team: team === 2 ? 'Cartel' : 'Military' });
  if (joins.length > 50) joins.shift();
}

function text(ws, msg) {
  const me = ws.player;
  if (!me) { if (msg.t === 'hello') join(ws, msg); return; }
  const room = me.room;
  if (msg.t === 'admin') return admin(me, msg);
  if (msg.t === 'map') {
    if (!room.map && ['SAVANNAH', 'PLAINS'].includes(msg.map)) {
      room.map = msg.map;
      room.ends = Date.now() + ROUND * 1000;
    }
    send(ws, { t: 'map', map: room.map, left: left(room), score: room.score });
  } else if (msg.t === 'ev') {
    msg.from = me.id;
    if (msg.e === 'stats') return record(msg, me.name, me.team);
    if (msg.e === 'hit' || msg.e === 'bhit') {   // only the one concerned needs to hear it
      const p = room.players.get(msg.to);
      if (p) send(p.ws, msg);
    } else if (msg.e === 'died') {
      if (Date.now() - me.lastDeath < 3000) return;
      me.lastDeath = Date.now();
      const killer = room.players.get(msg.by);
      const side = TEAMS.includes(msg.bt) ? msg.bt : killer && killer.team;   // bt: a bot did it
      if (TEAMS.includes(side) && side !== me.team) { room.score[side]++; winPoint(side); }
      for (const p of room.players.values()) send(p.ws, { ...msg, score: room.score, faction: war() });
    } else if (msg.e === 'bkill') {               // a bot died, or a bot killed a bot
      if (me.id !== room.host || !TEAMS.includes(msg.team)) return;
      room.score[msg.team]++;
      winPoint(msg.team);
      for (const p of room.players.values()) send(p.ws, { ...msg, score: room.score, faction: war() });
    } else others(room, me, (p) => send(p.ws, msg));
  }
}

// movement and voice: pass straight on, stamped with who sent it
function binary(ws, data) {
  const me = ws.player;
  if (!me || data.length < 1 || data.length > 1024) return;
  if (data[0] === 1) {                             // a player moving about in the match
    me.seen = Date.now();
    if (!me.room.host) pickHost(me.room);
  }
  if (data[0] === 3 && me.id !== me.room.host) return;   // only the host speaks for the bots
  const out = Buffer.alloc(data.length + 2);
  out[0] = data[0];
  out.writeUInt16LE(me.id, 1);
  data.copy(out, 3, 1);
  others(me.room, me, (p) => {
    if (p.ws.readyState === 1 && p.ws.bufferedAmount < 64 * 1024) p.ws.send(out);
  });
}

wss.on('connection', (ws, req) => {
  const h = (req && req.headers) || {};
  ws.ip = hide(h['cf-connecting-ip'] || h['true-client-ip'] || String(h['x-forwarded-for'] || '').split(',')[0].trim() || (req && req.socket.remoteAddress) || '');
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
setInterval(() => { for (const room of rooms) pickHost(room); }, 500);
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 20000);

const port = process.env.PORT || 8080;
server.listen(port, () => console.log('DREADFULL server on port ' + port));
