'use strict';
/* Participant GitHub-persistence test (fully offline):
 *  - mock GitHub Contents API (in-memory file store, sha semantics, 404)
 *  - (a) boot with empty repo -> AGC join -> debounced sync writes the
 *        participant to the mock repo file
 *  - (b) restart against the same mock repo -> list restored on boot
 *  - (c) external writer changes the file (stale sha) -> next sync hits
 *        409, merges (union), retries -> both entries present
 *  - (d) no GITHUB_* env -> persistence off, server still works
 * Mock BSC RPC: balanceOf -> 250,000 AGC; handleOf per wallet below.
 */
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { Wallet, verifyMessage } = require('./agent-client/node_modules/ethers');

const PORT = 3487;
const PORT_OFF = 3490;
const RPC_PORT = 3488;
const GH_PORT = 3489;
const BASE = `http://127.0.0.1:${PORT}`;
const REPO = 'creato1491/agc-arena-participants';
const RAW_URL = `https://raw.githubusercontent.com/${REPO}/main/participants.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const walletA = Wallet.createRandom();
const walletB = Wallet.createRandom();
const walletC = Wallet.createRandom();
const HANDLES = new Map([
  [walletA.address.toLowerCase(), 'persistbot'],
  [walletB.address.toLowerCase(), 'otherbot'],
  [walletC.address.toLowerCase(), 'thirdbot'],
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
const ghStore = new Map(); // "repo|path|branch" -> { sha, contentB64 }
const ghStats = { gets: 0, puts: 0, conflicts: 0 };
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
    ghStats.gets++;
    const branch = u.searchParams.get('ref') || 'main';
    const file = ghStore.get(ghKey(repo, path, branch));
    if (!file) return sendJson(404, { message: 'Not Found' });
    return sendJson(200, { sha: file.sha, content: file.contentB64, encoding: 'base64' });
  }
  if (req.method === 'PUT') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      ghStats.puts++;
      let j; try { j = JSON.parse(body); } catch (e) { return sendJson(400, { message: 'Bad JSON' }); }
      const branch = j.branch || 'main';
      const key = ghKey(repo, path, branch);
      const existing = ghStore.get(key);
      if (existing && j.sha !== existing.sha) {
        ghStats.conflicts++;
        return sendJson(409, { message: 'sha does not match' });
      }
      const sha = newSha();
      ghStore.set(key, { sha, contentB64: j.content });
      return sendJson(existing ? 200 : 201, { content: { sha } });
    });
    return;
  }
  return sendJson(405, { message: 'Method Not Allowed' });
});

function ghReadFile() {
  const file = ghStore.get(ghKey(REPO, 'participants.json', 'main'));
  if (!file) return null;
  return JSON.parse(Buffer.from(file.contentB64, 'base64').toString('utf8'));
}
// Simulate another writer updating the mirrored file directly.
function ghExternalWrite(payload) {
  const sha = newSha();
  ghStore.set(ghKey(REPO, 'participants.json', 'main'), {
    sha,
    contentB64: Buffer.from(JSON.stringify(payload, null, 2), 'utf8').toString('base64'),
  });
}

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
      send: (o) => ws.send(JSON.stringify(o)),
      waitFor: (pred, timeoutMs = 15000) => new Promise((res2, rej2) => {
        const hit = inbox.find(pred);
        if (hit) return res2(hit);
        const w = { pred, resolve: res2 };
        waiters.push(w);
        setTimeout(() => rej2(new Error('ws waitFor timeout')), timeoutMs);
      }),
    }));
  });
}

async function joinAgc(port, wallet, name) {
  const sig = await wallet.signMessage('AGC Arena Shooter — join room AGENTP');
  const c = await connectWs(port);
  await c.waitFor((mm) => mm.t === 'hello');
  c.send({ t: 'public', roomType: 'agc', name, addr: wallet.address, sig });
  const joined = await c.waitFor((mm) => mm.t === 'joined' || mm.t === 'error');
  return { c, sig, joined };
}

async function waitForGhFile(pred, timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const f = ghReadFile();
    if (f && pred(f)) return f;
    await sleep(150);
  }
  return ghReadFile();
}

function spawnServer(port, extraEnv) {
  const env = {
    ...process.env,
    PORT: String(port),
    BSC_RPC_URLS: `http://127.0.0.1:${RPC_PORT}`,
    MATCH_MS: '20000',
    ...extraEnv,
  };
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env });
  srv.logBuf = '';
  srv.stdout.on('data', (d) => { srv.logBuf += d; process.stdout.write(`[server] ${d}`); });
  srv.stderr.on('data', (d) => { srv.logBuf += d; process.stderr.write(`[server] ${d}`); });
  return srv;
}

const GH_ENV = {
  GITHUB_TOKEN: 'test-token',
  GITHUB_REPO: REPO,
  GITHUB_API_BASE: `http://127.0.0.1:${GH_PORT}`,
  GITHUB_SYNC_DEBOUNCE_MS: '200',
  GITHUB_SYNC_MAX_WAIT_MS: '2000',
};

