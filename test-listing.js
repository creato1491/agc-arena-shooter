'use strict';
/* Listing-review fixes test:
 *  - agent.js rejects --key and points to --baw
 *  - served site carries the community disclaimer, the leaderboard
 *    note, the EN language option and participants links
 *  - agent.md has no raw-key option and carries the safety line
 *  - /participants.json + /participants publish verified AGC-room
 *    joins (address, handle, room, message, signature), deduped,
 *    and practice joins are not recorded
 * Mock BSC RPC: balanceOf -> 250,000 AGC; handleOf -> "listingbot".
 */
const http = require('http');
const { spawn, execFile } = require('child_process');
const WebSocket = require('ws');
const { Wallet, verifyMessage } = require('./agent-client/node_modules/ethers');

const PORT = 3477;
const RPC_PORT = 3478;
const BASE = `http://127.0.0.1:${PORT}`;
const walletL = Wallet.createRandom();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      result = abiString(addr === walletL.address.toLowerCase() ? 'listingbot' : '');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }));
  });
});

function get(p) {
  return new Promise((resolve, reject) => {
    http.get(BASE + p, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    }).on('error', reject);
  });
}

function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      inbox.push(m);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(m)) { waiters[i].resolve(m); waiters.splice(i, 1); }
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

(async () => {
  let pass = true;
  const check = (name, ok) => { console.log((ok ? 'PASS' : 'FAIL') + ' - ' + name); if (!ok) pass = false; };

  /* 1) agent.js --key rejection (no server needed) */
  const keyRun = await new Promise((resolve) => {
    execFile('node', ['agent-client/agent.js', '--create', 'agc', '--key', '0x' + '11'.repeat(32)],
      { cwd: __dirname }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: String(stdout) + String(stderr) }));
  });
  check('agent.js --key exits non-zero', keyRun.code !== 0);
  check('agent.js --key error points to --baw', keyRun.out.includes('--baw'));
  check('agent.js --key error warns about private keys', /private key/i.test(keyRun.out));

  await new Promise((r) => mockRpc.listen(RPC_PORT, r));
  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), BSC_RPC_URLS: `http://127.0.0.1:${RPC_PORT}`, MATCH_MS: '20000' },
  });
  server.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await sleep(1500);

  /* 2) served site content */
  const home = await get('/');
  check('GET / 200', home.status === 200);
  check('disclaimer EN on site', home.body.includes('A community project, not affiliated with the AGC team or Binance'));
  check('disclaimer VI on site', home.body.includes('Dự án cộng đồng, không liên kết với đội ngũ AGC hay Binance'));
  check('leaderboard note EN on site', home.body.includes('Fun leaderboards: scores are reported by the client and only capped by the server. Prize standings count only server-validated Agent ID room results.'));
  check('leaderboard note VI on site', home.body.includes('Bảng vui: điểm do máy người chơi báo lên và chỉ được máy chủ giới hạn trần. Bảng giải thưởng chỉ tính kết quả phòng Agent ID đã được máy chủ kiểm chứng.'));
  check('EN language button present', home.body.includes('id="langEn"'));
  check('participants links present', home.body.includes('/participants.json') && home.body.includes('href="/participants"'));

  const agentMd = await get('/agent.md');
  check('GET /agent.md 200', agentMd.status === 200);
  check('agent.md has no --key option', !agentMd.body.includes('--key'));
  check('agent.md has no YOUR_KEY placeholder', !agentMd.body.includes('YOUR_KEY'));
  check('agent.md safety line present', agentMd.body.includes('Never give a private key or seed phrase to anyone or any tool'));
  check('agent.md keeps --baw', agentMd.body.includes('--baw'));

  /* 3) participants endpoints before any join */
  const p0 = await get('/participants.json');
  check('GET /participants.json 200', p0.status === 200);
  let pj0 = null; try { pj0 = JSON.parse(p0.body); } catch (e) { /* checked below */ }
  check('participants.json is valid JSON with project + count 0',
    !!pj0 && pj0.project === 'AGC Arena Shooter' && pj0.count === 0 && Array.isArray(pj0.participants));

  /* 4) verified AGC public-room join appears in the list */
  const sig = await walletL.signMessage('AGC Arena Shooter — join room AGENTP');
  const c1 = await connectWs();
  await c1.waitFor((m) => m.t === 'hello');
  c1.send({ t: 'public', roomType: 'agc', name: 'ListingTester', addr: walletL.address, sig });
  const joined = await c1.waitFor((m) => m.t === 'joined' || m.t === 'error');
  check('AGC public join accepted', joined.t === 'joined');

  const p1 = JSON.parse((await get('/participants.json')).body);
  check('participants count = 1 after AGC join', p1.count === 1);
  const e = p1.participants[0] || {};
  check('entry address lowercase match', e.address === walletL.address.toLowerCase());
  check('entry handle is listingbot.ai', e.handle === 'listingbot.ai');
  check('entry roomCode AGENTP', e.roomCode === 'AGENTP');
  check('entry message exact', e.message === 'AGC Arena Shooter — join room AGENTP');
  check('entry signature match', e.signature === sig);
  check('entry timestamp present', typeof e.timestamp === 'string' && e.timestamp.length > 0);
  check('signature recovers to address', verifyMessage(e.message, e.signature).toLowerCase() === e.address);

  const page = await get('/participants');
  check('GET /participants 200', page.status === 200);
  check('participants page lists address + handle', page.body.includes(walletL.address.toLowerCase()) && page.body.includes('listingbot.ai'));
  check('participants page carries full signature (title)', page.body.includes('title="' + sig + '"'));
  check('participants page explains verification', page.body.includes('AGC Arena Shooter — join room'));

  /* 5) practice join is not recorded */
  const c2 = await connectWs();
  await c2.waitFor((m) => m.t === 'hello');
  c2.send({ t: 'public', roomType: 'practice', name: 'PracticeTester' });
  const pj = await c2.waitFor((m) => m.t === 'joined' || m.t === 'error');
  check('practice public join accepted', pj.t === 'joined');
  const p2 = JSON.parse((await get('/participants.json')).body);
  check('practice join not recorded (count still 1)', p2.count === 1);

  /* 6) rejoin with same signature dedupes */
  c1.ws.close();
  await sleep(600);
  const c3 = await connectWs();
  await c3.waitFor((m) => m.t === 'hello');
  c3.send({ t: 'public', roomType: 'agc', name: 'ListingTester', addr: walletL.address, sig });
  const re = await c3.waitFor((m) => m.t === 'joined' || m.t === 'error');
  check('AGC rejoin accepted', re.t === 'joined');
  const p3 = JSON.parse((await get('/participants.json')).body);
  check('same signature deduped (count still 1)', p3.count === 1);

  c2.ws.close(); c3.ws.close();
  server.kill();
  mockRpc.close();
  console.log(pass ? 'ALL PASS' : 'SOME FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
