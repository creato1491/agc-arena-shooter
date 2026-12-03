'use strict';
/*
 * Integration test for the AGC Arena Shooter multiplayer server.
 * Boots the real server (with a mock BSC RPC so the AGC gate can be tested
 * without real funds), then drives it with ws clients.
 * Prints PASS/FAIL per assertion; exits non-zero on any failure.
 */
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { ethers } = require('ethers');
const fs = require('fs');

const PORT = 3457;
const RPC_PORT = 3458;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- mock BSC RPC: FUNDED_ADDR holds 250,000 AGC, others 0 ---------- */
const fundedWallet = ethers.Wallet.createRandom();
const fundedWallet2 = ethers.Wallet.createRandom();
const brokeWallet = ethers.Wallet.createRandom();
const HANDLES = new Map([
  [fundedWallet.address.toLowerCase(), 'carol'],
  [fundedWallet2.address.toLowerCase(), 'erin'],
  [brokeWallet.address.toLowerCase(), 'dave'],
]);
const FUNDED_WEI = 250000n * 10n ** 18n;

function abiString(s) {
  const bytes = Buffer.from(s, 'utf8');
  const lenHex = bytes.length.toString(16).padStart(64, '0');
  const dataHex = bytes.toString('hex').padEnd(Math.ceil(bytes.length / 32) * 64 || 64, '0');
  return '0x' + (32).toString(16).padStart(64, '0') + lenHex + dataHex;
}

const rpcServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    let out = { jsonrpc: '2.0', id: 1, result: '0x0' };
    try {
      const j = JSON.parse(body);
      const data = (j.params && j.params[0] && j.params[0].data) || '';
      const addr = '0x' + data.slice(-40);
      const isFunded = addr.toLowerCase() === fundedWallet.address.toLowerCase()
        || addr.toLowerCase() === fundedWallet2.address.toLowerCase();
      if (data.startsWith('0xc50a1514')) {
        // handleOf(address): all test wallets own Agent IDs; the gate
        // difference under test is the AGC balance.
        out.result = abiString(HANDLES.get(addr.toLowerCase()) || '');
      } else {
        const wei = isFunded ? FUNDED_WEI : 0n;
        out.result = '0x' + wei.toString(16).padStart(64, '0');
      }
    } catch (e) { /* keep 0 */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

/* ---------- ws client helper ---------- */
function makeClient(label) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const c = { label, ws, msgs: [], waiters: [] };
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    c.msgs.push(m);
    c.waiters = c.waiters.filter((w) => {
      if (w.pred(m)) { w.resolve(m); return false; }
      return true;
    });
  });
  c.send = (obj) => ws.send(JSON.stringify(obj));
  c.waitFor = (pred, timeoutMs = 6000) => new Promise((resolve, reject) => {
    const found = c.msgs.find(pred);
    if (found) return resolve(found);
    const w = { pred, resolve };
    c.waiters.push(w);
    setTimeout(() => {
      c.waiters = c.waiters.filter((x) => x !== w);
      reject(new Error(`${label}: timeout waiting for message; got: ${c.msgs.map((m) => m.t + (m.reason ? ':' + m.reason : '')).join(', ')}`));
    }, timeoutMs);
  });
  c.open = () => new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  return c;
}

async function signFor(wallet, code) {
  return wallet.signMessage(`AGC Arena Shooter — join room ${code}`);
}

