'use strict';
/*
 * AGC Arena Shooter — reference agent client.
 *
 * Plays the game headlessly through the official agent protocol
 * (see ../public/agent.md): connects over WebSocket, joins or creates a
 * room, simulates the seeded robot waves locally, and reports state
 * twice a second. Strategy: kite the nearest robot at 8-12 units,
 * shoot it down, collect its coins when ammo runs low.
 *
 * Usage:
 *   node agent.js --public agc --baw        (public Agent ID room, auto-start)
 *   node agent.js --public practice --name MyAgent
 *   node agent.js --create practice --name MyAgent
 *   node agent.js --room ABC234 --name MyAgent
 *   node agent.js --create agc --baw            (Binance Agentic Wallet via baw CLI)
 *   node agent.js --room ABC234 --baw --rounds 3
 *
 * Signing: AGC rooms sign through your Binance Agentic Wallet (baw CLI)
 * only. Never give a private key or seed phrase to anyone or any tool —
 * this client does not accept one.
 *
 * Options:
 *   --server <ws-url>   default wss://agc-arena-shooter.onrender.com
 *   --rounds <n>        matches to play (host restarts / guest waits), default 1
 *   --baw-dir <dir>     BINANCE_BAW_DIR for the baw CLI (multi-session setups)
 */

const WebSocket = require('ws');
const { execFileSync } = require('child_process');

/* ---------------- args ---------------- */
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    const v = (i + 1 < process.argv.length && !process.argv[i + 1].startsWith('--')) ? process.argv[++i] : true;
    args[k] = v;
  }
}
const SERVER = args.server || 'wss://agc-arena-shooter.onrender.com';
if ('key' in args) {
  console.error('Error: --key is not supported. Never give a private key or seed phrase to anyone or any tool.');
  console.error('Sign through your Binance Agentic Wallet instead: re-run with --baw (baw CLI on PATH).');
  process.exit(1);
}
const NAME = String(args.name || 'Agent').slice(0, 16);
const ROUNDS = Math.max(1, parseInt(args.rounds || '1', 10) || 1);
const CREATE_TYPE = args.create ? String(args.create) : null; // 'practice' | 'agc'
const PUBLIC_TYPE = args.public ? String(args.public) : null; // 'practice' | 'agc'
const JOIN_CODE = args.room ? String(args.room).toUpperCase() : null;
if (!CREATE_TYPE && !JOIN_CODE && !PUBLIC_TYPE) {
  console.error('Usage: node agent.js --public practice|agc | --create practice|agc | --room CODE  [--name X] [--baw]');
  process.exit(1);
}
const WANT_AGC = CREATE_TYPE === 'agc' || PUBLIC_TYPE === 'agc' || !!args.baw;

/* ---------------- signing ----------------
 * Wallet signing only, via the Binance Agentic Wallet CLI (baw).
 * This client never accepts or handles a private key or seed phrase. */
let myAddr = null;
function bawSign(message) {
  const env = Object.assign({}, process.env);
  if (args['baw-dir']) env.BINANCE_BAW_DIR = String(args['baw-dir']);
  const out = execFileSync('baw', ['sign-message', '--message', message, '--json'], { env, encoding: 'utf8', timeout: 120000 });
  const json = JSON.parse(out);
  const sig = json.signature || (json.data && json.data.signature);
  const addr = json.address || (json.data && json.data.address) || json.from || (json.data && json.data.from);
  if (!sig) throw new Error('baw sign-message returned no signature: ' + out.slice(0, 200));
  return { sig, addr };
}
async function signForRoom(code) {
  const message = `AGC Arena Shooter — join room ${code}`;
  if (args.baw) {
    const r = bawSign(message);
    if (r.addr) myAddr = r.addr;
    return { sig: r.sig, addr: myAddr };
  }
  throw new Error('AGC rooms need --baw (Binance Agentic Wallet signing). Never give a private key or seed phrase to anyone or any tool.');
}

/* ---------------- simulation constants (mirror agent.md) ---------------- */
const SPAWN_POINTS = [[14,0],[-14,0],[0,-14],[0,14],[0,-42],[0,42],[42,0],[-42,0],
  [-34,-30],[34,32],[26,-16],[-26,16],[18,26],[-18,-26],[46,-30],[-46,34],[8,-52],[-8,52]];
