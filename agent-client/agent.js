'use strict';
/*
 * AGC Arena Shooter — reference agent client.
 *
 * Plays the game headlessly through the official agent protocol
 * (see ../public/agent.md): connects over WebSocket, joins or creates a
 * room, simulates the seeded robot waves locally, and reports state
 * twice a second. Strategy: fixed-step simulation with projectile
 * bullets aimed at predicted intercepts; engage the robot that can
 * die soonest (in-flight bullets counted, so no wasted shots),
 * sprint to close distance, kite outside attack range, route
 * through dropped coins to sustain ammo, and pre-position for the
 * next spawn while the field is clear.
 *
 * Usage:
 *   node agent.js --public agc --baw        (public Agent ID room, auto-start)
 *   node agent.js --public practice --name MyAgent
 *   node agent.js --create practice --name MyAgent
 *   node agent.js --room ABC234 --name MyAgent
 *   node agent.js --create agc --baw            (Binance Agentic Wallet via baw CLI)
 *   node agent.js --room ABC234 --baw --rounds 3
 *
 * Signing: AGC rooms sign EIP-712 typed data through your Binance
 * Agentic Wallet (baw CLI) only — baw cannot sign personal_sign
 * messages. Never give a private key or seed phrase to anyone or
 * any tool — this client does not accept one.
 *
 * Options:
 *   --server <ws-url>   default wss://agc-arena-shooter.onrender.com
 *   --rounds <n>        matches to play (host restarts / guest waits), default 1
 *   --baw-dir <dir>     BINANCE_BAW_DIR for the baw CLI (multi-session setups)
 */

const WebSocket = require('ws');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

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
 * This client never accepts or handles a private key or seed phrase.
 *
 * baw cannot sign EIP-191 personal_sign messages, so AGC room joins
 * sign EIP-712 typed data instead: `baw sign-message preview` with
 * --signType EIP712, then `baw sign-message execute`, polling
 * `baw sign-message result` while the owner confirms in the app. */
let myAddr = null;

function bawEnv() {
  const env = Object.assign({}, process.env);
  if (args['baw-dir']) env.BINANCE_BAW_DIR = String(args['baw-dir']);
  return env;
}

async function bawRun(argv, timeoutMs) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync('baw', argv, {
      env: bawEnv(), encoding: 'utf8', timeout: timeoutMs || 60000, maxBuffer: 4 * 1024 * 1024,
    }));
  } catch (e) {
    const out = String(e.stdout || '').trim();
    if (out) {
      try { return JSON.parse(out); } catch (e2) { /* fall through */ }
    }
    throw new Error('baw ' + argv.slice(0, 2).join(' ') + ' failed: ' + (out || e.message).slice(0, 300));
  }
  try { return JSON.parse(stdout); }
  catch (e) { throw new Error('baw returned non-JSON output: ' + String(stdout).slice(0, 300)); }
}

function bawData(json) {
  if (!json || typeof json !== 'object') return {};
  if (json.success === false) {
    const err = json.error || {};
    throw new Error('baw error' + (err.code ? ' ' + err.code : '') + ': ' + (err.message || JSON.stringify(json).slice(0, 300)));
  }
  return json.data && typeof json.data === 'object' ? json.data : json;
}

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
function findEvmAddress(node, depth) {
  if (!node || typeof node !== 'object' || depth > 5) return null;
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string' && ADDR_RE.test(v) && /evm|address|wallet/i.test(k)) return v;
  }
  for (const v of Object.values(node)) {
    if (typeof v === 'string' && ADDR_RE.test(v)) return v;
    const hit = findEvmAddress(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

async function bawWalletAddress() {
  if (myAddr) return myAddr;
  const data = bawData(await bawRun(['wallet', 'address', '--json']));
  let addr = null;
  if (Array.isArray(data.addresses)) {
    const bsc = data.addresses.find((a) => String(a.binanceChainId) === '56');
    const evm = data.addresses.find((a) => ADDR_RE.test(a.address || ''));
    addr = (bsc && bsc.address) || (evm && evm.address) || null;
  }
  addr = addr || data.address || data.walletAddress || data.evmAddress || findEvmAddress(data, 0);
  if (!addr || !ADDR_RE.test(addr)) throw new Error('baw wallet address returned no EVM address (is the Agentic Wallet connected?)');
  myAddr = addr;
  return addr;
}

function buildTypedData(addr, code) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
      ],
      Login: [
        { name: 'wallet', type: 'address' },
        { name: 'room', type: 'string' },
        { name: 'statement', type: 'string' },
        { name: 'issuedAt', type: 'uint64' },
      ],
    },
    primaryType: 'Login',
    domain: { name: 'AGC Arena Shooter', version: '1', chainId: 56 },
    message: {
      wallet: addr,
      room: code,
      statement: `Join AGC Arena Shooter room ${code}. This only proves I own this wallet. No transaction, no fee, no approval.`,
      issuedAt: Math.floor(Date.now() / 1000),
    },
  };
}

