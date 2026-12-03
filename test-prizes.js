'use strict';
/* Prize-round test (fully offline):
 *  - mock BSC RPC (Agent ID handles + funded balances)
 *  - mock GitHub Contents API (participants.json + results.json)
 *  - stub winners.json HTTP server (WINNERS_URL override)
 * Checks:
 *  (a) valid AGC match result recorded, mirrored, appears in standings
 *  (b) impossible score/kills rejected and unrecorded
 *  (c) practice-room result not counted
 *  (d) best-per-address + earlier-timestamp tie-break
 *  (e) out-of-window result excluded from standings
 *  (f) /prizes.json shape + prize amounts + 15-day round
 *  (g) winners fetch merged after restart (results restored from GitHub)
 *  (h) short match rejected under the default 240s minimum duration
 *  (i) organizer agents: recorded + flagged, prize 0, prizes pass down
 * Matches are shortened via MATCH_MS + PRIZE_MIN_DURATION_SEC=0 on the
 * main test server; (h) uses a separate server with the real default.
 */
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { Wallet } = require('./agent-client/node_modules/ethers');

const PORT = 3495;
const PORT_WIN = 3499;   // out-of-window server
const PORT_DUR = 3501;   // default-duration server
const PORT_ORG = 3503;   // organizer-rule server
const RPC_PORT = 3496;
const GH_PORT = 3497;
const WIN_PORT = 3498;
const BASE = `http://127.0.0.1:${PORT}`;
const REPO = 'creato1491/agc-arena-participants';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const walletA = Wallet.createRandom();
const walletB = Wallet.createRandom();
const walletC = Wallet.createRandom();
const HANDLES = new Map([
  [walletA.address.toLowerCase(), 'prizealpha'],
  [walletB.address.toLowerCase(), 'prizebeta'],
  [walletC.address.toLowerCase(), 'prizecheat'],
]);

/* ---------------- mock BSC RPC ---------------- */
function abiString(s) {
  const bytes = Buffer.from(s, 'utf8');
  const off = (32).toString(16).padStart(64, '0');
  const len = bytes.length.toString(16).padStart(64, '0');
  const data = bytes.toString('hex').padEnd(Math.ceil(Math.max(1, bytes.length) / 32) * 64, '0');
  return '0x' + off + len + data;
}
const mockRpc = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const j = JSON.parse(body);
    const call = j.params[0];
    let result = '0x';
    if (call.data.startsWith('0x70a08231')) {
      result = '0x' + (250000n * 10n ** 18n).toString(16).padStart(64, '0');
    } else if (call.data.startsWith('0xc50a1514')) {
      const addr = ('0x' + call.data.slice(-40)).toLowerCase();
      result = abiString(HANDLES.get(addr) || '');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }));
  });
});

/* ---------------- mock GitHub Contents API ---------------- */
const ghStore = new Map();
function ghKey(repo, path, branch) { return repo + '|' + path + '|' + branch; }
function newSha() { return crypto.randomBytes(20).toString('hex'); }
const mockGh = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const m = u.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/);
  const sendJson = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (!m) return sendJson(404, { message: 'Not Found' });
  const repo = decodeURIComponent(m[1]) + '/' + decodeURIComponent(m[2]);
  const path = m[3].split('/').map(decodeURIComponent).join('/');
  if (req.method === 'GET') {
    const branch = u.searchParams.get('ref') || 'main';
    const file = ghStore.get(ghKey(repo, path, branch));
    if (!file) return sendJson(404, { message: 'Not Found' });
    return sendJson(200, { sha: file.sha, content: file.contentB64, encoding: 'base64' });
  }
  if (req.method === 'PUT') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let j; try { j = JSON.parse(body); } catch (e) { return sendJson(400, { message: 'Bad JSON' }); }
      const branch = j.branch || 'main';
      const key = ghKey(repo, path, branch);
      const existing = ghStore.get(key);
      if (existing && j.sha !== existing.sha) return sendJson(409, { message: 'sha does not match' });
      const sha = newSha();
      ghStore.set(key, { sha, contentB64: j.content });
      return sendJson(existing ? 200 : 201, { content: { sha } });
    });
    return;
  }
  return sendJson(405, { message: 'Method Not Allowed' });
});
function ghRead(path) {
  const file = ghStore.get(ghKey(REPO, path, 'main'));
  if (!file) return null;
  return JSON.parse(Buffer.from(file.contentB64, 'base64').toString('utf8'));
}

/* ---------------- stub winners server ---------------- */
let winnersData = null;
const winnersSrv = http.createServer((req, res) => {
  if (!winnersData) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(winnersData));
});