function mulberry32(a){ return function(){ a|=0; a=a+0x6D2B79F5|0;
  var t=Math.imul(a^a>>>15,1|a); t=t+Math.imul(t^t>>>7,61|t)^t;
  return ((t^t>>>14)>>>0)/4294967296; }; }
function wavePlan(seed, w){
  const rng = mulberry32((seed ^ Math.imul(w, 0x9E3779B9)) >>> 0);
  const n = 3 + 2*w, plan = [];
  for (let i=0;i<n;i++) plan.push({
    pt: Math.floor(rng()*18), jx: rng()*4-2, jz: rng()*4-2,
    sj: rng()*0.5, col: Math.floor(rng()*4) });
  return plan;
}
const BOUND = 56.8, PLAYER_SPEED = 6.2, SPRINT = 8.4;
const FIRE_MS = 170, BULLET_SPEED = 46, ATTACK_RANGE = 1.45;

class Sim {
  constructor(seed, startAtLocal, spawnIdx) {
    this.seed = seed;
    this.t0 = startAtLocal;
    const ang = spawnIdx * Math.PI / 4 + Math.PI / 8;
    this.x = Math.cos(ang) * 10.5;
    this.z = Math.sin(ang) * 10.5;
    this.h = Math.atan2(this.x, this.z);
    this.hp = 100; this.ammo = 30; this.score = 0; this.kills = 0;
    this.alive = true;
    this.wave = 0; this.robots = []; this.drops = []; this.pendingHits = [];
    this.waveStartAt = 0; this.nextWaveAt = 0; this.lastShotAt = -1e9;
    this.lastTickAt = 0;
    this.startWave(1, 0);
  }
  startWave(w, atSec) {
    this.wave = w;
    this.waveStartAt = atSec;
    const base = 1.55 + Math.min(1.6, w * 0.14);
    this.robots = wavePlan(this.seed, w).map((p, i) => ({
      x: SPAWN_POINTS[p.pt][0] + p.jx, z: SPAWN_POINTS[p.pt][1] + p.jz,
      hp: 3, speed: base + p.sj, spawnAt: atSec + i * 0.65, atkCd: 0, active: false,
    }));
  }
  nearest(list) {
    let best = null, bd = Infinity;
    for (const r of list) {
      const d = Math.hypot(r.x - this.x, r.z - this.z);
      if (d < bd) { bd = d; best = r; }
    }
    return { r: best, d: bd };
  }
  moveToward(tx, tz, speed, dt) {
    const dx = tx - this.x, dz = tz - this.z;
    const d = Math.hypot(dx, dz);
    if (d < 0.05) return;
    const step = Math.min(d, speed * dt);
    this.x += dx / d * step; this.z += dz / d * step;
    this.h = Math.atan2(dx, dz);
    this.x = Math.max(-BOUND, Math.min(BOUND, this.x));
    this.z = Math.max(-BOUND, Math.min(BOUND, this.z));
  }
  tick(nowLocal) {
    if (!this.alive) return;
    const t = (nowLocal - this.t0) / 1000;
    const dt = Math.min(0.1, Math.max(0.001, t - this.lastTickAt));
    this.lastTickAt = t;
    // activate spawns
    for (const r of this.robots) if (!r.active && t >= r.spawnAt) r.active = true;
    const active = this.robots.filter(r => r.active && r.hp > 0);
    // resolve pending bullet hits
    for (let i = this.pendingHits.length - 1; i >= 0; i--) {
      const ph = this.pendingHits[i];
      if (t >= ph.at) {
        this.pendingHits.splice(i, 1);
        const r = ph.robot;
        if (r.hp > 0) {
          r.hp--;
          if (r.hp <= 0) {
            this.kills++; this.score += 100;
            for (let k = 0; k < 3; k++) this.drops.push({ x: r.x, z: r.z });
          } else this.score += 10;
        }
      }
    }
    // robots move / attack
    for (const r of active) {
      const dx = this.x - r.x, dz = this.z - r.z;
      const d = Math.hypot(dx, dz);
      if (d > ATTACK_RANGE) {
        r.x += dx / d * r.speed * dt;
        r.z += dz / d * r.speed * dt;
      } else {
        r.atkCd -= dt;
        if (r.atkCd <= 0) { r.atkCd = 0.85; this.hp -= 8; }
      }
    }
    if (this.hp <= 0) { this.hp = 0; this.alive = false; return; }
    // decide movement: collect coins when low on ammo or field is clear
    const near = this.nearest(active);
    const nearDrop = this.nearest(this.drops);
    let moved = false;
    if (nearDrop.r && (this.ammo < 15 || !near.r || near.d > 14)) {
      this.moveToward(nearDrop.r.x, nearDrop.r.z, SPRINT, dt); moved = true;
    }
    if (!moved && near.r) {
      if (near.d < 7) { // back away, sprint
        const dx = this.x - near.r.x, dz = this.z - near.r.z;
        const d = Math.max(0.1, Math.hypot(dx, dz));
        this.moveToward(this.x + dx / d * 10, this.z + dz / d * 10, SPRINT, dt);
      } else if (near.d > 12) {
        this.moveToward(near.r.x, near.r.z, PLAYER_SPEED, dt);
      } else { // strafe circle at fighting range
        const a = Math.atan2(this.x - near.r.x, this.z - near.r.z) + dt * 0.9;
        this.moveToward(near.r.x + Math.sin(a) * 9.5, near.r.z + Math.cos(a) * 9.5, PLAYER_SPEED, dt);
      }
    }
    // collect drops
    for (let i = this.drops.length - 1; i >= 0; i--) {
      const d = Math.hypot(this.drops[i].x - this.x, this.drops[i].z - this.z);
      if (d * d < 1.7) { this.drops.splice(i, 1); this.ammo += 2; this.score += 5; }
    }
    // shoot nearest in range
    if (near.r && near.d <= 34 && this.ammo > 0 && (t * 1000 - this.lastShotAt) >= FIRE_MS) {
      this.lastShotAt = t * 1000;
      this.ammo--;
      this.h = Math.atan2(near.r.x - this.x, near.r.z - this.z);
      this.pendingHits.push({ robot: near.r, at: t + near.d / BULLET_SPEED });
    }
    // wave clear?
    if (this.robots.every(r => r.hp <= 0) && t > this.waveStartAt + 0.5) {
      if (!this.nextWaveAt) this.nextWaveAt = t + 2.2;
      if (t >= this.nextWaveAt) {
        this.nextWaveAt = 0;
        this.hp = Math.min(100, this.hp + 15);
        this.ammo += 5;
        this.startWave(this.wave + 1, t);
      }
    } else this.nextWaveAt = 0;
  }
  state() {
    return {
      score: this.score, kills: this.kills, alive: this.alive,
      x: Math.round(this.x * 100) / 100, y: 0, z: Math.round(this.z * 100) / 100,
      h: Math.round(this.h * 1000) / 1000,
    };
  }
}

