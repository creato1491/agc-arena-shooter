'use strict';
/* EIP-712 signing test:
 *  - typed-data AGC join accepted; participant recorded with
 *    signType EIP712 and a message that reproduces the check
 *  - stale issuedAt (>600s) rejected
 *  - typed data for the wrong room rejected
 *  - wrong domain chainId / wallet mismatch rejected
 *  - legacy personal_sign join still accepted (EIP191)
 *  - reference agent client joins + plays via baw EIP-712
 *    preview/execute (incl. PENDING_CONFIRMATION polling)
 * Mock BSC RPC: balanceOf -> 250,000 AGC; handleOf -> eipbot/agentbot.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { Wallet, verifyTypedData, verifyMessage } = require('./agent-client/node_modules/ethers');

const PORT = 3479;
const RPC_PORT = 3480;
const BASE = `http://127.0.0.1:${PORT}`;
const walletE = Wallet.createRandom(); // direct WS typed-data joins
const walletF = Wallet.createRandom(); // reference agent client
const handles = {
  [walletE.address.toLowerCase()]: 'eipbot',
  [walletF.address.toLowerCase()]: 'agentbot',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DOMAIN = { name: 'AGC Arena Shooter', version: '1', chainId: 56 };
const LOGIN_TYPE = [
  { name: 'wallet', type: 'address' },
  { name: 'room', type: 'string' },
  { name: 'statement', type: 'string' },
  { name: 'issuedAt', type: 'uint64' },
];
function buildTypedData(wallet, code, overrides) {
  const o = overrides || {};
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
      ],
      Login: LOGIN_TYPE,
    },
    primaryType: 'Login',
    domain: o.domain || DOMAIN,
    message: {
      wallet: o.wallet || wallet.address,
      room: o.room || code,
      statement: o.statement || `Join AGC Arena Shooter room ${o.room || code}. This only proves I own this wallet. No transaction, no fee, no approval.`,
      issuedAt: o.issuedAt !== undefined ? o.issuedAt : Math.floor(Date.now() / 1000),
    },
  };
}
async function signTyped(wallet, td) {
  return wallet.signTypedData(td.domain, { Login: LOGIN_TYPE }, td.message);
}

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
      result = abiString(handles[addr] || '');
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

async function tryTypedJoin(td, sig, addr) {
  const c = await connectWs();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'public', roomType: 'agc', name: 'EipTester', addr: addr || walletE.address, sig, typedData: td });
  const r = await c.waitFor((m) => m.t === 'joined' || m.t === 'error');
  return { c, r };
}

(async () => {
  let pass = true;
  const check = (name, ok) => { console.log((ok ? 'PASS' : 'FAIL') + ' - ' + name); if (!ok) pass = false; };

  await new Promise((r) => mockRpc.listen(RPC_PORT, r));
  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: {
      ...process.env, PORT: String(PORT), BSC_RPC_URLS: `http://127.0.0.1:${RPC_PORT}`,
      MATCH_MS: '15000', PUBLIC_AUTO_START_MS: '1000', PUBLIC_REMATCH_MS: '60000',
    },
  });
  server.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await sleep(1500);

  /* served docs mention the typed-data path */
  const agentMd = await get('/agent.md');
  check('agent.md documents eth_signTypedData_v4', agentMd.body.includes('eth_signTypedData_v4'));
  check('agent.md documents baw preview/execute', agentMd.body.includes('sign-message preview') && agentMd.body.includes('sign-message execute'));
  check('agent.md keeps personal_sign fallback note', agentMd.body.includes('personal_sign'));
  const home = await get('/');
  check('index.html signs typed data first', home.body.includes('eth_signTypedData_v4'));

  /* (a) typed-data join accepted + recorded as EIP712 */
  const td1 = buildTypedData(walletE, 'AGENTP');
  const sig1 = await signTyped(walletE, td1);
  const j1 = await tryTypedJoin(td1, sig1);
  check('EIP-712 AGC join accepted', j1.r.t === 'joined');

  const p1 = JSON.parse((await get('/participants.json')).body);
  check('participants count = 1 after typed join', p1.count === 1);
  const e1 = p1.participants[0] || {};
  check('entry signType EIP712', e1.signType === 'EIP712');
  check('entry address match', e1.address === walletE.address.toLowerCase());
  check('entry handle eipbot.ai', e1.handle === 'eipbot.ai');
  let recTd = null; try { recTd = JSON.parse(e1.message); } catch (e) { /* checked below */ }
  check('entry message is typed-data JSON', !!recTd && recTd.primaryType === 'Login' && recTd.domain && recTd.domain.chainId === 56);
  let recovered1 = null;
  try { recovered1 = verifyTypedData(recTd.domain, { Login: recTd.types.Login }, recTd.message, e1.signature); } catch (e) { /* checked below */ }
  check('typed signature recovers to address', !!recovered1 && recovered1.toLowerCase() === e1.address);

  const page = await get('/participants');
  check('participants page shows EIP-712 + explains both methods',
    page.body.includes('EIP-712') && page.body.includes('personal_sign') && page.body.includes('EIP712'));

  /* close the first connection so later same-wallet joins reach
   * signature verification instead of the name_taken rejoin guard */
  j1.c.ws.close();
  await sleep(600);

  /* (b) stale issuedAt rejected */
  const tdStale = buildTypedData(walletE, 'AGENTP', { issuedAt: Math.floor(Date.now() / 1000) - 3600 });
  const jStale = await tryTypedJoin(tdStale, await signTyped(walletE, tdStale));
  check('stale issuedAt rejected (bad_signature)', jStale.r.t === 'error' && jStale.r.reason === 'bad_signature');
  jStale.c.ws.close();

  /* (c) wrong room rejected */
  const tdWrongRoom = buildTypedData(walletE, 'AGENTP', { room: 'ZZZZZZ' });
  const jWrong = await tryTypedJoin(tdWrongRoom, await signTyped(walletE, tdWrongRoom));
  check('wrong room rejected (bad_signature)', jWrong.r.t === 'error' && jWrong.r.reason === 'bad_signature');
  jWrong.c.ws.close();

  /* (e) wrong domain chainId + wallet mismatch rejected */
  const tdChain = buildTypedData(walletE, 'AGENTP', { domain: { name: 'AGC Arena Shooter', version: '1', chainId: 1 } });
  const jChain = await tryTypedJoin(tdChain, await signTyped(walletE, tdChain));
  check('wrong domain chainId rejected', jChain.r.t === 'error' && jChain.r.reason === 'bad_signature');
  jChain.c.ws.close();

  const tdMismatch = buildTypedData(walletE, 'AGENTP', { wallet: walletF.address });
  const jMis = await tryTypedJoin(tdMismatch, await signTyped(walletE, tdMismatch));
  check('message.wallet mismatch rejected', jMis.r.t === 'error' && jMis.r.reason === 'bad_signature');
  jMis.c.ws.close();

  const pMid = JSON.parse((await get('/participants.json')).body);
  check('rejected joins not recorded (count still 1)', pMid.count === 1);

  /* (d) legacy personal_sign join still works */
  const legacySig = await walletE.signMessage('AGC Arena Shooter — join room AGENTP');
  const cLegacy = await connectWs();
  await cLegacy.waitFor((m) => m.t === 'hello');
  cLegacy.send({ t: 'public', roomType: 'agc', name: 'EipTester', addr: walletE.address, sig: legacySig });
  const jLegacy = await cLegacy.waitFor((m) => m.t === 'joined' || m.t === 'error');
  check('legacy personal_sign join accepted', jLegacy.t === 'joined');
  const p2 = JSON.parse((await get('/participants.json')).body);
  check('participants count = 2 after legacy join', p2.count === 2);
  const e2 = p2.participants.find((p) => p.signType === 'EIP191') || {};
  check('legacy entry signType EIP191 + exact message',
    e2.message === 'AGC Arena Shooter — join room AGENTP'
    && verifyMessage(e2.message, e2.signature).toLowerCase() === walletE.address.toLowerCase());
  cLegacy.ws.close();

  /* (f) reference agent client via baw EIP-712 (with confirmation polling) */
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'agc-fake-baw-'));
  fs.writeFileSync(path.join(fakeBin, 'baw'),
    '#!/bin/sh\nexec node "' + path.join(__dirname, 'test-fake-baw.js') + '" "$@"\n', { mode: 0o755 });
  const agent = spawn('node', ['agent-client/agent.js', '--server', `ws://127.0.0.1:${PORT}`, '--public', 'agc', '--baw', '--name', 'AgentBot'], {
    cwd: __dirname,
    env: {
      ...process.env,
      PATH: fakeBin + ':' + process.env.PATH,
      TEST_WALLET_KEY: walletF.privateKey,
      FAKE_BAW_PENDING: '1',
      FAKE_BAW_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'agc-fake-baw-state-')),
    },
  });
  let agentOut = '';
  agent.stdout.on('data', (d) => { agentOut += d; process.stdout.write(`[agent] ${d}`); });
  agent.stderr.on('data', (d) => { agentOut += d; process.stderr.write(`[agent] ${d}`); });
  const agentExit = await new Promise((resolve) => {
    const to = setTimeout(() => { agent.kill(); resolve('timeout'); }, 90000);
    agent.on('exit', (code) => { clearTimeout(to); resolve(code); });
  });
  check('agent client exited cleanly', agentExit === 0);
  check('agent polled for app confirmation', agentOut.includes('waiting for wallet owner to confirm'));
  check('agent joined as agentbot.ai', agentOut.includes('agentbot.ai'));
  check('agent finished a match', agentOut.includes('=== match end ==='));

  const p3 = JSON.parse((await get('/participants.json')).body);
  check('participants count = 3 after agent join', p3.count === 3);
  const e3 = p3.participants.find((p) => p.address === walletF.address.toLowerCase()) || {};
  check('agent entry signType EIP712', e3.signType === 'EIP712');
  let rec3 = null; try { rec3 = JSON.parse(e3.message); } catch (e) { /* checked below */ }
  let recovered3 = null;
  try { recovered3 = verifyTypedData(rec3.domain, { Login: rec3.types.Login }, rec3.message, e3.signature); } catch (e) { /* checked below */ }
  check('agent typed signature recovers to its wallet', !!recovered3 && recovered3.toLowerCase() === walletF.address.toLowerCase());

  server.kill();
  mockRpc.close();
  console.log(pass ? 'ALL PASS' : 'SOME FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