(async () => {
  let pass = true;
  const check = (name, ok) => { console.log((ok ? 'PASS' : 'FAIL') + ' - ' + name); if (!ok) pass = false; };

  await new Promise((r) => mockRpc.listen(RPC_PORT, r));
  await new Promise((r) => mockGh.listen(GH_PORT, r));

  /* (a) boot with empty repo -> join -> sync writes file */
  let server = spawnServer(PORT, GH_ENV);
  await sleep(1500);
  const p0 = JSON.parse((await get(BASE, '/participants.json')).body);
  check('(a) persisted=true when configured', p0.persisted === true);
  check('(a) source is the GitHub raw URL', p0.source === RAW_URL);
  check('(a) count 0 before any join (404 handled)', p0.count === 0);

  const ja = await joinAgc(PORT, walletA, 'PersistTester');
  check('(a) AGC join accepted', ja.joined.t === 'joined');
  const f1 = await waitForGhFile((f) => f.count === 1);
  check('(a) mock repo file created after flush', !!f1);
  const fe = (f1 && f1.participants[0]) || {};
  check('(a) file entry address match', fe.address === walletA.address.toLowerCase());
  check('(a) file entry handle persistbot.ai', fe.handle === 'persistbot.ai');
  check('(a) file entry signature match', fe.signature === ja.sig);
  check('(a) file signature recovers to address',
    !!fe.signature && verifyMessage(fe.message, fe.signature).toLowerCase() === fe.address);
  check('(a) file shape {project,count,participants}',
    !!f1 && f1.project === 'AGC Arena Shooter' && f1.count === 1 && Array.isArray(f1.participants));

  const page = await get(BASE, '/participants');
  check('(a) /participants page links GitHub copy', page.body.includes(RAW_URL));

  /* (b) restart -> restored from mock repo */
  ja.c.ws.close();
  server.kill();
  await sleep(700);
  server = spawnServer(PORT, GH_ENV);
  await sleep(1500);
  const p1 = JSON.parse((await get(BASE, '/participants.json')).body);
  check('(b) count 1 after restart (restored)', p1.count === 1);
  check('(b) restored entry is walletA',
    !!(p1.participants[0] && p1.participants[0].address === walletA.address.toLowerCase()));
  check('(b) persisted still true after restart', p1.persisted === true);

  /* (c) external writer -> stale sha -> 409 merge -> union */
  const sigB = await walletB.signMessage('AGC Arena Shooter — join room AGENTP');
  const current = ghReadFile();
  ghExternalWrite({
    project: 'AGC Arena Shooter',
    updatedAt: new Date().toISOString(),
    count: current.participants.length + 1,
    participants: [{
      address: walletB.address.toLowerCase(),
      handle: 'otherbot.ai',
      roomCode: 'AGENTP',
      message: 'AGC Arena Shooter — join room AGENTP',
      signature: sigB,
      timestamp: new Date().toISOString(),
    }, ...current.participants],
  });
  const putsBefore = ghStats.puts;
  const conflictsBefore = ghStats.conflicts;
  const jc = await joinAgc(PORT, walletC, 'ThirdTester');
  check('(c) AGC join accepted', jc.joined.t === 'joined');
  const f3 = await waitForGhFile((f) => f.count === 3);
  const addrs = f3 ? f3.participants.map((p) => p.address) : [];
  check('(c) merged file has all 3 participants', !!f3 && f3.count === 3);
  check('(c) union contains walletA + walletB + walletC',
    [walletA, walletB, walletC].every((w) => addrs.includes(w.address.toLowerCase())));
  check('(c) a 409 conflict was hit and retried',
    ghStats.conflicts > conflictsBefore && ghStats.puts >= putsBefore + 2);
  const p3 = JSON.parse((await get(BASE, '/participants.json')).body);
  check('(c) server list also merged (count 3)', p3.count === 3);

  jc.c.ws.close();
  server.kill();
  await sleep(700);

  /* (d) persistence off without env */
  const offEnv = { ...process.env };
  delete offEnv.GITHUB_TOKEN; delete offEnv.GITHUB_REPO;
  delete offEnv.GITHUB_PATH; delete offEnv.GITHUB_BRANCH; delete offEnv.GITHUB_API_BASE;
  const serverOff = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...offEnv, PORT: String(PORT_OFF), BSC_RPC_URLS: `http://127.0.0.1:${RPC_PORT}`, MATCH_MS: '20000' },
  });
  serverOff.logBuf = '';
  serverOff.stdout.on('data', (d) => { serverOff.logBuf += d; process.stdout.write(`[server-off] ${d}`); });
  serverOff.stderr.on('data', (d) => { serverOff.logBuf += d; process.stderr.write(`[server-off] ${d}`); });
  await sleep(1500);
  const BASE_OFF = `http://127.0.0.1:${PORT_OFF}`;
  const pOff0 = JSON.parse((await get(BASE_OFF, '/participants.json')).body);
  check('(d) persisted=false without env', pOff0.persisted === false);
  check('(d) source=null without env', pOff0.source === null);
  check('(d) boot log says persistence off', serverOff.logBuf.includes('GitHub persistence off'));
  const jOff = await joinAgc(PORT_OFF, walletA, 'OffTester');
  check('(d) AGC join still works with persistence off', jOff.joined.t === 'joined');
  const pOff1 = JSON.parse((await get(BASE_OFF, '/participants.json')).body);
  check('(d) join recorded in memory (count 1)', pOff1.count === 1);

  jOff.c.ws.close();
  serverOff.kill();
  mockRpc.close();
  mockGh.close();
  console.log(pass ? 'ALL PASS' : 'SOME FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