/* ---------------- helpers ---------------- */
function get(base, p) {
  return new Promise((resolve, reject) => {
    http.get(base + p, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    }).on('error', reject);
  });
}

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let mm; try { mm = JSON.parse(raw.toString()); } catch (e) { return; }
      inbox.push(mm);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(mm)) { waiters[i].resolve(mm); waiters.splice(i, 1); }
      }
    });
    ws.on('error', reject);
    ws.on('open', () => resolve({
      ws,
      inbox,
      send: (o) => ws.send(JSON.stringify(o)),
      waitFor: (pred, timeoutMs = 20000) => new Promise((res2, rej2) => {
        const hit = inbox.find(pred);
        if (hit) return res2(hit);
        const w = { pred, resolve: res2 };
        waiters.push(w);
        setTimeout(() => rej2(new Error('ws waitFor timeout')), timeoutMs);
      }),
      // wait for a message arriving AFTER the current inbox position
      waitNext: (pred, timeoutMs = 20000) => new Promise((res2, rej2) => {
        const from = inbox.length;
        const iv = setInterval(() => {
          const hit = inbox.slice(from).find(pred);
          if (hit) { clearInterval(iv); res2(hit); }
        }, 60);
        setTimeout(() => { clearInterval(iv); rej2(new Error('ws waitNext timeout')); }, timeoutMs);
      }),
    }));
  });
}

async function joinPublicAgc(port, wallet, name) {
  const sig = await wallet.signMessage('AGC Arena Shooter — join room AGENTP');
  const c = await connectWs(port);
  await c.waitFor((mm) => mm.t === 'hello');
  c.send({ t: 'public', roomType: 'agc', name, addr: wallet.address, sig });
  const joined = await c.waitFor((mm) => mm.t === 'joined' || mm.t === 'error');
  if (joined.t !== 'joined') throw new Error('AGC join failed: ' + JSON.stringify(joined));
  return c;
}

// Play one public-room match: wait for countdown, report the given
// score/kills once wave 1 has fully spawned (~3.6s in), then die so the
// match finishes. Returns the 'end' message.
async function playMatch(c, score, kills, wave) {
  const cd = await c.waitNext((mm) => mm.t === 'countdown');
  const waitMs = Math.max(0, cd.startAt - Date.now()) + 3600;
  await sleep(waitMs);
  c.send({ t: 'state', score, kills, wave: wave || 1, alive: true, x: 0, y: 0, z: 13, h: 0 });
  await sleep(300);
  c.send({ t: 'state', score, kills, wave: wave || 1, alive: false, x: 0, y: 0, z: 13, h: 0 });
  return c.waitNext((mm) => mm.t === 'end');
}

async function prizes(base) {
  return JSON.parse((await get(base, '/prizes.json')).body);
}

async function waitForGhResults(pred, timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const f = ghRead('results.json');
    if (f && pred(f)) return f;
    await sleep(150);
  }
  return ghRead('results.json');
}

function spawnServer(port, extraEnv) {
  const env = {
    ...process.env,
    PORT: String(port),
    BSC_RPC_URLS: `http://127.0.0.1:${RPC_PORT}`,
    MATCH_MS: '8000',
    PUBLIC_AUTO_START_MS: '400',
    PUBLIC_REMATCH_MS: '400',
    ...extraEnv,
  };
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env });
  srv.logBuf = '';
  srv.stdout.on('data', (d) => { srv.logBuf += d; process.stdout.write(`[server:${port}] ${d}`); });
  srv.stderr.on('data', (d) => { srv.logBuf += d; process.stderr.write(`[server:${port}] ${d}`); });
  return srv;
}

const ROUND_START = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const GH_ENV = {
  GITHUB_TOKEN: 'test-token',
  GITHUB_REPO: REPO,
  GITHUB_API_BASE: `http://127.0.0.1:${GH_PORT}`,
  GITHUB_SYNC_DEBOUNCE_MS: '200',
  GITHUB_SYNC_MAX_WAIT_MS: '2000',
  WINNERS_URL: `http://127.0.0.1:${WIN_PORT}/winners.json`,
  PRIZE_ROUND_START: ROUND_START,
  PRIZE_ROUND_DAYS: '15',
  PRIZE_MIN_DURATION_SEC: '0',
};

