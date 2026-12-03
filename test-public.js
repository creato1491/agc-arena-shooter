'use strict';
/*
 * Integration test for public rooms + /stats.
 * Boots the real server with a mock BSC RPC (funded wallet has Agent ID
 * "testagent" + 250,000 AGC; broke wallet has neither) and short public
 * auto-start timers, then drives it with ws clients.
 */
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { ethers } = require('ethers');

const PORT = 3467;
const RPC_PORT = 3468;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fundedWallet = ethers.Wallet.createRandom();
const brokeWallet = ethers.Wallet.createRandom();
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
      const isFunded = addr.toLowerCase() === fundedWallet.address.toLowerCase();
      if (data.startsWith('0xc50a1514')) {
        out.result = abiString(isFunded ? 'testagent' : '');
      } else {
        const wei = isFunded ? FUNDED_WEI : 0n;
        out.result = '0x' + wei.toString(16).padStart(64, '0');
      }
    } catch (e) { /* keep 0 */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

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
  c.waitFor = (pred, timeoutMs = 8000) => new Promise((resolve, reject) => {
    const found = c.msgs.find(pred);
    if (found) return resolve(found);
    const w = { pred, resolve };
    c.waiters.push(w);
    setTimeout(() => {
      c.waiters = c.waiters.filter((x) => x !== w);
      reject(new Error(`${label}: timeout; got: ${c.msgs.map((m) => m.t + (m.reason ? ':' + m.reason : '')).join(', ')}`));
    }, timeoutMs);
  });
  c.open = () => new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  return c;
}

async function main() {
  await new Promise((r) => rpcServer.listen(RPC_PORT, r));
  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      BSC_RPC_URLS: `http://127.0.0.1:${RPC_PORT}`,
      MATCH_MS: '20000',
      PUBLIC_AUTO_START_MS: '800',
      PUBLIC_REMATCH_MS: '1000',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => serverLog += d);
  server.stderr.on('data', (d) => serverLog += d);

  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      try { const r = await fetch(BASE + '/healthz'); up = r.ok; } catch (e) { await sleep(250); }
    }
    check('server starts', up, serverLog.slice(-300));

    const page = await (await fetch(BASE + '/')).text();
    check('page has public-room button', page.includes('mpPublicBtn') && page.includes('mpPublic'));

    /* ----- public practice: two strangers, no codes ----- */
    const A = makeClient('A'); await A.open();
    A.send({ t: 'public', roomType: 'practice', name: 'Alice' });
    const joinedA = await A.waitFor((m) => m.t === 'joined');
    check('A joins public practice room PUBLIC', joinedA.code === 'PUBLIC' && joinedA.room.public === true);

    const B = makeClient('B'); await B.open();
    B.send({ t: 'public', roomType: 'practice', name: 'Bob' });
    const joinedB = await B.waitFor((m) => m.t === 'joined');
    check('B lands in the SAME public room (2 players)', joinedB.code === 'PUBLIC' && joinedB.room.players.length === 2);

    const cdA = await A.waitFor((m) => m.t === 'countdown');
    const cdB = await B.waitFor((m) => m.t === 'countdown');
    check('public match auto-starts without host start (same seed)', cdA.seed === cdB.seed && cdA.seed > 0);

    /* ----- mid-match drop-in ----- */
    await sleep(3600); // countdown 3s -> playing
    const C = makeClient('C'); await C.open();
    C.send({ t: 'public', roomType: 'practice', name: 'Carol' });
    const joinedC = await C.waitFor((m) => m.t === 'joined');
    check('C drops into the LIVE public match', !!joinedC.match && joinedC.match.seed === cdA.seed && joinedC.room.players.length === 3);

    /* ----- auto-rematch after all dead ----- */
    A.send({ t: 'state', score: 100, kills: 1, alive: false, x: 0, y: 0, z: 0, h: 0 });
    B.send({ t: 'state', score: 50, kills: 0, alive: false, x: 0, y: 0, z: 0, h: 0 });
    C.send({ t: 'state', score: 10, kills: 0, alive: false, x: 0, y: 0, z: 0, h: 0 });
    const endA = await A.waitFor((m) => m.t === 'end');
    check('public match ends with 3 results', endA.results.length === 3);
    const cd2 = await A.waitFor((m) => m.t === 'countdown' && m.seed !== cdA.seed);
    check('public room auto-rematches (new seed)', !!cd2);

    /* ----- public Agent ID room ----- */
    const D = makeClient('D'); await D.open();
    D.send({ t: 'public', roomType: 'agc', name: 'Dave' });
    const needSig = await D.waitFor((m) => m.t === 'error');
    check('public AGC without signature -> need_signature', needSig.reason === 'need_signature', needSig.reason);

    const sigBroke = await brokeWallet.signMessage('AGC Arena Shooter — join room AGENTP');
    D.send({ t: 'public', roomType: 'agc', name: 'Dave', addr: brokeWallet.address, sig: sigBroke });
    const noAgent = await D.waitFor((m) => m.t === 'error' && m.reason === 'no_agent_id');
    check('public AGC wallet without Agent ID rejected (no_agent_id)', !!noAgent);

    const E = makeClient('E'); await E.open();
    const sigGood = await fundedWallet.signMessage('AGC Arena Shooter — join room AGENTP');
    E.send({ t: 'public', roomType: 'agc', name: 'Erin', addr: fundedWallet.address, sig: sigGood });
    const joinedE = await E.waitFor((m) => m.t === 'joined');
    const erin = joinedE.room.players.find((p) => p.id === joinedE.you);
    check('funded Agent ID wallet joins AGENTP as testagent.ai',
      joinedE.code === 'AGENTP' && erin && erin.agent === 'testagent.ai' && erin.name === 'testagent.ai',
      JSON.stringify(erin));

    const cdE = await E.waitFor((m) => m.t === 'countdown');
    check('solo agent in public AGC room still gets a match (auto-start)', !!cdE);

    /* ----- stats ----- */
    const stats = await (await fetch(BASE + '/stats')).json();
    check('/stats counts unique agents >= 1', stats.uniqueAgents >= 1, JSON.stringify(stats));
    check('/stats counts practice names >= 3', stats.uniquePracticeNames >= 3, JSON.stringify(stats));
    check('/stats counts matches >= 3', stats.matches >= 3, JSON.stringify(stats));
    check('/stats playersNow >= 3', stats.playersNow >= 3, JSON.stringify(stats));

    A.ws.close(); B.ws.close(); C.ws.close(); D.ws.close(); E.ws.close();
  } finally {
    server.kill('SIGTERM');
    rpcServer.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('TEST CRASH:', e); process.exit(1); });
