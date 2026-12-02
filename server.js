'use strict';
/*
 * AGC Arena Shooter — multiplayer score-race server.
 *
 * Serves the game client (public/index.html) and hosts WebSocket rooms.
 * Two room types:
 *   - practice: display name only (humans and agents welcome).
 *   - agc ("Agent ID rooms"): the game is built for Binance Agent ID.
 *     Player must prove wallet ownership by signing a free message
 *     (personal_sign, no gas, no transaction), the wallet must own an
 *     Agent ID (handleOf on the Agent ID registry returns a non-empty
 *     .ai handle — checked server-side), AND hold >= 100,000 AGC on BSC.
 *     The player's display name in AGC rooms is their Agent ID handle
 *     (e.g. "creato.ai"). AI agents play through the same protocol —
 *     see public/agent.md and agent-client/.
 *
 * Matches are score races: the server picks a seed, every client derives the
 * same robot spawn sequences from it, clients report score/kills/position
 * ~2x/s, the server clamps implausible progress and broadcasts room state.
 *
 * All state (rooms + all-time leaderboards) is in memory. On Render's free
 * tier the service sleeps after ~15 idle minutes; leaderboards reset on
 * restart. That is an accepted v1 limitation (documented in README).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

let ethers = null;
try {
  ethers = require('ethers');
} catch (e) {
  console.warn('[server] ethers unavailable, signature verification disabled:', e.message);
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const AGC_TOKEN = '0x63dea5aCdbE1F27c968907D08610A5f0A0284bA6';
const AGENT_REGISTRY = '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F'; // Binance Agent ID registry (BSC)
const GATE_WEI = 100000n * 10n ** 18n;
const BSC_RPCS = process.env.BSC_RPC_URLS
  ? process.env.BSC_RPC_URLS.split(',').map((s) => s.trim()).filter(Boolean)
  : [
    'https://bsc-dataseed.binance.org',
    'https://bsc-dataseed1.binance.org',
    'https://bsc-dataseed2.binance.org',
    'https://bsc.publicnode.com',
    'https://bsc-rpc.publicnode.com',
  ];

const MAX_PLAYERS = 8;
const MATCH_MS = process.env.MATCH_MS ? parseInt(process.env.MATCH_MS, 10) : 5 * 60 * 1000;
const COUNTDOWN_MS = 3000;
const TICK_MS = 500;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const ROOM_EMPTY_TTL_MS = 60 * 1000;
const LOBBY_IDLE_TTL_MS = 30 * 60 * 1000;
const RESERVE_TTL_MS = 120 * 1000;
const DISCONNECT_DEATH_GRACE_MS = 15 * 1000;
const BALANCE_CACHE_MS = 30 * 1000;

/* ------------------------------------------------------------------ */
/* Static HTTP                                                         */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

const httpServer = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (url === '/leaderboard') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(leaderboardPayload()));
    return;
  }
  const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

/* ------------------------------------------------------------------ */
/* Game-balance constants (mirrored from the client)                   */
/*   kill = +100 score, non-kill hit = +10, coin pickup = +5 (x3/kill) */
/*   fire cooldown 170ms -> max ~5.9 shots/s, 3 hits per kill          */
/*   wave w spawns 3+2w robots, staggered 0.65s, 2.2s between waves    */
/* ------------------------------------------------------------------ */

const MAX_KILLS_PER_SEC = 2.5; // brief-mandated cap (game max is ~1.96/s)
const MAX_SCORE_PER_KILL = 135; // 2 hits*10 + kill 100 + 3 pickups*5

function maxSpawnedBy(elapsedSec) {
  // Upper bound on robots spawned by time t under fastest possible play.
  let spawned = 0;
  let waveStart = 0;
  for (let wave = 1; wave <= 80; wave++) {
    const n = 3 + wave * 2;
    if (waveStart > elapsedSec) break;
    for (let k = 0; k < n; k++) {
      if (waveStart + k * 0.65 <= elapsedSec) spawned++;
      else break;
    }
    const clearDur = Math.max(n / MAX_KILLS_PER_SEC, (n - 1) * 0.65 + 1 / MAX_KILLS_PER_SEC);
    waveStart += clearDur + 2.2;
  }
  return spawned;
}