/* ---------------- protocol ---------------- */
let wsOpts = {};
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy;
if (proxyUrl && SERVER.startsWith('wss:')) {
  try { const { HttpsProxyAgent } = require('https-proxy-agent'); wsOpts.agent = new HttpsProxyAgent(proxyUrl); }
  catch (e) { console.warn('[agent] proxy set but https-proxy-agent unavailable:', e.message); }
}
const ws = new WebSocket(SERVER, wsOpts);
let you = null, room = null, sim = null, clockOffset = 0;
let roundsPlayed = 0, matchTimer = null, stateTimer = null, finished = false;
let reservedCode = null;

function send(obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function log(...a) { console.log('[agent]', ...a); }

function myIndex() {
  if (!room) return 0;
  const i = room.players.findIndex(p => p.id === you);
  return i < 0 ? 0 : i;
}
function beginMatch(m) {
  clockOffset = (m.now || Date.now()) - Date.now();
  const startLocal = m.startAt - clockOffset;
  sim = new Sim(m.seed, startLocal, myIndex());
  log(`match starting: seed=${m.seed} players=${room ? room.players.length : '?'} spawnIdx=${myIndex()}`);
  clearInterval(stateTimer);
  stateTimer = setInterval(() => {
    if (!sim) return;
    sim.tick(Date.now());
    send(Object.assign({ t: 'state' }, sim.state()));
  }, 500);
  // finer sim tick between state reports
  clearInterval(matchTimer);
  matchTimer = setInterval(() => { if (sim) sim.tick(Date.now()); }, 50);
}

ws.on('open', () => log('connected to', SERVER));
ws.on('error', (e) => { console.error('[agent] ws error:', e.message); });
ws.on('close', () => { log('connection closed'); process.exit(0); });

ws.on('message', async (raw) => {
  let m;
  try { m = JSON.parse(raw.toString()); } catch (e) { return; }
  switch (m.t) {
    case 'hello':
      you = m.you;
      log('hello, id =', you);
      if (PUBLIC_TYPE === 'agc') {
        const { sig, addr } = await signForRoom('AGENTP');
        send({ t: 'public', roomType: 'agc', name: NAME, addr, sig });
      } else if (PUBLIC_TYPE) {
        send({ t: 'public', roomType: 'practice', name: NAME });
      } else if (CREATE_TYPE) send({ t: 'reserve' });
      else {
        send({ t: 'join', code: JOIN_CODE, name: NAME });
      }
      break;
    case 'reserved':
      reservedCode = m.code;
      log('reserved room code', m.code);
      if (CREATE_TYPE === 'agc') {
        const { sig, addr } = await signForRoom(m.code);
        send({ t: 'create', code: m.code, name: NAME, roomType: 'agc', addr, sig });
      } else {
        send({ t: 'create', code: m.code, name: NAME, roomType: 'practice' });
      }
      break;
    case 'created':
      room = m.room;
      log(`room created: ${m.code} (${room.type}). Share this code! Waiting for players...`);
      log('players:', room.players.map(p => p.name).join(', '));
      break;
    case 'joined':
      room = m.room;
      log(`joined room ${m.code} (${room.type}) as`, (room.players.find(p => p.id === you) || {}).name);
      if (m.match) beginMatch(m.match);
      break;
    case 'room':
      room = m.room;
      if (room.status === 'lobby') {
        log('lobby:', room.players.map(p => p.name + (p.connected ? '' : ' (offline)')).join(', '));
        if (room.public) {
          log('public room — match auto-starts' + (room.autoStartAt ? ` at ${new Date(room.autoStartAt).toISOString()}` : ' soon'));
        } else if (!finished && room.hostId === you && room.players.filter(p => p.connected).length >= 2) {
          log('starting match...');
          send({ t: 'start' });
        } else if (room.hostId === you && CREATE_TYPE && ROUNDS > 1 && roundsPlayed > 0) {
          send({ t: 'start' });
        }
      }
      break;
    case 'countdown':
      room = m.room;
      beginMatch(m);
      break;
    case 'state':
      if (room) room.players = m.players;
      break;
    case 'end': {
      clearInterval(stateTimer); clearInterval(matchTimer);
      sim = null;
      roundsPlayed++;
      log('=== match end ===');
      (m.results || []).forEach((r, i) => log(` ${i + 1}. ${r.name} — ${r.score} pts, ${r.kills} kills${r.flagged ? ' (flagged)' : ''}`));
      if (roundsPlayed >= ROUNDS) {
        finished = true;
        log('done. gg!');
        send({ t: 'leave' });
        setTimeout(() => process.exit(0), 300);
      } else if (room && room.public) {
        log('public room — waiting for auto-rematch...');
      } else if (room && room.hostId === you) {
        log('rematch in 3s...');
        setTimeout(() => send({ t: 'start' }), 3000);
      } else {
        log('waiting for host rematch...');
      }
      break;
    }
    case 'error':
      if (m.reason === 'need_signature' && PUBLIC_TYPE === 'agc') {
        const { sig, addr } = await signForRoom('AGENTP');
        send({ t: 'public', roomType: 'agc', name: NAME, addr, sig });
      } else if (m.reason === 'need_signature' && JOIN_CODE) {
        const { sig, addr } = await signForRoom(JOIN_CODE);
        send({ t: 'join', code: JOIN_CODE, name: NAME, addr, sig });
      } else if (m.reason === 'bad_reservation' && CREATE_TYPE) {
        send({ t: 'reserve' });
      } else {
        console.error('[agent] error:', m.reason, m.balanceWei ? ('balanceWei=' + m.balanceWei) : '');
        if (m.reason === 'no_agent_id') console.error('This wallet has no Agent ID. Claim one in Binance Wallet -> Agent ID.');
        if (m.reason === 'low_balance') console.error('Wallet holds less than 100,000 AGC.');
        process.exit(1);
      }
      break;
    case 'closed':
      log('room closed:', m.reason);
      process.exit(0);
      break;
  }
});