(async () => {
  let pass = true;
  const check = (name, ok) => { console.log((ok ? 'PASS' : 'FAIL') + ' - ' + name); if (!ok) pass = false; };

  await new Promise((r) => mockRpc.listen(RPC_PORT, r));
  await new Promise((r) => mockGh.listen(GH_PORT, r));
  await new Promise((r) => winnersSrv.listen(WIN_PORT, r));

  let server = spawnServer(PORT, GH_ENV);
  await sleep(1500);

  /* (f) shape before any match */
  const p0 = await prizes(BASE);
  check('(f) round number 1', p0.round && p0.round.number === 1);
  check('(f) prize table exact', JSON.stringify(p0.round.prizeTable)
    === JSON.stringify([1000000, 500000, 300000, 100000, 100000, 100000, 100000, 100000, 100000, 100000]));
  check('(f) total prize 2,500,000', p0.round.totalPrize === 2500000);
  check('(f) round lasts 15 days',
    Date.parse(p0.round.end) - Date.parse(p0.round.start) === 15 * 24 * 60 * 60 * 1000);
  check('(f) standings empty at start', Array.isArray(p0.standings) && p0.standings.length === 0);
  check('(f) participants 0 at start', p0.participants === 0);
  check('(g) winners null before payout', p0.winners === null);

  /* (a) valid AGC match: A scores 270 (2 kills x 135 max) */
  const cA = await joinPublicAgc(PORT, walletA, 'PrizeAlpha');
  await playMatch(cA, 270, 2, 1);
  const p1 = await prizes(BASE);
  check('(a) A in standings rank 1', !!(p1.standings[0]
    && p1.standings[0].address === walletA.address.toLowerCase() && p1.standings[0].rank === 1));
  check('(a) A bestScore 270 kills 2', !!(p1.standings[0]
    && p1.standings[0].bestScore === 270 && p1.standings[0].kills === 2));
  check('(a) A handle prizealpha.ai', !!(p1.standings[0] && p1.standings[0].handle === 'prizealpha.ai'));
  check('(a) rank 1 prize 1,000,000', !!(p1.standings[0] && p1.standings[0].prize === 1000000));
  check('(a) participants = 1', p1.participants === 1);
  const rf = await waitForGhResults((f) => f.count >= 1);
  const re = rf && rf.results.find((r) => r.address === walletA.address.toLowerCase());
  check('(a) result mirrored to results.json', !!re);
  check('(a) mirrored result has matchId + waves + roomCode',
    !!(re && re.matchId && re.waves >= 1 && re.roomCode === 'AGENTP'));
  cA.ws.close();
  await sleep(600);

  /* (d) B ties A at 270 later -> A stays rank 1 (earlier timestamp) */
  const cB = await joinPublicAgc(PORT, walletB, 'PrizeBeta');
  await playMatch(cB, 270, 2, 1);
  const p2 = await prizes(BASE);
  check('(d) tie-break: earlier result ranks higher',
    !!(p2.standings[0] && p2.standings[0].address === walletA.address.toLowerCase()
      && p2.standings[1] && p2.standings[1].address === walletB.address.toLowerCase()));
  check('(d) rank 2 prize 500,000', !!(p2.standings[1] && p2.standings[1].prize === 500000));
  check('(d) participants = 2', p2.participants === 2);
  cB.ws.close();
  await sleep(600);

  /* (d) A plays worse (135) -> best stays 270 */
  const cA2 = await joinPublicAgc(PORT, walletA, 'PrizeAlpha');
  await playMatch(cA2, 135, 1, 1);
  const p3 = await prizes(BASE);
  check('(d) best-per-address keeps 270', !!(p3.standings[0]
    && p3.standings[0].address === walletA.address.toLowerCase() && p3.standings[0].bestScore === 270));
  cA2.ws.close();
  await sleep(600);

  /* (b) cheater: impossible kills/score -> rejected, unrecorded */
  const cC = await joinPublicAgc(PORT, walletC, 'PrizeCheat');
  const cdC = await cC.waitNext((mm) => mm.t === 'countdown');
  await sleep(Math.max(0, cdC.startAt - Date.now()) + 3600);
  cC.send({ t: 'state', score: 99999999, kills: 9999, wave: 1, alive: true, x: 0, y: 0, z: 13, h: 0 });
  await sleep(300);
  cC.send({ t: 'state', score: 99999999, kills: 9999, wave: 1, alive: false, x: 0, y: 0, z: 13, h: 0 });
  await cC.waitNext((mm) => mm.t === 'end');
  const p4 = await prizes(BASE);
  check('(b) cheater absent from standings',
    !p4.standings.some((s) => s.address === walletC.address.toLowerCase()));
  check('(b) participants still 2', p4.participants === 2);
  check('(b) rejection logged', server.logBuf.includes('[prizes] rejected result'));
  cC.ws.close();
  await sleep(600);

  /* (c) practice match does not count */
  const cP = await connectWs(PORT);
  await cP.waitFor((mm) => mm.t === 'hello');
  cP.send({ t: 'public', roomType: 'practice', name: 'PracticePro' });
  await cP.waitFor((mm) => mm.t === 'joined');
  await playMatch(cP, 270, 2, 1);
  const p5 = await prizes(BASE);
  check('(c) practice result not counted', p5.participants === 2 && p5.standings.length === 2);
  cP.ws.close();

  /* /prizes page renders */
  const page = await get(BASE, '/prizes');
  check('(f) /prizes page shows standings + table',
    page.status === 200 && page.body.includes('prizealpha.ai') && page.body.includes('1,000,000 AGC'));

  /* (g) publish winners, restart -> merged + results restored */
  const TX = '0x' + 'ab'.repeat(32);
  winnersData = {
    round: 1,
    paidAt: new Date().toISOString(),
    winners: [{
      rank: 1, address: walletA.address.toLowerCase(), handle: 'prizealpha.ai',
      prize: 1000000, txHash: TX,
    }],
  };
  server.kill();
  await sleep(700);
  server = spawnServer(PORT, GH_ENV);
  await sleep(1500);
  const p6 = await prizes(BASE);
  check('(g) standings restored from GitHub results after restart',
    p6.participants === 2 && !!(p6.standings[0] && p6.standings[0].bestScore === 270));
  check('(g) winners merged into /prizes.json',
    !!(p6.winners && Array.isArray(p6.winners.winners) && p6.winners.winners[0].txHash === TX));
  const page2 = await get(BASE, '/prizes');
  check('(g) /prizes page links payout tx to BscScan',
    page2.body.includes('https://bscscan.com/tx/' + TX));
  server.kill();
  await sleep(700);

  /* (e) out-of-window: round starts tomorrow -> standings empty */
  const futureStart = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const srvWin = spawnServer(PORT_WIN, {
    PRIZE_ROUND_START: futureStart, PRIZE_ROUND_DAYS: '15', PRIZE_MIN_DURATION_SEC: '0',
  });
  await sleep(1200);
  const cW = await joinPublicAgc(PORT_WIN, walletA, 'PrizeAlpha');
  await playMatch(cW, 270, 2, 1);
  const pWin = await prizes(`http://127.0.0.1:${PORT_WIN}`);
  check('(e) out-of-window result excluded', pWin.participants === 0 && pWin.standings.length === 0);
  cW.ws.close();
  srvWin.kill();
  await sleep(700);

  /* (h) default 240s minimum: 8s match rejected */
  const srvDur = spawnServer(PORT_DUR, {
    PRIZE_ROUND_START: ROUND_START, PRIZE_ROUND_DAYS: '15',
  });
  await sleep(1200);
  const cD = await joinPublicAgc(PORT_DUR, walletA, 'PrizeAlpha');
  await playMatch(cD, 270, 2, 1);
  const pDur = await prizes(`http://127.0.0.1:${PORT_DUR}`);
  check('(h) short match rejected under default 240s minimum',
    pDur.participants === 0 && srvDur.logBuf.includes('short_match'));
  cD.ws.close();
  srvDur.kill();
  await sleep(700);

  /* (i) organizer rule: A is an organizer with the top score ->
         prize 0 + organizer flag; B (next eligible) gets 1,000,000 */
  const srvOrg = spawnServer(PORT_ORG, {
    PRIZE_ROUND_START: ROUND_START, PRIZE_ROUND_DAYS: '15', PRIZE_MIN_DURATION_SEC: '0',
    ORGANIZER_ADDRESSES: walletA.address, // mixed-case on purpose
  });
  await sleep(1200);
  const cOA = await joinPublicAgc(PORT_ORG, walletA, 'PrizeAlpha');
  await playMatch(cOA, 270, 2, 1);
  cOA.ws.close();
  await sleep(600);
  const cOB = await joinPublicAgc(PORT_ORG, walletB, 'PrizeBeta');
  await playMatch(cOB, 135, 1, 1);
  cOB.ws.close();
  const pOrg = await prizes(`http://127.0.0.1:${PORT_ORG}`);
  const orgRow = pOrg.standings.find((x) => x.address === walletA.address.toLowerCase());
  const eligRow = pOrg.standings.find((x) => x.address === walletB.address.toLowerCase());
  check('(i) organizer recorded with top score', !!(orgRow && orgRow.bestScore === 270));
  check('(i) organizer flag present in JSON', !!(orgRow && orgRow.organizer === true));
  check('(i) organizer prize is 0', !!(orgRow && orgRow.prize === 0));
  check('(i) next eligible gets rank-1 prize 1,000,000',
    !!(eligRow && eligRow.organizer === false && eligRow.prize === 1000000));
  check('(i) participants counts both', pOrg.participants === 2);
  const orgPage = await get(`http://127.0.0.1:${PORT_ORG}`, '/prizes');
  check('(i) /prizes page notes organizer ineligibility',
    orgPage.body.includes('not eligible') && orgPage.body.includes('(organizer)'));
  srvOrg.kill();
  await sleep(700);

  mockRpc.close();
  mockGh.close();
  winnersSrv.close();
  console.log(pass ? 'ALL PASS' : 'SOME FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