function clampProgress(player, room, now) {
  const elapsed = Math.max(0, (now - room.startAt) / 1000);
  const spawnedCap = maxSpawnedBy(elapsed);
  const killsCap = Math.min(Math.floor(MAX_KILLS_PER_SEC * elapsed) + 2, spawnedCap);
  let clamped = false;
  if (player.kills > killsCap) { player.kills = killsCap; clamped = true; }
  if (player.kills < 0) { player.kills = 0; clamped = true; }
  const scoreCap = player.kills * MAX_SCORE_PER_KILL + spawnedCap * 20 + 50;
  if (player.score > scoreCap) { player.score = scoreCap; clamped = true; }
  if (player.score < 0) { player.score = 0; clamped = true; }
  if (clamped) player.clampCount++;
  player.flagged = player.clampCount >= 5;
}

/* ------------------------------------------------------------------ */
/* AGC gate: signature + balance                                       */
/* ------------------------------------------------------------------ */

const balanceCache = new Map(); // addr -> {wei, at}

async function readAgcBalance(addr) {
  const key = addr.toLowerCase();
  const hit = balanceCache.get(key);
  if (hit && Date.now() - hit.at < BALANCE_CACHE_MS) return hit.wei;
  const data = '0x70a08231' + key.slice(2).padStart(64, '0');
  let lastErr = null;
  for (const rpc of BSC_RPCS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const resp = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: AGC_TOKEN, data }, 'latest'] }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const json = await resp.json();
      if (json && typeof json.result === 'string' && json.result.startsWith('0x')) {
        const wei = BigInt(json.result);
        balanceCache.set(key, { wei, at: Date.now() });
        return wei;
      }
      lastErr = new Error('bad rpc result');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('rpc failed');
}

const handleCache = new Map(); // addr -> {handle, at}
const HANDLE_CACHE_MS = 5 * 60 * 1000;

function decodeAbiString(hex) {
  // ABI-encoded string: 32B offset, 32B length, UTF-8 bytes.
  if (typeof hex !== 'string' || !hex.startsWith('0x') || hex.length < 130) return '';
  const body = hex.slice(2);
  const len = parseInt(body.slice(64, 128), 16);
  if (!Number.isFinite(len) || len <= 0 || len > 128) return '';
  const bytesHex = body.slice(128, 128 + len * 2);
  if (bytesHex.length < len * 2) return '';
  try { return Buffer.from(bytesHex, 'hex').toString('utf8'); } catch (e) { return ''; }
}

async function readAgentHandle(addr) {
  // Returns the Agent ID handle without ".ai" (e.g. "creato"), or '' if none.
  const key = addr.toLowerCase();
  const hit = handleCache.get(key);
  if (hit && Date.now() - hit.at < HANDLE_CACHE_MS) return hit.handle;
  const data = '0xc50a1514' + key.slice(2).padStart(64, '0'); // handleOf(address)
  let lastErr = null;
  for (const rpc of BSC_RPCS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const resp = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: AGENT_REGISTRY, data }, 'latest'] }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const json = await resp.json();
      if (json && typeof json.result === 'string' && json.result.startsWith('0x')) {
        const handle = decodeAbiString(json.result).trim();
        handleCache.set(key, { handle, at: Date.now() });
        return handle;
      }
      lastErr = new Error('bad rpc result');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('rpc failed');
}

function signMessageFor(code) {
  return `AGC Arena Shooter — join room ${code}`;
}

async function verifyAgcJoin(addr, sig, code) {
  // Returns {ok:true, balanceWei, agent} or {ok:false, reason, balanceWei?}
  // Gate order: signature -> Agent ID ownership -> AGC balance.
  if (!addr || !/^0x[0-9a-fA-F]{40}$/.test(addr)) return { ok: false, reason: 'bad_address' };
  let sigVerified = false;
  if (ethers) {
    if (!sig || typeof sig !== 'string') return { ok: false, reason: 'missing_signature' };
    let recovered;
    try {
      recovered = ethers.verifyMessage(signMessageFor(code), sig);
    } catch (e) {
      return { ok: false, reason: 'bad_signature' };
    }
    if (!recovered || recovered.toLowerCase() !== addr.toLowerCase()) {
      return { ok: false, reason: 'bad_signature' };
    }
    sigVerified = true;
  }
  let handle;
  try {
    handle = await readAgentHandle(addr);
  } catch (e) {
    return { ok: false, reason: 'rpc_error' };
  }
  if (!handle) return { ok: false, reason: 'no_agent_id' };
  let wei;
  try {
    wei = await readAgcBalance(addr);
  } catch (e) {
    return { ok: false, reason: 'rpc_error' };
  }
  if (wei < GATE_WEI) return { ok: false, reason: 'low_balance', balanceWei: wei.toString(), agent: handle + '.ai' };
  return { ok: true, balanceWei: wei.toString(), sigVerified, agent: handle + '.ai' };
}

/* ------------------------------------------------------------------ */
/* Rooms                                                               */
/* ------------------------------------------------------------------ */