function normalizeSignature(sig, signatureRecovery) {
  if (!sig || typeof sig !== 'string') throw new Error('baw returned no signature');
  let hex = sig.startsWith('0x') || sig.startsWith('0X') ? sig.slice(2) : sig;
  if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error('baw returned a malformed signature');
  if (hex.length === 128) {
    // baw returns r+s plus a separate recovery id; append v = 27 + recovery.
    let rec = parseInt(String(signatureRecovery == null ? '0' : signatureRecovery).replace(/^0x/i, ''), 16);
    if (!Number.isFinite(rec)) rec = 0;
    const v = rec >= 27 ? rec : 27 + rec;
    hex += v.toString(16).padStart(2, '0');
  }
  if (hex.length !== 130) throw new Error('baw returned a signature of unexpected length ' + hex.length);
  return '0x' + hex.toLowerCase();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bawSignTyped(code) {
  const addr = await bawWalletAddress();
  const typedData = buildTypedData(addr, code);
  const wrapper = { method: 'eth_signTypedData_v4', params: [addr, JSON.stringify(typedData)] };
  const pv = bawData(await bawRun([
    'sign-message', 'preview',
    '--binanceChainId', '56',
    '--signType', 'EIP712',
    '--message', JSON.stringify(wrapper),
    '--json',
  ]));
  const risks = (pv.risks && pv.risks.riskDetails) || [];
  if (risks.length) throw new Error('baw flagged the signing request: ' + JSON.stringify(risks).slice(0, 300));
  const requestId = pv.requestId;
  if (!requestId) throw new Error('baw sign-message preview returned no requestId');
  let data = bawData(await bawRun(['sign-message', 'execute', '--requestId', String(requestId), '--json'], 120000));
  const deadline = Date.now() + 120000;
  while (data.status === 'PENDING_CONFIRMATION') {
    if (Date.now() > deadline) throw new Error('timed out waiting for Binance app confirmation');
    log('waiting for wallet owner to confirm signing in the Binance app...');
    await sleep(3000);
    data = bawData(await bawRun(['sign-message', 'result', '--order-id', String(data.orderId), '--json']));
  }
  if (data.status && data.status !== 'COMPLETED') {
    throw new Error('baw signing ended with status ' + data.status);
  }
  return { sig: normalizeSignature(data.signature, data.signatureRecovery), addr, typedData };
}

async function signForRoom(code) {
  if (args.baw) return bawSignTyped(code);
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
const FIRE_SEC = 0.170, BULLET_SPEED = 46, BULLET_LIFE = 1.6, HIT_R = 0.79;
const ATTACK_RANGE = 1.45, PICKUP_R = 1.3, SIM_STEP = 0.005;

/*
 * Competitive-but-honest combat simulation.
 *
 * Everything below is derived from the published simulation spec
 * (public/agent.md) and the browser game's own numbers:
 *   - 170 ms fire cooldown (5.88 shots/s max), bullet speed 46 u/s,
 *     bullet life 1.6 s, a hit registers when a bullet passes within
 *     0.79 u of a robot center, robots have 3 HP.
 *   - Player speed 6.2 u/s, sprint 8.4 u/s (Shift, unlimited).
 *   - Robots run straight at the player's current position and attack
 *     for 8 damage every 0.85 s at distance <= 1.45.
 *   - Kill +100, non-kill hit +10, coin pickup +5 and +2 ammo;
 *     3 coins drop at the kill position; wave clear +15 HP, +5 ammo.
 *
 * The simulation runs in fixed 5 ms substeps so the 170 ms fire
 * cadence is exact (a 50 ms timer would quantize it to ~200 ms).
 * Bullets are real projectiles aimed at the predicted intercept
 * point of a moving robot; a hit only counts when the projectile
 * actually passes within HIT_R of a robot center. Kills happen only
 * after 3 landed hits, coins only when the player path reaches
 * them, and the reported state is read straight from the sim.
 *
 * Strategy: engage the robot that can die soonest (accounting for
 * bullets already in flight, so no shot is wasted on a doomed
 * robot), sprint to close distance for short bullet flights, kite
 * outside attack range, route through dropped coins to keep ammo
 * flowing, and use spawn-plan knowledge (the seeded wave plan is
 * part of the spec) to pre-position for the next spawn while the
 * field is clear.
 */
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
    this.wave = 0; this.robots = []; this.drops = []; this.bullets = [];
    this.simTime = 0; this.lastShotAt = -1e9;
    this.gapStartAt = null; this.nextWavePlan = null;
    this.shotsFired = 0; this.shotsHit = 0; this.coinsCollected = 0;
    this.startWave(1, 0);
  }
  startWave(w, atSec) {
    this.wave = w;
    this.gapStartAt = null;
    const base = 1.55 + Math.min(1.6, w * 0.14);
    this.robots = wavePlan(this.seed, w).map((p, i) => ({
      id: w * 1000 + i,
      x: SPAWN_POINTS[p.pt][0] + p.jx, z: SPAWN_POINTS[p.pt][1] + p.jz,
      hp: 3, speed: base + p.sj, spawnAt: atSec + i * 0.65, atkCd: 0, active: false,
    }));
    this.nextWavePlan = wavePlan(this.seed, w + 1);
  }
  distTo(o) { return Math.hypot(o.x - this.x, o.z - this.z); }
  nearest(list) {
    let best = null, bd = Infinity;
    for (const r of list) {
      const d = this.distTo(r);
      if (d < bd) { bd = d; best = r; }
    }
    return { r: best, d: bd };
  }
  moveToward(tx, tz, speed, dt) {
    const dx = tx - this.x, dz = tz - this.z;
    const d = Math.hypot(dx, dz);
    if (d < 0.02) return;
    const step = Math.min(d, speed * dt);
    this.x += dx / d * step; this.z += dz / d * step;
    this.h = Math.atan2(dx, dz);
    this.x = Math.max(-BOUND, Math.min(BOUND, this.x));
    this.z = Math.max(-BOUND, Math.min(BOUND, this.z));
  }
  moveAwayFrom(r, speed, dt) {
    const dx = this.x - r.x, dz = this.z - r.z;
    const d = Math.max(0.1, Math.hypot(dx, dz));
    this.moveToward(this.x + dx / d * 12, this.z + dz / d * 12, speed, dt);
  }
  robotVel(r) {
    const dx = this.x - r.x, dz = this.z - r.z;
    const d = Math.hypot(dx, dz);
    if (d <= ATTACK_RANGE || d < 1e-6) return { vx: 0, vz: 0 };
    return { vx: dx / d * r.speed, vz: dz / d * r.speed };
  }
  // Seconds until a bullet fired now reaches robot r (intercept with
  // the robot's current velocity). Infinity when out of bullet range.
  interceptTime(r) {
    const { vx, vz } = this.robotVel(r);
    const rx = r.x - this.x, rz = r.z - this.z;
    const a = vx * vx + vz * vz - BULLET_SPEED * BULLET_SPEED;
    const b = 2 * (rx * vx + rz * vz);
    const c = rx * rx + rz * rz;
    let t = Infinity;
    if (Math.abs(a) < 1e-9) {
      if (b < 0) t = -c / b;
    } else {
      const disc = b * b - 4 * a * c;
      if (disc >= 0) {
        const sq = Math.sqrt(disc);
        const t1 = (-b - sq) / (2 * a), t2 = (-b + sq) / (2 * a);
        t = Math.min(t1 > 0 ? t1 : Infinity, t2 > 0 ? t2 : Infinity);
      }
    }
    return t <= BULLET_LIFE ? t : Infinity;
  }
  inboundOn(r) {
    let n = 0;
    for (const b of this.bullets) if (b.targetId === r.id) n++;
    return n;
  }
  // Pick the robot that can die soonest: flight time plus the fire
  // time still needed for its remaining (not already inbound) hits.
  pickTarget(active) {
    let best = null, bestKey = Infinity, bestFlight = Infinity;
    for (const r of active) {
      const effHp = r.hp - this.inboundOn(r);
      if (effHp <= 0) continue; // already doomed — never waste a shot
      const flight = this.interceptTime(r);
      if (!Number.isFinite(flight)) continue;
      const key = flight + (effHp - 1) * FIRE_SEC + this.distTo(r) * 0.001;
      if (key < bestKey) { bestKey = key; best = r; bestFlight = flight; }
    }
    return { r: best, flight: bestFlight };
  }
  fireAt(r, flight) {
    const { vx, vz } = this.robotVel(r);
    const ax = r.x + vx * flight, az = r.z + vz * flight;
    const dx = ax - this.x, dz = az - this.z;
    const d = Math.max(1e-6, Math.hypot(dx, dz));
    this.bullets.push({
      x: this.x, z: this.z,
      vx: dx / d * BULLET_SPEED, vz: dz / d * BULLET_SPEED,
      life: BULLET_LIFE, targetId: r.id,
    });
    this.ammo--; this.shotsFired++;
    this.lastShotAt = this.simTime;
    this.h = Math.atan2(dx, dz);
  }
  stepBullets(dt) {
    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      b.life -= dt;
      b.x += b.vx * dt; b.z += b.vz * dt;
      let hit = false;
      for (const r of this.robots) {
        if (!r.active || r.hp <= 0) continue;
        const ddx = b.x - r.x, ddz = b.z - r.z;
        if (ddx * ddx + ddz * ddz < HIT_R * HIT_R) {
          hit = true; this.shotsHit++;
          r.hp--;
          if (r.hp <= 0) {
            this.kills++; this.score += 100;
            for (let k = 0; k < 3; k++) this.drops.push({ x: r.x, z: r.z });
          } else this.score += 10;
          break;
        }
      }
      if (hit || b.life <= 0 || Math.abs(b.x) > 64 || Math.abs(b.z) > 64) {
        this.bullets.splice(i, 1);
      }
    }
  }
  nextSpawnPoint() {
    // Next robot to spawn in the current wave, else first spawn of
    // the next wave (used only for positioning while the field is
    // clear — the seeded plan is part of the published spec).
    for (const r of this.robots) {
      if (!r.active && r.hp > 0) return { x: r.x, z: r.z };
    }
    if (this.nextWavePlan && this.nextWavePlan.length) {
      const p = this.nextWavePlan[0];
      return { x: SPAWN_POINTS[p.pt][0] + p.jx, z: SPAWN_POINTS[p.pt][1] + p.jz };
    }
    return null;
  }
  decideMove(active, target, dt) {
    const near = this.nearest(active);
    const coin = this.nearest(this.drops);
    // Danger: a robot is about to enter attack range — kite away.
    if (near.r && near.d < 3.2) { this.moveAwayFrom(near.r, SPRINT, dt); return; }
    // No ammo: coins are the only way back into the fight.
    if (this.ammo <= 0 && coin.r) { this.moveToward(coin.r.x, coin.r.z, SPRINT, dt); return; }
    // Keep the ammo economy flowing: route to coins when the buffer
    // is thin, when nothing can be shot right now, or when a coin
    // is a short detour. Firing continues while moving.
    const wantCoin = coin.r && (
      this.ammo < 21 || !target.r || coin.d < 7 ||
      (this.gapStartAt !== null && coin.d < 30));
    if (wantCoin && (!near.r || near.d > 4.5)) {
      this.moveToward(coin.r.x, coin.r.z, SPRINT, dt); return;
    }
    if (target.r) {
      const d = this.distTo(target.r);
      if (d > 16) this.moveToward(target.r.x, target.r.z, SPRINT, dt); // close in: shorter flights, coins drop near us
      else if (d < 6) this.moveAwayFrom(target.r, SPRINT, dt); // keep out of attack range
      else {
        // Engagement band: hold ~10 u, drifting toward the next
        // spawn area so the wave tail finishes fast.
        const ns = this.nextSpawnPoint();
        if (ns) this.moveToward(ns.x, ns.z, PLAYER_SPEED, dt);
        else this.moveToward(target.r.x, target.r.z, PLAYER_SPEED, dt);
      }
      return;
    }
    // Nothing to shoot: collect coins, then pre-position.
    if (coin.r) { this.moveToward(coin.r.x, coin.r.z, SPRINT, dt); return; }
    const ns = this.nextSpawnPoint();
    if (ns) this.moveToward(ns.x, ns.z, SPRINT, dt);
  }
  substep(dt) {
    const t = this.simTime;
    for (const r of this.robots) if (!r.active && t >= r.spawnAt) r.active = true;
    const active = this.robots.filter(r => r.active && r.hp > 0);
    // robots chase / attack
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
    this.stepBullets(dt);
    const target = this.pickTarget(active);
    this.decideMove(active, target, dt);
    // collect coins the path actually reaches
    for (let i = this.drops.length - 1; i >= 0; i--) {
      if (this.distTo(this.drops[i]) <= PICKUP_R) {
        this.drops.splice(i, 1); this.ammo += 2; this.score += 5; this.coinsCollected++;
      }
    }
    // fire at the exact 170 ms cadence, only at a hittable target
    if (target.r && this.ammo > 0 && (t - this.lastShotAt) >= FIRE_SEC - 1e-9) {
      this.fireAt(target.r, target.flight);
    }
    // wave clear -> 2.2 s gap (coins + pre-position), then next wave
    if (this.robots.every(r => r.hp <= 0)) {
      if (this.gapStartAt === null) this.gapStartAt = t;
      if (t >= this.gapStartAt + 2.2) {
        this.hp = Math.min(100, this.hp + 15);
        this.ammo += 5;
        this.startWave(this.wave + 1, t);
      }
    } else this.gapStartAt = null;
    this.simTime += dt;
  }
  tick(nowLocal) {
    if (!this.alive) return;
    const t = (nowLocal - this.t0) / 1000;
    if (t <= this.simTime) return;
    // Fixed-step catch-up: exact fire cadence regardless of timer
    // jitter. Cap the catch-up so a stalled process cannot spiral.
    let steps = Math.ceil((t - this.simTime) / SIM_STEP);
    if (steps > 4000) steps = 4000;
    for (let i = 0; i < steps && this.alive; i++) this.substep(SIM_STEP);
  }
  state() {
    return {
      score: this.score, kills: this.kills, wave: this.wave, alive: this.alive,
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
        const { sig, addr, typedData } = await signForRoom('AGENTP');
        send({ t: 'public', roomType: 'agc', name: NAME, addr, sig, typedData });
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
        const { sig, addr, typedData } = await signForRoom(m.code);
        send({ t: 'create', code: m.code, name: NAME, roomType: 'agc', addr, sig, typedData });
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
        const { sig, addr, typedData } = await signForRoom('AGENTP');
        send({ t: 'public', roomType: 'agc', name: NAME, addr, sig, typedData });
      } else if (m.reason === 'need_signature' && JOIN_CODE) {
        const { sig, addr, typedData } = await signForRoom(JOIN_CODE);
        send({ t: 'join', code: JOIN_CODE, name: NAME, addr, sig, typedData });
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