async function main() {
  await new Promise((r) => rpcServer.listen(RPC_PORT, r));

  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      BSC_RPC_URLS: `http://127.0.0.1:${RPC_PORT}`,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => serverLog += d);
  server.stderr.on('data', (d) => serverLog += d);

  try {
    // wait for server up
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      try { const r = await fetch(BASE + '/healthz'); up = r.ok; } catch (e) { await sleep(250); }
    }
    check('server starts and /healthz responds', up, serverLog.slice(-300));

    const page = await (await fetch(BASE + '/')).text();
    check('GET / returns game page (200 + markers)',
      page.includes('AGC ARENA') && page.includes('mpOverlay') && page.includes('Quảng trường'),
      'markers missing');

    /* ----- practice room flow ----- */
    const A = makeClient('A'); await A.open();
    const helloA = await A.waitFor((m) => m.t === 'hello');
    check('client A receives hello + leaderboard', !!helloA.you && !!helloA.leaderboard);

    A.send({ t: 'reserve' });
    const resA = await A.waitFor((m) => m.t === 'reserved');
    check('reserve returns 6-char unambiguous code', /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/.test(resA.code), resA.code);
    const code = resA.code;

    A.send({ t: 'create', code, name: 'Alice', roomType: 'practice' });
    const created = await A.waitFor((m) => m.t === 'created');
    check('A creates practice room', created.code === code && created.room.players.length === 1);

    const B = makeClient('B'); await B.open();
    B.send({ t: 'join', code, name: 'Bob' });
    const joined = await B.waitFor((m) => m.t === 'joined');
    check('B joins by code', joined.room.players.length === 2);
    const roomSeenByA = await A.waitFor((m) => m.t === 'room' && m.room.players.length === 2);
    check('A sees B in lobby broadcast', roomSeenByA.room.players.some((p) => p.name === 'Bob'));

    // non-host cannot start
    B.send({ t: 'start' });
    const notHost = await B.waitFor((m) => m.t === 'error');
    check('non-host start rejected (not_host)', notHost.reason === 'not_host', notHost.reason);

    A.send({ t: 'start' });
    const cdA = await A.waitFor((m) => m.t === 'countdown');
    const cdB = await B.waitFor((m) => m.t === 'countdown');
    check('both clients receive countdown with SAME seed', cdA.seed === cdB.seed && cdA.seed > 0, `${cdA.seed} vs ${cdB.seed}`);
    check('countdown carries start/end timestamps', cdA.endAt - cdA.startAt === 5 * 60 * 1000);

    await sleep(6200); // countdown 3s + ~3.2s of match: wave 1 fully spawned (5), caps allow kills=2/score=240

    A.send({ t: 'state', score: 120, kills: 1, alive: true, x: 1, y: 0, z: 2, h: 0.5 });
    B.send({ t: 'state', score: 240, kills: 2, alive: true, x: -3, y: 0, z: 4, h: -1 });
    const stA = await A.waitFor((m) => m.t === 'state' && m.players.some((p) => p.name === 'Bob' && p.score === 240));
    const stB = await B.waitFor((m) => m.t === 'state' && m.players.some((p) => p.name === 'Alice' && p.score === 120));
    check('A receives room state with both players + B score', stA.players.length === 2);
    check('B receives room state with both players + A score', stB.players.length === 2);
    const bobSeen = stA.players.find((p) => p.name === 'Bob');
    check('positions propagate (Bob at -3,4)', bobSeen.x === -3 && bobSeen.z === 4);

    // anti-cheat: absurd progress gets clamped
    B.send({ t: 'state', score: 99999999, kills: 9999, alive: true, x: 0, y: 0, z: 0, h: 0 });
    await sleep(700);
    B.send({ t: 'state', score: 99999999, kills: 9999, alive: true, x: 0, y: 0, z: 0, h: 0 });
    const stClamp = await A.waitFor((m) => m.t === 'state' && m.players.some((p) => p.name === 'Bob' && p.kills < 100));
    const bobClamped = stClamp.players.find((p) => p.name === 'Bob');
    check('anti-cheat clamps absurd kills/score', bobClamped.kills < 100 && bobClamped.score < 100000,
      `kills=${bobClamped.kills} score=${bobClamped.score}`);

    // rejoin resume: B disconnects mid-match, reconnects, rejoins same slot
    const lastState = [...A.msgs].reverse().find((m) => m.t === 'state');
    const bobBefore = lastState.players.find((p) => p.name === 'Bob');
    const bobIdBefore = bobBefore.id;
    B.ws.close();
    await sleep(400);
    const B2 = makeClient('B2'); await B2.open();
    B2.send({ t: 'join', code, name: 'Bob' });
    const rejoined = await B2.waitFor((m) => m.t === 'joined');
    check('B rejoins mid-match and resumes slot (match info included)',
      !!rejoined.match && rejoined.match.seed === cdA.seed);
    const bobAfter = rejoined.room.players.find((p) => p.name === 'Bob');
    check('rejoined Bob keeps prior score', bobAfter.score === bobBefore.score && bobAfter.id !== bobIdBefore,
      `score ${bobAfter.score} vs ${bobBefore.score}`);

    // all dead -> match ends with results + leaderboard
    A.send({ t: 'state', score: 300, kills: 2, alive: false, x: 0, y: 0, z: 0, h: 0 });
    B2.send({ t: 'state', score: 200, kills: 1, alive: false, x: 0, y: 0, z: 0, h: 0 });
    const endA = await A.waitFor((m) => m.t === 'end', 8000);
    check('match ends when all players dead', Array.isArray(endA.results) && endA.results.length === 2);
    check('results ranked by score (Alice 300 first)', endA.results[0].name === 'Alice' && endA.results[0].score === 300);
    check('all-time practice leaderboard recorded', endA.leaderboard.practice.some((e) => e.name === 'Alice' && e.score === 300));

    const lbHttp = await (await fetch(BASE + '/leaderboard')).json();
    check('GET /leaderboard serves recorded scores', lbHttp.practice.some((e) => e.name === 'Alice'));

    /* ----- AGC room gate ----- */
    const C = makeClient('C'); await C.open();
    C.send({ t: 'reserve' });
    const resC = await C.waitFor((m) => m.t === 'reserved');
    const agcCode = resC.code;

    // broke wallet, valid signature -> low_balance
    const sigBroke = await signFor(brokeWallet, agcCode);
    C.send({ t: 'create', code: agcCode, name: 'Carol', roomType: 'agc', addr: brokeWallet.address, sig: sigBroke });
    const lowBal = await C.waitFor((m) => m.t === 'error');
    check('AGC create with zero-balance wallet rejected (low_balance)', lowBal.reason === 'low_balance', lowBal.reason);

    // funded wallet, WRONG signature (signed different message) -> bad_signature
    const badSig = await fundedWallet.signMessage('some other message');
    C.send({ t: 'create', code: agcCode, name: 'Carol', roomType: 'agc', addr: fundedWallet.address, sig: badSig });
    const badSigErr = await C.waitFor((m) => m.t === 'error' && m.reason === 'bad_signature');
    check('AGC create with invalid signature rejected (bad_signature)', !!badSigErr);

    // funded wallet, correct signature -> success
    const sigGood = await signFor(fundedWallet, agcCode);
    C.send({ t: 'create', code: agcCode, name: 'Carol', roomType: 'agc', addr: fundedWallet.address, sig: sigGood });
    const agcCreated = await C.waitFor((m) => m.t === 'created');
    check('AGC create with funded wallet + valid signature succeeds', agcCreated.room.type === 'agc');

    // join without signature -> need_signature, then broke wallet -> low_balance
    const D = makeClient('D'); await D.open();
    D.send({ t: 'join', code: agcCode, name: 'Dave' });
    const needSig = await D.waitFor((m) => m.t === 'error');
    check('AGC join without signature -> need_signature', needSig.reason === 'need_signature', needSig.reason);
    const sigDave = await signFor(brokeWallet, agcCode);
    D.send({ t: 'join', code: agcCode, name: 'Dave', addr: brokeWallet.address, sig: sigDave });
    const daveLow = await D.waitFor((m) => m.t === 'error' && m.reason === 'low_balance');
    check('AGC join with broke wallet rejected (low_balance)', !!daveLow);

    // join with signature from a different wallet than claimed -> bad_signature
    const sigMismatch = await signFor(fundedWallet, agcCode);
    D.send({ t: 'join', code: agcCode, name: 'Dave', addr: brokeWallet.address, sig: sigMismatch });
    const mismatch = await D.waitFor((m) => m.t === 'error' && m.reason === 'bad_signature');
    check('AGC join with mismatched signature/address rejected', !!mismatch);

    // second funded wallet joins properly (one wallet = one slot)
    const E = makeClient('E'); await E.open();
    const sigE = await signFor(fundedWallet2, agcCode);
    E.send({ t: 'join', code: agcCode, name: 'Erin', addr: fundedWallet2.address, sig: sigE });
    const eJoined = await E.waitFor((m) => m.t === 'joined');
    check('AGC join with funded wallet + valid signature succeeds', eJoined.room.players.length === 2);

    // host migration: Carol (host) leaves lobby -> Erin becomes host
    C.send({ t: 'leave' });
    const migrated = await E.waitFor((m) => m.t === 'room' && m.room.hostId === eJoined.you);
    check('host migration on host leave', migrated.room.players.length === 1);

    /* ----- seeded spawn determinism (client algorithm) ----- */
    const clientHtml = fs.readFileSync(__dirname + '/public/index.html', 'utf8');
    const fnMatch = clientHtml.match(/function mpMulberry32\(a\)\{[^}]*\}[^}]*\}/);
    check('client ships mpMulberry32', !!fnMatch);
    if (fnMatch) {
      const mpMulberry32 = eval('(' + fnMatch[0].replace('function mpMulberry32', 'function') + ')');
      const plan = (seed, wave) => {
        const rng = mpMulberry32((seed ^ Math.imul(wave, 0x9E3779B9)) >>> 0);
        const n = 3 + wave * 2, out = [];
        for (let i = 0; i < n; i++) out.push([Math.floor(rng() * 18), rng() * 4 - 2, rng() * 4 - 2, rng() * 0.5, Math.floor(rng() * 4)]);
        return JSON.stringify(out);
      };
      check('same seed+wave -> identical spawn plan on independent runs',
        plan(123456, 1) === plan(123456, 1) && plan(123456, 3) === plan(123456, 3) && plan(123456, 1) !== plan(999, 1));
    }

    A.ws.close(); B2.ws.close(); C.ws.close(); D.ws.close(); E.ws.close();
  } finally {
    server.kill('SIGTERM');
    rpcServer.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('TEST CRASH:', e);
  process.exit(1);
});