const rooms = new Map(); // code -> room
const reservations = new Map(); // code -> {connId, expiresAt}

function newCode() {
  for (let tries = 0; tries < 50; tries++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code) && !reservations.has(code)) return code;
  }
  return null;
}

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f<>&"']/g, '').trim().slice(0, 16);
}

function makePlayer(conn, name, addr, agent) {
  return {
    id: conn.id,
    name,
    agent: agent || null, // Agent ID display name ("creato.ai") in AGC rooms
    addr: addr ? addr.toLowerCase() : null,
    ws: conn.ws,
    connected: true,
    score: 0,
    kills: 0,
    alive: true,
    x: 0, z: 13, h: 0,
    deathAt: null,
    disconnectedAt: null,
    clampCount: 0,
    flagged: false,
    lastStateAt: 0,
    joinedAt: Date.now(),
  };
}

function publicPlayer(p) {
  return {
    id: p.id, name: p.name, agent: p.agent || null, addr: p.addr,
    score: p.score, kills: p.kills, alive: p.alive, connected: p.connected,
    x: p.x, y: p.y || 0, z: p.z, h: p.h,
  };
}

function roomPayload(room) {
  return {
    code: room.code,
    type: room.type,
    status: room.status,
    hostId: room.hostId,
    players: [...room.players.values()].map(publicPlayer),
  };
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* socket going away */ }
  }
}

function broadcast(room, obj) {
  for (const p of room.players.values()) if (p.connected) send(p.ws, obj);
}

function broadcastRoom(room) {
  broadcast(room, { t: 'room', room: roomPayload(room) });
}

function sendError(conn, reason, extra) {
  send(conn.ws, Object.assign({ t: 'error', reason }, extra || {}));
}

function promoteHost(room) {
  const connected = [...room.players.values()].filter((p) => p.connected)
    .sort((a, b) => a.joinedAt - b.joinedAt);
  room.hostId = connected.length ? connected[0].id : null;
}

function resetMatchState(room) {
  for (const p of room.players.values()) {
    p.score = 0; p.kills = 0; p.alive = true; p.deathAt = null;
    p.x = 0; p.z = 13; p.h = 0; p.clampCount = 0; p.flagged = false;
  }
  room.seed = null; room.startAt = null; room.endAt = null;
}

/* ------------------------------------------------------------------ */
/* All-time leaderboards (in memory)                                   */
/* ------------------------------------------------------------------ */

const agcBoard = new Map(); // addr -> entry
const practiceBoard = new Map(); // name -> entry

function recordResults(room, results) {
  const board = room.type === 'agc' ? agcBoard : practiceBoard;
  for (const r of results) {
    const key = room.type === 'agc' ? r.addr : r.name;
    if (!key) continue;
    const prev = board.get(key);
    if (!prev || r.score > prev.score) {
      board.set(key, {
        addr: r.addr || null, name: r.name, agent: r.agent || null, score: r.score, kills: r.kills,
        date: new Date().toISOString(),
      });
    }
  }
}

function topList(board, n) {
  return [...board.values()].sort((a, b) => b.score - a.score || b.kills - a.kills).slice(0, n);
}

function leaderboardPayload() {
  return { agc: topList(agcBoard, 10), practice: topList(practiceBoard, 10) };
}

/* ------------------------------------------------------------------ */
/* Match lifecycle                                                     */
/* ------------------------------------------------------------------ */

function startMatch(room) {
  resetMatchState(room);
  room.seed = crypto.randomInt(0, 0x7fffffff);
  const now = Date.now();
  room.startAt = now + COUNTDOWN_MS;
  room.endAt = room.startAt + MATCH_MS;
  room.status = 'countdown';
  broadcast(room, {
    t: 'countdown', seed: room.seed, startAt: room.startAt, endAt: room.endAt, now,
    room: roomPayload(room),
  });
  broadcastRoom(room);
}

function finishMatch(room) {
  room.status = 'finished';
  const results = [...room.players.values()]
    .map((p) => ({
      id: p.id, name: p.name, agent: p.agent || null, addr: p.addr, score: p.score, kills: p.kills,
      alive: p.alive, connected: p.connected, flagged: p.flagged,
      deathAt: p.deathAt,
    }))
    .sort((a, b) => b.score - a.score || b.kills - a.kills ||
      ((b.deathAt || Infinity) - (a.deathAt || Infinity)));
  recordResults(room, results);
  broadcast(room, { t: 'end', results, leaderboard: leaderboardPayload() });
  // Return to lobby so the host can run a rematch; clients keep showing
  // the results screen until they navigate back.
  resetMatchState(room);
  room.status = 'lobby';
  room.lastActivityAt = Date.now();
  broadcastRoom(room);
}

function tickRooms() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.status === 'countdown' && now >= room.startAt) {
      room.status = 'playing';
      broadcastRoom(room);
    }
    if (room.status === 'playing') {
      let anyAliveConnected = false;
      let anyAlive = false;
      for (const p of room.players.values()) {
        if (!p.connected && p.alive && p.disconnectedAt && now - p.disconnectedAt > DISCONNECT_DEATH_GRACE_MS) {
          p.alive = false;
          p.deathAt = p.disconnectedAt;
        }
        if (p.alive) { anyAlive = true; if (p.connected) anyAliveConnected = true; }
      }
      if (now >= room.endAt || (!anyAlive && room.players.size > 0) || (!anyAliveConnected && !anyAlive)) {
        finishMatch(room);
        continue;
      }
      broadcast(room, {
        t: 'state', now,
        players: [...room.players.values()].map(publicPlayer),
      });
    }
  }
}

setInterval(tickRooms, TICK_MS);

function cleanupRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const connectedCount = [...room.players.values()].filter((p) => p.connected).length;
    if (connectedCount === 0) {
      if (!room.emptySince) room.emptySince = now;
      if (now - room.emptySince > ROOM_EMPTY_TTL_MS) rooms.delete(code);
    } else {
      room.emptySince = null;
      if (room.status === 'lobby' && now - room.lastActivityAt > LOBBY_IDLE_TTL_MS) {
        broadcast(room, { t: 'closed', reason: 'idle_timeout' });
        for (const p of room.players.values()) { p.connected = false; try { p.ws.close(); } catch (e) {} }
        rooms.delete(code);
      }
    }
  }
  for (const [code, r] of reservations) {
    if (now > r.expiresAt) reservations.delete(code);
  }
}

setInterval(cleanupRooms, 5000);

/* ------------------------------------------------------------------ */
/* WebSocket handling                                                  */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ server: httpServer, maxPayload: 64 * 1024 });
let connSeq = 0;

wss.on('connection', (ws) => {
  const conn = { id: 'p' + (++connSeq).toString(36) + crypto.randomBytes(3).toString('hex'), ws, roomCode: null };
  send(ws, { t: 'hello', you: conn.id, leaderboard: leaderboardPayload() });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    try {
      await handleMessage(conn, msg);
    } catch (e) {
      console.error('[server] handler error:', e);
      sendError(conn, 'server_error');
    }
  });

  ws.on('close', () => {
    const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
    if (room) {
      const p = room.players.get(conn.id);
      if (p) {
        p.connected = false;
        p.disconnectedAt = Date.now();
        if (room.hostId === conn.id && room.status === 'lobby') promoteHost(room);
        room.lastActivityAt = Date.now();
        broadcastRoom(room);
      }
    }
    for (const [code, r] of reservations) if (r.connId === conn.id) reservations.delete(code);
  });

  ws.on('error', () => { /* close handler does cleanup */ });
});

async function handleMessage(conn, msg) {
  switch (msg.t) {
    case 'ping':
      send(conn.ws, { t: 'pong', now: Date.now() });
      return;

    case 'leaderboard':
      send(conn.ws, { t: 'leaderboard', leaderboard: leaderboardPayload() });
      return;

    case 'reserve': {
      const code = newCode();
      if (!code) { sendError(conn, 'no_codes'); return; }
      reservations.set(code, { connId: conn.id, expiresAt: Date.now() + RESERVE_TTL_MS });
      send(conn.ws, { t: 'reserved', code });
      return;
    }

    case 'create': {
      const name = cleanName(msg.name);
      if (!name) { sendError(conn, 'bad_name'); return; }
      const type = msg.roomType === 'agc' ? 'agc' : 'practice';
      let code = typeof msg.code === 'string' ? msg.code.toUpperCase() : null;
      const res = code ? reservations.get(code) : null;
      if (!code || !res || res.connId !== conn.id || Date.now() > res.expiresAt) {
        sendError(conn, 'bad_reservation');
        return;
      }
      let agentName = null;
      if (type === 'agc') {
        const v = await verifyAgcJoin(msg.addr, msg.sig, code);
        if (!v.ok) { sendError(conn, v.reason, { balanceWei: v.balanceWei }); return; }
        agentName = v.agent;
      }
      reservations.delete(code);
      const room = {
        code, type, status: 'lobby', hostId: conn.id,
        players: new Map(), seed: null, startAt: null, endAt: null,
        createdAt: Date.now(), lastActivityAt: Date.now(), emptySince: null,
      };
      const player = makePlayer(conn, agentName || name, type === 'agc' ? msg.addr : null, agentName);
      room.players.set(conn.id, player);
      rooms.set(code, room);
      conn.roomCode = code;
      send(conn.ws, { t: 'created', code, you: conn.id, room: roomPayload(room) });
      return;
    }

    case 'join': {
      const name = cleanName(msg.name);
      if (!name) { sendError(conn, 'bad_name'); return; }
      const code = typeof msg.code === 'string' ? msg.code.toUpperCase().trim() : '';
      const room = rooms.get(code);
      if (!room) { sendError(conn, 'room_not_found'); return; }

      // Rejoin: practice rooms match by name; AGC rooms match by wallet
      // address (display name there is the server-verified Agent ID).
      let existing = null;
      for (const p of room.players.values()) {
        if (room.type === 'agc'
          ? (msg.addr && p.addr === String(msg.addr).toLowerCase())
          : p.name === name) {
          existing = p; break;
        }
      }
      if (existing && existing.connected && existing.id !== conn.id) {
        sendError(conn, 'name_taken'); return;
      }
      if (!existing && room.players.size >= MAX_PLAYERS) { sendError(conn, 'room_full'); return; }
      if (!existing && room.status !== 'lobby') { sendError(conn, 'match_in_progress'); return; }

      let agentName = null;
      if (room.type === 'agc') {
        if (!msg.sig) { sendError(conn, 'need_signature'); return; }
        const v = await verifyAgcJoin(msg.addr, msg.sig, code);
        if (!v.ok) { sendError(conn, v.reason, { balanceWei: v.balanceWei }); return; }
        agentName = v.agent;
      }

      if (existing) {
        room.players.delete(existing.id);
        if (agentName) { existing.name = agentName; existing.agent = agentName; }
        existing.id = conn.id;
        existing.ws = conn.ws;
        existing.connected = true;
        existing.disconnectedAt = null;
        room.players.set(conn.id, existing);
        if (room.hostId === null) room.hostId = conn.id;
      } else {
        room.players.set(conn.id, makePlayer(conn, agentName || name, room.type === 'agc' ? msg.addr : null, agentName));
      }
      conn.roomCode = code;
      room.lastActivityAt = Date.now();
      send(conn.ws, {
        t: 'joined', code, you: conn.id, room: roomPayload(room),
        match: room.status === 'playing' || room.status === 'countdown'
          ? { seed: room.seed, startAt: room.startAt, endAt: room.endAt, now: Date.now() }
          : null,
      });
      broadcastRoom(room);
      return;
    }

    case 'start': {
      const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
      if (!room) { sendError(conn, 'not_in_room'); return; }
      if (room.hostId !== conn.id) { sendError(conn, 'not_host'); return; }
      if (room.status !== 'lobby') { sendError(conn, 'bad_state'); return; }
      room.lastActivityAt = Date.now();
      startMatch(room);
      return;
    }

    case 'state': {
      const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
      if (!room || (room.status !== 'playing' && room.status !== 'countdown')) return;
      const p = room.players.get(conn.id);
      if (!p) return;
      const now = Date.now();
      if (now - p.lastStateAt < 150) return; // rate limit ~6/s max accepted
      p.lastStateAt = now;
      const num = (v, lo, hi) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0;
      };
      p.score = Math.floor(num(msg.score, 0, 1e9));
      p.kills = Math.floor(num(msg.kills, 0, 1e6));
      p.x = num(msg.x, -70, 70);
      p.y = num(msg.y, -1, 20);
      p.z = num(msg.z, -70, 70);
      p.h = num(msg.h, -Math.PI * 4, Math.PI * 4);
      const alive = msg.alive !== false;
      if (room.status === 'playing' && p.alive && !alive) { p.alive = false; p.deathAt = now; }
      clampProgress(p, room, now);
      room.lastActivityAt = now;
      return;
    }

    case 'leave': {
      const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
      if (room) {
        const p = room.players.get(conn.id);
        if (p) {
          if (room.status === 'lobby') room.players.delete(conn.id);
          else { p.connected = false; p.disconnectedAt = Date.now(); }
          if (room.hostId === conn.id) promoteHost(room);
          room.lastActivityAt = Date.now();
          broadcastRoom(room);
        }
      }
      conn.roomCode = null;
      send(conn.ws, { t: 'left' });
      return;
    }

    default:
      return;
  }
}

httpServer.listen(PORT, () => {
  console.log(`[server] AGC Arena Shooter multiplayer listening on :${PORT} (ethers: ${ethers ? 'on' : 'OFF'})`);
});
